import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { describe, it } from 'node:test'
import { makeMessageMethods } from '../Socket/messages.ts'
import type { SocketContext } from '../Socket/types.ts'
import { generateWAMessage, generateWAMessageContent } from '../Utils/messages.ts'
import { isBoom } from '../Utils/boom.ts'
import { buildStoredZip, prepareStickerPackMessage, MAX_STICKERS_PER_PACK } from '../Compatibility/sticker-pack.ts'
import {
	assertSchedulableTimestamp,
	getUnschedulableContentReason,
	getUnschedulableReason
} from '../Compatibility/scheduled-messages.ts'
import { expect } from './expect.ts'

const noopOptions = { logger: undefined, waClient: undefined as never }

describe('generateWAMessageContent interactive surfaces', () => {
	it('refuses a raw buttonsMessage with a 400', async () => {
		await assert.rejects(
			generateWAMessageContent(
				{
					buttonsMessage: {
						contentText: 'Pick one',
						buttons: [{ buttonId: 'a', buttonText: { displayText: 'A' }, type: 1 }]
					}
				} as never,
				noopOptions
			),
			error => {
				assert.ok(isBoom(error))
				assert.equal(error.output.statusCode, 400)
				assert.equal(
					error.message,
					'buttonsMessage is no longer sent; use replyButtons or interactive (native flow) instead'
				)
				return true
			}
		)
	})

	it('builds native flow buttons from interactive content', async () => {
		const m = await generateWAMessageContent(
			{
				interactive: {
					body: 'Pick a size',
					nativeFlow: {
						buttons: [
							{ type: 'quick_reply', id: 'size_s', text: 'Small' },
							{ type: 'cta_url', text: 'Open', url: 'https://example.test' },
							{ type: 'cta_call', text: 'Call', phoneNumber: '+5511' },
							{ type: 'cta_copy', text: 'Copy', code: 'X1' }
						]
					}
				}
			},
			noopOptions
		)
		const buttons = m.interactiveMessage?.nativeFlowMessage?.buttons ?? []
		expect(m.interactiveMessage?.body?.text).toBe('Pick a size')
		expect(buttons.map(b => b.name)).toEqual(['quick_reply', 'cta_url', 'cta_call', 'cta_copy'])
		expect(JSON.parse(buttons[0]?.buttonParamsJson ?? '{}')).toEqual({ display_text: 'Small', id: 'size_s' })
		expect(JSON.parse(buttons[1]?.buttonParamsJson ?? '{}')).toEqual({
			display_text: 'Open',
			url: 'https://example.test'
		})
		expect(m.interactiveMessage?.nativeFlowMessage?.messageVersion).toBe(1)
	})

	it('sends replyButtons as native flow quick replies', async () => {
		const m = await generateWAMessageContent(
			{
				replyButtons: {
					body: 'Continue?',
					buttons: [
						{ id: 'yes', text: 'Yes' },
						{ id: 'no', text: 'No' }
					]
				}
			},
			noopOptions
		)
		const buttons = m.interactiveMessage?.nativeFlowMessage?.buttons ?? []
		expect(m.interactiveMessage?.body?.text).toBe('Continue?')
		expect(buttons.map(b => JSON.parse(b.buttonParamsJson ?? '{}'))).toEqual([
			{ display_text: 'Yes', id: 'yes' },
			{ display_text: 'No', id: 'no' }
		])
	})

	it('builds template, list and native flow response content', async () => {
		const template = await generateWAMessageContent(
			{
				template: {
					body: 'Hi',
					buttons: [
						{ type: 'quick_reply', id: 'a', text: 'A' },
						{ type: 'url', text: 'Open', url: 'https://example.test' }
					]
				}
			},
			noopOptions
		)
		const buttons = template.templateMessage?.hydratedTemplate?.hydratedButtons ?? []
		expect(buttons[0]?.quickReplyButton?.id).toBe('a')
		expect(buttons[1]?.urlButton?.url).toBe('https://example.test')

		const list = await generateWAMessageContent(
			{
				list: {
					body: 'Menu',
					buttonText: 'Open',
					sections: [{ title: 'S', rows: [{ id: 'r1', title: 'Row' }] }]
				}
			},
			noopOptions
		)
		expect(list.listMessage?.sections?.[0]?.rows?.[0]?.rowId).toBe('r1')

		const response = await generateWAMessageContent(
			{ nativeFlowResponse: { name: 'galaxy_message', params: { id: 'x' }, body: 'done' } },
			noopOptions
		)
		expect(response.interactiveResponseMessage?.nativeFlowResponseMessage?.name).toBe('galaxy_message')
		expect(JSON.parse(response.interactiveResponseMessage?.nativeFlowResponseMessage?.paramsJson ?? '{}')).toEqual({
			id: 'x'
		})
	})
})

