import type { Buffer } from 'node:buffer'
import { hexDecode, publicBytes } from '../Runtime/bytes.ts'
import { makeDefaultSignalRepository } from '../Compatibility/signal-repository.ts'
import { proto } from '../WAProto/runtime.ts'
import type { AuthenticationState, SocketConfig, WAVersion } from '../Types/index.ts'
import { Browsers } from '../Utils/browser-utils.ts'
import logger from '../Utils/logger.ts'

export const WA_DEFAULT_VERSION: WAVersion = [2, 3000, 1035194821]

export const UNAUTHORIZED_CODES = [401, 403, 419]

export const DEFAULT_ORIGIN = 'https://web.whatsapp.com'
export const CALL_VIDEO_PREFIX = 'https://call.whatsapp.com/video/'
export const CALL_AUDIO_PREFIX = 'https://call.whatsapp.com/voice/'
export const DEF_CALLBACK_PREFIX = 'CB:'
export const DEF_TAG_PREFIX = 'TAG:'
export const PHONE_CONNECTION_CB = 'CB:Pong'

export const WA_ADV_ACCOUNT_SIG_PREFIX = publicBytes(new Uint8Array([6, 0])) as Buffer
export const WA_ADV_DEVICE_SIG_PREFIX = publicBytes(new Uint8Array([6, 1])) as Buffer
export const WA_ADV_HOSTED_ACCOUNT_SIG_PREFIX = publicBytes(new Uint8Array([6, 5])) as Buffer
export const WA_ADV_HOSTED_DEVICE_SIG_PREFIX = publicBytes(new Uint8Array([6, 6])) as Buffer

export const WA_DEFAULT_EPHEMERAL = 7 * 24 * 60 * 60

/** Status messages older than 24 hours are considered expired. */
export const STATUS_EXPIRY_SECONDS = 24 * 60 * 60

/** WA Web enforces a 14-day maximum age for placeholder resend requests. */
export const PLACEHOLDER_MAX_AGE_SECONDS = 14 * 24 * 60 * 60

export const NOISE_MODE = 'Noise_XX_25519_AESGCM_SHA256\0\0\0\0'
export const DICT_VERSION = 3
export const KEY_BUNDLE_TYPE = publicBytes(new Uint8Array([5])) as Buffer
export const NOISE_WA_HEADER = publicBytes(new Uint8Array([87, 65, 6, DICT_VERSION])) as Buffer

export const URL_REGEX = /https:\/\/(?![^:@/\s]+:[^:@/\s]+@)[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}(:\d+)?(\/[^\s]*)?/g

export const WA_CERT_DETAILS = {
	SERIAL: 0,
	ISSUER: 'WhatsAppLongTerm1',
	PUBLIC_KEY: publicBytes(hexDecode('142375574d0a587166aae71ebe516437c4a28b73e3695c6ce1f7f9545da8ee6b')) as Buffer
}

export const PROCESSABLE_HISTORY_TYPES: proto.HistorySync.HistorySyncType[] = [
	proto.HistorySync.HistorySyncType.INITIAL_BOOTSTRAP,
	proto.HistorySync.HistorySyncType.PUSH_NAME,
	proto.HistorySync.HistorySyncType.RECENT,
	proto.HistorySync.HistorySyncType.FULL,
	proto.HistorySync.HistorySyncType.ON_DEMAND,
	proto.HistorySync.HistorySyncType.NON_BLOCKING_DATA,
	proto.HistorySync.HistorySyncType.INITIAL_STATUS_V3
]

export const DEFAULT_CACHE_TTLS = {
	SIGNAL_STORE: 5 * 60,
	MSG_RETRY: 60 * 60,
	CALL_OFFER: 5 * 60,
	USER_DEVICES: 5 * 60
}

