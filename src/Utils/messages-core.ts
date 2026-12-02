import type { Buffer } from 'node:buffer'
import { BufferRuntime } from '../Runtime/buffer.ts'
import LongRuntime from 'long'
import type { Readable } from 'node:stream'
import type { ReadableStream as WebReadableStream } from 'stream/web'
import type { UploadMediaResult, WasmWhatsAppClient } from '@oxidezap/whatsapp-rust-bridge'
import { toBridgeMediaType } from '../Compatibility/media-type.ts'
import {
	CALL_AUDIO_PREFIX,
	CALL_VIDEO_PREFIX,
	MEDIA_KEYS,
	type MediaType,
	URL_REGEX,
	WA_DEFAULT_EPHEMERAL
} from '../Defaults/index.ts'
import type {
	AnyMediaMessageContent,
	AnyMessageContent,
	MessageContentGenerationOptions,
	MessageGenerationOptions,
	MessageGenerationOptionsFromContent,
	MessageUserReceipt,
	MessageWithContextInfo,
	StickerAudioContent,
	WAMediaUpload,
	WAMessage,
	WAMessageContent,
	WAMessageKey,
	WATextMessage
} from '../Types/index.ts'
import { WAMessageStatus, WAProto } from '../Types/index.ts'
import { proto } from '../WAProto/runtime.ts'
import { isJidGroup, isJidNewsletter, isJidStatusBroadcast, jidNormalizedUser } from '../WABinary/index.ts'
import { assertArgumentDomain } from './argument-domain.ts'
import { Boom } from './boom.ts'
import {
	getKeyAuthorPortable,
	randomBytes,
	sha256Sync,
	toNumber,
	unixTimestampSeconds,
	utf8Encode,
	hexEncode
} from '../Runtime/bytes.ts'
import { readableFromWeb } from '../Runtime/stream.ts'
import type { ILogger } from './logger.ts'
import {
	generateThumbnail,
	getAudioDuration,
	getAudioWaveform,
	getStream,
	type MediaDownloadOptions,
	toBuffer
} from './messages-media-core.ts'

type ExtractByKey<T, K extends PropertyKey> = T extends Record<K, unknown> ? T : never
type RequireKey<T, K extends keyof T> = T & {
	[P in K]-?: Exclude<T[P], null | undefined>
}

type WithKey<T, K extends PropertyKey> = T extends unknown ? (K extends keyof T ? RequireKey<T, K> : never) : never

type MediaUploadData = {
	media: WAMediaUpload
	caption?: string
	ptt?: boolean
	ptv?: boolean
	seconds?: number
	gifPlayback?: boolean
	fileName?: string
	/**
	 * Pre-encoded JPEG thumbnail bytes. Accept `string` (legacy upstream Baileys
	 * shape — base64) so callers migrating from `@whiskeysockets/baileys` keep
	 * compiling; we coerce to `Uint8Array` before handing the value to the
	 * proto encoder, which (unlike protobufjs) does not auto-decode base64.
	 */
	jpegThumbnail?: string | Uint8Array | Buffer
	mimetype?: string
	width?: number
	height?: number
	waveform?: Uint8Array
	backgroundArgb?: number
}

const MIMETYPE_MAP: { [T in MediaType]?: string } = {
	image: 'image/jpeg',
	video: 'video/mp4',
	document: 'application/pdf',
	audio: 'audio/ogg; codecs=opus',
	sticker: 'image/webp',
	'product-catalog-image': 'image/jpeg'
}

const MessageTypeProto = {
	image: WAProto.Message.ImageMessage,
	video: WAProto.Message.VideoMessage,
	audio: WAProto.Message.AudioMessage,
	sticker: WAProto.Message.StickerMessage,
	document: WAProto.Message.DocumentMessage
} as const

/**
 * Uses a regex to test whether the string contains a URL, and returns the URL if it does.
 * @param text eg. hello https://google.com
 * @returns the URL, eg. https://google.com
 */
export const extractUrlFromText = (text: string) => text.match(URL_REGEX)?.[0]

export const generateLinkPreviewIfRequired = async (
	text: string,
	getUrlInfo: MessageGenerationOptions['getUrlInfo'],
	logger: MessageGenerationOptions['logger']
) => {
	if (!getUrlInfo) return
	const url = extractUrlFromText(text)
	if (url) {
		try {
			const urlInfo = await getUrlInfo(url)
			return urlInfo
		} catch (error: unknown) {
			// ignore if fails
			logger?.warn({ trace: (error as Error).stack }, 'url generation failed')
		}
	}
}

const assertColor = (color: number | string): number => {
	if (typeof color === 'number') {
		return color > 0 ? color : 0xffffffff + Number(color) + 1
	}

	let hex = color.trim().replace('#', '')
	if (hex.length <= 6) {
		hex = 'FF' + hex.padStart(6, '0')
	}

	return parseInt(hex, 16)
}

const isStickerAudioOptions = (audio: StickerAudioContent): audio is Exclude<StickerAudioContent, WAMediaUpload> =>
	typeof audio === 'object' && audio !== null && !BufferRuntime.isBuffer(audio) && 'media' in audio

const normalizeStickerAudioUpload = (
	audio: StickerAudioContent
): Extract<AnyMediaMessageContent, { audio: WAMediaUpload }> => {
	if (isStickerAudioOptions(audio)) {
		const { media, ...rest } = audio
		return { audio: media, ...rest }
	}
	return { audio }
}

export const prepareWAMessageMedia = async (
	message: AnyMediaMessageContent,
	options: MessageContentGenerationOptions
): Promise<proto.Message> => {
	if (
		'sticker' in message &&
		message.sticker !== undefined &&
		message.sticker !== null &&
		'audio' in message &&
		message.audio !== undefined &&
		message.audio !== null
	) {
		const { audio, ...stickerInput } = message
		const audioOptions = options.mediaTypeOverride ? { ...options, mediaTypeOverride: undefined } : options
		const [stickerObj, audioObj] = await Promise.all([
			prepareSingleWAMessageMedia(stickerInput as AnyMediaMessageContent, options),
			prepareSingleWAMessageMedia(normalizeStickerAudioUpload(audio), audioOptions)
		])
		if (stickerObj.stickerMessage && audioObj.audioMessage) {
			stickerObj.stickerMessage.audioMessage = audioObj.audioMessage
		}
		return WAProto.Message.fromObject({
			audioStickerMessage: {
				message: {
					stickerMessage: stickerObj.stickerMessage
				}
			}
		})
	}

	return prepareSingleWAMessageMedia(message, options)
}

