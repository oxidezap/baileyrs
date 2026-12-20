import { makeEventBuffer as makeUpstreamEventBuffer } from 'baileys/lib/Utils/event-buffer.js'
import { describe, it } from 'node:test'
import type { BaileysEventMap } from '../Types/index.ts'
import { makeEventBuffer } from '../Utils/event-buffer.ts'
import logger from '../Utils/logger.ts'
import { expect } from './expect.ts'

describe('event buffer — upstream process() contract', () => {
	it('observes every event without a hand-maintained allow-list', () => {
		const ev = makeEventBuffer(logger)
		const processed: (keyof BaileysEventMap)[] = []
		ev.process(events => {
			processed.push(...(Object.keys(events) as (keyof BaileysEventMap)[]))
		})

		ev.emit('group.join-request', {
			id: '120@g.us',
			author: '1@lid',
			participant: '2@lid',
			action: 'created',
			method: 'invite_link'
		})
		ev.emit('group.member-tag.update', {
			groupId: '120@g.us',
			participant: '2@lid',
			label: 'mod'
		})

		expect(processed).toEqual(['group.join-request', 'group.member-tag.update'])
	})

	it('matches the buffered facade listener return and remove-all semantics', () => {
		const ev = makeEventBuffer(logger)
		let calls = 0
		expect(ev.on('connection.update', () => (calls += 1))).toBe(undefined)
		ev.on('creds.update', () => (calls += 1))
		;(ev.removeAllListeners as (event?: keyof BaileysEventMap) => void)()
		ev.emit('connection.update', { connection: 'open' })
		ev.emit('creds.update', {})
		expect(calls).toBe(0)
	})

	it('uses the injected scheduler for buffer and deferred-flush timers', async () => {
		const callbacks: Array<() => void> = []
		const cleared: unknown[] = []
		const ev = makeEventBuffer(logger, {
			setTimeout: callback => {
				callbacks.push(callback)
				return callbacks.length - 1
			},
			clearTimeout: handle => cleared.push(handle)
		})
		const buffered = ev.createBufferedFunction(async () => 'done')

		expect(await buffered()).toBe('done')
		expect(callbacks).toHaveLength(2)
		callbacks[1]!()
		expect(cleared).toEqual([0, 1])
	})

	it('returns an unsubscribe function and stops delivery after cleanup', () => {
		const ev = makeEventBuffer(logger)
		let calls = 0
		const unsubscribe = ev.process(() => {
			calls += 1
		})

		expect(typeof unsubscribe).toBe('function')
		ev.emit('groups.update', [{ id: '120@g.us' }])
		unsubscribe()
		ev.emit('groups.update', [{ id: '120@g.us', subject: 'ignored' }])
		expect(calls).toBe(1)
	})

	it('delivers direct listeners before the process map, like upstream', () => {
		const ev = makeEventBuffer(logger)
		const order: string[] = []
		ev.on('groups.update', () => {
			order.push('direct')
		})
		ev.process(() => {
			order.push('process')
		})
		ev.emit('groups.update', [{ id: '120@g.us' }])
		expect(order).toEqual(['direct', 'process'])
	})

	it('defers and consolidates bufferable events until flush', () => {
		const ev = makeEventBuffer(logger)
		const direct: BaileysEventMap['groups.update'][] = []
		const processed: Partial<BaileysEventMap>[] = []
		ev.on('groups.update', update => direct.push(update))
		ev.process(events => {
			processed.push(events)
		})

		ev.buffer()
		expect(ev.isBuffering()).toBe(true)
		ev.emit('groups.update', [{ id: '120@g.us', subject: 'A' }])
		ev.emit('groups.update', [{ id: '120@g.us', restrict: true }])
		expect(direct).toEqual([])
		expect(processed).toEqual([])

		expect(ev.flush()).toBe(true)
		expect(ev.flush()).toBe(false)
		expect(direct).toEqual([[{ id: '120@g.us', subject: 'A', restrict: true }]])
		expect(processed).toHaveLength(1)
		expect(processed[0]?.['groups.update']).toEqual([{ id: '120@g.us', subject: 'A', restrict: true }])
	})

	it('createBufferedFunction owns the buffer lifecycle and destroy clears listeners', async () => {
		const ev = makeEventBuffer(logger)
		let calls = 0
		ev.on('chats.upsert', () => {
			calls += 1
		})
		const work = ev.createBufferedFunction(async (id: string) => {
			expect(ev.isBuffering()).toBe(true)
			ev.emit('chats.upsert', [{ id }])
			return id
		})

		expect(await work('5511@s.whatsapp.net')).toBe('5511@s.whatsapp.net')
		expect(calls).toBe(0)
		expect(ev.flush()).toBe(true)
		expect(calls).toBe(1)
		ev.destroy()
		expect(ev.isBuffering()).toBe(false)
		ev.emit('chats.upsert', [{ id: 'ignored@s.whatsapp.net' }])
		expect(calls).toBe(1)
	})

	it('merges past-participant history entries without duplicates', () => {
		const ev = makeEventBuffer(logger)
		const sets: BaileysEventMap['messaging-history.set'][] = []
		ev.on('messaging-history.set', data => sets.push(data))
		ev.buffer()
		const empty = { chats: [], contacts: [], messages: [] }
		ev.emit('messaging-history.set', {
			...empty,
			pastParticipants: [{ groupJid: '120@g.us', pastParticipants: [{ userJid: '1@lid', leaveTs: 10 }] }]
		})
		ev.emit('messaging-history.set', {
			...empty,
			pastParticipants: [
				{
					groupJid: '120@g.us',
					pastParticipants: [
						{ userJid: '1@lid', leaveTs: 10 },
						{ userJid: '2@lid', leaveTs: 20 }
					]
				}
			]
		})
		ev.flush()
		expect(sets[0]?.pastParticipants?.[0]?.pastParticipants?.map(item => item.userJid)).toEqual(['1@lid', '2@lid'])
	})
	/**
	 * An id-less chat is not the history set's id-less chat.
	 *
	 * Upstream guards the history-set lookup with `id &&`, so a `chats.upsert`
	 * carrying no id starts its own entry. This port had dropped that guard, and
	 * the two folded together: their unread counts summed and the upsert was never
	 * released on its own. Found by the buffer differential once history rows drew
	 * from the same identity pool as live traffic, which is the only way the two
	 * ever met.
	 */
	it('keeps an id-less chats.upsert out of a buffered history set', () => {
		const ev = makeEventBuffer(logger)
		const upserts: unknown[] = []
		const sets: BaileysEventMap['messaging-history.set'][] = []
		ev.on('chats.upsert', chats => upserts.push(...chats))
		ev.on('messaging-history.set', set => sets.push(set))

		ev.buffer()
		ev.emit('messaging-history.set', {
			chats: [{ id: '', conversationTimestamp: 737, unreadCount: 4 } as never],
			contacts: [],
			messages: [],
			isLatest: false,
			syncType: undefined,
			progress: undefined,
			peerDataRequestSessionId: undefined
		} as never)
		ev.emit('chats.upsert', [{ id: '', conversationTimestamp: -918, unreadCount: 5 } as never])
		ev.flush()

		// The history chat keeps its own values...
		expect(sets[0]?.chats?.[0]?.unreadCount).toEqual(4)
		expect(sets[0]?.chats?.[0]?.conversationTimestamp).toEqual(737)
		// ...and the upsert is released separately rather than summed into it.
		expect(upserts.length).toEqual(1)
	})
	/**
	 * Consolidation accumulates; it does not keep only the first update.
	 *
	 * Upstream guards its whole group merge with `if (!data.groupUpdates[id])`,
	 * which makes the merge unreachable: only the first update for an id survives
	 * and every later one is discarded, disjoint fields included. This buffer
	 * merges, like its own chat and message branches do. Pinned because it is a
	 * deliberate divergence — a future "align with upstream" would silently drop
	 * updates a consumer sent.
	 */
	it('merges every groups.update for an id, rather than keeping only the first', () => {
		const ev = makeEventBuffer(logger)
		const released: BaileysEventMap['groups.update'] = []
		ev.on('groups.update', updates => released.push(...updates))

		ev.buffer()
		ev.emit('groups.update', [{ id: '120@g.us', subject: 'first' }])
		ev.emit('groups.update', [{ id: '120@g.us', announce: true }])
		ev.emit('groups.update', [{ id: '120@g.us', subject: 'second' }])
		ev.flush()

		expect(released.length).toEqual(1)
		// The later subject wins...
		expect(released[0]?.subject).toEqual('second')
		// ...and the field that only the middle update carried is still there.
		expect(released[0]?.announce).toEqual(true)
	})

	/**
	 * A buffered `contacts.update` is older than an upsert that follows it.
	 *
	 * The fold used to apply the pending update *after* the incoming upsert, so a
	 * name the consumer had already superseded won and the buffer released the
	 * older of the two. Found by the buffer differential in deep mode, on a
	 * sequence that folded the pair into a `messaging-history.set`. The fields
	 * only the update carried still survive, which upstream drops — that half is
	 * the documented divergence, and is asserted separately below.
	 */
	it('lets a contacts.upsert win over an update buffered before it', () => {
		const ev = makeEventBuffer(logger)
		const released: BaileysEventMap['contacts.upsert'] = []
		ev.on('contacts.upsert', contacts => released.push(...contacts))

		ev.buffer()
		ev.emit('contacts.update', [{ id: 'c@s.whatsapp.net', name: 'older', notify: 'kept' }])
		ev.emit('contacts.upsert', [{ id: 'c@s.whatsapp.net', name: 'newer' }])
		ev.flush()

		expect(released.length).toEqual(1)
		// The upsert arrived last, so its value wins...
		expect(released[0]?.name).toEqual('newer')
		// ...and the field only the update carried is still there.
		expect(released[0]?.notify).toEqual('kept')
	})

	/**
	 * The same precedence once a history set owns the contact.
	 *
	 * A different code path: the update and the upsert both fold into the object
	 * the history set holds, rather than into a pending upsert, and that object is
	 * released inside `messaging-history.set` instead of `contacts.upsert`. This
	 * is the shape the fuzzer actually minimised to.
	 */
	it('applies the same precedence when the contact lives in a buffered history set', () => {
		const ev = makeEventBuffer(logger)
		const sets: BaileysEventMap['messaging-history.set'][] = []
		ev.on('messaging-history.set', set => sets.push(set))

		ev.buffer()
		ev.emit('contacts.update', [{ id: 'c@s.whatsapp.net', name: 'older', notify: 'kept' }])
		ev.emit('messaging-history.set', { chats: [], contacts: [{ id: 'c@s.whatsapp.net' }], messages: [] } as never)
		ev.emit('contacts.upsert', [{ id: 'c@s.whatsapp.net', name: 'newer' }])
		ev.flush()

		expect(sets[0]?.contacts?.length).toEqual(1)
		expect(sets[0]?.contacts?.[0]?.name).toEqual('newer')
		expect(sets[0]?.contacts?.[0]?.notify).toEqual('kept')
	})

	/**
	 * A flush walks `Object.keys()` of the consolidated map, so the order that
	 * `consolidateEvents` writes its keys is the order a `process()` handler
	 * iterates and the order the individual events reach `.on()` listeners. The
	 * expectation below is read from upstream at run time rather than written out
	 * by hand: a hardcoded list would go stale the moment upstream reorders, and
	 * would then assert compatibility with a version nobody runs.
	 */
	it('releases the consolidated kinds in upstream’s order', () => {
		// Distinct message ids per kind on purpose: a reaction or receipt whose key
		// matches a buffered upsert is folded into that message instead of landing
		// in its own bucket, and the kind would never appear in the map.
		const seed = (ev: ReturnType<typeof makeEventBuffer>) => {
			const key = (id: string) => ({ remoteJid: '1@s.whatsapp.net', id, fromMe: false })
			ev.buffer()
			ev.emit('messages.upsert', { messages: [{ key: key('A'), message: {} } as never], type: 'notify' })
			ev.emit('message-receipt.update', [{ key: key('E'), receipt: { userJid: '2@s.whatsapp.net', readTimestamp: 5 } }])
			ev.emit('contacts.upsert', [{ id: '2@s.whatsapp.net', name: 'x' }])
			ev.emit('contacts.update', [{ id: '3@s.whatsapp.net', name: 'y' }])
			ev.emit('groups.update', [{ id: '120@g.us', subject: 's' }])
			ev.emit('chats.upsert', [{ id: '9@s.whatsapp.net', conversationTimestamp: 1, unreadCount: 1 }])
			ev.emit('chats.update', [{ id: '8@s.whatsapp.net', unreadCount: 1 }])
			ev.emit('chats.delete', ['7@s.whatsapp.net'])
			ev.emit('messages.update', [{ key: key('B'), update: { status: 3 } }])
			ev.emit('messages.delete', { keys: [key('C')] })
			ev.emit('messages.reaction', [{ key: key('D'), reaction: { text: '\u{1f44d}', key: key('D') } }])
			ev.flush()
		}
		const orderOf = (make: typeof makeEventBuffer) => {
			const ev = make(logger)
			let keys: string[] = []
			ev.process(events => {
				keys = Object.keys(events)
			})
			seed(ev)
			return keys
		}

		const upstream = orderOf(makeUpstreamEventBuffer as unknown as typeof makeEventBuffer)
		// The seed has to actually exercise every kind, or the order it pins is
		// only the order of whatever happened to survive consolidation.
		expect(upstream.length).toEqual(11)
		expect(orderOf(makeEventBuffer)).toEqual(upstream)
	})

	it('releases buffered upserts on a type change exactly as upstream does', () => {
		const key = (id: string) => ({ remoteJid: '1@s.whatsapp.net', id, fromMe: false })
		const upsert = (id: string) => ({ key: key(id), message: { conversation: id } }) as never
		const releasesOf = (make: typeof makeEventBuffer) => {
			const ev = make(logger)
			const released: string[] = []
			ev.process(events => {
				const batch = events['messages.upsert']
				if (batch) released.push(`${batch.type}:${batch.messages.map(m => m.key.id).join(',')}`)
			})
			ev.buffer()
			ev.emit('messages.upsert', { messages: [upsert('A'), upsert('B')], type: 'notify' })
			ev.emit('messages.upsert', { messages: [upsert('C')], type: 'notify' })
			ev.emit('messages.upsert', { messages: [upsert('D')], type: 'append' })
			ev.emit('messages.upsert', { messages: [upsert('E')], type: 'append' })
			// Deleting every pending upsert leaves nothing for a type change to release.
			ev.emit('messages.delete', { keys: [key('D'), key('E')] })
			ev.emit('messages.upsert', { messages: [upsert('F')], type: 'notify' })
			ev.emit('messages.upsert', { messages: [upsert('F')], type: 'append' })
			ev.flush()
			ev.buffer()
			ev.emit('messages.upsert', { messages: [upsert('G')], type: 'append' })
			ev.flush()
			// Outside a buffer, upserts go straight through.
			ev.emit('messages.upsert', { messages: [upsert('H')], type: 'notify' })
			ev.emit('messages.upsert', { messages: [upsert('I')], type: 'append' })
			return released
		}

		const upstream = releasesOf(makeUpstreamEventBuffer as unknown as typeof makeEventBuffer)
		expect(upstream.length).toBeGreaterThan(3)
		expect(releasesOf(makeEventBuffer)).toEqual(upstream)
	})
})

