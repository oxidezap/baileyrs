import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { initWasmEngine } from '@oxidezap/whatsapp-rust-bridge'
import { generateWAMessageContent } from '../Utils/messages.ts'
import { isBoom } from '../Utils/boom.ts'
import { buildStoredZip, prepareStickerPackMessage, MAX_STICKERS_PER_PACK } from '../Compatibility/sticker-pack.ts'
import {
	decryptConditionalRevealMessage,
	encryptScheduledMessage,
	forgetScheduledMessage,
	getUnschedulableReason,
	pendingScheduledMessageCacheKey,
	rememberScheduledMessage,
	resolveScheduledMessageCache,
	sentScheduledMessageCacheKey
} from '../Compatibility/scheduled-messages.ts'
import { expect } from './expect.ts'

initWasmEngine()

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

describe('scheduled message wrapping', () => {
	it('round-trips a wrapped message through its reveal key', async () => {
		const scheduled = encryptScheduledMessage({ conversation: 'later' })
		expect(scheduled.wrapped.conditionalRevealMessage?.revealKeyId).toBe(scheduled.revealKeyId)
		expect(scheduled.wrapped.messageContextInfo?.messageSecret).toEqual(scheduled.messageSecret)

		const revealed = decryptConditionalRevealMessage(scheduled.wrapped.conditionalRevealMessage!, scheduled.revealKey)
		expect(revealed.conversation).toBe('later')
		expect(revealed.messageContextInfo?.messageSecret).toEqual(scheduled.messageSecret)
	})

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

	it('cache records resolve, remember, and forget by reveal key', async () => {
		const owner = {}
		const cache = resolveScheduledMessageCache({}, owner)
		assert.equal(resolveScheduledMessageCache({}, owner), cache)
		const scheduled = encryptScheduledMessage({ conversation: 'later' })
		await rememberScheduledMessage(cache, { remoteJid: '5511@s.whatsapp.net', id: 'SCHED-1' }, scheduled, 1730003600)
		assert.equal(await cache.get(sentScheduledMessageCacheKey('5511@s.whatsapp.net', 'SCHED-1')), scheduled.revealKeyId)
		assert.ok(await cache.get(pendingScheduledMessageCacheKey(scheduled.revealKeyId)))
		await forgetScheduledMessage(cache, scheduled.revealKeyId, {
			remoteJid: '5511@s.whatsapp.net',
			id: 'SCHED-1'
		})
		assert.equal(await cache.get(pendingScheduledMessageCacheKey(scheduled.revealKeyId)), undefined)
		assert.equal(await cache.get(sentScheduledMessageCacheKey('5511@s.whatsapp.net', 'SCHED-1')), undefined)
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