const prepareSingleWAMessageMedia = async (
	message: AnyMediaMessageContent,
	options: MessageContentGenerationOptions
): Promise<proto.Message> => {
	const logger = options.logger

	let mediaType: (typeof MEDIA_KEYS)[number] | undefined
	for (const key of MEDIA_KEYS) {
		if (key in message) {
			mediaType = key
		}
	}

	if (!mediaType) {
		throw new Boom('Invalid media type', { statusCode: 400 })
	}

	const messageRecord = message as Record<string, unknown>
	const uploadData: MediaUploadData = {
		...message,
		media: messageRecord[mediaType] as WAMediaUpload
	}
	delete (uploadData as Record<string, unknown>)[mediaType]
	if (mediaType === 'sticker') {
		delete (uploadData as Record<string, unknown>).audio
	}
	// check if cacheable + generate cache key
	const cacheableKey =
		typeof uploadData.media === 'object' &&
		'url' in uploadData.media &&
		!!uploadData.media.url &&
		!!options.mediaCache &&
		mediaType + ':' + uploadData.media.url.toString()

	if (mediaType === 'document' && !uploadData.fileName) {
		uploadData.fileName = 'file'
	}

	if (!uploadData.mimetype) {
		uploadData.mimetype = MIMETYPE_MAP[mediaType]
	}

	if (cacheableKey) {
		const mediaBuff = await options.mediaCache!.get<Buffer>(cacheableKey)
		if (mediaBuff) {
			logger?.debug({ cacheableKey }, 'got media cache hit')

			const obj = proto.Message.decode(mediaBuff)
			const key = `${mediaType}Message`

			// `obj[key]` is a discriminated-union slot; cache hits always store
			// a media submessage (not e.g. `conversation: string`), so cast to
			// `object` for `Object.assign`'s benefit.
			Object.assign(obj[key as keyof proto.Message] as object, { ...uploadData, media: undefined })

			return obj
		}
	}

	// Read media into buffer — needed for both upload and metadata extraction
	const { stream } = await getStream(uploadData.media, options.options)
	const buffer = await toBuffer(stream)

	const effectiveMediaType = options.mediaTypeOverride || mediaType
	const bridgeMediaType = toBridgeMediaType(effectiveMediaType)

	// Run upload + metadata extraction in parallel
	let uploadResult: UploadMediaResult

	if (options.processMedia) {
		// User-provided processing pipeline (streaming encrypt, custom thumbnails, etc.)
		const { upload, metadata } = await options.processMedia(buffer, bridgeMediaType, options.waClient)
		uploadResult = upload
		if (metadata) {
			if (metadata.jpegThumbnail !== undefined) uploadData.jpegThumbnail = metadata.jpegThumbnail
			if (metadata.width !== undefined) uploadData.width = metadata.width
			if (metadata.height !== undefined) uploadData.height = metadata.height
			if (metadata.seconds !== undefined) uploadData.seconds = metadata.seconds
			if (metadata.waveform !== undefined) uploadData.waveform = metadata.waveform
		}
	} else if (options.upload) {
		// Legacy upstream-Baileys compat: { upload: sock.waUploadToServer }.
		// Same plaintext-in / UploadMediaResult-out contract as waClient.uploadMedia.
		const [result] = await Promise.all([
			options.upload(buffer, { mediaType: effectiveMediaType }),
			extractBuiltInMetadata(buffer, mediaType, uploadData, options)
		])
		uploadResult = result
	} else {
		// Default: in-memory encrypt + upload via Rust, built-in metadata extraction
		const [result] = await Promise.all([
			options.waClient.uploadMedia(buffer, bridgeMediaType),
			extractBuiltInMetadata(buffer, mediaType, uploadData, options)
		])
		uploadResult = result
	}

	// Coerce any string-form `jpegThumbnail` (the legacy upstream Baileys output)
	// into bytes — the bridge's ts-proto encoder reads `.byteLength` directly
	// and throws `invalid uint32: undefined` on strings. Done here (not at
	// extraction time) so values arriving via `processMedia`, link-preview
	// builders, or direct user input go through the same coercion.
	if (typeof uploadData.jpegThumbnail === 'string') {
		uploadData.jpegThumbnail = BufferRuntime.from(uploadData.jpegThumbnail, 'base64')
	}

	const obj = WAProto.Message.fromObject({
		[`${mediaType}Message`]: MessageTypeProto[mediaType as keyof typeof MessageTypeProto].fromObject({
			url: uploadResult.url,
			directPath: uploadResult.directPath,
			mediaKey: uploadResult.mediaKey,
			fileEncSha256: uploadResult.fileEncSha256,
			fileSha256: uploadResult.fileSha256,
			fileLength: uploadResult.fileLength,
			mediaKeyTimestamp: unixTimestampSeconds(),
			...uploadData,
			media: undefined
		} as Record<string, unknown>)
	})

	if (uploadData.ptv) {
		obj.ptvMessage = obj.videoMessage
		delete obj.videoMessage
	}

	if (obj.stickerMessage) {
		obj.stickerMessage.stickerSentTs = Date.now()
	}

	if (cacheableKey) {
		logger?.debug({ cacheableKey }, 'set cache')
		await options.mediaCache!.set(cacheableKey, WAProto.Message.encode(obj).finish())
	}

	return obj
}

/** Extract metadata (thumbnail, duration, waveform) from buffer using built-in JS libraries */
async function extractBuiltInMetadata(
	buffer: Buffer,
	mediaType: string,
	uploadData: MediaUploadData,
	options: { logger?: ILogger; backgroundColor?: string }
) {
	try {
		const requiresThumbnailComputation =
			(mediaType === 'image' || mediaType === 'video') && typeof uploadData.jpegThumbnail === 'undefined'
		const requiresDurationComputation = mediaType === 'audio' && typeof uploadData.seconds === 'undefined'
		const requiresWaveformProcessing = mediaType === 'audio' && uploadData.ptt === true
		const requiresAudioBackground = options.backgroundColor && mediaType === 'audio' && uploadData.ptt === true

		if (requiresThumbnailComputation) {
			const { thumbnail, originalImageDimensions } = await generateThumbnail(buffer, mediaType, options)
			uploadData.jpegThumbnail = thumbnail
			if (!uploadData.width && originalImageDimensions) {
				uploadData.width = originalImageDimensions.width
				uploadData.height = originalImageDimensions.height
			}
		}

		if (requiresDurationComputation) {
			uploadData.seconds = await getAudioDuration(buffer)
		}

		if (requiresWaveformProcessing) {
			uploadData.waveform = await getAudioWaveform(buffer, options.logger)
		}

		if (requiresAudioBackground) {
			uploadData.backgroundArgb = await assertColor(options.backgroundColor!)
		}
	} catch (error) {
		options.logger?.warn({ trace: (error as Error).stack }, 'failed to obtain extra info')
	}
}