describe('event buffer — assignment events under buffering (7.2 semantics)', () => {
	it('holds assignment events while buffering and releases them after the consolidated flush', () => {
		const ev = makeEventBuffer(logger)
		const order: string[] = []
		ev.on('groups.update', () => {
			order.push('groups.update')
		})
		ev.on('agent.update', () => {
			order.push('agent.update')
		})
		ev.on('chat-assignment.update', () => {
			order.push('chat-assignment.update')
		})

		ev.buffer()
		ev.emit('agent.update', { id: 'agent-1', name: 'Desk', deviceId: 0, deleted: false, isMe: false, removed: false })
		ev.emit('groups.update', [{ id: '120@g.us', subject: 'Synthetic' }])
		ev.emit('chat-assignment.update', { jid: '15550000001@s.whatsapp.net', agentId: 'agent-1' })
		expect(order).toEqual([])

		ev.flush()
		expect(order).toEqual(['groups.update', 'agent.update', 'chat-assignment.update'])

		// Unbuffered assignment events stay immediate.
		ev.emit('chat-assignment.update', { jid: '15550000001@s.whatsapp.net', agentId: '' })
		expect(order).toEqual(['groups.update', 'agent.update', 'chat-assignment.update', 'chat-assignment.update'])
	})
})

describe('event buffer — assignment re-entrancy during flush (7.2 semantics)', () => {
	it('does not lose assignment events re-entered while flushing', () => {
		const ev = makeEventBuffer(logger)
		const order: string[] = []
		let reentered = false
		ev.on('groups.update', () => {
			order.push('groups.update')
			if (!reentered) {
				reentered = true
				ev.buffer()
				ev.emit('agent.update', {
					id: 'agent-2',
					name: 'Second',
					deviceId: -1,
					deleted: false,
					isMe: false,
					removed: false
				})
			}
		})
		ev.on('agent.update', (agent: BaileysEventMap['agent.update']) => {
			order.push(`agent:${agent.id}`)
		})

		ev.buffer()
		ev.emit('agent.update', { id: 'agent-1', name: 'First', deviceId: 0, deleted: false, isMe: false, removed: false })
		ev.emit('groups.update', [{ id: '120@g.us', subject: 'Synthetic' }])
		ev.flush()
		// The re-entered agent-2 landed in the still-open buffer, not the
		// ready queue, so the held batch delivers first and agent-2 waits
		// for the next flush instead of mixing into this delivery.
		expect(order).toEqual(['groups.update', 'agent:agent-1'])
		ev.flush()
		expect(order).toEqual(['groups.update', 'agent:agent-1', 'agent:agent-2'])
	})
})