describe('scheduled send validation', () => {
	it('classifies unschedulable content', () => {
		expect(getUnschedulableReason(undefined)).toBe('the message is empty')
		expect(getUnschedulableReason({ conversation: 'hi' })).toBeUndefined()
		expect(getUnschedulableReason({ conversation: '  ' })).toBe('scheduled text cannot be empty')
		expect(getUnschedulableReason({ imageMessage: { viewOnce: true } as never })).toBe(
			'view once media cannot be scheduled'
		)
		expect(getUnschedulableReason({ audioMessage: {} as never })).toBe(
			'only text, one image or one video can be scheduled'
		)
	})

	it('generation helpers refuse scheduledTimestamp instead of ignoring it', async () => {
		await assert.rejects(
			generateWAMessageContent({ text: 'hi' }, { ...noopOptions, scheduledTimestamp: 1730003600 } as never),
			error => isBoom(error) && error.output.statusCode === 501
		)
	})

	it('classifies caller content before any media work', () => {
		const future = Math.floor(Date.now() / 1000) + 3600
		assert.equal(getUnschedulableContentReason({ text: 'hi' }), undefined)
		assert.equal(getUnschedulableContentReason({ image: Buffer.from('x') }), undefined)
		assert.equal(getUnschedulableContentReason({ video: Buffer.from('x') }), undefined)
		assert.equal(
			getUnschedulableContentReason({ audio: Buffer.from('x') }),
			'only text, one image or one video can be scheduled'
		)
		assert.equal(
			getUnschedulableContentReason({ video: Buffer.from('x'), ptv: true }),
			'only text, one image or one video can be scheduled'
		)
		assert.equal(
			getUnschedulableContentReason({ image: Buffer.from('x'), viewOnce: true } as never),
			'view once media cannot be scheduled'
		)
		assert.equal(getUnschedulableContentReason({ text: '  ' }), 'scheduled text cannot be empty')
		assert.equal(
			getUnschedulableContentReason({ delete: { remoteJid: '5511@s.whatsapp.net', id: 'x' } }),
			'only text, one image or one video can be scheduled'
		)
		void future
	})

	it('refuses a scheduled image before any media upload', async () => {
		let uploads = 0
		const logger = {
			level: 'silent',
			child: () => logger,
			trace: () => undefined,
			debug: () => undefined,
			info: () => undefined,
			warn: () => undefined,
			error: () => undefined
		}
		const client = {
			waUploadToServer: async () => {
				uploads++
				throw new Error('scheduled sends must not upload')
			},
			relayMessageBytesWithOptions: async () => {
				throw new Error('scheduled sends must not relay')
			}
		}
		const ev = Object.assign(new EventEmitter(), {
			createBufferedFunction: <A extends unknown[], R>(work: (...a: A) => Promise<R>) => work
		})
		const ctx = {
			ev,
			logger,
			fullConfig: { options: {}, emitOwnEvents: false },
			getUser: () => ({ id: '15550000000@s.whatsapp.net' }),
			getMe: () => ({ id: '15550000000@s.whatsapp.net' }),
			withClient: async <T>(operation: (client: unknown) => T | Promise<T>) => operation(client)
		} as unknown as SocketContext
		const methods = makeMessageMethods(ctx)
		const future = Math.floor(Date.now() / 1000) + 3600

		await assert.rejects(
			methods.sendMessage('15550000001@s.whatsapp.net', { image: Buffer.from('x') }, { scheduledTimestamp: future }),
			error => isBoom(error) && error.output.statusCode === 501
		)
		assert.equal(uploads, 0)
	})

	it('rejects invalid timestamps, past times, wrong chats, and broadcasts', () => {
		const future = Math.floor(Date.now() / 1000) + 3600
		assert.throws(
			() => assertSchedulableTimestamp('5511@s.whatsapp.net', 'soon' as never, {}),
			/must be a Date or a time in unix seconds/
		)
		assert.throws(
			() => assertSchedulableTimestamp('5511@s.whatsapp.net', 1000, {}),
			/can only be scheduled for a time in the future/
		)
		assert.throws(
			() => assertSchedulableTimestamp('123@newsletter', future, {}),
			/can only be scheduled in individual chats and groups/
		)
		assert.throws(
			() => assertSchedulableTimestamp('5511@s.whatsapp.net', future, { broadcast: true }),
			/cannot be scheduled/
		)
		assert.equal(assertSchedulableTimestamp('5511@s.whatsapp.net', future, {}), future)
		assert.equal(assertSchedulableTimestamp('120363@g.us', new Date(future * 1000), {}), future)
	})
})

