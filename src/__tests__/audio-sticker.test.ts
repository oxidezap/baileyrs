import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { describe, it } from 'node:test'
import { decodeProto, type UploadMediaResult, type WasmWhatsAppClient } from '@oxidezap/whatsapp-rust-bridge'
import { makeMessageMethods } from '../Socket/messages.ts'
import type { SocketContext } from '../Socket/types.ts'
import { WAProto, type WAMessage } from '../Types/index.ts'
import {
	assertMediaContent,
	downloadContentFromMessage,
	downloadMediaMessage,
	extractMessageContent,
	generateForwardMessageContent,
	generateWAMessage,
	generateWAMessageContent,
	normalizeMessageContent,
	prepareWAMessageMedia
} from '../Utils/messages-core.ts'

const stickerBytes = Buffer.from('RIFF\x00\x00\x00\x00WEBP')
const audioBytes = Buffer.from('OggS\x00\x02\x00\x00')

const fakeUpload = (kind: string): UploadMediaResult => ({
	url: `https://mmg.whatsapp.net/d/f/${kind}.enc`,
	directPath: `/v/t62.${kind}/123`,
	mediaKey: new Uint8Array(32).fill(kind === 'sticker' ? 1 : 2),
	fileEncSha256: new Uint8Array(32).fill(kind === 'sticker' ? 3 : 4),
	fileSha256: new Uint8Array(32).fill(kind === 'sticker' ? 5 : 6),
	fileLength: kind === 'sticker' ? stickerBytes.length : audioBytes.length
})

const makeMockClient = (opts?: { onDownload?: (mediaType: string) => Uint8Array }) => {
	const uploadedTypes: string[] = []
	const downloadedTypes: string[] = []
	const relayed: Uint8Array[] = []
	const downloadedPayload = (mediaType: string) => {
		downloadedTypes.push(mediaType)
		return opts?.onDownload?.(mediaType) ?? (mediaType === 'audio' ? audioBytes : stickerBytes)
	}
	const client = {
		uploadMedia: async (buf: Uint8Array, mediaType: string) => {
			if (mediaType === 'sticker') assert.deepEqual(Buffer.from(buf), stickerBytes)
			else if (mediaType === 'audio') assert.deepEqual(Buffer.from(buf), audioBytes)
			uploadedTypes.push(mediaType)
			return fakeUpload(mediaType)
		},
		downloadMedia: async (_p: string, _k: Uint8Array, _s: Uint8Array, _e: Uint8Array, _l: number, mediaType: string) =>
			downloadedPayload(mediaType),
		downloadMediaStream: (_p: string, _k: Uint8Array, _s: Uint8Array, _e: Uint8Array, _l: number, mediaType: string) =>
			new ReadableStream({
				start(controller) {
					controller.enqueue(downloadedPayload(mediaType))
					controller.close()
				}
			}),
		relayMessageBytesWithOptions: async (_jid: string, bytes: Uint8Array, messageId: string) => {
			relayed.push(bytes)
			return messageId
		},
		requestMediaReupload: async (_id: string, _jid: string, mediaKey: Uint8Array) => `/reupload/${mediaKey[0]}`
	} as unknown as WasmWhatsAppClient

	const noop = () => undefined
	const logger = { level: 'silent', child: () => logger, trace: noop, debug: noop, info: noop, warn: noop, error: noop }
	const ctx = {
		ev: Object.assign(new EventEmitter(), {
			createBufferedFunction: <Args extends unknown[], Result>(work: (...args: Args) => Promise<Result>) => work
		}),
		logger,
		fullConfig: { options: {}, emitOwnEvents: false },
		getUser: () => ({ id: '15550000000@s.whatsapp.net', lid: '100000000000000@lid' }),
		getMe: () => ({ id: '15550000000@s.whatsapp.net', lid: '100000000000000@lid' }),
		withClient: async <T>(operation: (c: WasmWhatsAppClient) => T | Promise<T>) => operation(client)
	} as unknown as SocketContext

	return { client, ctx, uploadedTypes, downloadedTypes, relayed }
}

