import EventEmitter from 'events'
import type { proto } from '@oxidezap/whatsapp-rust-bridge/proto-types'
import type {
	BaileysEvent,
	BaileysEventEmitter,
	BaileysEventMap,
	BufferedEventData,
	Chat,
	ChatUpdate,
	Contact,
	WAMessageKey
} from '../Types/index.ts'
import { WAMessageStatus } from '../Types/index.ts'
import { trimUndefined, updateMessageWithReaction, updateMessageWithReceipt } from '../Media/mutations.ts'
import type { ILogger } from './logger.ts'
import { unrefTimer } from '../Runtime/bytes.ts'
import type { RuntimeEventEmitter } from '../Runtime/types.ts'
import { isRealMessage, shouldIncrementChatUnread } from './process-message-core.ts'

const BUFFERABLE_EVENTS = [
	'messaging-history.set',
	'chats.upsert',
	'chats.update',
	'chats.delete',
	'contacts.upsert',
	'contacts.update',
	'messages.upsert',
	'messages.update',
	'messages.delete',
	'messages.reaction',
	'message-receipt.update',
	'groups.update'
] as const

type BufferableEvent = (typeof BUFFERABLE_EVENTS)[number]
type BaileysEventData = Partial<BaileysEventMap>
const BUFFERABLE_EVENT_SET = new Set<BaileysEvent>(BUFFERABLE_EVENTS)

type BaileysBufferableEventEmitter = BaileysEventEmitter & {
	process(handler: (events: BaileysEventData) => void | Promise<void>): () => void
	buffer(): void
	// eslint-disable-next-line @typescript-eslint/no-explicit-any
	createBufferedFunction<A extends any[], T>(work: (...args: A) => Promise<T>): (...args: A) => Promise<T>
	flush(): boolean
	isBuffering(): boolean
	destroy(): void
}

const makeBufferData = (): BufferedEventData => ({
	historySets: {
		chats: {},
		messages: {},
		contacts: {},
		isLatest: false,
		empty: true
	},
	chatUpserts: {},
	chatUpdates: {},
	chatDeletes: new Set(),
	contactUpserts: {},
	contactUpdates: {},
	messageUpserts: {},
	messageUpdates: {},
	messageDeletes: {},
	messageReactions: {},
	messageReceipts: {},
	groupUpdates: {}
})

const stringifyMessageKey = (key: WAMessageKey) => `${key.remoteJid},${key.id},${key.fromMe ? '1' : '0'}`

const concatChats = <C extends Partial<Chat>>(left: C, right: Partial<Chat>): C => {
	if (right.unreadCount === null && (left.unreadCount ?? 0) < 0) {
		left.unreadCount = undefined
		right.unreadCount = undefined
	}
	const leftUnread = left.unreadCount
	const rightUnread = right.unreadCount
	if (typeof leftUnread === 'number' && typeof rightUnread === 'number') {
		right = { ...right }
		if (rightUnread >= 0) {
			right.unreadCount = Math.max(rightUnread, 0) + Math.max(leftUnread, 0)
		}
	}
	return Object.assign(left, right)
}

const mergePastParticipants = (
	existingEntries: proto.IPastParticipants[] | undefined,
	incomingEntries: proto.IPastParticipants[]
) => {
	const merged = new Map<string, proto.IPastParticipants>()
	const signature = (participant: proto.IPastParticipant) =>
		`${participant.userJid || ''}:${participant.leaveTs || ''}:${participant.leaveReason || ''}`
	const ingest = (entry: proto.IPastParticipants) => {
		const key = entry.groupJid ?? JSON.stringify(entry)
		const existing = merged.get(key)
		if (!existing) {
			merged.set(key, { ...entry, pastParticipants: [...(entry.pastParticipants || [])] })
			return
		}
		const seen = new Set((existing.pastParticipants || []).map(signature))
		for (const participant of entry.pastParticipants || []) {
			const value = signature(participant)
			if (!seen.has(value)) {
				existing.pastParticipants!.push(participant)
				seen.add(value)
			}
		}
	}
	for (const entry of existingEntries || []) ingest(entry)
	for (const entry of incomingEntries) ingest(entry)
	return [...merged.values()]
}

