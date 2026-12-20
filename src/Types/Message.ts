import type Long from 'long'
import type { Readable } from 'stream'
import type { URL } from 'url'
import type {
	MediaType as BridgeMediaType,
	UploadMediaResult,
	WasmWhatsAppClient
} from '@oxidezap/whatsapp-rust-bridge/host'
import type { WAMessageAddressingMode as WAMessageAddressingModeType } from '../Compatibility/public-api/enum-types.ts'
import { proto } from '../WAProto/runtime.ts'
import type { MediaType } from '../Defaults/index.ts'
import type { BinaryNode } from './BinaryNode.ts'
import type { GroupMetadata } from './GroupMetadata.ts'
import type {
	InteractiveMessageOptions,
	ListOptions,
	NativeFlowResponseOptions,
	ReplyButtonsOptions,
	TemplateOptions
} from './Interactive.ts'
import type { CacheStore } from './Socket.ts'

// export the WAMessage Prototypes
export { proto as WAProto }
export type WAMessage = Omit<proto.IWebMessageInfo, 'messageStubParameters' | 'messageTimestamp'> & {
	key: WAMessageKey
	/**
	 * `number | Long`, as upstream declares it — not the neutral codec's `Int64`.
	 *
	 * From bridge 0.8.0 a 64-bit field is typed `number | { low, high, unsigned }`,
	 * a plain data shape carrying none of Long's methods. That is what the *codec*
	 * produces; it is not what this library hands out. The compatibility facade
	 * supplies a reader that materialises every 64-bit word as a long.js Long
	 * whatever its magnitude, and the published declaration has always said so, so
	 * a consumer calling `.toNumber()` is right to expect one.
	 *
	 * Declared here rather than left to flow through, because the neutral shape
	 * otherwise reaches every type derived from `WAMessage` and stops them being
	 * assignable to upstream's.
	 */
	messageTimestamp?: number | Long | null
	category?: string
	retryCount?: number
	// Kept deliberately broad by upstream Baileys for legacy stub payloads.
	// eslint-disable-next-line @typescript-eslint/no-explicit-any
	messageStubParameters?: any
	/**
	 * The envelope's `type` attribute, as the server stamped it on the sending
	 * stanza: `"text"`, `"media"`, `"pay"`, `"poll"`, `"reaction"`, `"event"`.
	 *
	 * Set only on the CIPHERTEXT stub emitted for a message that failed to
	 * decrypt, where it is the one fact about the message that survives — it
	 * describes the stanza, not the ciphertext. Absent everywhere else.
	 */
	stanzaType?: string
}
export type WAMessageContent = proto.IMessage
export type WAContactMessage = proto.Message.IContactMessage
export type WAContactsArrayMessage = proto.Message.IContactsArrayMessage
export type WAMessageKey = proto.IMessageKey & {
	remoteJidAlt?: string
	remoteJidUsername?: string
	participantAlt?: string
	participantUsername?: string
	server_id?: string
	addressingMode?: string
	isViewOnce?: boolean // TODO: remove out of the message key, place in WebMessageInfo
}
export type WATextMessage = proto.Message.IExtendedTextMessage
export type WAContextInfo = proto.IContextInfo
export type WALocationMessage = proto.Message.ILocationMessage
export type WAGenericMediaMessage =
	| proto.Message.IVideoMessage
	| proto.Message.IImageMessage
	| proto.Message.IAudioMessage
	| proto.Message.IDocumentMessage
	| proto.Message.IStickerMessage
export const WAMessageStubType = proto.WebMessageInfo.StubType
export const WAMessageStatus = proto.WebMessageInfo.Status
import type { Buffer } from 'node:buffer'
import type { ILogger } from '../Utils/logger.ts'
export type WAMediaPayloadURL = { url: URL | string }
export type WAMediaPayloadStream = { stream: Readable }
export type WAMediaUpload = Buffer | WAMediaPayloadStream | WAMediaPayloadURL
export type DownloadableMessage = { mediaKey?: Uint8Array | null; directPath?: string | null; url?: string | null }
/** Set of message types that are supported by the library */
export type MessageType = keyof proto.Message

export const WAMessageAddressingMode = Object.freeze({
	PN: 'pn',
	LID: 'lid'
} as const) as unknown as typeof WAMessageAddressingModeType
export type WAMessageAddressingMode = WAMessageAddressingModeType

