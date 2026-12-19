import { Boom } from '../Utils/boom.ts'
import { normalizeMessageContent } from '../Media/content.ts'
import type { AnyMessageContent, CacheStore, WAMessageContent } from '../Types/index.ts'
import { isJidBot, isJidGroup, isLidUser, isPnUser, jidNormalizedUser } from '../WABinary/jid-utils.ts'
import { unixTimestampSeconds } from '../Runtime/bytes.ts'

/**
 * Why a message can't be scheduled, or undefined when it can. Only text,
 * or one image or video that is not view once, can be scheduled.
 */
export const getUnschedulableReason = (message: WAMessageContent | undefined | null): string | undefined => {
	if (!message) return 'the message is empty'
	if (message.viewOnceMessage || message.viewOnceMessageV2 || message.viewOnceMessageV2Extension) {
		return 'view once media cannot be scheduled'
	}
	const content = normalizeMessageContent(message)
	if (!content) return 'the message is empty'
	if (content.imageMessage?.viewOnce || content.videoMessage?.viewOnce) {
		return 'view once media cannot be scheduled'
	}
	const fields = content as unknown as Record<string, unknown>
	const kinds = Object.keys(fields).filter(field => field !== 'messageContextInfo' && fields[field] != null)
	const [kind] = kinds
	if (kinds.length !== 1 || !kind) return 'only text, one image or one video can be scheduled'
	if (kind === 'conversation') {
		return content.conversation?.trim() ? undefined : 'scheduled text cannot be empty'
	}
	if (kind === 'extendedTextMessage') {
		return content.extendedTextMessage?.text?.trim() ? undefined : 'scheduled text cannot be empty'
	}
	if (kind === 'imageMessage' || kind === 'videoMessage') return undefined
	return 'only text, one image or one video can be scheduled'
}

/** A `scheduledTimestamp` option in unix seconds, or 0 when it is not a valid time. */
export const toScheduledSeconds = (value: Date | number): number => {
	const seconds = value instanceof Date ? Math.floor(value.getTime() / 1000) : Math.floor(Number(value))
	return Number.isSafeInteger(seconds) && seconds > 0 ? seconds : 0
}

/**
 * The validation upstream runs before a scheduled send. The send itself
 * belongs to the bridge scheduled operation, which the wasm surface does
 * not expose yet, so callers throw the dependency error after this passes.
 */
export const assertSchedulableTimestamp = (
	jid: string,
	value: Date | number,
	options: { broadcast?: boolean }
): number => {
	const scheduledTimestamp = toScheduledSeconds(value)
	if (!scheduledTimestamp) {
		throw new Boom('scheduledTimestamp must be a Date or a time in unix seconds', { statusCode: 400 })
	}
	if (scheduledTimestamp <= unixTimestampSeconds()) {
		throw new Boom('A message can only be scheduled for a time in the future', { statusCode: 400 })
	}
	if (!(isPnUser(jid) || isLidUser(jid) || isJidGroup(jid)) || isJidBot(jid)) {
		throw new Boom('Messages can only be scheduled in individual chats and groups', { statusCode: 400 })
	}
	if (options.broadcast) {
		throw new Boom('Edits, deletes, associations and statuses cannot be scheduled', { statusCode: 400 })
	}
	return scheduledTimestamp
}

const SCHEDULABLE_CONTENT_KEYS = [
	'text',
	'image',
	'video',
	'audio',
	'document',
	'sticker',
	'stickerPack',
	'contacts',
	'location',
	'react',
	'delete',
	'forward',
	'disappearingMessagesInChat',
	'groupInvite',
	'pin',
	'buttonReply',
	'product',
	'listReply',
	'event',
	'poll',
	'album',
	'buttonsMessage',
	'replyButtons',
	'template',
	'list',
	'nativeFlowResponse',
	'interactive'
] as const

/**
 * The schedulable-content check that can run on the caller's content
 * before any media is read or uploaded. Mirrors the generated-message
 * classification in `getUnschedulableReason` for the shapes a caller can
 * pass in. Returns the upstream reason string, or undefined to proceed.
 */
export const getUnschedulableContentReason = (content: AnyMessageContent): string | undefined => {
	const record = content as unknown as Record<string, unknown>
	const present = SCHEDULABLE_CONTENT_KEYS.filter(key => record[key] != null)
	if (present.length === 0) return 'the message is empty'
	if (present.length > 1) return 'only text, one image or one video can be scheduled'
	const [kind] = present
	if (kind === 'text') {
		return typeof record.text === 'string' && record.text.trim() ? undefined : 'scheduled text cannot be empty'
	}
	if (kind === 'image') {
		return record.viewOnce ? 'view once media cannot be scheduled' : undefined
	}
	if (kind === 'video') {
		if (record.viewOnce) return 'view once media cannot be scheduled'
		return record.ptv ? 'only text, one image or one video can be scheduled' : undefined
	}
	return 'only text, one image or one video can be scheduled'
}

/** Recovery data the bridge returns when it seals a schedule. Envelope is the sealed proto the core will publish. */
export interface ScheduledPreparationResult {
	messageId: string
	revealKeyId: string
	revealKey: Uint8Array
	scheduledAt: number
	envelope: Uint8Array
}

export type ScheduledAcknowledgement = 'accepted' | 'rejected' | 'indeterminate'

export interface ScheduledPublicationResult {
	messageId: string
	acknowledgement: ScheduledAcknowledgement
}