describe('audio sticker high-level support', () => {
	it('uploads sticker and audio track via prepareWAMessageMedia and wraps in audioStickerMessage', async () => {
		const { client, uploadedTypes } = makeMockClient()
		const msg = await prepareWAMessageMedia(
			{
				sticker: stickerBytes,
				isAnimated: true,
				audio: {
					media: audioBytes,
					mimetype: 'audio/mp4',
					seconds: 4,
					ptt: false
				}
			},
			{ waClient: client }
		)

		assert.deepEqual(uploadedTypes.toSorted(), ['audio', 'sticker'])
		const inner = msg.audioStickerMessage?.message?.stickerMessage
		assert.ok(inner, 'audioStickerMessage.message.stickerMessage must be populated')
		assert.equal(inner.isAnimated, true)
		assert.equal(inner.mimetype, 'image/webp')
		assert.equal(inner.directPath, '/v/t62.sticker/123')
		assert.equal(inner.audioMessage?.mimetype, 'audio/mp4')
		assert.equal(inner.audioMessage?.seconds, 4)
		assert.equal(inner.audioMessage?.directPath, '/v/t62.audio/123')
	})

	it('preserves an explicit PTT waveform with native and callback uploads', async () => {
		const { client } = makeMockClient()
		const waveform = Uint8Array.of(10, 50, 80)
		for (const callbackUpload of [false, true]) {
			const msg = await prepareWAMessageMedia(
				{ sticker: stickerBytes, audio: { media: audioBytes, seconds: 3, ptt: true, waveform } },
				{
					waClient: client,
					upload: callbackUpload ? (_, { mediaType }) => Promise.resolve(fakeUpload(mediaType)) : undefined
				}
			)
			assert.deepEqual(msg.audioStickerMessage?.message?.stickerMessage?.audioMessage?.waveform, waveform)
		}
	})

	it('does not leak mediaTypeOverride onto the accompanying audio upload', async () => {
		const { client, uploadedTypes } = makeMockClient()
		await prepareWAMessageMedia(
			{ sticker: stickerBytes, audio: audioBytes },
			{ waClient: client, mediaTypeOverride: 'sticker' }
		)
		assert.deepEqual(uploadedTypes.toSorted(), ['audio', 'sticker'])
	})

	it('treats { sticker, audio: undefined } as a plain stickerMessage', async () => {
		const { client, uploadedTypes } = makeMockClient()
		const msg = await prepareWAMessageMedia({ sticker: stickerBytes, audio: undefined }, { waClient: client })
		assert.deepEqual(uploadedTypes, ['sticker'])
		assert.ok(msg.stickerMessage)
		assert.equal(msg.audioStickerMessage, null)
	})

	it('attaches contextInfo, mentions, quoted, and ephemeralExpiration onto the inner stickerMessage', async () => {
		const { client } = makeMockClient()
		const content = await generateWAMessageContent(
			{
				sticker: stickerBytes,
				audio: audioBytes,
				mentions: ['15551111111@s.whatsapp.net'],
				contextInfo: { forwardingScore: 2, isForwarded: true }
			} as Parameters<typeof generateWAMessageContent>[0],
			{ waClient: client }
		)
		const innerFromContent = content.audioStickerMessage?.message?.stickerMessage
		assert.deepEqual(innerFromContent?.contextInfo?.mentionedJid, ['15551111111@s.whatsapp.net'])
		assert.equal(innerFromContent?.contextInfo?.forwardingScore, 2)

		const quoted: WAMessage = {
			key: { remoteJid: '15552222222@s.whatsapp.net', id: '3EB0QUOTED', fromMe: false },
			message: { conversation: 'hi' }
		}
		const full = await generateWAMessage(
			'15552222222@s.whatsapp.net',
			{ sticker: stickerBytes, audio: audioBytes },
			{
				waClient: client,
				userJid: '15550000000@s.whatsapp.net',
				quoted,
				ephemeralExpiration: 86_400
			}
		)
		const inner = full.message?.audioStickerMessage?.message?.stickerMessage
		assert.equal(inner?.contextInfo?.stanzaId, '3EB0QUOTED')
		assert.equal(inner?.contextInfo?.expiration, 86_400)
	})

	it('sends audioStickerMessage on the wire via sendMessage without stripping the wrapper', async () => {
		const { ctx, relayed, uploadedTypes } = makeMockClient()
		const fullMsg = await makeMessageMethods(ctx).sendMessage('15552222222@s.whatsapp.net', {
			sticker: stickerBytes,
			audio: audioBytes
		})

		assert.deepEqual(uploadedTypes.toSorted(), ['audio', 'sticker'])
		assert.equal(relayed.length, 1)
		const decoded = decodeProto('Message', relayed[0]!) as unknown as {
			audioStickerMessage?: {
				message?: {
					stickerMessage?: {
						directPath?: string
						audioMessage?: { directPath?: string; mimetype?: string }
					}
				}
			}
		}
		assert.equal(decoded.audioStickerMessage?.message?.stickerMessage?.directPath, '/v/t62.sticker/123')
		assert.equal(decoded.audioStickerMessage?.message?.stickerMessage?.audioMessage?.directPath, '/v/t62.audio/123')
		assert.equal(decoded.audioStickerMessage?.message?.stickerMessage?.audioMessage?.mimetype, 'audio/ogg; codecs=opus')
		assert.ok(fullMsg.message?.audioStickerMessage?.message?.stickerMessage?.audioMessage)
	})

	it('preserves audioStickerMessage and StickerMessage.audioMessage across WAProto.fromObject/toObject/encode/decode', () => {
		const input = {
			audioStickerMessage: {
				message: {
					stickerMessage: {
						...fakeUpload('sticker'),
						mimetype: 'image/webp',
						audioMessage: { ...fakeUpload('audio'), mimetype: 'audio/ogg; codecs=opus', seconds: 3 }
					}
				}
			}
		}
		const obj = WAProto.Message.fromObject(input)
		assert.equal(obj.audioStickerMessage?.message?.stickerMessage?.audioMessage?.seconds, 3)
		const decoded = WAProto.Message.decode(WAProto.Message.encode(obj).finish())
		assert.equal(decoded.audioStickerMessage?.message?.stickerMessage?.directPath, '/v/t62.sticker/123')
		assert.equal(decoded.audioStickerMessage?.message?.stickerMessage?.audioMessage?.directPath, '/v/t62.audio/123')
		assert.equal(decoded.audioStickerMessage?.message?.stickerMessage?.audioMessage?.seconds, 3)
		const plain = WAProto.Message.toObject(decoded, { longs: Number })
		assert.equal(plain.audioStickerMessage?.message?.stickerMessage?.audioMessage?.fileLength, audioBytes.length)
	})

	it('unwraps audioStickerMessage for normalizeMessageContent, extractMessageContent, assertMediaContent, download, and forward', async () => {
		const { client, downloadedTypes } = makeMockClient()
		const built = await prepareWAMessageMedia({ sticker: stickerBytes, audio: audioBytes }, { waClient: client })
		const normalized = normalizeMessageContent(built)
		assert.ok(normalized?.stickerMessage?.audioMessage)
		assert.equal(extractMessageContent(built)?.stickerMessage?.directPath, '/v/t62.sticker/123')
		assert.equal(assertMediaContent(built).directPath, '/v/t62.sticker/123')

		const incoming: WAMessage = {
			key: { remoteJid: '15552222222@s.whatsapp.net', id: '3EB0INBOUND', fromMe: false },
			message: built
		}
		const downloadedSticker = await downloadMediaMessage(incoming, 'buffer', {}, { waClient: client })
		assert.deepEqual(downloadedSticker, stickerBytes)

		const audioStream = await downloadContentFromMessage(normalized!.stickerMessage!.audioMessage!, 'audio', {
			client
		})
		const chunks: Buffer[] = []
		for await (const chunk of audioStream) chunks.push(Buffer.from(chunk))
		assert.deepEqual(Buffer.concat(chunks), audioBytes)
		assert.deepEqual(downloadedTypes, ['sticker', 'audio'])

		const forwarded = generateForwardMessageContent(incoming)
		assert.ok(forwarded.audioStickerMessage?.message?.stickerMessage?.audioMessage)
		assert.equal(forwarded.audioStickerMessage?.message?.stickerMessage?.contextInfo?.isForwarded, true)
	})

	it('auto-unwraps FutureProofMessage wrappers derived from the schema', () => {
		const nested = {
			ephemeralMessage: {
				message: {
					spoilerMessage: {
						message: {
							acp2SettingMessage: {
								message: { conversation: 'unwrapped' }
							}
						}
					}
				}
			}
		}
		assert.deepEqual(normalizeMessageContent(nested), { conversation: 'unwrapped' })
		assert.deepEqual(extractMessageContent(nested), { conversation: 'unwrapped' })
		const decoded = WAProto.Message.decode(WAProto.Message.encode(WAProto.Message.fromObject(nested)).finish())
		assert.equal(normalizeMessageContent(decoded)?.conversation, 'unwrapped')
	})

	it('preserves baseline wrapper selection precedence regardless of object key order', () => {
		const content = {
			viewOnceMessage: {},
			ephemeralMessage: { message: { conversation: 'keep' } },
			audioStickerMessage: { message: { conversation: 'bridge' } }
		}
		assert.deepEqual(normalizeMessageContent(content), { conversation: 'keep' })
	})

	it('unwraps non-enumerable fields and fields on custom prototypes', () => {
		const message = { conversation: 'wrapped' }
		const envelope = { conversation: 'outer' }
		Object.defineProperty(envelope, 'audioStickerMessage', { value: { message } })
		assert.equal(normalizeMessageContent(envelope), message)
		const inherited = {}
		Object.setPrototypeOf(inherited, envelope)
		assert.equal(normalizeMessageContent(inherited), message)
	})

	it('refreshes both media paths without overlapping reuploads for the same message', async () => {
		const { ctx, client } = makeMockClient()
		const pending = new Set<string>()
		const reupload = client.requestMediaReupload
		client.requestMediaReupload = async (id, ...args) => {
			assert.equal(pending.has(id), false, 'conflicting reupload for the same message ID')
			pending.add(id)
			try {
				return await reupload(id, ...args)
			} finally {
				pending.delete(id)
			}
		}
		const built = await prepareWAMessageMedia({ sticker: stickerBytes, audio: audioBytes }, { waClient: client })
		const msg: WAMessage = {
			key: { remoteJid: '15552222222@s.whatsapp.net', id: '3EB0REUPLOAD', fromMe: true },
			message: built
		}
		const updated = await makeMessageMethods(ctx).updateMediaMessage(msg)
		const inner = updated.message?.audioStickerMessage?.message?.stickerMessage
		assert.equal(inner?.directPath, '/reupload/1')
		assert.equal(inner?.audioMessage?.directPath, '/reupload/2')
	})
})