export type MessageWithContextInfo =
	| 'imageMessage'
	| 'contactMessage'
	| 'locationMessage'
	| 'extendedTextMessage'
	| 'documentMessage'
	| 'audioMessage'
	| 'videoMessage'
	| 'call'
	| 'contactsArrayMessage'
	| 'liveLocationMessage'
	| 'templateMessage'
	| 'stickerMessage'
	| 'groupInviteMessage'
	| 'templateButtonReplyMessage'
	| 'productMessage'
	| 'listMessage'
	| 'orderMessage'
	| 'listResponseMessage'
	| 'buttonsMessage'
	| 'buttonsResponseMessage'
	| 'interactiveMessage'
	| 'interactiveResponseMessage'
	| 'pollCreationMessage'
	| 'requestPhoneNumberMessage'
	| 'messageHistoryBundle'
	| 'eventMessage'
	| 'newsletterAdminInviteMessage'
	| 'albumMessage'
	| 'stickerPackMessage'
	| 'pollResultSnapshotMessage'
	| 'messageHistoryNotice'

/** `undefined` is a member: it is how upstream spells a delivery receipt. */
export const MESSAGE_RECEIPT_TYPES = [
	'read',
	'read-self',
	'hist_sync',
	'peer_msg',
	'sender',
	'inactive',
	'played',
	undefined
] as const

export type MessageReceiptType = (typeof MESSAGE_RECEIPT_TYPES)[number]

export type MediaConnInfo = {
	auth: string
	ttl: number
	hosts: { hostname: string; maxContentLengthBytes: number }[]
	fetchDate: Date
}

export interface WAUrlInfo {
	'canonical-url': string
	'matched-text': string
	title: string
	description?: string
	jpegThumbnail?: Buffer
	highQualityThumbnail?: proto.Message.IImageMessage
	originalThumbnailUrl?: string
}

// types to generate WA messages
type Mentionable = {
	/** list of jids that are mentioned in the accompanying text */
	mentions?: string[]
	/** mention all */
	mentionAll?: boolean
}
type Contextable = {
	/** add contextInfo to the message */
	contextInfo?: proto.IContextInfo
}
type ViewOnce = {
	viewOnce?: boolean
}

type Editable = {
	edit?: WAMessageKey
}
type WithDimensions = {
	width?: number
	height?: number
}

export type PollMessageOptions = {
	name: string
	selectableCount?: number
	values: string[]
	/** 32 byte message secret to encrypt poll selections */
	messageSecret?: Uint8Array
	toAnnouncementGroup?: boolean
}

export type EventMessageOptions = {
	name: string
	description?: string
	startDate: Date
	endDate?: Date
	location?: WALocationMessage
	call?: 'audio' | 'video'
	isCancelled?: boolean
	isScheduleCall?: boolean
	extraGuestsAllowed?: boolean
	messageSecret?: Uint8Array<ArrayBufferLike>
}

export type AlbumMessageOptions = {
	expectedImageCount?: number
	expectedVideoCount?: number
}

type SharePhoneNumber = {
	sharePhoneNumber: boolean
}

type RequestPhoneNumber = {
	requestPhoneNumber: boolean
}

export type StickerAudioContent =
	| WAMediaUpload
	| {
			media: WAMediaUpload
			mimetype?: string
			seconds?: number
			ptt?: boolean
			waveform?: Uint8Array
			backgroundArgb?: number
	  }

export type AnyMediaMessageContent = (
	| ({
			image: WAMediaUpload
			caption?: string
			jpegThumbnail?: string
	  } & Mentionable &
			Contextable &
			WithDimensions)
	| ({
			video: WAMediaUpload
			caption?: string
			gifPlayback?: boolean
			jpegThumbnail?: string
			/** if set to true, will send as a `video note` */
			ptv?: boolean
	  } & Mentionable &
			Contextable &
			WithDimensions)
	| {
			audio: WAMediaUpload
			/** if set to true, will send as a `voice note` */
			ptt?: boolean
			/** optionally tell the duration of the audio */
			seconds?: number
	  }
	| ({
			sticker: WAMediaUpload
			isAnimated?: boolean
			/** Optional audio track to send as an audio sticker (`audioStickerMessage`). */
			audio?: StickerAudioContent
	  } & WithDimensions)
	| ({
			document: WAMediaUpload
			mimetype: string
			fileName?: string
			caption?: string
	  } & Contextable)
) & { mimetype?: string } & Editable

export type ButtonReplyInfo = {
	displayText: string
	id: string
	index: number
}

export type GroupInviteInfo = {
	inviteCode: string
	inviteExpiration: number
	text: string
	jid: string
	subject: string
}

export type WASendableProduct = Omit<proto.Message.ProductMessage.IProductSnapshot, 'productImage'> & {
	productImage: WAMediaUpload
}

/**
 * Text or media with reply buttons, sent as an `interactiveMessage` with
 * native flow quick replies, the form every client renders.
 */
export type ButtonsMessageContent = {
	replyButtons: ReplyButtonsOptions
} & Mentionable &
	Contextable

/** Text or media with template buttons, sent as a `templateMessage`. */
export type TemplateMessageContent = {
	template: TemplateOptions
} & Mentionable &
	Contextable

/** A single-select list, sent as a `listMessage`. */
export type ListMessageContent = {
	list: ListOptions
} & Mentionable &
	Contextable