export const DEFAULT_CONNECTION_CONFIG: SocketConfig = {
	version: WA_DEFAULT_VERSION,
	browser: Browsers.macOS('Chrome'),
	waWebSocketUrl: 'wss://web.whatsapp.com/ws/chat',
	connectTimeoutMs: 20_000,
	keepAliveIntervalMs: 30_000,
	logger: logger.child({ class: 'baileys' }),
	emitOwnEvents: true,
	defaultQueryTimeoutMs: 60_000,
	customUploadHosts: [],
	retryRequestDelayMs: 250,
	maxMsgRetryCount: 5,
	fireInitQueries: true,
	transactionOpts: { maxCommitRetries: 10, delayBetweenTriesMs: 3000 },
	auth: undefined as unknown as AuthenticationState,
	markOnlineOnConnect: true,
	syncFullHistory: true,
	patchMessageBeforeSending: msg => msg,
	shouldSyncHistoryMessage: ({ syncType }: proto.Message.IHistorySyncNotification) =>
		syncType !== proto.HistorySync.HistorySyncType.FULL,
	shouldIgnoreJid: () => false,
	linkPreviewImageThumbnailWidth: 192,
	generateHighQualityLinkPreview: false,
	enableAutoSessionRecreation: true,
	enableRecentMessageCache: true,
	appStateMacVerification: { patch: false, snapshot: false },
	countryCode: 'US',
	getMessage: async () => undefined,
	cachedGroupMetadata: async () => undefined,
	options: {},
	makeSignalRepository: makeDefaultSignalRepository
}

export const MEDIA_PATH_MAP: { [T in MediaType]?: string } = {
	image: '/mms/image',
	video: '/mms/video',
	document: '/mms/document',
	audio: '/mms/audio',
	sticker: '/mms/image',
	'thumbnail-link': '/mms/image',
	'product-catalog-image': '/product/image',
	'md-app-state': '',
	'md-msg-hist': '/mms/md-app-state',
	'biz-cover-photo': '/pps/biz-cover-photo',
	// WA Web: WAWebMmsClientFormatHashUrl
	'sticker-pack': '/mms/sticker-pack',
	'thumbnail-sticker-pack': '/mms/thumbnail-sticker-pack'
}

export const MEDIA_HKDF_KEY_MAPPING = {
	audio: 'Audio',
	document: 'Document',
	gif: 'Video',
	image: 'Image',
	ppic: '',
	product: 'Image',
	ptt: 'Audio',
	sticker: 'Image',
	video: 'Video',
	'thumbnail-document': 'Document Thumbnail',
	'thumbnail-image': 'Image Thumbnail',
	'thumbnail-video': 'Video Thumbnail',
	'thumbnail-link': 'Link Thumbnail',
	'md-msg-hist': 'History',
	'md-app-state': 'App State',
	'product-catalog-image': '',
	'payment-bg-image': 'Payment Background',
	ptv: 'Video',
	'biz-cover-photo': 'Image',
	/** WA Web: WAWebCryptoMediaTypeInfo, "WhatsApp Sticker Pack Keys" */
	'sticker-pack': 'Sticker Pack',
	/** encrypted with the pack's media key; WA Web: "WhatsApp Sticker Pack Thumbnail Keys" */
	'thumbnail-sticker-pack': 'Sticker Pack Thumbnail'
}

export type MediaType = keyof typeof MEDIA_HKDF_KEY_MAPPING

export const MEDIA_KEYS = Object.keys(MEDIA_PATH_MAP) as MediaType[]

/**
 * The type's own members, for checking one that arrives untyped. Readonly
 * because it is public and the upload guard reads it: editing it would change
 * what every caller is allowed to send.
 */
export const MEDIA_TYPES: readonly MediaType[] = Object.keys(MEDIA_HKDF_KEY_MAPPING) as MediaType[]

/** 120s timeout for history sync stall detection, matching upstream Baileys. */
export const HISTORY_SYNC_PAUSED_TIMEOUT_MS = 120_000

export const MIN_PREKEY_COUNT = 5
export const INITIAL_PREKEY_COUNT = 812
export const UPLOAD_TIMEOUT = 30_000

export const TimeMs = {
	Minute: 60 * 1000,
	Hour: 60 * 60 * 1000,
	Day: 24 * 60 * 60 * 1000,
	Week: 7 * 24 * 60 * 60 * 1000
}
