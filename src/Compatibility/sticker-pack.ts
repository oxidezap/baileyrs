import type { UploadMediaResult } from '@oxidezap/whatsapp-rust-bridge/host'
import { Boom } from '../Utils/boom.ts'
import { BufferRuntime } from '../Runtime/buffer.ts'
import { nodeMedia } from '../Runtime/node-media.ts'
import { sha256Sync } from '../Runtime/bytes.ts'
import { getStream } from '../Utils/messages-media-core.ts'
import { isJidNewsletter } from '../WABinary/jid-utils.ts'
import type { StickerPackOptions, WAMediaUpload } from '../Types/Message.ts'
import type { MediaType } from '../Defaults/index.ts'
import type { proto } from '../WAProto/runtime.ts'
import type { ILogger } from '../Utils/logger.ts'

/** WA Web: WAWebStickerPackLimits.MAX_STICKERS_PER_PACK */
export const MAX_STICKERS_PER_PACK = 60
/** WA Web drops a pack with more emojis than this (3 per sticker) */
export const MAX_STICKER_PACK_EMOJIS = MAX_STICKERS_PER_PACK * 3
/** largest file WA Web unpacks from the pack ZIP */
export const MAX_STICKER_PACK_ENTRY_BYTES = 1024 * 1024
const MAX_STICKER_PACK_SOURCE_BYTES = 16 * 1024 * 1024
const TRAY_ICON_SIZE = 252
const STICKER_SIZE = 512
const PACK_ID_REGEX = /^[A-Za-z0-9._-]{1,128}$/
const TRANSPARENT = { r: 0, g: 0, b: 0, alpha: 0 }

const isWebp = (buffer: Uint8Array): boolean =>
	buffer.length >= 12 &&
	buffer.toString() !== '' &&
	BufferRuntime.from(buffer.subarray(0, 4)).toString('latin1') === 'RIFF' &&
	BufferRuntime.from(buffer.subarray(8, 12)).toString('latin1') === 'WEBP'

const isPng = (buffer: Uint8Array): boolean =>
	buffer.length >= 8 &&
	BufferRuntime.from(buffer.subarray(0, 8)).equals(BufferRuntime.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))

const isAnimatedWebp = (buffer: Uint8Array): boolean => {
	const head = BufferRuntime.from(buffer.subarray(0, Math.min(buffer.length, 65536))).toString('latin1')
	return head.includes('ANIM')
}

type SharpFactory = (input: unknown) => {
	resize: (...args: unknown[]) => {
		webp: () => { toBuffer: () => Promise<Buffer> }
		png: () => { toBuffer: () => Promise<Buffer> }
	}
}

const loadSharp = async (): Promise<SharpFactory | undefined> => {
	try {
		const lib = (await nodeMedia.getImageProcessingLibrary()) as {
			sharp?: { default?: unknown }
		}
		return typeof lib.sharp?.default === 'function' ? (lib.sharp.default as SharpFactory) : undefined
	} catch {
		return undefined
	}
}

/**
 * Reads an input, stopping as soon as it passes `maxBytes`, or `maxWebpBytes`
 * for a WebP. A WebP sticker is sent unchanged, so it can stop at the 1 MB
 * sticker limit once the format is sniffed.
 */
const readMedia = async (
	label: string,
	media: WAMediaUpload,
	requestOptions: RequestInit | undefined,
	maxBytes: number,
	maxWebpBytes: number = maxBytes
): Promise<Buffer> => {
	const { stream } = await getStream(media, requestOptions)
	const chunks: Buffer[] = []
	let length = 0
	let limit = maxBytes
	let sniffed = false
	try {
		for await (const chunk of stream as AsyncIterable<Uint8Array>) {
			const buffer = Buffer.isBuffer(chunk) ? (chunk as Buffer) : BufferRuntime.from(chunk as Uint8Array)
			chunks.push(buffer as Buffer)
			length += buffer.length
			if (!sniffed && length >= 12) {
				sniffed = true
				if (isWebp(BufferRuntime.concat(chunks as Buffer[]))) limit = Math.min(limit, maxWebpBytes)
			}
			if (length > limit) {
				throw new Boom(`${label} is over ${limit} bytes; at most ${limit / (1024 * 1024)} MB is read`, {
					statusCode: 400
				})
			}
		}
	} finally {
		;(stream as { destroy?: () => void }).destroy?.()
	}
	return BufferRuntime.concat(chunks as Buffer[], length) as Buffer
}

let crcTable: Uint32Array | undefined
const crc32 = (data: Uint8Array): number => {
	if (!crcTable) {
		const table = new Uint32Array(256)
		for (let n = 0; n < 256; n++) {
			let c = n
			for (let k = 0; k < 8; k++) {
				c = n & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
			}
			table[n] = c >>> 0
		}
		crcTable = table
	}
	const table = crcTable
	let crc = 0xffffffff
	for (const byte of data) {
		crc = table[(crc ^ byte) & 0xff]! ^ (crc >>> 8)
	}
	return (crc ^ 0xffffffff) >>> 0
}