const append = (
	data: BufferedEventData,
	historyCache: Set<string>,
	event: BufferableEvent,
	eventData: BaileysEventMap[BufferableEvent],
	logger: ILogger
) => {
	const absorbChatUpdate = (existing: Chat) => {
		const id = existing.id || ''
		const update = data.chatUpdates[id]
		if (!update) return
		const matches = update.conditional ? update.conditional(data) : true
		if (matches) {
			delete update.conditional
			Object.assign(existing, concatChats(update as Chat, existing))
			delete data.chatUpdates[id]
		} else if (matches === false) {
			delete data.chatUpdates[id]
		}
	}

	switch (event) {
		case 'messaging-history.set': {
			const history = eventData as BaileysEventMap['messaging-history.set']
			for (const chat of history.chats) {
				const id = chat.id || ''
				const existing = data.historySets.chats[id]
				if (existing) existing.endOfHistoryTransferType = chat.endOfHistoryTransferType
				if (!existing && !historyCache.has(id)) {
					data.historySets.chats[id] = chat
					historyCache.add(id)
					absorbChatUpdate(chat)
				}
			}
			for (const contact of history.contacts) {
				const existing = data.historySets.contacts[contact.id]
				if (existing) Object.assign(existing, trimUndefined(contact))
				else {
					const cacheId = `c:${contact.id}`
					if (!historyCache.has(cacheId) || contact.notify || contact.name || contact.verifiedName) {
						data.historySets.contacts[contact.id] = contact
						historyCache.add(cacheId)
					}
				}
			}
			for (const message of history.messages) {
				const key = stringifyMessageKey(message.key)
				if (!data.historySets.messages[key] && !historyCache.has(key)) {
					data.historySets.messages[key] = message
					historyCache.add(key)
				}
			}
			data.historySets.empty = false
			data.historySets.syncType = history.syncType ?? undefined
			if (history.pastParticipants?.length) {
				data.historySets.pastParticipants = mergePastParticipants(
					data.historySets.pastParticipants,
					history.pastParticipants
				)
			}
			data.historySets.progress = history.progress
			data.historySets.chunkOrder = history.chunkOrder
			data.historySets.peerDataRequestSessionId = history.peerDataRequestSessionId ?? undefined
			data.historySets.isLatest = !!history.isLatest || data.historySets.isLatest
			break
		}
		case 'chats.upsert': {
			for (const chat of eventData as Chat[]) {
				const id = chat.id || ''
				// The history set is only consulted for a chat that *has* an id.
				// Upstream guards the lookup with `id &&`, and this port had dropped
				// it: an id-less chat then folded into whatever id-less entry a
				// buffered history set happened to carry, summing their unread counts,
				// where upstream releases it as its own `chats.upsert`. Found by the
				// buffer differential once history rows started drawing from the same
				// identity pool as live traffic.
				let existing = data.chatUpserts[id] || (id ? data.historySets.chats[id] : undefined)
				if (existing) concatChats(existing, chat)
				else {
					existing = chat
					data.chatUpserts[id] = existing
				}
				absorbChatUpdate(existing)
				data.chatDeletes.delete(id)
			}
			break
		}
		case 'chats.update': {
			for (const update of eventData as ChatUpdate[]) {
				const id = update.id || ''
				const matches = update.conditional ? update.conditional(data) : true
				if (matches) {
					delete update.conditional
					const existing = data.historySets.chats[id] || data.chatUpserts[id]
					if (existing) concatChats(existing, update)
					else data.chatUpdates[id] = concatChats(data.chatUpdates[id] || {}, update)
				} else if (matches === undefined) data.chatUpdates[id] = update
				data.chatDeletes.delete(id)
			}
			break
		}
		case 'chats.delete': {
			for (const id of eventData as string[]) {
				data.chatDeletes.add(id)
				delete data.chatUpdates[id]
				delete data.chatUpserts[id]
				delete data.historySets.chats[id]
			}
			break
		}
		case 'contacts.upsert': {
			for (const contact of eventData as Contact[]) {
				const existing = data.contactUpserts[contact.id] || data.historySets.contacts[contact.id]
				// A `contacts.update` already buffered for this id arrived *before*
				// this upsert, so it is folded in first and the upsert's own values
				// win where the two carry the same field. Folding it last — which is
				// what this did — let a stale name overwrite the one that came after
				// it, and the buffer released the older of the two. Fields only the
				// update carried still survive, which upstream drops.
				const pending = data.contactUpdates[contact.id]
				if (pending) delete data.contactUpdates[contact.id]
				if (existing) {
					if (pending) Object.assign(existing, pending)
					Object.assign(existing, trimUndefined(contact))
				} else {
					// Filling the gaps in `contact` rather than merging onto `pending`
					// and storing that: `pending` was grown from `{}` by the update
					// branch, and accumulating into it — or into a fresh literal —
					// measured about twice the cost of writing into the contact the
					// caller handed us, which arrives with a settled shape. An
					// explicitly-`undefined` field counts as absent, which is what
					// `trimUndefined` would decide and costs no second pass.
					if (pending) {
						const target = contact as unknown as Record<string, unknown>
						const source = pending as Record<string, unknown>
						for (const field in source) {
							if (target[field] === undefined) target[field] = source[field]
						}
					}
					data.contactUpserts[contact.id] = contact
				}
			}
			break
		}
		case 'contacts.update': {
			for (const update of eventData as BaileysEventMap['contacts.update']) {
				const id = update.id || ''
				const existing = data.historySets.contacts[id] || data.contactUpserts[id]
				if (existing) Object.assign(existing, update)
				else data.contactUpdates[id] = Object.assign(data.contactUpdates[id] || {}, update)
			}
			break
		}
		case 'messages.upsert': {
			const { messages, type } = eventData as BaileysEventMap['messages.upsert']
			for (const message of messages) {
				const key = stringifyMessageKey(message.key)
				const existing = data.messageUpserts[key]?.message || data.historySets.messages[key]
				if (existing) message.messageTimestamp = existing.messageTimestamp
				const pending = data.messageUpdates[key]
				if (pending) {
					Object.assign(message, pending.update)
					delete data.messageUpdates[key]
				}
				if (data.historySets.messages[key]) data.historySets.messages[key] = message
				else {
					data.messageUpserts[key] = {
						message,
						type: type === 'notify' || data.messageUpserts[key]?.type === 'notify' ? 'notify' : type
					}
				}
			}
			break
		}
		case 'messages.update': {
			for (const update of eventData as BaileysEventMap['messages.update']) {
				const key = stringifyMessageKey(update.key)
				const existing = data.historySets.messages[key] || data.messageUpserts[key]?.message
				if (existing) {
					Object.assign(existing, update.update)
					if (update.update.status === WAMessageStatus.READ && !update.key.fromMe) {
						const chatId = existing.key.remoteJid || ''
						const chat = data.chatUpdates[chatId] || data.chatUpserts[chatId]
						if (
							isRealMessage(existing) &&
							shouldIncrementChatUnread(existing) &&
							typeof chat?.unreadCount === 'number' &&
							chat.unreadCount > 0
						) {
							chat.unreadCount -= 1
							if (chat.unreadCount === 0) delete chat.unreadCount
						}
					}
				} else {
					const pending = data.messageUpdates[key] || { key: update.key, update: {} }
					Object.assign(pending.update, update.update)
					data.messageUpdates[key] = pending
				}
			}
			break
		}
		case 'messages.delete': {
			const deletion = eventData as BaileysEventMap['messages.delete']
			if ('keys' in deletion) {
				for (const key of deletion.keys) {
					const value = stringifyMessageKey(key)
					data.messageDeletes[value] ||= key
					delete data.messageUpserts[value]
					delete data.messageUpdates[value]
				}
			}
			break
		}
		case 'messages.reaction': {
			for (const { key, reaction } of eventData as BaileysEventMap['messages.reaction']) {
				const value = stringifyMessageKey(key)
				const existing = data.messageUpserts[value]
				if (existing) updateMessageWithReaction(existing.message, reaction as proto.IReaction)
				else {
					data.messageReactions[value] ||= { key, reactions: [] }
					updateMessageWithReaction(data.messageReactions[value]!, reaction as proto.IReaction)
				}
			}
			break
		}
		case 'message-receipt.update': {
			for (const { key, receipt } of eventData as BaileysEventMap['message-receipt.update']) {
				const value = stringifyMessageKey(key)
				const existing = data.messageUpserts[value]
				if (existing) updateMessageWithReceipt(existing.message, receipt)
				else {
					data.messageReceipts[value] ||= { key, userReceipt: [] }
					updateMessageWithReceipt(data.messageReceipts[value]!, receipt)
				}
			}
			break
		}
		case 'groups.update': {
			for (const update of eventData as BaileysEventMap['groups.update']) {
				const id = update.id || ''
				data.groupUpdates[id] = Object.assign(data.groupUpdates[id] || {}, update)
			}
			break
		}
		default:
			logger.warn({ event }, 'event cannot be buffered')
	}
}