/** An `interactiveMessage` with native flow buttons or a carousel */
export type InteractiveMessageContent = {
	interactive: InteractiveMessageOptions
} & Mentionable &
	Contextable

/** One sticker of a {@link StickerPackOptions} */
export type StickerPackSticker = {
	/** WebP image, at most 1 MB. Other image formats need `sharp` to convert. */
	data: WAMediaUpload
	/** emojis the sticker stands for; the pack can carry at most 180 in total */
	emojis?: string[]
	/** text for screen readers */
	accessibilityLabel?: string
}

/** A sticker pack, sent as a `stickerPackMessage` that recipients can open and save. */
export type StickerPackOptions = {
	name: string
	publisher: string
	/** tray icon of the pack; needs `sharp` unless it is already a PNG */
	cover: WAMediaUpload
	/** 1 to 60 stickers */
	stickers: StickerPackSticker[]
	description?: string
	/** letters, digits, `.`, `_` and `-`; a random ID is used when not set */
	packId?: string
}

export type AnyRegularMessageContent = (
	| ({
			text: string
			linkPreview?: WAUrlInfo | null
	  } & Mentionable &
			Contextable &
			Editable)
	| AnyMediaMessageContent
	| { event: EventMessageOptions }
	| ({
			poll: PollMessageOptions
	  } & Mentionable &
			Contextable &
			Editable)
	| {
			contacts: {
				displayName?: string
				contacts: proto.Message.IContactMessage[]
			}
	  }
	| {
			location: WALocationMessage
	  }
	| { react: proto.Message.IReactionMessage }
	| {
			buttonReply: ButtonReplyInfo
			type: 'template' | 'plain'
	  }
	| {
			groupInvite: GroupInviteInfo
	  }
	| {
			listReply: Omit<proto.Message.IListResponseMessage, 'contextInfo'>
	  }
	| {
			pin: WAMessageKey
			type: proto.PinInChat.Type
			/**
			 * 24 hours, 7 days, 30 days
			 */
			time?: 86400 | 604800 | 2592000
	  }
	| {
			product: WASendableProduct
			businessOwnerJid?: string
			body?: string
			footer?: string
	  }
	| {
			/**
			 * Raw legacy buttons payload. Sending it is refused with a 400
			 * since 7.2, because WhatsApp Web drops it and the phone apps
			 * do not render it. Use `replyButtons` or `interactive`.
			 */
			buttonsMessage: proto.Message.IButtonsMessage
	  }
	| ButtonsMessageContent
	| TemplateMessageContent
	| ListMessageContent
	| InteractiveMessageContent
	| ({
			/** Answer a native flow with an `interactiveResponseMessage` */
			nativeFlowResponse: NativeFlowResponseOptions
	  } & Contextable)
	| {
			stickerPack: StickerPackOptions
	  }
	| SharePhoneNumber
	| RequestPhoneNumber
) &
	ViewOnce

export type AnyMessageContent =
	| AnyRegularMessageContent
	| {
			forward: WAMessage
			force?: boolean
	  }
	| {
			/** Delete your message or anyone's message in a group (admin required) */
			delete: WAMessageKey
	  }
	| {
			disappearingMessagesInChat: boolean | number
	  }
	| {
			limitSharing: boolean
	  }

export type GroupMetadataParticipants = Pick<GroupMetadata, 'participants'>

type MinimalRelayOptions = {
	/** override the message ID with a custom provided string */
	messageId?: string
	/** should we use group metadata cache, or fetch afresh from the server; default assumed to be "true" */
	useCachedGroupMetadata?: boolean
}

export type MessageRelayOptions = MinimalRelayOptions & {
	/** only send to a specific participant; used when a message decryption fails for a single user */
	participant?: { jid: string; count: number }
	/** additional attributes to add to the WA binary node */
	additionalAttributes?: { [_: string]: string }
	additionalNodes?: BinaryNode[]
	/** should we use the devices cache, or fetch afresh from the server; default assumed to be "true" */
	useUserDevicesCache?: boolean
	/** jid list of participants for status@broadcast */
	statusJidList?: string[]
}

export type MiscMessageGenerationOptions = MinimalRelayOptions & {
	/** optional, if you want to manually set the timestamp of the message */
	timestamp?: Date
	/** the message you want to quote */
	quoted?: WAMessage
	/** disappearing messages settings */
	ephemeralExpiration?: number | string
	/** timeout for media upload to WA server */
	mediaUploadTimeoutMs?: number
	/** jid list of participants for status@broadcast */
	statusJidList?: string[]
	/** backgroundcolor for status */
	backgroundColor?: string
	/** font type for status */
	font?: number
	/** if it is broadcast */
	broadcast?: boolean
	/**
	 * Schedule the message to be posted at this time (a `Date` or unix
	 * seconds) instead of now. Only text, or one image or video that is
	 * not view once, can be scheduled, in individual chats and groups.
	 */
	scheduledTimestamp?: Date | number
}
export type MessageGenerationOptionsFromContent = MiscMessageGenerationOptions & {
	userJid: string
}