/** 1980-01-01, the earliest MS-DOS date a ZIP entry can carry */
const DOS_DATE = (1 << 5) | 1

/**
 * Builds a ZIP with every entry stored (not deflated): WebP and PNG files
 * are already compressed. No ZIP64, no data descriptors, no encryption
 * flag, and unique entry names, which is what WA Web unpacking accepts.
 */
export const buildStoredZip = (entries: Array<{ name: string; data: Uint8Array }>): Buffer => {
	const locals: Buffer[] = []
	const centrals: Buffer[] = []
	const names = new Set<string>()
	let offset = 0
	for (const { name, data } of entries) {
		if (names.has(name)) throw new Boom(`duplicate ZIP entry "${name}"`, { statusCode: 400 })
		names.add(name)
		const nameBytes = BufferRuntime.from(name, 'utf8') as Buffer
		const crc = crc32(data)
		const local = BufferRuntime.alloc(30) as Buffer
		local.writeUInt32LE(0x04034b50, 0)
		local.writeUInt16LE(20, 4)
		local.writeUInt16LE(0, 6)
		local.writeUInt16LE(0, 10)
		local.writeUInt16LE(DOS_DATE, 12)
		local.writeUInt32LE(crc, 14)
		local.writeUInt32LE(data.length, 18)
		local.writeUInt32LE(data.length, 22)
		local.writeUInt16LE(nameBytes.length, 26)
		local.writeUInt16LE(0, 28)
		const central = BufferRuntime.alloc(46) as Buffer
		central.writeUInt32LE(0x02014b50, 0)
		central.writeUInt16LE(20, 4)
		central.writeUInt16LE(20, 6)
		central.writeUInt16LE(0, 8)
		central.writeUInt16LE(0, 10)
		central.writeUInt16LE(DOS_DATE, 12)
		central.writeUInt32LE(crc, 16)
		central.writeUInt32LE(data.length, 20)
		central.writeUInt32LE(data.length, 24)
		central.writeUInt16LE(nameBytes.length, 28)
		central.writeUInt16LE(0, 30)
		central.writeUInt16LE(0, 32)
		central.writeUInt16LE(0, 34)
		central.writeUInt16LE(0, 36)
		central.writeUInt32LE(0, 38)
		central.writeUInt32LE(offset, 42)
		locals.push(local, nameBytes, BufferRuntime.from(data) as Buffer)
		centrals.push(central, nameBytes)
		offset += local.length + nameBytes.length + data.length
	}
	const centralDirectory = BufferRuntime.concat(centrals) as Buffer
	const end = BufferRuntime.alloc(22) as Buffer
	end.writeUInt32LE(0x06054b50, 0)
	end.writeUInt16LE(entries.length, 8)
	end.writeUInt16LE(entries.length, 10)
	end.writeUInt32LE(centralDirectory.length, 12)
	end.writeUInt32LE(offset, 16)
	return BufferRuntime.concat([...locals, centralDirectory, end]) as Buffer
}

const toStickerWebp = async (data: Buffer, index: number, sharp: SharpFactory | undefined): Promise<Buffer> => {
	if (isWebp(data)) return data
	if (!sharp) {
		throw new Boom(`sticker ${index} is not a WebP image; install sharp to convert other formats`, {
			statusCode: 400
		})
	}
	try {
		return await sharp(data)
			.resize(STICKER_SIZE, STICKER_SIZE, { fit: 'contain', background: TRANSPARENT })
			.webp()
			.toBuffer()
	} catch (error) {
		throw new Boom(`sticker ${index} could not be read as an image`, { statusCode: 400, data: error })
	}
}

const toTrayIcon = async (cover: Buffer, sharp: SharpFactory | undefined): Promise<Buffer> => {
	if (sharp) {
		try {
			return await sharp(cover)
				.resize(TRAY_ICON_SIZE, TRAY_ICON_SIZE, { fit: 'contain', background: TRANSPARENT })
				.png()
				.toBuffer()
		} catch {
			// Fall through to the PNG passthrough below, as upstream does
			// when its image library cannot convert the cover.
		}
	}
	if (isPng(cover)) return cover
	throw new Boom('the sticker pack cover must be a PNG unless sharp is installed', { statusCode: 400 })
}