export const prepareDisappearingMessageSettingContent = (ephemeralExpiration?: number) => {
	ephemeralExpiration = ephemeralExpiration || 0
	const content: WAMessageContent = {
		ephemeralMessage: {
			message: {
				protocolMessage: {
					type: WAProto.Message.ProtocolMessage.Type.EPHEMERAL_SETTING,
					ephemeralExpiration
				}
			}
		}
	}
	return WAProto.Message.fromObject(content)
}

/**
 * Generate forwarded message content like WA does
 * @param message the message to forward
 * @param options.forceForward will show the message as forwarded even if it is from you
 */
export const generateForwardMessageContent = (message: WAMessage, forceForward?: boolean) => {
	let content = message.message
	if (!content) {
		throw new Boom('no content in message', { statusCode: 400 })
	}

	content = normalizeMessageContent(content)
	// Shallow clone of the outer map — one entry on it is rewritten below.
	content = { ...content! }

	let key = Object.keys(content)[0] as keyof proto.IMessage

	let score = (content?.[key] as { contextInfo: proto.IContextInfo })?.contextInfo?.forwardingScore || 0
	score += message.key.fromMe && !forceForward ? 0 : 1

	const contextInfo: proto.IContextInfo = score > 0 ? { forwardingScore: score, isForwarded: true } : {}

	// The nested message object is the *caller's*, reached through the shallow
	// clone above, so writing `contextInfo` onto it wrote into their argument.
	// And it replaces rather than merges: a caller who forwarded a quoted message
	// found `stanzaId` and `participant` gone from their own object afterwards.
	// Upstream leaves the argument untouched.
	//
	// Rebuilt rather than deep-copied, and only the one object being written.
	// Upstream's copy is `proto.Message.decode(proto.Message.encode(content))` —
	// a full serialise/parse round trip on a hot send path — which is not worth
	// paying to fix an aliasing bug.
	if (key === 'conversation') {
		// This object is created here, so nothing of the caller's is aliased and
		// the `contextInfo` goes straight in. Same allocation count as before.
		content.extendedTextMessage = { text: content[key], contextInfo }
		delete content.conversation
		key = 'extendedTextMessage'
		return content
	}

	const nested = content[key] as { contextInfo: proto.IContextInfo } | undefined
	// A plain object is the only thing worth copying, and the only thing that can
	// be the caller's to damage. Anything else — an absent slot on an empty
	// message, a primitive, an array — keeps the original assignment, which
	// throws for exactly the inputs it threw for before and that upstream throws
	// for too. Spreading those instead invented a property named `"undefined"`
	// where upstream raised a TypeError.
	if (typeof nested === 'object' && nested !== null && !Array.isArray(nested)) {
		// One shallow spread, of exactly the object being modified. This is the
		// whole cost of the fix, and it is unavoidable: not writing into the
		// caller's object means writing into a different one.
		content[key] = { ...nested, contextInfo } as never
	} else {
		nested!.contextInfo = contextInfo
	}

	if (content.stickerMessage?.audioMessage || message.message?.audioStickerMessage) {
		return { audioStickerMessage: { message: content } }
	}

	return content
}

export const hasNonNullishProperty = <K extends PropertyKey>(
	message: AnyMessageContent,
	key: K
): message is ExtractByKey<AnyMessageContent, K> => {
	return (
		typeof message === 'object' &&
		message !== null &&
		key in message &&
		(message as Record<PropertyKey, unknown>)[key] !== null &&
		(message as Record<PropertyKey, unknown>)[key] !== undefined
	)
}

function hasOptionalProperty<T, K extends PropertyKey>(obj: T, key: K): obj is WithKey<T, K> {
	return typeof obj === 'object' && obj !== null && key in obj && (obj as Record<PropertyKey, unknown>)[key] !== null
}

type RuntimeRandomOptions = { runtimeRandomBytes?: (length: number) => Uint8Array }
type RuntimeLongOptions = { runtimeLong?: Pick<typeof LongRuntime, 'fromValue'> }