export type MediaMetadata = {
	jpegThumbnail?: string
	width?: number
	height?: number
	seconds?: number
	waveform?: Uint8Array
}

export type MediaGenerationOptions = {
	logger?: ILogger
	mediaTypeOverride?: MediaType
	/** Bridge client — handles encryption + upload internally */
	waClient: Pick<WasmWhatsAppClient, 'uploadMedia' | 'encryptMediaStream' | 'uploadEncryptedMediaStream'>
	/** cache media so it does not have to be uploaded again */
	mediaCache?: CacheStore

	mediaUploadTimeoutMs?: number

	options?: RequestInit

	backgroundColor?: string

	font?: number

	/**
	 * Optional: custom media processing pipeline.
	 * Called with the raw media buffer. Must return upload result + optional metadata.
	 *
	 * Use this for large files (streaming encrypt to temp file → streaming upload)
	 * or custom thumbnail generation (ffmpeg, etc.).
	 *
	 * If not provided: default in-memory path via waClient.uploadMedia().
	 */
	processMedia?: (
		media: Buffer,
		mediaType: BridgeMediaType,
		waClient: MediaGenerationOptions['waClient']
	) => Promise<{
		upload: UploadMediaResult
		metadata?: Partial<MediaMetadata>
	}>

	/**
	 * Legacy upload callback compatible with upstream Baileys' `prepareWAMessageMedia`
	 * `{ upload: conn.waUploadToServer }` pattern. When provided, baileyrs will route
	 * the plaintext media buffer through this function instead of the bridge's
	 * built-in `waClient.uploadMedia`. The callback must return the same shape the
	 * Rust bridge produces (`url`, `directPath`, `mediaKey`, `fileSha256`,
	 * `fileEncSha256`, `fileLength`).
	 *
	 * Prefer `processMedia` for new code — `upload` is a thin compat shim that
	 * exists to keep `prepareWAMessageMedia(message, { upload: sock.waUploadToServer })`
	 * working when migrating bots from upstream Baileys.
	 *
	 * Sticker packs never flow through this field: 'sticker-pack' is
	 * outside the pinned MediaType domain, so they use stickerPackUpload
	 * below and this callback is never invoked for them.
	 */
	upload?: (media: Buffer, opts: { mediaType: MediaType }) => Promise<UploadMediaResult>
	/**
	 * Upload route for sticker packs only, typed with the literal
	 * 'sticker-pack' token the runtime sends. Required for sticker packs
	 * because the bridge codec cannot upload that type yet; without it,
	 * sticker preparation refuses explicitly (501) instead of routing
	 * the pack through the legacy upload above.
	 */
	stickerPackUpload?: (media: Buffer, opts: { mediaType: 'sticker-pack' }) => Promise<UploadMediaResult>
}

export type WAMediaUploadFunction = (
	encFilePath: string,
	opts: { fileEncSha256B64: string; mediaType: MediaType; timeoutMs?: number }
) => Promise<{ mediaUrl: string; directPath: string; meta_hmac?: string; ts?: number; fbid?: number }>
export type MessageContentGenerationOptions = MediaGenerationOptions & {
	getUrlInfo?: (text: string) => Promise<WAUrlInfo | undefined>
	getProfilePicUrl?: (jid: string, type: 'image' | 'preview') => Promise<string | undefined>
	getCallLink?: (type: 'audio' | 'video', event?: { startTime: number }) => Promise<string | undefined>
	jid?: string
	/**
	 * Accepted so the send path can strip it with a clear error. Generation
	 * itself rejects it, because a generated message carries no schedule.
	 */
	scheduledTimestamp?: Date | number
}
export type MessageGenerationOptions = MessageContentGenerationOptions & MessageGenerationOptionsFromContent

/**
 * Type of message upsert
 * 1. notify => notify the user, this message was just received
 * 2. append => append the message to the chat history, no notification required
 */
export type MessageUpsertType = 'append' | 'notify'

export type MessageUserReceipt = proto.IUserReceipt

export type WAMessageUpdate = { update: Partial<WAMessage>; key: WAMessageKey }

export type WAMessageCursor = { before: WAMessageKey | undefined } | { after: WAMessageKey | undefined }

export type MessageUserReceiptUpdate = { key: WAMessageKey; receipt: MessageUserReceipt }

export type MediaDecryptionKeyInfo = {
	iv: Uint8Array
	cipherKey: Uint8Array
	macKey?: Uint8Array
}

export type MinimalMessage = Pick<WAMessage, 'key' | 'messageTimestamp'>