const validatePack = (pack: StickerPackOptions, jid?: string): void => {
	if (jid && isJidNewsletter(jid)) {
		throw new Boom('sticker packs cannot be sent to channels', { statusCode: 400 })
	}
	if (typeof pack.name !== 'string' || !pack.name.trim()) {
		throw new Boom('a sticker pack needs a name', { statusCode: 400 })
	}
	if (typeof pack.publisher !== 'string' || !pack.publisher.trim()) {
		throw new Boom('a sticker pack needs a publisher', { statusCode: 400 })
	}
	if (!pack.cover) throw new Boom('a sticker pack needs a cover', { statusCode: 400 })
	if (!Array.isArray(pack.stickers) || !pack.stickers.length) {
		throw new Boom('a sticker pack needs at least one sticker', { statusCode: 400 })
	}
	if (pack.stickers.length > MAX_STICKERS_PER_PACK) {
		throw new Boom(`a sticker pack holds at most ${MAX_STICKERS_PER_PACK} stickers, got ${pack.stickers.length}`, {
			statusCode: 400
		})
	}
	const emojis = pack.stickers.reduce((total, sticker) => total + (sticker.emojis?.length ?? 0), 0)
	if (emojis > MAX_STICKER_PACK_EMOJIS) {
		throw new Boom(`a sticker pack holds at most ${MAX_STICKER_PACK_EMOJIS} emojis in total, got ${emojis}`, {
			statusCode: 400
		})
	}
	if (pack.packId !== undefined && !PACK_ID_REGEX.test(pack.packId)) {
		throw new Boom('packId may only use letters, digits, ".", "_" and "-", up to 128 characters', {
			statusCode: 400
		})
	}
}

export interface StickerPackPrepareOptions {
	logger?: ILogger
	jid?: string
	options?: RequestInit
	upload?: (media: Buffer, opts: { mediaType: MediaType }) => Promise<UploadMediaResult>
}

/**
 * Zips, encrypts, and uploads a sticker pack, and returns the
 * `stickerPackMessage` that points at it. Upload goes through the caller
 * upload function, because the bridge codec has no `sticker-pack` media
 * type yet. Without one, this refuses with a 501 instead of uploading the
 * pack under a wrong media type.
 */
export const prepareStickerPackMessage = async (
	pack: StickerPackOptions,
	options: StickerPackPrepareOptions
): Promise<proto.Message.IStickerPackMessage> => {
	validatePack(pack, options.jid)
	if (!options.upload) {
		throw new Boom(
			'sticker pack upload needs a custom upload function (options.upload): the bridge codec does not support the sticker-pack media type yet',
			{ statusCode: 501 }
		)
	}
	const sharp = await loadSharp().catch(() => undefined)
	const coverData = await readMedia(
		'the sticker pack cover',
		pack.cover,
		options.options,
		MAX_STICKER_PACK_SOURCE_BYTES
	)
	const webps: Buffer[] = []
	for (const [index, sticker] of pack.stickers.entries()) {
		const data = await readMedia(
			`sticker ${index}`,
			sticker.data,
			options.options,
			MAX_STICKER_PACK_SOURCE_BYTES,
			MAX_STICKER_PACK_ENTRY_BYTES
		)
		webps.push(await toStickerWebp(data, index, sharp))
	}
	const fileNames = new Map<string, number>()
	const stickers = webps.map((webp, index) => {
		if (webp.length > MAX_STICKER_PACK_ENTRY_BYTES) {
			throw new Boom(`sticker ${index} is ${webp.length} bytes; WhatsApp takes at most 1 MB per sticker`, {
				statusCode: 400
			})
		}
		const fileName = `${BufferRuntime.from(sha256Sync(webp)).toString('base64').replace(/\//g, '-')}.webp`
		const duplicateOf = fileNames.get(fileName)
		if (duplicateOf !== undefined) {
			throw new Boom(`sticker ${index} is the same image as sticker ${duplicateOf}`, { statusCode: 400 })
		}
		fileNames.set(fileName, index)
		const { emojis, accessibilityLabel } = pack.stickers[index]!
		return {
			fileName,
			isAnimated: isAnimatedWebp(webp),
			emojis: emojis ?? [],
			...(accessibilityLabel ? { accessibilityLabel } : {}),
			mimetype: 'image/webp'
		}
	})
	const stickerPackId = pack.packId ?? globalThis.crypto.randomUUID()
	const trayIconFileName = `${stickerPackId}.png`
	const trayIcon = await toTrayIcon(coverData, sharp)
	if (trayIcon.length > MAX_STICKER_PACK_ENTRY_BYTES) {
		throw new Boom('the sticker pack cover is larger than 1 MB', { statusCode: 400 })
	}
	const zip = buildStoredZip([
		...stickers.map((sticker, index) => ({ name: sticker.fileName, data: webps[index]! })),
		{ name: trayIconFileName, data: trayIcon }
	])
	const packResult = await options.upload(zip, { mediaType: 'sticker-pack' as MediaType })
	options.logger?.debug({ stickerPackId, stickers: stickers.length }, 'uploaded sticker pack')
	if (!packResult.directPath) {
		throw new Boom('the sticker pack upload returned no directPath', { statusCode: 500 })
	}
	return {
		stickerPackId,
		name: pack.name,
		publisher: pack.publisher,
		stickers,
		fileLength: packResult.fileLength ?? zip.length,
		fileSha256: packResult.fileSha256,
		fileEncSha256: packResult.fileEncSha256,
		mediaKey: packResult.mediaKey,
		directPath: packResult.directPath,
		mediaKeyTimestamp: Math.floor(Date.now() / 1000),
		...(pack.description ? { packDescription: pack.description } : {}),
		trayIconFileName,
		stickerPackSize: zip.length
	}
}