describe('sticker packs', () => {
	const webp = Buffer.concat([
		Buffer.from('RIFF'),
		Buffer.from([16, 0, 0, 0]),
		Buffer.from('WEBP'),
		Buffer.from('VP8 '),
		Buffer.alloc(16, 1)
	])
	const png = Buffer.from(
		'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8Xw8AAwMCAO+ip1sAAAAASUVORK5CYII=',
		'base64'
	)

	it('builds a stored ZIP with local and central headers', () => {
		const zip = buildStoredZip([{ name: 'a.webp', data: webp }])
		assert.equal(zip.toString('latin1', 0, 4), 'PK\x03\x04')
		assert.ok(zip.includes(Buffer.from('a.webp')))
		assert.ok(zip.includes(Buffer.from('PK\x01\x02')))
		assert.throws(
			() =>
				buildStoredZip([
					{ name: 'a', data: webp },
					{ name: 'a', data: webp }
				]),
			/duplicate ZIP entry/
		)
	})

	it('writes the standard CRC-32 checksum into both ZIP headers', () => {
		const zip = buildStoredZip([{ name: 'check.txt', data: Buffer.from('123456789') }])
		// CRC-32 of the ASCII string "123456789" is the standard check value.
		assert.equal(zip.readUInt32LE(14), 0xcbf43926)
		const centralOffset = zip.indexOf(Buffer.from('PK\x01\x02'))
		assert.ok(centralOffset > 0)
		assert.equal(zip.readUInt32LE(centralOffset + 16), 0xcbf43926)
	})

	it('validates the pack before any upload', async () => {
		await assert.rejects(
			prepareStickerPackMessage({ name: '', publisher: 'Me', cover: png, stickers: [{ data: webp }] }, {}),
			error => isBoom(error) && error.output.statusCode === 400
		)
		await assert.rejects(
			prepareStickerPackMessage(
				{
					name: 'Cats',
					publisher: 'Me',
					cover: png,
					stickers: Array.from({ length: MAX_STICKERS_PER_PACK + 1 }, (_, i) => ({
						data: Buffer.concat([webp, Buffer.from([i])])
					}))
				},
				{}
			),
			/at most 60 stickers/
		)
	})

	it('rejects a channel recipient through the send path before any upload', async () => {
		let uploads = 0
		await assert.rejects(
			generateWAMessage(
				'120363000000000000@newsletter',
				{ stickerPack: { name: 'Cats', publisher: 'Me', cover: png, stickers: [{ data: webp }] } },
				{
					userJid: '15550000000@s.whatsapp.net',
					upload: async () => {
						uploads++
						return {
							url: 'https://example.test/pack.zip',
							directPath: '/pack.zip',
							mediaKey: new Uint8Array(32),
							fileEncSha256: new Uint8Array(32),
							fileSha256: new Uint8Array(32),
							fileLength: 0
						} as never
					}
				} as never
			),
			error => isBoom(error) && error.output.statusCode === 400
		)
		assert.equal(uploads, 0)
	})

	it('reads raw byte streams without iterating them byte by byte', async () => {
		let uploaded: Buffer | undefined
		await prepareStickerPackMessage(
			{
				name: 'Cats',
				publisher: 'Me',
				cover: { stream: new Uint8Array(png) } as never,
				stickers: [{ data: { stream: new Uint8Array(webp) } as never }]
			},
			{
				upload: async media => {
					uploaded = media
					return {
						url: 'https://example.test/pack.zip',
						directPath: '/pack.zip',
						mediaKey: new Uint8Array(32),
						fileEncSha256: new Uint8Array(32),
						fileSha256: new Uint8Array(32),
						fileLength: media.length
					} as never
				}
			}
		)
		assert.ok(uploaded)
		assert.ok((uploaded as Buffer).includes(webp))
	})

	it('uploads through the bridge client by default, thumbnail under the pack key', async () => {
		const validPng = Buffer.from(
			'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
			'base64'
		)
		const packMediaKey = new Uint8Array(32).fill(7)
		const waClient = {
			calls: [] as Array<{ mediaType: string; mediaKey?: Uint8Array }>,
			async uploadMedia(data: Uint8Array, mediaType: string, mediaKey?: Uint8Array) {
				this.calls.push({ mediaType, mediaKey })
				if (mediaType === 'sticker-pack') {
					return {
						url: 'https://example.test/pack.zip',
						directPath: '/pack.zip',
						mediaKey: packMediaKey,
						fileSha256: new Uint8Array(32).fill(1),
						fileEncSha256: new Uint8Array(32).fill(2),
						fileLength: data.length
					}
				}
				return {
					url: 'https://example.test/thumb.png',
					directPath: '/thumb.png',
					mediaKey: mediaKey ?? new Uint8Array(32),
					fileSha256: new Uint8Array(32).fill(3),
					fileEncSha256: new Uint8Array(32).fill(4),
					fileLength: data.length
				}
			}
		}
		const full = await generateWAMessage(
			'15550000001@s.whatsapp.net',
			{ stickerPack: { name: 'Cats', publisher: 'Me', cover: validPng, stickers: [{ data: validPng }] } },
			{ userJid: '15550000000@s.whatsapp.net', waClient: waClient as never }
		)

		assert.deepEqual(
			waClient.calls.map(call => call.mediaType),
			['sticker-pack', 'thumbnail-sticker-pack']
		)
		assert.equal(waClient.calls[0]?.mediaKey, undefined)
		assert.deepEqual(waClient.calls[1]?.mediaKey, packMediaKey)
		const message = full.message?.stickerPackMessage
		assert.equal(message?.directPath, '/pack.zip')
		assert.equal(message?.thumbnailDirectPath, '/thumb.png')
		assert.deepEqual([...(message?.thumbnailSha256 ?? [])], [...new Uint8Array(32).fill(3)])
		assert.deepEqual([...(message?.thumbnailEncSha256 ?? [])], [...new Uint8Array(32).fill(4)])
	})

	it('aborts the send when the preview thumbnail upload fails', async () => {
		const validPng = Buffer.from(
			'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
			'base64'
		)
		const calls: string[] = []
		const waClient = {
			uploadMedia: async (data: Uint8Array, mediaType: string) => {
				calls.push(mediaType)
				if (mediaType === 'thumbnail-sticker-pack') throw new Error('thumbnail upload exploded')
				return {
					url: 'https://example.test/pack.zip',
					directPath: '/pack.zip',
					mediaKey: new Uint8Array(32).fill(7),
					fileSha256: new Uint8Array(32).fill(1),
					fileEncSha256: new Uint8Array(32).fill(2),
					fileLength: data.length
				}
			}
		}

		await assert.rejects(
			generateWAMessage(
				'15550000001@s.whatsapp.net',
				{ stickerPack: { name: 'Cats', publisher: 'Me', cover: validPng, stickers: [{ data: validPng }] } },
				{ userJid: '15550000000@s.whatsapp.net', waClient: waClient as never }
			),
			/thumbnail upload exploded/
		)
		assert.deepEqual(calls, ['sticker-pack', 'thumbnail-sticker-pack'])
	})

	it('refuses without an upload function instead of using a wrong media type', async () => {
		await assert.rejects(
			prepareStickerPackMessage({ name: 'Cats', publisher: 'Me', cover: png, stickers: [{ data: webp }] }, {}),
			error => isBoom(error) && error.output.statusCode === 501
		)
	})

	it('zips and uploads through the caller upload function', async () => {
		let uploaded: Buffer | undefined
		let uploadedMediaType: string | undefined
		const message = await prepareStickerPackMessage(
			{
				name: 'Cats',
				publisher: 'Me',
				description: 'Cats',
				packId: 'cats-pack',
				cover: png,
				stickers: [{ data: webp, emojis: ['🐱'] }]
			},
			{
				upload: async (media, opts) => {
					uploaded = media
					uploadedMediaType = opts.mediaType
					return {
						url: 'https://example.test/pack.zip',
						directPath: '/pack.zip',
						mediaKey: new Uint8Array(32),
						fileEncSha256: new Uint8Array(32),
						fileSha256: new Uint8Array(32),
						fileLength: media.length
					} as never
				}
			}
		)
		expect(uploadedMediaType).toBe('sticker-pack')
		assert.ok(uploaded)
		assert.equal((uploaded as Buffer).toString('latin1', 0, 4), 'PK\x03\x04')
		expect(message.stickerPackId).toBe('cats-pack')
		expect(message.trayIconFileName).toBe('cats-pack.png')
		expect((message.stickers?.[0]?.fileName ?? '').endsWith('.webp')).toBe(true)
		expect(message.stickers?.[0]?.emojis).toEqual(['🐱'])
		expect(message.packDescription).toBe('Cats')
	})
})