export const generateWAMessageContent = async (
	message: AnyMessageContent,
	options: MessageContentGenerationOptions & RuntimeRandomOptions
) => {
	let m: WAMessageContent = {}
	if (hasNonNullishProperty(message, 'text')) {
		const extContent = { text: message.text } as WATextMessage

		let urlInfo = message.linkPreview
		// Gate on the resolver before awaiting: without one the helper resolves
		// to undefined anyway, and every plain text send would still pay for a
		// promise plus a microtask turn.
		if (typeof urlInfo === 'undefined' && options.getUrlInfo) {
			urlInfo = await generateLinkPreviewIfRequired(message.text, options.getUrlInfo, options.logger)
		}

		if (urlInfo) {
			extContent.matchedText = urlInfo['matched-text']
			extContent.jpegThumbnail = urlInfo.jpegThumbnail
			extContent.description = urlInfo.description
			extContent.title = urlInfo.title
			extContent.previewType = 0

			const img = urlInfo.highQualityThumbnail
			if (img) {
				extContent.thumbnailDirectPath = img.directPath
				extContent.mediaKey = img.mediaKey
				extContent.mediaKeyTimestamp = img.mediaKeyTimestamp
				extContent.thumbnailWidth = img.width
				extContent.thumbnailHeight = img.height
				extContent.thumbnailSha256 = img.fileSha256
				extContent.thumbnailEncSha256 = img.fileEncSha256
			}
		}

		if (options.backgroundColor) {
			extContent.backgroundArgb = await assertColor(options.backgroundColor)
		}

		if (options.font) {
			extContent.font = options.font
		}

		m.extendedTextMessage = extContent
	} else if (hasNonNullishProperty(message, 'contacts')) {
		const contactLen = message.contacts.contacts.length
		if (!contactLen) {
			throw new Boom('require atleast 1 contact', { statusCode: 400 })
		}

		if (contactLen === 1) {
			m.contactMessage = WAProto.Message.ContactMessage.create(message.contacts.contacts[0])
		} else {
			m.contactsArrayMessage = WAProto.Message.ContactsArrayMessage.create(message.contacts)
		}
	} else if (hasNonNullishProperty(message, 'location')) {
		m.locationMessage = WAProto.Message.LocationMessage.create(message.location)
	} else if (hasNonNullishProperty(message, 'react')) {
		if (!message.react.senderTimestampMs) {
			message.react.senderTimestampMs = Date.now()
		}

		m.reactionMessage = WAProto.Message.ReactionMessage.create(message.react)
	} else if (hasNonNullishProperty(message, 'delete')) {
		m.protocolMessage = {
			key: message.delete,
			type: WAProto.Message.ProtocolMessage.Type.REVOKE
		}
	} else if (hasNonNullishProperty(message, 'forward')) {
		m = generateForwardMessageContent(message.forward, message.force)
	} else if (hasNonNullishProperty(message, 'disappearingMessagesInChat')) {
		const exp =
			typeof message.disappearingMessagesInChat === 'boolean'
				? message.disappearingMessagesInChat
					? WA_DEFAULT_EPHEMERAL
					: 0
				: message.disappearingMessagesInChat
		m = prepareDisappearingMessageSettingContent(exp)
	} else if (hasNonNullishProperty(message, 'groupInvite')) {
		m.groupInviteMessage = {}
		m.groupInviteMessage.inviteCode = message.groupInvite.inviteCode
		m.groupInviteMessage.inviteExpiration = message.groupInvite.inviteExpiration
		m.groupInviteMessage.caption = message.groupInvite.text

		m.groupInviteMessage.groupJid = message.groupInvite.jid
		m.groupInviteMessage.groupName = message.groupInvite.subject
		//TODO: use built-in interface and get disappearing mode info etc.
		//TODO: cache / use store!?
		if (options.getProfilePicUrl) {
			const pfpUrl = await options.getProfilePicUrl(message.groupInvite.jid, 'preview')
			if (pfpUrl) {
				const resp = await fetch(pfpUrl, { method: 'GET', dispatcher: options?.options?.dispatcher })
				if (resp.ok) {
					const buf = BufferRuntime.from(await resp.arrayBuffer())
					m.groupInviteMessage.jpegThumbnail = buf
				}
			}
		}
	} else if (hasNonNullishProperty(message, 'pin')) {
		m.pinInChatMessage = {}
		m.messageContextInfo = {}

		m.pinInChatMessage.key = message.pin
		m.pinInChatMessage.type = message.type
		m.pinInChatMessage.senderTimestampMs = Date.now()

		m.messageContextInfo.messageAddOnDurationInSecs =
			message.type === proto.PinInChat.Type.PIN_FOR_ALL ? message.time || 86400 : 0
	} else if (hasNonNullishProperty(message, 'buttonReply')) {
		switch (message.type) {
			case 'template':
				m.templateButtonReplyMessage = {
					selectedDisplayText: message.buttonReply.displayText,
					selectedId: message.buttonReply.id,
					selectedIndex: message.buttonReply.index
				}
				break
			case 'plain':
				m.buttonsResponseMessage = {
					selectedButtonId: message.buttonReply.id,
					selectedDisplayText: message.buttonReply.displayText,
					type: proto.Message.ButtonsResponseMessage.Type.DISPLAY_TEXT
				}
				break
		}
	} else if (hasOptionalProperty(message, 'ptv') && message.ptv) {
		const { videoMessage } = await prepareWAMessageMedia({ video: message.video }, options)
		m.ptvMessage = videoMessage
	} else if (hasNonNullishProperty(message, 'product')) {
		const { imageMessage } = await prepareWAMessageMedia({ image: message.product.productImage }, options)
		m.productMessage = WAProto.Message.ProductMessage.create({
			...message,
			product: {
				...message.product,
				productImage: imageMessage
			}
		})
	} else if (hasNonNullishProperty(message, 'listReply')) {
		m.listResponseMessage = { ...message.listReply }
	} else if (hasNonNullishProperty(message, 'event')) {
		m.eventMessage = {}
		const startTime = Math.floor(message.event.startDate.getTime() / 1000)

		if (message.event.call && options.getCallLink) {
			const token = await options.getCallLink(message.event.call, { startTime })
			m.eventMessage.joinLink = (message.event.call === 'audio' ? CALL_AUDIO_PREFIX : CALL_VIDEO_PREFIX) + token
		}

		m.eventMessage.name = message.event.name
		m.eventMessage.description = message.event.description
		m.eventMessage.startTime = startTime
		m.eventMessage.endTime = message.event.endDate ? Math.floor(message.event.endDate.getTime() / 1000) : undefined
		m.eventMessage.isCanceled = message.event.isCancelled ?? false
		m.eventMessage.extraGuestsAllowed = message.event.extraGuestsAllowed
		m.eventMessage.isScheduleCall = message.event.isScheduleCall ?? false
		m.eventMessage.location = message.event.location

		// The sender's copy of the key that encrypts responses to this event;
		// `decryptEventResponse` takes it as `eventEncKey`. WhatsApp Web writes it
		// on the sender at creation (`WAWebSendEventCreationMsgAction`) and refuses
		// to build an event edit without it (`WAWebCreateEncryptedEventEditMsgData`
		// throws `EventCreationValidationError`).
		//
		// The core settles `messageSecret` on relay for messages that reach it
		// without one — see the comment in `Socket/messages.ts` — but it settles it
		// on the wire, where the caller never sees it. That is right for the
		// reporting token and wrong for a key the caller has to keep.
		//
		// Written after `m.eventMessage`, for the reason spelled out on the poll
		// branch below: the blocks that attach `contextInfo` take `Object.keys(m)[0]`
		// as the content key. `event` is not `Mentionable` or `Contextable` today,
		// so this is ordering that stays correct rather than ordering that is
		// currently load-bearing — but it costs nothing and the poll branch shows
		// what getting it wrong looks like.
		//
		// Spread rather than upstream's wholesale assignment: nothing else writes
		// `messageContextInfo` on this branch today, so the two cannot differ, and
		// this cannot silently drop a field a later change puts there.
		m.messageContextInfo = {
			...m.messageContextInfo,
			messageSecret:
				message.event.messageSecret || (BufferRuntime.from((options.runtimeRandomBytes ?? randomBytes)(32)) as Buffer)
		}
	} else if (hasNonNullishProperty(message, 'poll')) {
		message.poll.selectableCount ||= 0
		message.poll.toAnnouncementGroup ||= false

		if (!Array.isArray(message.poll.values)) {
			throw new Boom('Invalid poll values', { statusCode: 400 })
		}

		if (message.poll.selectableCount < 0 || message.poll.selectableCount > message.poll.values.length) {
			throw new Boom(`poll.selectableCount in poll should be >= 0 and <= ${message.poll.values.length}`, {
				statusCode: 400
			})
		}

		const pollCreationMessage = {
			name: message.poll.name,
			selectableOptionsCount: message.poll.selectableCount,
			options: message.poll.values.map(optionName => ({ optionName }))
		}

		if (message.poll.toAnnouncementGroup) {
			// poll v2 is for community announcement groups (single select and multiple)
			m.pollCreationMessageV2 = pollCreationMessage
		} else {
			if (message.poll.selectableCount === 1) {
				//poll v3 is for single select polls
				m.pollCreationMessageV3 = pollCreationMessage
			} else {
				// poll for multiple choice polls
				m.pollCreationMessage = pollCreationMessage
			}
		}

		// The key that encrypts the votes. `decryptPollVote` takes it as
		// `pollEncKey`, and without it here the poll goes out fine but its own
		// sender can never read the votes: the copy they store — the message
		// `sendMessage` returns and emits as `messages.upsert` — is this object,
		// and only `key.id` is patched from the relay result. WhatsApp Web writes it
		// on the sender at creation too (`WAWebPollsSendPollCreationMsgAction`) and
		// reuses the stored one for poll edits
		// (`WAWebPollsGeneratePollEditMessageProto`).
		//
		// After the payload, not before, and that ordering is load-bearing: the
		// `mentions` and `contextInfo` blocks below pick their target with
		// `Object.keys(m)[0]`, so a `messageContextInfo` written first becomes the
		// content key they attach to. `contextInfo` is not a field of
		// `IMessageContextInfo`, so the encoder drops it and a poll sent with
		// mentions loses them silently. `poll` is `Mentionable & Contextable`, so
		// that is a combination callers can and do write. Upstream assigns it
		// before the payload and has exactly that bug; measured on
		// `{poll, mentions:['x@s.whatsapp.net']}`, its output carries no
		// `mentionedJid` at all.
		m.messageContextInfo = {
			...m.messageContextInfo,
			messageSecret:
				message.poll.messageSecret || (BufferRuntime.from((options.runtimeRandomBytes ?? randomBytes)(32)) as Buffer)
		}
	} else if (hasNonNullishProperty(message, 'sharePhoneNumber')) {
		m.protocolMessage = {
			type: proto.Message.ProtocolMessage.Type.SHARE_PHONE_NUMBER
		}
	} else if (hasNonNullishProperty(message, 'requestPhoneNumber')) {
		m.requestPhoneNumberMessage = {}
	} else if (hasNonNullishProperty(message, 'limitSharing')) {
		m.protocolMessage = {
			type: proto.Message.ProtocolMessage.Type.LIMIT_SHARING,
			limitSharing: {
				sharingLimited: message.limitSharing === true,
				trigger: 1,
				limitSharingSettingTimestamp: Date.now(),
				initiatedByMe: true
			}
		}
	} else {
		m = await prepareWAMessageMedia(message, options)
	}

	if (hasOptionalProperty(message, 'viewOnce') && !!message.viewOnce) {
		m = { viewOnceMessage: { message: m } }
	}

	if (
		(hasOptionalProperty(message, 'mentions') && message.mentions?.length) ||
		(hasOptionalProperty(message, 'mentionAll') && message.mentionAll)
	) {
		const targetContainer = m.audioStickerMessage?.message ?? m
		const messageType = Object.keys(targetContainer)[0]! as Extract<keyof proto.IMessage, MessageWithContextInfo>
		const key = targetContainer[messageType]
		// `contextInfo` is declared by the proto schema but isn't an own
		// property on freshly-built messages — create-if-absent, then merge.
		if (key && typeof key === 'object') {
			const target = key as { contextInfo?: proto.IContextInfo }
			const ci = (target.contextInfo ??= {})
			if (message.mentions?.length) {
				ci.mentionedJid = message.mentions
			}

			if (message.mentionAll) {
				ci.nonJidMentions = 1
			}
		}
	}

	if (hasOptionalProperty(message, 'edit')) {
		m = {
			protocolMessage: {
				key: message.edit,
				editedMessage: m,
				timestampMs: Date.now(),
				type: WAProto.Message.ProtocolMessage.Type.MESSAGE_EDIT
			}
		}
	}

	if (hasOptionalProperty(message, 'contextInfo') && !!message.contextInfo) {
		const targetContainer = m.audioStickerMessage?.message ?? m
		const messageType = Object.keys(targetContainer)[0]! as Extract<keyof proto.IMessage, MessageWithContextInfo>
		const key = targetContainer[messageType]
		if (key) {
			key.contextInfo = key.contextInfo ? Object.assign(key.contextInfo, message.contextInfo) : message.contextInfo
		}
	}

	return WAProto.Message.create(m)
}