describe('event buffer — re-entrant events during flush (7.2 data swap)', () => {
	it('does not lose bufferable events re-entered during the consolidated emit', () => {
		const ev = makeEventBuffer(logger)
		const subjects: string[] = []
		let reentered = false
		ev.on('groups.update', (updates: BaileysEventMap['groups.update']) => {
			for (const update of updates) subjects.push(update.subject ?? 'unknown')
			if (!reentered) {
				reentered = true
				ev.buffer()
				ev.emit('groups.update', [{ id: '120@g.us', subject: 'Reentrant' }])
			}
		})

		ev.buffer()
		ev.emit('groups.update', [{ id: '120@g.us', subject: 'First' }])
		ev.flush()
		// The re-entered update landed in the fresh buffer swapped in before
		// the synchronous emits, so the next flush must still deliver it.
		expect(subjects).toEqual(['First'])
		ev.flush()
		expect(subjects).toEqual(['First', 'Reentrant'])
	})
})

describe('event buffer — assignment order during flush (7.2 divergence)', () => {
	it('does not let a synchronous assignment during flush overtake held assignments', () => {
		const ev = makeEventBuffer(logger)
		const order: string[] = []
		let reentered = false
		ev.on('groups.update', () => {
			order.push('groups.update')
			if (!reentered) {
				reentered = true
				// No buffer() call: without the flushing guard this would
				// deliver immediately, ahead of the held agent.update, and
				// the older held assignment would win last.
				ev.emit('chat-assignment.update', { jid: '15550000001@s.whatsapp.net', agentId: 'agent-2' })
			}
		})
		ev.on('agent.update', (agent: BaileysEventMap['agent.update']) => {
			order.push(`agent:${agent.id}`)
		})
		ev.on('chat-assignment.update', (update: BaileysEventMap['chat-assignment.update']) => {
			order.push(`assignment:${update.agentId}`)
		})

		ev.buffer()
		ev.emit('agent.update', { id: 'agent-1', name: 'First', deviceId: 0, deleted: false, isMe: false, removed: false })
		ev.emit('groups.update', [{ id: '120@g.us', subject: 'Synthetic' }])
		ev.flush()

		expect(order).toEqual(['groups.update', 'agent:agent-1', 'assignment:agent-2'])
	})
})

