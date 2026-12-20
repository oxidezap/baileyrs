import { Boom } from '../Utils/boom.ts'
import { normalizeMessageContent } from '../Media/content.ts'
import type { AnyMessageContent, WAMessageContent } from '../Types/index.ts'
import { isJidBot, isJidGroup, isLidUser, isPnUser } from '../WABinary/jid-utils.ts'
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