export const generateWAMessageFromContent = (
	jid: string,
	message: WAMessageContent,
	options: MessageGenerationOptionsFromContent & RuntimeLongOptions
) => {
	const innerMessage = normalizeMessageContent(message)!
	const timestamp = unixTimestampSeconds(options.timestamp)
	const { quoted, userJid } = options
	// Only the quote and ephemeral branches read the content key, and a plain
	// send takes neither, so resolve it on demand instead of on every send.
	let key: Exclude<keyof proto.IMessage, 'conversation'> | undefined

	if (quoted && !isJidNewsletter(jid)) {
		const contentKey = getContentType(innerMessage)! as Exclude<keyof proto.IMessage, 'conversation'>
		key = contentKey
		const participant = quoted.key.fromMe
			? userJid // TODO: Add support for LIDs
			: quoted.participant || quoted.key.participant || quoted.key.remoteJid

		let quotedMsg = normalizeMessageContent(quoted.message)!
		const msgType = getContentType(quotedMsg)!
		// strip any redundant properties
		quotedMsg = proto.Message.create({ [msgType]: quotedMsg[msgType] })

		const quotedContent = quotedMsg[msgType]
		if (typeof quotedContent === 'object' && quotedContent && 'contextInfo' in quotedContent) {
			delete quotedContent.contextInfo
		}

		const contextInfo: proto.IContextInfo =
			('contextInfo' in innerMessage[contentKey]! && innerMessage[contentKey]?.contextInfo) || {}
		contextInfo.participant = jidNormalizedUser(participant!)
		contextInfo.stanzaId = quoted.key.id
		contextInfo.quotedMessage = quotedMsg

		// if a participant is quoted, then it must be a group
		// hence, remoteJid of group must also be entered
		if (jid !== quoted.key.remoteJid) {
			contextInfo.remoteJid = quoted.key.remoteJid
		}

		if (contextInfo && innerMessage[contentKey]) {
			/* @ts-ignore */
			innerMessage[contentKey].contextInfo = contextInfo
		}
	}

	if (
		// if we want to send a disappearing message
		!!options?.ephemeralExpiration &&
		// newsletters don't support ephemeral messages
		!isJidNewsletter(jid)
	) {
		const contentKey = key ?? (getContentType(innerMessage)! as Exclude<keyof proto.IMessage, 'conversation'>)
		// skip protocol messages -- delete, toggle disappear message -- and
		// content already converted to a disappearing message
		if (contentKey !== 'protocolMessage' && contentKey !== 'ephemeralMessage') {
			/* @ts-ignore */
			innerMessage[contentKey].contextInfo = {
				...((innerMessage[contentKey] as Record<string, unknown>).contextInfo as Record<string, unknown>),
				expiration: options.ephemeralExpiration || WA_DEFAULT_EPHEMERAL
				//ephemeralSettingTimestamp: options.ephemeralOptions.eph_setting_ts?.toString()
			}
		}
	}

	// `create` copies into a fresh instance; content built by
	// `generateWAMessageContent` already is one, and the branches above mutate
	// it in place regardless, so copying it again only duplicates the tree.
	if (!(message instanceof WAProto.Message)) message = WAProto.Message.create(message)

	// Direct construction instead of a `WebMessageInfo.fromObject` envelope:
	// every value is already in its runtime type (`message` came from
	// `Message.create` above), so the schema walk would only re-derive them.
	// `new` keeps protobufjs parity, including the constructor's own
	// `messageStubParameters` array. The `Long` cast mirrors the published
	// facade shape for 64-bit fields (source-side WAProto types them as plain
	// numbers via the bridge shapes).
	const messageKey = new WAProto.MessageKey() as WAMessage['key']
	messageKey.remoteJid = jid
	messageKey.fromMe = true
	messageKey.id = options?.messageId || '' // Rust generates the real message ID
	const wm = new WAProto.WebMessageInfo() as WAMessage
	wm.key = messageKey
	wm.message = message
	wm.messageTimestamp = (options.runtimeLong ?? LongRuntime).fromValue(
		timestamp
	) as unknown as WAMessage['messageTimestamp']
	// TODO: Add support for LIDs
	const participant = isJidGroup(jid) || isJidStatusBroadcast(jid) ? userJid : undefined
	if (participant !== undefined) wm.participant = participant
	wm.status = WAMessageStatus.PENDING
	return wm
}