describe('event buffer — nested flush during delivery (7.2 divergence)', () => {
	it('queues a nested flush batch behind the batch currently emitting', () => {
		const ev = makeEventBuffer(logger)
		const order: string[] = []
		let reentered = false
		ev.on('groups.update', (updates: BaileysEventMap['groups.update']) => {
			for (const update of updates) order.push(`groups:${update.subject ?? update.id}`)
			if (!reentered) {
				reentered = true
				ev.buffer()
				ev.emit('groups.update', [{ id: '120@g.us', subject: 'Reentrant' }])
				ev.emit('agent.update', {
					id: 'agent-2',
					name: 'Second',
					deviceId: -1,
					deleted: false,
					isMe: false,
					removed: false
				})
				ev.flush()
			}
		})
		ev.on('agent.update', (agent: BaileysEventMap['agent.update']) => {
			order.push(`agent:${agent.id}`)
		})

		ev.buffer()
		ev.emit('agent.update', { id: 'agent-1', name: 'First', deviceId: 0, deleted: false, isMe: false, removed: false })
		ev.emit('groups.update', [{ id: '120@g.us', subject: 'First' }])
		ev.flush()

		expect(order).toEqual(['groups:First', 'agent:agent-1', 'groups:Reentrant', 'agent:agent-2'])
	})
})