export interface ScheduledUnscheduleResult {
	messageId: string
	acknowledgement: ScheduledAcknowledgement
}

const malformedScheduledResult = (what: string): Boom =>
	new Boom(`bridge returned a malformed ${what} result`, { statusCode: 502 })

const asRecord = (value: unknown, what: string): Record<string, unknown> => {
	if (typeof value !== 'object' || value === null) throw malformedScheduledResult(what)
	return value as Record<string, unknown>
}

const asStringField = (record: Record<string, unknown>, field: string, what: string): string => {
	const value = record[field]
	if (typeof value !== 'string' || !value) throw malformedScheduledResult(what)
	return value
}

const asBytesField = (record: Record<string, unknown>, field: string, what: string): Uint8Array => {
	const value = record[field]
	if (!(value instanceof Uint8Array)) throw malformedScheduledResult(what)
	return value
}

const asAcknowledgementField = (record: Record<string, unknown>, what: string): ScheduledAcknowledgement => {
	const value = record.acknowledgement
	if (value !== 'accepted' && value !== 'rejected' && value !== 'indeterminate') {
		throw malformedScheduledResult(what)
	}
	return value
}

/** Validate the bridge preparation result at the boundary before trusting its fields. */
export const parseScheduledPreparationResult = (value: unknown): ScheduledPreparationResult => {
	const record = asRecord(value, 'scheduled preparation')
	const scheduledAt = record.scheduledAt
	if (typeof scheduledAt !== 'number' || !Number.isSafeInteger(scheduledAt) || scheduledAt <= 0) {
		throw malformedScheduledResult('scheduled preparation')
	}
	return {
		messageId: asStringField(record, 'messageId', 'scheduled preparation'),
		revealKeyId: asStringField(record, 'revealKeyId', 'scheduled preparation'),
		revealKey: asBytesField(record, 'revealKey', 'scheduled preparation'),
		scheduledAt,
		envelope: asBytesField(record, 'envelope', 'scheduled preparation')
	}
}

/** Validate the bridge publication result at the boundary before trusting its fields. */
export const parseScheduledPublicationResult = (value: unknown): ScheduledPublicationResult => {
	const record = asRecord(value, 'scheduled publication')
	return {
		messageId: asStringField(record, 'messageId', 'scheduled publication'),
		acknowledgement: asAcknowledgementField(record, 'scheduled publication')
	}
}

/** Validate the bridge unschedule result at the boundary before trusting its fields. */
export const parseScheduledUnscheduleResult = (value: unknown): ScheduledUnscheduleResult => {
	const record = asRecord(value, 'scheduled unschedule')
	return {
		messageId: asStringField(record, 'messageId', 'scheduled unschedule'),
		acknowledgement: asAcknowledgementField(record, 'scheduled unschedule')
	}
}

export const pendingScheduledMessageCacheKey = (revealKeyId: string): string => `pending:${revealKeyId}`

/** Maps the ID of a scheduled message you sent to its reveal key ID */
export const sentScheduledMessageCacheKey = (chatJid: string, messageId: string): string =>
	`sent:${jidNormalizedUser(chatJid)}:${messageId}`

export interface PendingScheduledMessage {
	key: { remoteJid: string; id: string; participant?: string }
	revealKeyId: string
	revealKey: Uint8Array
	scheduledAt: number
}

const memoryCaches = new WeakMap<object, CacheStore>()

/** The per-socket scheduled message cache: the configured store, or a memory one owned by this socket context. */
export const resolveScheduledMessageCache = (
	config: { scheduledMessageCache?: CacheStore },
	owner: object
): CacheStore => {
	if (config.scheduledMessageCache) return config.scheduledMessageCache
	let cache = memoryCaches.get(owner)
	if (!cache) {
		const store = new Map<string, unknown>()
		cache = {
			get: <T>(key: string) => store.get(key) as T | undefined,
			set: (key: string, value: unknown) => {
				store.set(key, value)
			},
			del: (key: string) => {
				store.delete(key)
			},
			flushAll: () => store.clear()
		}
		memoryCaches.set(owner, cache)
	}
	return cache
}

/** Keeps a scheduled message you sent, so it can be unscheduled before it posts. */
export const rememberScheduledMessage = async (
	cache: CacheStore,
	messageKey: { remoteJid: string; id: string; participant?: string },
	result: ScheduledPreparationResult,
	logger?: { warn: (obj: unknown, msg: string) => void }
): Promise<void> => {
	const pending: PendingScheduledMessage = {
		key: { remoteJid: messageKey.remoteJid, id: messageKey.id, participant: messageKey.participant },
		revealKeyId: result.revealKeyId,
		revealKey: result.revealKey,
		scheduledAt: result.scheduledAt
	}
	try {
		await cache.set(pendingScheduledMessageCacheKey(result.revealKeyId), pending)
		await cache.set(sentScheduledMessageCacheKey(messageKey.remoteJid, messageKey.id), result.revealKeyId)
	} catch (error) {
		logger?.warn({ error, key: messageKey }, 'scheduled message could not be stored')
	}
}

/** Drops both cache records for a posted, revealed, or unscheduled message. */
export const forgetScheduledMessage = async (
	cache: CacheStore,
	revealKeyId: string,
	messageKey?: { remoteJid: string; id: string }
): Promise<void> => {
	await cache.del(pendingScheduledMessageCacheKey(revealKeyId))
	if (messageKey) await cache.del(sentScheduledMessageCacheKey(messageKey.remoteJid, messageKey.id))
}