const consolidateEvents = (data: BufferedEventData): BaileysEventData => {
	const events: BaileysEventData = {}
	if (!data.historySets.empty) {
		events['messaging-history.set'] = {
			chats: Object.values(data.historySets.chats),
			messages: Object.values(data.historySets.messages),
			contacts: Object.values(data.historySets.contacts),
			pastParticipants: data.historySets.pastParticipants,
			syncType: data.historySets.syncType,
			progress: data.historySets.progress,
			isLatest: data.historySets.isLatest,
			chunkOrder: data.historySets.chunkOrder,
			peerDataRequestSessionId: data.historySets.peerDataRequestSessionId
		}
	}
	const assignArray = <K extends keyof BaileysEventMap>(event: K, values: BaileysEventMap[K]) => {
		if (Array.isArray(values) && values.length > 0) events[event] = values
	}
	// The order of these writes is the contract, not an implementation detail.
	// A flush walks `Object.keys()` of this map, so insertion order decides both
	// the key order a `process()` handler iterates and the order the individual
	// events are re-dispatched to `.on()` listeners. Handlers that assume
	// upstream's sequence — messages before the contacts they reference — see a
	// different interleaving if these move. Keep them aligned with upstream's
	// `consolidateEvents`.
	assignArray('chats.upsert', Object.values(data.chatUpserts))
	assignArray('chats.update', Object.values(data.chatUpdates))
	assignArray('chats.delete', [...data.chatDeletes])

	const upserts = Object.values(data.messageUpserts)
	if (upserts.length) {
		events['messages.upsert'] = { messages: upserts.map(item => item.message), type: upserts[0]!.type }
	}
	assignArray('messages.update', Object.values(data.messageUpdates))
	const deleted = Object.values(data.messageDeletes)
	if (deleted.length) events['messages.delete'] = { keys: deleted }
	const reactions = Object.values(data.messageReactions).flatMap(({ key, reactions: values }) =>
		values.map(reaction => ({ key, reaction }))
	)
	if (reactions.length) events['messages.reaction'] = reactions
	const receipts = Object.values(data.messageReceipts).flatMap(({ key, userReceipt }) =>
		userReceipt.map(receipt => ({ key, receipt }))
	)
	if (receipts.length) events['message-receipt.update'] = receipts

	assignArray('contacts.upsert', Object.values(data.contactUpserts))
	assignArray('contacts.update', Object.values(data.contactUpdates))
	assignArray('groups.update', Object.values(data.groupUpdates))
	return events
}