describe('event buffer — delivery queue ordering and failure recovery (7.2 divergence)', () => {
	it('queues a nested flush batch behind the batch currently emitting', () => {
		const ev = makeEventBuffer(logger)
		const order: string[] = []
		let reentered = false
		ev.on('groups.update', (updates: BaileysEventMap['groups.update']) => {
			for (const update of updates) order.push(`groups:${update.subject ?? update.id}`)
			if (!reentered) {
				reentered = true
				ev.buffer()
				ev.emit('groups.update', [{ id: '120@g.us', subject: 'Reentrant' }])
				ev.emit('agent.update', {
					id: 'agent-2',
					name: 'Second',
					deviceId: -1,
					deleted: false,
					isMe: false,
					removed: false
				})
				ev.flush()
			}
		})
		ev.on('agent.update', (agent: BaileysEventMap['agent.update']) => {
			order.push(`agent:${agent.id}`)
		})

		ev.buffer()
		ev.emit('agent.update', { id: 'agent-1', name: 'First', deviceId: 0, deleted: false, isMe: false, removed: false })
		ev.emit('groups.update', [{ id: '120@g.us', subject: 'First' }])
		ev.flush()

		expect(order).toEqual(['groups:First', 'agent:agent-1', 'groups:Reentrant', 'agent:agent-2'])
	})

	it('queues bufferable events emitted mid-delivery behind the current batch', () => {
		const ev = makeEventBuffer(logger)
		const order: string[] = []
		let reentered = false
		ev.on('groups.update', (updates: BaileysEventMap['groups.update']) => {
			for (const update of updates) order.push(`groups:${update.subject ?? update.id}`)
			if (!reentered) {
				reentered = true
				ev.emit('groups.update', [{ id: '120@g.us', subject: 'Reentrant' }])
			}
		})
		ev.on('agent.update', (agent: BaileysEventMap['agent.update']) => {
			order.push(`agent:${agent.id}`)
		})

		ev.buffer()
		ev.emit('agent.update', { id: 'agent-1', name: 'First', deviceId: 0, deleted: false, isMe: false, removed: false })
		ev.emit('groups.update', [{ id: '120@g.us', subject: 'First' }])
		ev.flush()

		expect(order).toEqual(['groups:First', 'agent:agent-1', 'groups:Reentrant'])
	})

	it('keeps unstarted units queued after a listener throws, without redelivering the started unit', () => {
		const ev = makeEventBuffer(logger)
		const attempts: string[] = []
		const delivered: string[] = []
		let throwing = true
		ev.on('groups.update', (updates: BaileysEventMap['groups.update']) => {
			for (const update of updates) delivered.push(`groups:${update.subject ?? update.id}`)
		})
		ev.on('agent.update', (agent: BaileysEventMap['agent.update']) => {
			attempts.push(agent.id)
			if (throwing) throw new Error('listener failed')
			delivered.push(`agent:${agent.id}`)
		})

		ev.buffer()
		ev.emit('agent.update', { id: 'agent-1', name: 'First', deviceId: 0, deleted: false, isMe: false, removed: false })
		ev.emit('agent.update', {
			id: 'agent-2',
			name: 'Second',
			deviceId: -1,
			deleted: false,
			isMe: false,
			removed: false
		})
		ev.emit('groups.update', [{ id: '120@g.us', subject: 'First' }])
		let thrown: unknown
		try {
			ev.flush()
		} catch (err) {
			thrown = err
		}
		expect(thrown).toBeInstanceOf(Error)
		expect((thrown as Error).message).toBe('listener failed')
		expect(attempts).toEqual(['agent-1'])
		expect(delivered).toEqual(['groups:First'])

		// Emitting without a buffer while units are retained after the
		// throw must not overtake them: both events queue behind agent-2
		// and nothing new is delivered until the retry flush.
		ev.emit('groups.update', [{ id: '120@g.us', subject: 'After' }])
		ev.emit('agent.update', { id: 'agent-3', name: 'Third', deviceId: -1, deleted: false, isMe: false, removed: false })
		expect(attempts).toEqual(['agent-1'])
		expect(delivered).toEqual(['groups:First'])

		throwing = false
		ev.flush()
		expect(attempts).toEqual(['agent-1', 'agent-2', 'agent-3'])
		expect(delivered).toEqual(['groups:First', 'agent:agent-2', 'groups:After', 'agent:agent-3'])
	})

	it('keeps unstarted types of a consolidated batch queued after a listener throws', () => {
		const ev = makeEventBuffer(logger)
		const attempts: string[] = []
		const delivered: string[] = []
		let throwing = true
		ev.on('chats.upsert', () => {
			attempts.push('chats.upsert')
			if (throwing) throw new Error('listener failed')
			delivered.push('chats.upsert')
		})
		ev.on('messages.upsert', event => {
			delivered.push(`messages.upsert:${event.messages.length}:${event.type}`)
		})
		ev.on('agent.update', (agent: BaileysEventMap['agent.update']) => {
			delivered.push(`agent:${agent.id}`)
		})

		ev.buffer()
		ev.emit('chats.upsert', [{ id: '123@s.whatsapp.net' }])
		ev.emit('messages.upsert', {
			messages: [{ key: { remoteJid: '123@s.whatsapp.net', id: 'm1', fromMe: false } } as never],
			type: 'append'
		})
		ev.emit('agent.update', { id: 'agent-1', name: 'First', deviceId: 0, deleted: false, isMe: false, removed: false })

		let thrown: unknown
		try {
			ev.flush()
		} catch (err) {
			thrown = err
		}
		expect(thrown).toBeInstanceOf(Error)
		expect((thrown as Error).message).toBe('listener failed')
		expect(attempts).toEqual(['chats.upsert'])
		expect(delivered).toEqual([])

		// No new buffer cycle: the retry flush resumes only what was never started,
		// ahead of the held assignment, without replaying chats.upsert.
		throwing = false
		expect(ev.flush()).toBe(true)
		expect(attempts).toEqual(['chats.upsert'])
		expect(delivered).toEqual(['messages.upsert:1:append', 'agent:agent-1'])
		expect(ev.flush()).toBe(false)
	})

	it('queues a type-change upsert release behind units retained after a throw', () => {
		const ev = makeEventBuffer(logger)
		const delivered: string[] = []
		let throwing = true
		ev.on('groups.update', () => {
			if (throwing) throw new Error('listener failed')
			delivered.push('groups')
		})
		ev.on('messages.upsert', event => {
			delivered.push(`messages:${event.type}:${event.messages.map(message => message.key.id).join(',')}`)
		})
		ev.on('agent.update', (agent: BaileysEventMap['agent.update']) => {
			delivered.push(`agent:${agent.id}`)
		})
		const upsert = (id: string, type: 'append' | 'notify') => ({
			messages: [{ key: { remoteJid: '123@s.whatsapp.net', id, fromMe: false } } as never],
			type
		})

		ev.buffer()
		ev.emit('groups.update', [{ id: '120@g.us', subject: 'First' }])
		ev.emit('agent.update', { id: 'agent-1', name: 'First', deviceId: 0, deleted: false, isMe: false, removed: false })
		let thrown: unknown
		try {
			ev.flush()
		} catch (err) {
			thrown = err
		}
		expect(thrown).toBeInstanceOf(Error)
		expect(delivered).toEqual([])

		// The next window's append batch must not overtake the retained agent unit.
		throwing = false
		ev.buffer()
		ev.emit('messages.upsert', upsert('a1', 'append'))
		ev.emit('messages.upsert', upsert('n1', 'notify'))
		expect(delivered).toEqual([])

		expect(ev.flush()).toBe(true)
		expect(delivered).toEqual(['agent:agent-1', 'messages:append:a1', 'messages:notify:n1'])
		expect(ev.flush()).toBe(false)
	})

	it('queues a reentrant type-change release behind the active delivery', () => {
		const ev = makeEventBuffer(logger)
		const delivered: string[] = []
		let reentered = false
		ev.on('groups.update', (updates: BaileysEventMap['groups.update']) => {
			delivered.push(`groups:${updates[0]?.subject}`)
			if (!reentered) {
				reentered = true
				ev.buffer()
				ev.emit('messages.upsert', {
					messages: [{ key: { remoteJid: '123@s.whatsapp.net', id: 'a1', fromMe: false } } as never],
					type: 'append'
				})
				ev.emit('messages.upsert', {
					messages: [{ key: { remoteJid: '123@s.whatsapp.net', id: 'n1', fromMe: false } } as never],
					type: 'notify'
				})
			}
		})
		ev.on('messages.upsert', event => {
			delivered.push(`messages:${event.type}:${event.messages.map(message => message.key.id).join(',')}`)
		})
		ev.on('agent.update', (agent: BaileysEventMap['agent.update']) => {
			delivered.push(`agent:${agent.id}`)
		})

		ev.buffer()
		ev.emit('groups.update', [{ id: '120@g.us', subject: 'First' }])
		ev.emit('agent.update', { id: 'agent-1', name: 'First', deviceId: 0, deleted: false, isMe: false, removed: false })
		ev.flush()

		expect(delivered).toEqual(['groups:First', 'agent:agent-1', 'messages:append:a1'])

		ev.flush()
		expect(delivered).toEqual(['groups:First', 'agent:agent-1', 'messages:append:a1', 'messages:notify:n1'])
	})
})

describe('event buffer — nested flush without a new buffer (7.2 divergence)', () => {
	it('reports false and leaves the owner cursor untouched', () => {
		const ev = makeEventBuffer(logger)
		const order: string[] = []
		let nestedResult: boolean | undefined
		let reentered = false
		ev.on('groups.update', (updates: BaileysEventMap['groups.update']) => {
			for (const update of updates) order.push(`groups:${update.subject ?? update.id}`)
			if (!reentered) {
				reentered = true
				nestedResult = ev.flush()
			}
		})
		ev.on('agent.update', (agent: BaileysEventMap['agent.update']) => {
			order.push(`agent:${agent.id}`)
		})

		ev.buffer()
		ev.emit('agent.update', { id: 'agent-1', name: 'First', deviceId: 0, deleted: false, isMe: false, removed: false })
		ev.emit('groups.update', [{ id: '120@g.us', subject: 'First' }])
		ev.flush()

		expect(nestedResult).toBe(false)
		expect(order).toEqual(['groups:First', 'agent:agent-1'])
	})
})