export const generateWAMessage = async (
	jid: string,
	content: AnyMessageContent,
	options: MessageGenerationOptions & RuntimeRandomOptions & RuntimeLongOptions
) => {
	const contentOptions =
		options.messageId && options.logger
			? { ...options, logger: options.logger.child({ msgId: options.messageId }) }
			: options
	return generateWAMessageFromContent(jid, await generateWAMessageContent(content, contentOptions), options)
}

/**
 * The content keys that carry almost every message on a live socket, settled by
 * identity before the structural predicate runs. Every name here already
 * satisfies that predicate, so this only shortcuts the substring scan; it never
 * changes which key wins.
 */
const isCommonContentKey = (key: string) => {
	switch (key) {
		case 'conversation':
		case 'extendedTextMessage':
		case 'imageMessage':
		case 'videoMessage':
		case 'audioMessage':
		case 'stickerMessage':
		case 'documentMessage':
		case 'reactionMessage':
		case 'protocolMessage':
		case 'pollCreationMessage':
			return true
		default:
			return false
	}
}

/** Get the key to access the true type of content */
export const getContentType = (content: proto.IMessage | undefined) => {
	if (!content) {
		return undefined
	}

	// The answer stays positional (the first own key naming content wins), but
	// the scan is an indexed loop with an early return instead of `Array.find`,
	// so no closure is allocated and the common keys never reach `includes`.
	//
	// Deliberately still `Object.keys` and not `for..in`: a decoded
	// `WAProto.Message` inherits a default for every field of the schema, so
	// `for..in` would enumerate ~100 prototype keys per call (and would have to
	// filter them back out with `hasOwn` to stay positional) where `Object.keys`
	// yields only the handful that were actually set.
	const keys = Object.keys(content)
	for (let i = 0; i < keys.length; i++) {
		const key = keys[i]!
		if (isCommonContentKey(key)) {
			return key as keyof typeof content
		}

		if (key.includes('Message') && key !== 'senderKeyDistributionMessage') {
			return key as keyof typeof content
		}
	}

	return undefined
}

const getFutureProofMessage = (message: WAMessageContent | null | undefined) =>
	message?.ephemeralMessage ||
	message?.viewOnceMessage ||
	message?.documentWithCaptionMessage ||
	message?.viewOnceMessageV2 ||
	message?.viewOnceMessageV2Extension ||
	message?.editedMessage ||
	message?.associatedChildMessage ||
	message?.groupStatusMessage ||
	message?.groupStatusMessageV2 ||
	message?.audioStickerMessage

const extractFromTemplateMessage = (
	msg: proto.Message.TemplateMessage.IHydratedFourRowTemplate | proto.Message.IButtonsMessage
) => {
	if (msg.imageMessage) {
		return { imageMessage: msg.imageMessage }
	} else if (msg.documentMessage) {
		return { documentMessage: msg.documentMessage }
	} else if (msg.videoMessage) {
		return { videoMessage: msg.videoMessage }
	} else if (msg.locationMessage) {
		return { locationMessage: msg.locationMessage }
	} else {
		return {
			conversation: 'contentText' in msg ? msg.contentText : 'hydratedContentText' in msg ? msg.hydratedContentText : ''
		}
	}
}

/**
 * Normalizes ephemeral, view once messages to regular message content
 * Eg. image messages in ephemeral messages, in view once messages etc.
 * @param content
 * @returns
 */
export const normalizeMessageContent = (content: WAMessageContent | null | undefined): WAMessageContent | undefined => {
	if (!content) {
		return undefined
	}

	// set max iterations to prevent an infinite loop
	for (let i = 0; i < 5; i++) {
		const inner = getFutureProofMessage(content)
		if (!inner) {
			break
		}

		content = inner.message
	}

	return content!
}

/**
 * Extract the true message content from a message
 * Eg. extracts the inner message from a disappearing message/view once message
 */
export const extractMessageContent = (content: WAMessageContent | undefined | null): WAMessageContent | undefined => {
	content = normalizeMessageContent(content)

	if (content?.buttonsMessage) {
		return extractFromTemplateMessage(content.buttonsMessage)
	}

	if (content?.templateMessage?.hydratedFourRowTemplate) {
		return extractFromTemplateMessage(content?.templateMessage?.hydratedFourRowTemplate)
	}

	if (content?.templateMessage?.hydratedTemplate) {
		return extractFromTemplateMessage(content?.templateMessage?.hydratedTemplate)
	}

	if (content?.templateMessage?.fourRowTemplate) {
		return extractFromTemplateMessage(content?.templateMessage?.fourRowTemplate)
	}

	return content
}

/**
 * Every field is optional, so upstream's `{ reuploadRequest, logger }` and this
 * package's `{ waClient }` are both accepted.
 *
 * `reuploadRequest` and `logger` are declared for that compatibility and are
 * not read: the engine handles the re-upload request, the CDN failover and the
 * logging itself, so a caller's versions would have nothing to do.
 */
export type DownloadMediaMessageContext = {
	reuploadRequest?: (msg: WAMessage) => Promise<WAMessage>
	logger?: ILogger
	/** Bridge client for media download. Falls back to the registered one. */
	waClient?: Pick<WasmWhatsAppClient, 'downloadMedia' | 'downloadMediaStream'>
}

export const MEDIA_DOWNLOAD_TYPES = ['buffer', 'stream'] as const

export type MediaDownloadType = (typeof MEDIA_DOWNLOAD_TYPES)[number]

