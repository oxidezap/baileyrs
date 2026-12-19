import { randomBytes } from '../Runtime/bytes.ts'
import { BufferRuntime } from '../Runtime/buffer.ts'
import { aesGcm256DecryptPortable, aesGcm256EncryptPortable } from '../Runtime/aes-gcm.ts'
import { normalizeMessageContent } from '../Media/content.ts'
import { WAProto, type CacheStore, type WAMessageContent } from '../Types/index.ts'
import { jidNormalizedUser } from '../WABinary/jid-utils.ts'
import type { BinaryNode } from '../Types/BinaryNode.ts'

/** Reveal key length in bytes */
const REVEAL_KEY_BYTES = 32
const REVEAL_IV_BYTES = 12

export const pendingScheduledMessageCacheKey = (revealKeyId: string): string => `pending:${revealKeyId}`
/** Maps the ID of a scheduled message you sent to its reveal key ID */
export const sentScheduledMessageCacheKey = (chatJid: string, messageId: string): string =>
	`sent:${jidNormalizedUser(chatJid)}:${messageId}`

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

export interface EncryptedScheduledMessage {
	revealKey: Uint8Array
	revealKeyId: string
	encIv: Uint8Array
	encPayload: Uint8Array
	messageSecret: Uint8Array
	wrapped: WAMessageContent
}

/**
 * Wraps a message for scheduling: a random 32-byte reveal key and a UUID
 * reveal key ID, the message encrypted with AES-256-GCM under the reveal
 * key, and an outer `conditionalRevealMessage` carrying the same
 * `messageSecret` as the inner message.
 */
export const encryptScheduledMessage = (message: WAMessageContent): EncryptedScheduledMessage => {
	const revealKey = randomBytes(REVEAL_KEY_BYTES)
	const revealKeyId = globalThis.crypto.randomUUID()
	const existingSecret = message.messageContextInfo?.messageSecret
	const messageSecret = existingSecret && existingSecret.length ? new Uint8Array(existingSecret) : randomBytes(32)
	const inner: WAMessageContent = {
		...message,
		messageContextInfo: { ...message.messageContextInfo, messageSecret }
	}
	const encIv = randomBytes(REVEAL_IV_BYTES)
	const encPayload = aesGcm256EncryptPortable(
		revealKey,
		encIv,
		new Uint8Array(0),
		WAProto.Message.encode(inner).finish()
	)
	const wrapped: WAMessageContent = {
		conditionalRevealMessage: {
			conditionalRevealMessageType:
				WAProto.Message.ConditionalRevealMessage.ConditionalRevealMessageType.SCHEDULED_MESSAGE,
			encIv,
			encPayload,
			revealKeyId
		},
		messageContextInfo: { messageSecret }
	}
	return { revealKey, revealKeyId, encIv, encPayload, messageSecret, wrapped }
}

/** Decrypts a scheduled message with its reveal key, keeping the outer message secret when the inner has none. */
export const decryptConditionalRevealMessage = (
	message: WAProto.Message.IConditionalRevealMessage,
	revealKey: Uint8Array,
	outerMessageSecret?: Uint8Array
): WAMessageContent => {
	const { encIv, encPayload } = message
	if (!encIv || !encPayload) {
		throw new Error('conditional reveal message is missing encIv or encPayload')
	}
	if (revealKey.length !== REVEAL_KEY_BYTES) {
		throw new Error(`invalid reveal key length ${revealKey.length}`)
	}
	if (encIv.length !== REVEAL_IV_BYTES) {
		throw new Error(`invalid conditional reveal IV length ${encIv.length}`)
	}
	const plaintext = aesGcm256DecryptPortable(
		revealKey,
		new Uint8Array(encIv),
		new Uint8Array(0),
		new Uint8Array(encPayload)
	)
	let inner = WAProto.Message.decode(plaintext) as WAMessageContent
	const child = inner.associatedChildMessage?.message
	if (child) {
		inner = { ...child, messageContextInfo: inner.messageContextInfo }
	}
	if (outerMessageSecret?.length && !inner.messageContextInfo?.messageSecret?.length) {
		inner = { ...inner, messageContextInfo: { ...inner.messageContextInfo, messageSecret: outerMessageSecret } }
	}
	return inner
}

/**
 * `<meta type="scheduled_message">` for a send: `st` and the key for
 * scheduling, only the key ID for unscheduling.
 */
export const buildScheduledMessageMetaNode = (
	revealKeyId: string,
	schedule?: { scheduledTimestamp: number; revealKey: Uint8Array }
): BinaryNode => ({
	tag: 'meta',
	attrs: schedule
		? { type: 'scheduled_message', st: String(schedule.scheduledTimestamp) }
		: { type: 'scheduled_message' },
	content: [{ tag: 'key', attrs: { rkid: revealKeyId }, ...(schedule ? { content: schedule.revealKey } : {}) }]
})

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

export interface PendingScheduledMessage {
	key: { remoteJid: string; fromMe: true; id: string; participant?: string }
	encIv: string
	encPayload: string
	outerMessageSecret: string
	revealKey: string
	scheduledTimestamp: number
}

/** Keeps a scheduled message you sent, so it can be unscheduled before it posts. */
export const rememberScheduledMessage = async (
	cache: CacheStore,
	messageKey: { remoteJid: string; id: string; participant?: string },
	scheduled: EncryptedScheduledMessage,
	scheduledTimestamp: number,
	logger?: { warn: (obj: unknown, msg: string) => void }
): Promise<void> => {
	const pending: PendingScheduledMessage = {
		key: { remoteJid: messageKey.remoteJid, fromMe: true, id: messageKey.id, participant: messageKey.participant },
		encIv: BufferRuntime.from(scheduled.encIv).toString('base64'),
		encPayload: BufferRuntime.from(scheduled.encPayload).toString('base64'),
		outerMessageSecret: BufferRuntime.from(scheduled.messageSecret).toString('base64'),
		revealKey: BufferRuntime.from(scheduled.revealKey).toString('base64'),
		scheduledTimestamp
	}
	try {
		await cache.set(pendingScheduledMessageCacheKey(scheduled.revealKeyId), pending)
		await cache.set(sentScheduledMessageCacheKey(messageKey.remoteJid, messageKey.id), scheduled.revealKeyId)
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