/**
 * Upstream-compatible event buffer. Non-buffered events stay synchronous;
 * bufferable events are consolidated and released as one `process()` map.
 */
export type EventBufferTimers = {
	setTimeout(callback: () => void, ms: number): unknown
	clearTimeout(handle: unknown): void
}

const defaultEventBufferTimers: EventBufferTimers = {
	setTimeout: (callback, ms) => setTimeout(callback, ms),
	clearTimeout: handle => clearTimeout(handle as ReturnType<typeof setTimeout>)
}

export const makeEventBuffer = (
	logger: ILogger,
	timers: EventBufferTimers = defaultEventBufferTimers,
	emitter: RuntimeEventEmitter = new EventEmitter() as never
): BaileysBufferableEventEmitter => {
	const ev = emitter as unknown as EventEmitter
	const historyCache = new Set<string>()
	let data = makeBufferData()
	let buffering = false
	let bufferCount = 0
	let bufferTimeout: unknown
	let flushPendingTimeout: unknown
	// Assignment events are single updates held in arrival order while
	// buffering, released after the consolidated flush like upstream:
	// directory changes must not overtake the buffered messages they
	// belong with.
	let assignmentEvents: BaileysEventData[] = []
	// One synchronous delivery queue with a cursor, owned by exactly one
	// flush at a time. Invariants:
	// - The active buffer (`data` / `assignmentEvents` while `buffering`)
	//   only accumulates; it reaches consumers when a flush cuts it into
	//   queue units (consolidated map first, then each held assignment).
	// - Only the delivery owner advances the cursor. It does so before
	//   emitting each unit, so a throwing listener consumes its unit
	//   exactly once and leaves every unstarted unit queued behind the
	//   cursor for the next flush, which drains them by becoming owner
	//   again -- no fictitious buffer cycle needed. Within a unit, the
	//   dispatcher delivers one type at a time; when a listener throws,
	//   the types it had not reached yet are re-queued as one remainder
	//   unit right behind the cursor (built only on that error path), so
	//   the retry delivers exactly the unstarted types. The throwing
	//   type counts as started and is never replayed.
	// - A nested flush never splices or drains: with a buffer open it
	//   cuts and enqueues behind the owner's units and returns true;
	//   without one it cuts nothing and returns false.
	// - An assignment or bufferable event emitted while units are
	//   pending (delivering, or retained after a throw) queues behind
	//   them even without an open buffer, instead of overtaking them.
	// Upstream flush lets a synchronous assignment emitted by a flush
	// listener jump ahead of still-held assignments; preserving arrival
	// order here is a deliberate, documented divergence.
	let delivering = false
	let deliveryQueue: BaileysEventData[] = []
	let deliveryCursor = 0
	// The one ordering rule for already-cut deliveries: while an owner is
	// delivering or units are retained after a throw, every producer queues
	// behind them instead of emitting directly.
	const hasQueuedDeliveries = () => delivering || deliveryCursor < deliveryQueue.length
	// Whether a `messages.upsert` was buffered since the last release, and its
	// type. Lets `emit` skip scanning the pending upserts on every message.
	let hasPendingUpserts = false
	let pendingUpsertType: BaileysEventMap['messages.upsert']['type'] | undefined

	ev.on('event', (events: BaileysEventData) => {
		const keys = Object.keys(events) as BaileysEvent[]
		for (let index = 0; index < keys.length; index++) {
			const event = keys[index]!
			if (event === 'connection.update') {
				// Delivered listener by listener, unlike every other event.
				// `EventEmitter.emit()` stops at the first listener that throws,
				// so one bad handler would keep the rest — including the app's
				// reconnect handler — from ever seeing a terminal `close`, and
				// the bot would stay offline. This is the lifecycle channel;
				// losing delivery here is the failure mode the socket's whole
				// close contract exists to prevent.
				// `rawListeners`, not `listeners`: the latter unwraps `once()`
				// handlers to the function underneath, so calling that would
				// never run the wrapper that unregisters them and the listener
				// would stay subscribed for every later update. `once` is not on
				// `BaileysEventEmitter` today, so this is unreachable rather than
				// broken — but the two differ only in this respect and the raw
				// one is the correct primitive for calling listeners by hand.
				for (const listener of ev.rawListeners(event)) {
					try {
						// `.call(ev, …)` so `this` is still the emitter, as it
						// would be under `emit()`. A listener declared as a
						// normal function that does `this.off('connection.update', …)`
						// — a common self-removing pattern — would otherwise
						// throw on `undefined` and be swallowed by the catch.
						;(listener as (this: unknown, data: unknown) => void).call(ev, events[event])
					} catch (err) {
						logger.error({ err, event }, 'connection.update listener threw; continuing with the rest')
					}
				}
				continue
			}
			try {
				ev.emit(event, events[event])
			} catch (err) {
				if (index + 1 < keys.length) {
					const remaining = Object.fromEntries(
						keys.slice(index + 1).map(restEvent => [restEvent, events[restEvent]])
					) as BaileysEventData
					deliveryQueue.splice(deliveryCursor, 0, remaining)
				}
				throw err
			}
		}
	})

	const flush = () => {
		if (!buffering && !delivering && deliveryCursor >= deliveryQueue.length) return false
		let conditionalUpdates = 0
		let cut = false
		if (buffering) {
			buffering = false
			bufferCount = 0
			if (bufferTimeout !== undefined) timers.clearTimeout(bufferTimeout)
			if (flushPendingTimeout !== undefined) timers.clearTimeout(flushPendingTimeout)
			bufferTimeout = undefined
			flushPendingTimeout = undefined
			if (historyCache.size > 10_000) historyCache.clear()

			const next = makeBufferData()
			for (const update of Object.values(data.chatUpdates)) {
				if (update.conditional && update.id) {
					next.chatUpdates[update.id] = update
					delete data.chatUpdates[update.id]
					conditionalUpdates += 1
				}
			}
			const consolidated = consolidateEvents(data)
			const batchAssignments = assignmentEvents
			assignmentEvents = []
			// Swap the buffer data and upsert state BEFORE any emit, like
			// upstream: listeners run inside `emit`, and a re-entrant
			// `buffer()` + emit must land in the fresh buffer instead of
			// the object about to be overwritten here.
			data = next
			hasPendingUpserts = false
			pendingUpsertType = undefined
			if (Object.keys(consolidated).length) deliveryQueue.push(consolidated)
			for (const update of batchAssignments) deliveryQueue.push(update)
			cut = true
		}
		// Owner barrier, after the conditional cut and before any splice
		// or cursor movement: a nested flush only enqueues (when it cut
		// a fresh buffer) and never touches the owner's cursor. Without
		// a new buffer it cut nothing, so it reports false.
		if (delivering) return cut
		if (deliveryCursor > 0) {
			deliveryQueue.splice(0, deliveryCursor)
			deliveryCursor = 0
		}
		delivering = true
		try {
			while (deliveryCursor < deliveryQueue.length) {
				const unit = deliveryQueue[deliveryCursor++]
				if (unit) ev.emit('event', unit)
			}
			deliveryQueue.length = 0
			deliveryCursor = 0
		} finally {
			delivering = false
		}
		logger.trace({ conditionalChatUpdatesLeft: conditionalUpdates }, 'released buffered events')
		return true
	}

	const buffer = () => {
		if (!buffering) {
			buffering = true
			bufferCount = 0
			if (bufferTimeout !== undefined) timers.clearTimeout(bufferTimeout)
			bufferTimeout = unrefTimer(
				timers.setTimeout(() => {
					if (buffering) {
						logger.warn('Buffer timeout reached, auto-flushing')
						flush()
					}
				}, 30_000)
			)
		}
		bufferCount += 1
	}

	return {
		process(handler) {
			const listener = (events: BaileysEventData) => {
				void handler(events)
			}
			ev.on('event', listener)
			return () => ev.off('event', listener)
		},
		emit(event, eventData) {
			const isUpsert = event === 'messages.upsert'
			const upsertType = isUpsert ? (eventData as BaileysEventMap['messages.upsert']).type : undefined
			// Only a type change can release the pending upserts, so the pending map
			// is materialized only then. Doing it on every upsert made a buffered
			// burst quadratic: each message copied every message buffered before it.
			if (isUpsert && hasPendingUpserts && pendingUpsertType !== upsertType) {
				const pending = Object.values(data.messageUpserts)
				if (pending.length && pending[0]!.type !== upsertType) {
					const release: BaileysEventData = {
						'messages.upsert': { messages: pending.map(item => item.message), type: pending[0]!.type }
					}
					if (hasQueuedDeliveries()) deliveryQueue.push(release)
					else ev.emit('event', release)
					data.messageUpserts = {}
				}
				hasPendingUpserts = false
			}
			if (event === 'agent.update' || event === 'chat-assignment.update') {
				if (buffering) {
					assignmentEvents.push({ [event]: eventData } as BaileysEventData)
					return true
				}
				if (hasQueuedDeliveries()) {
					deliveryQueue.push({ [event]: eventData } as BaileysEventData)
					return true
				}
			} else if (!buffering && hasQueuedDeliveries() && BUFFERABLE_EVENT_SET.has(event)) {
				// A bufferable event emitted mid-delivery without an open
				// buffer queues behind every unit already cut instead of
				// overtaking them; with a buffer open it stays in that
				// buffer until its own flush, handled below.
				deliveryQueue.push({ [event]: eventData } as BaileysEventData)
				return true
			}
			if (buffering && BUFFERABLE_EVENT_SET.has(event)) {
				append(data, historyCache, event as BufferableEvent, eventData as never, logger)
				// Every upsert buffered since the last release shares this type: a
				// different one releases the batch above before it is appended.
				if (isUpsert) {
					hasPendingUpserts = true
					pendingUpsertType = upsertType
				}
				return true
			}
			return ev.emit('event', { [event]: eventData })
		},
		on: (event, listener) => {
			ev.on(event, listener)
		},
		off: (event, listener) => {
			ev.off(event, listener)
		},
		removeAllListeners: event => {
			if (event === undefined) ev.removeAllListeners()
			else ev.removeAllListeners(event)
		},
		buffer,
		flush,
		isBuffering: () => buffering,
		createBufferedFunction(work) {
			return async (...args) => {
				buffer()
				try {
					return await work(...args)
				} finally {
					bufferCount = Math.max(0, bufferCount - 1)
					if (bufferCount === 0 && flushPendingTimeout === undefined) {
						flushPendingTimeout = unrefTimer(timers.setTimeout(flush, 100))
					}
				}
			}
		},
		destroy() {
			if (bufferTimeout !== undefined) timers.clearTimeout(bufferTimeout)
			if (flushPendingTimeout !== undefined) timers.clearTimeout(flushPendingTimeout)
			historyCache.clear()
			assignmentEvents = []
			deliveryQueue = []
			deliveryCursor = 0
			data = makeBufferData()
			hasPendingUpserts = false
			buffering = false
			bufferCount = 0
			ev.removeAllListeners()
			logger.debug('Event buffer destroyed')
		}
	}
}