/**
 * Downloads the given message. Throws an error if it's not a media message.
 *
 * Uses the Rust bridge for download — provides CDN failover, automatic auth
 * refresh on 401/404, HMAC-SHA256 integrity verification, and AES-256-CBC
 * decryption, so a bridge client has to reach it.
 *
 * `ctx` is optional, as upstream has it: without one the client registered by
 * the most recent `makeWASocket` is used, the same fallback
 * `downloadContentFromMessage` offers for standalone calls. A host juggling
 * several sockets should pass `ctx` explicitly, because the registration points
 * at whichever client was created last.
 */
export const downloadMediaMessage = async <Type extends MediaDownloadType>(
	message: WAMessage,
	type: Type,
	options: MediaDownloadOptions,
	ctx?: DownloadMediaMessageContext
) => {
	// Anything but 'buffer' used to take the stream branch, so a typo returned
	// a Readable to a caller holding it as a Buffer.
	assertArgumentDomain('downloadMediaMessage', 'type', type, MEDIA_DOWNLOAD_TYPES)
	const waClient = ctx?.waClient ?? activeBridgeClient
	if (!waClient) {
		throw new Boom(
			'downloadMediaMessage: no bridge client available, and the download, its CDN failover and its decryption all happen in the engine. Pass `{ waClient: sock.waClient }`, use `sock.downloadMedia(message, type, options)`, or call after `makeWASocket()` has initialized.',
			{ statusCode: 500 }
		)
	}
	const withClient = { ...ctx, waClient }
	return (await downloadMsg()) as Type extends 'buffer' ? Buffer : Readable

	async function downloadMsg() {
		const mContent = extractMessageContent(message.message)
		if (!mContent) {
			throw new Boom('No message present', { statusCode: 400, data: message })
		}

		const contentType = getContentType(mContent)
		let mediaType = String(contentType)?.replace('Message', '') as MediaType
		const media = mContent[contentType!]

		if (!media || typeof media !== 'object' || (!('url' in media) && !('thumbnailDirectPath' in media))) {
			throw new Boom(`"${String(contentType)}" message is not a media message`)
		}

		if ('thumbnailDirectPath' in media && !('url' in media)) {
			mediaType = 'thumbnail-link'
		}

		if (!('directPath' in media) || !media.directPath || !('mediaKey' in media) || !media.mediaKey) {
			throw new Boom('Media message missing directPath or mediaKey', { statusCode: 400 })
		}

		const mediaObj = media as {
			directPath: string
			mediaKey: Uint8Array
			fileSha256?: Uint8Array
			fileEncSha256?: Uint8Array
			// int64 proto field — arrives as a protobufjs `Long` object from the
			// bridge, so coerce via `toNumber` (plain `Number()` yields NaN).
			fileLength?: number | Long | null
		}
		if (!mediaObj.fileSha256 || !mediaObj.fileEncSha256) {
			throw new Boom('Media message missing fileSha256 or fileEncSha256', { statusCode: 400 })
		}

		const args = [
			mediaObj.directPath,
			mediaObj.mediaKey,
			mediaObj.fileSha256,
			mediaObj.fileEncSha256,
			toNumber(mediaObj.fileLength ?? 0),
			toBridgeMediaType(mediaType)
		] as const

		if (type === 'buffer') {
			const data = await withClient.waClient.downloadMedia(...args)
			return BufferRuntime.from(data)
		}

		// Stream mode: Web ReadableStream from Rust → Node.js Readable
		const webStream = withClient.waClient.downloadMediaStream(...args)
		return readableFromWeb(webStream as WebReadableStream) as Readable
	}
}

/**
 * Module-level pointer to the most-recently created bridge client. Updated by
 * `makeWASocket` so standalone helpers like {@link downloadContentFromMessage}
 * (which carry no socket reference) can find the bridge without forcing the
 * caller to plumb `waClient` through. Multi-account hosts that juggle several
 * sockets should pass `opts.client` explicitly; otherwise this points at the
 * client created last.
 */
let activeBridgeClient: WasmWhatsAppClient | undefined
let activeBridgeLogger: ILogger | undefined

export const _registerActiveBridgeClient = (client: WasmWhatsAppClient, logger?: ILogger) => {
	activeBridgeClient = client
	activeBridgeLogger = logger
}

/**
 * Drop the module-level pointer when `sock.end()` frees the client it points
 * at. Without this the global keeps a strong reference to a freed
 * `WasmWhatsAppClient`, so the next standalone `downloadContentFromMessage()`
 * call reaches into a null wasm pointer and fails with an opaque
 * wasm-bindgen error instead of the actionable "no bridge client" Boom.
 *
 * Identity-checked on purpose: a multi-account host that ends socket A after
 * creating socket B must not clear B's registration.
 */
export const _unregisterActiveBridgeClient = (client: WasmWhatsAppClient) => {
	if (activeBridgeClient !== client) return
	activeBridgeClient = undefined
	activeBridgeLogger = undefined
}

const noopLogger: ILogger = {
	level: 'silent',
	child: () => noopLogger,
	trace: () => {},
	debug: () => {},
	info: () => {},
	warn: () => {},
	error: () => {}
}

/**
 * Upstream-Baileys-compatible standalone media download. Builds a synthetic
 * `WAMessage` from the supplied media subcontent (image/video/audio/etc fields)
 * and routes it through {@link downloadMediaMessage}, so CDN failover, auth
 * refresh, HMAC verification, and AES-256-CBC decryption all happen inside the
 * Rust bridge — same code path as `sock.downloadMedia`.
 *
 * The bridge client is required. Pass it explicitly via `opts.client` for
 * multi-account hosts; otherwise the helper falls back to the most-recently
 * created bridge client (registered automatically by `makeWASocket`).
 */
export const downloadContentFromMessage = async (
	mediaContent: {
		directPath?: string | null
		mediaKey?: Uint8Array | null
		fileSha256?: Uint8Array | null
		fileEncSha256?: Uint8Array | null
		fileLength?: number | Long | null
		url?: string | null
	},
	type: MediaType,
	opts: MediaDownloadOptions & { client?: WasmWhatsAppClient; logger?: ILogger } = {}
): Promise<Readable> => {
	const client = opts.client ?? activeBridgeClient
	if (!client) {
		throw new Boom(
			'downloadContentFromMessage: no bridge client available. ' +
				'Pass `opts.client = sock.waClient`, or call after `makeWASocket()` has initialized.',
			{ statusCode: 500 }
		)
	}

	// `url` is seeded because the media guard downstream keys off its presence,
	// and content addressed only by `directPath` (history-sync notifications
	// carry no `url` field at all) would otherwise be rejected as non-media.
	const fakeMessage = {
		key: {} as WAMessage['key'],
		message: { [`${type}Message`]: { url: null, ...mediaContent } } as WAMessageContent
	} as WAMessage

	return downloadMediaMessage(fakeMessage, 'stream', opts, {
		logger: opts.logger ?? activeBridgeLogger ?? noopLogger,
		reuploadRequest: async (m: WAMessage) => m,
		waClient: client
	})
}

type Long = { low: number; high: number; unsigned: boolean }
type VoteAggregation = { name: string; voters: string[] }
type ResponseAggregation = { response: string; responders: string[] }

/** Infer the originating client family from WhatsApp's message-id format. */
export const getDevice = (id: string) =>
	/^3A.{18}$/.test(id)
		? 'ios'
		: /^3E.{20}$/.test(id)
			? 'web'
			: /^(.{21}|.{32})$/.test(id)
				? 'android'
				: /^(3F|.{18}$)/.test(id)
					? 'desktop'
					: 'unknown'

/**
 * Aggregate votes from a poll message.
 *
 * Takes a poll creation message and its accumulated poll updates (from
 * `messages.update` events) and returns the vote tally per option.
 *
 * `pollUpdates` should contain pre-decrypted votes where `vote.selectedOptions`
 * are the SHA-256 hashes of the voted option names.
 *
 * @example
 * ```ts
 * sock.ev.on('messages.update', event => {
 *   for (const { key, update } of event) {
 *     if (update.pollUpdates) {
 *       const pollMsg = await getMessageFromStore(key)
 *       const votes = getAggregateVotesInPollMessage({
 *         message: pollMsg.message,
 *         pollUpdates: pollMsg.pollUpdates
 *       })
 *       console.log(votes) // [{ name: 'Yes', voters: ['jid1'] }, ...]
 *     }
 *   }
 * })
 * ```
 */
export function getAggregateVotesInPollMessage(
	{ message, pollUpdates }: Pick<WAMessage, 'pollUpdates' | 'message'>,
	meId?: string
): VoteAggregation[] {
	const opts =
		message?.pollCreationMessage?.options ||
		message?.pollCreationMessageV2?.options ||
		message?.pollCreationMessageV3?.options ||
		[]

	const voteHashMap: Record<string, VoteAggregation> = {}
	for (const opt of opts) {
		const name = opt.optionName || ''
		voteHashMap[hexEncode(sha256Sync(utf8Encode(name)))] = { name, voters: [] }
	}

	for (const update of pollUpdates || []) {
		const { vote } = update
		if (!vote?.selectedOptions?.length) continue

		for (const optionHash of vote.selectedOptions) {
			const hash = hexEncode(optionHash)
			let aggregate = voteHashMap[hash]
			if (!aggregate) aggregate = voteHashMap[hash] = { name: 'Unknown', voters: [] }
			aggregate.voters.push(getKeyAuthorPortable(update.pollUpdateMessageKey, meId))
		}
	}

	return Object.values(voteHashMap)
}

export function getAggregateResponsesInEventMessage(
	{ eventResponses }: Pick<WAMessage, 'eventResponses'>,
	meId?: string
): ResponseAggregation[] {
	const responseMap: Record<string, ResponseAggregation> = {}
	for (const response of ['GOING', 'NOT_GOING', 'MAYBE']) {
		responseMap[response] = { response, responders: [] }
	}
	for (const update of eventResponses || []) {
		// Decrypted event responses carry this convenience field at runtime;
		// it is intentionally not part of the wire protobuf interface.
		// eslint-disable-next-line @typescript-eslint/no-explicit-any
		const responseType = (update as any).eventResponse || 'UNKNOWN'
		if (responseType !== 'UNKNOWN' && responseMap[responseType]) {
			responseMap[responseType].responders.push(getKeyAuthorPortable(update.eventResponseMessageKey, meId))
		}
	}
	return Object.values(responseMap)
}

/** Group non-self message keys by chat and participant for bulk receipts. */
export const aggregateMessageKeysNotFromMe = (keys: WAMessageKey[]) => {
	const keyMap: Record<string, { jid: string; participant: string | undefined; messageIds: string[] }> = {}
	for (const { remoteJid, id, participant, fromMe } of keys) {
		if (fromMe) continue
		const uniqueKey = `${remoteJid}:${participant || ''}`
		keyMap[uniqueKey] ||= { jid: remoteJid!, participant: participant!, messageIds: [] }
		keyMap[uniqueKey].messageIds.push(id!)
	}
	return Object.values(keyMap)
}

/** Upsert one receipt into a message's `userReceipt` collection. */
export const updateMessageWithReceipt = (msg: Pick<WAMessage, 'userReceipt'>, receipt: MessageUserReceipt): void => {
	msg.userReceipt = msg.userReceipt || []
	const existing = msg.userReceipt.find(item => item.userJid === receipt.userJid)
	if (existing) Object.assign(existing, receipt)
	else msg.userReceipt.push(receipt)
}

/** Replace the previous reaction from the same author, then append the latest. */
export const updateMessageWithReaction = (msg: Pick<WAMessage, 'reactions'>, reaction: proto.IReaction): void => {
	const author = getKeyAuthorPortable(reaction.key || {})
	const reactions = (msg.reactions || []).filter(item => getKeyAuthorPortable(item.key || {}) !== author)
	reaction.text = reaction.text || ''
	reactions.push(reaction)
	msg.reactions = reactions
}

/** Replace the previous poll update from the same author. Empty votes remove it. */
export const updateMessageWithPollUpdate = (msg: Pick<WAMessage, 'pollUpdates'>, update: proto.IPollUpdate): void => {
	const author = getKeyAuthorPortable(update.pollUpdateMessageKey)
	const pollUpdates = (msg.pollUpdates || []).filter(item => getKeyAuthorPortable(item.pollUpdateMessageKey) !== author)
	if (update.vote?.selectedOptions?.length) pollUpdates.push(update)
	msg.pollUpdates = pollUpdates
}

/** Replace the previous event response from the same author. */
export const updateMessageWithEventResponse = (
	msg: Pick<WAMessage, 'eventResponses'>,
	update: proto.IEventResponse
): void => {
	const author = getKeyAuthorPortable(update.eventResponseMessageKey)
	const responses = (msg.eventResponses || []).filter(
		item => getKeyAuthorPortable(item.eventResponseMessageKey) !== author
	)
	responses.push(update)
	msg.eventResponses = responses
}

/** Checks whether the message contains one of the upstream media payloads. */
export const assertMediaContent = (content: proto.IMessage | null | undefined) => {
	content = extractMessageContent(content)
	const mediaContent =
		content?.documentMessage ||
		content?.imageMessage ||
		content?.videoMessage ||
		content?.audioMessage ||
		content?.stickerMessage
	if (!mediaContent) {
		throw new Boom('given message is not a media message', { statusCode: 400, data: content })
	}
	return mediaContent
}
