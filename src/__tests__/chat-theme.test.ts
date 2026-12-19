/**
 * Shared chat themes. Explicit Baileyrs extension over the bridge theme
 * operations: preset and custom sets, clear, validation before any
 * upload or bridge call, and the additive dispatcher event.
 */

import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { describe, it } from 'node:test'
import { encodeMessageWireBatch, encodeProto } from '@oxidezap/whatsapp-rust-bridge'
import { makeChatThemeMethods } from '../Socket/chat-theme.ts'
import { makeWithClient } from '../Socket/client-operations.ts'
import { makeEventHandlers } from '../Socket/events.ts'
import type { SocketContext } from '../Socket/types.ts'
import type { ChatThemeUpdate } from '../Types/ChatTheme.ts'
import { isBoom } from '../Utils/boom.ts'

const setup = (client: Record<string, unknown>) => {
	const ev = new EventEmitter()
	const logger = {
		level: 'silent',
		child: () => logger,
		trace: () => undefined,
		debug: () => undefined,
		info: () => undefined,
		warn: () => undefined,
		error: () => undefined
	}
	const ctx = {
		ev: ev as unknown as SocketContext['ev'],
		logger,
		fullConfig: {},
		ws: new EventEmitter(),
		getUser: () => undefined,
		getMe: () => undefined,
		setUser: () => {},
		reportUnexpectedError: () => {},
		withClient: async <T>(operation: (client: unknown) => T | Promise<T>) => operation(client)
	} as unknown as SocketContext
	return { methods: makeChatThemeMethods(ctx), ctx, ev }
}

const DM = '15550000001@s.whatsapp.net'
const GROUP = '120363000000000001@g.us'

describe('shared chat themes', () => {
	it('sets a preset solid theme through the bridge', async () => {
		const calls: Array<{ method: string; args: unknown[] }> = []
		const { methods } = setup({
			setChatTheme: async (...args: unknown[]) => {
				calls.push({ method: 'setChatTheme', args })
			}
		})

		await methods.setChatTheme(DM, {
			colorSchemeId: 'Royal-Blue@Tonal',
			wallpaper: {
				kind: 'solid',
				backgroundLightArgb: 0xffffffff,
				backgroundDarkArgb: 0xff000000,
				doodleEnabled: true
			}
		})

		assert.deepEqual(calls, [
			{
				method: 'setChatTheme',
				args: [
					DM,
					{
						colorSchemeId: 'Royal-Blue@Tonal',
						wallpaper: {
							kind: 'solid',
							backgroundLightArgb: 0xffffffff,
							backgroundDarkArgb: 0xff000000,
							doodleEnabled: true
						}
					}
				]
			}
		])
	})

	it('routes a custom image to the upload operation only', async () => {
		const calls: Array<{ method: string; args: unknown[] }> = []
		const { methods } = setup({
			setChatTheme: async (...args: unknown[]) => {
				calls.push({ method: 'setChatTheme', args })
			},
			setChatThemeCustomImage: async (...args: unknown[]) => {
				calls.push({ method: 'setChatThemeCustomImage', args })
			}
		})
		const image = new Uint8Array([1, 2, 3])

		await methods.setChatTheme(GROUP, {
			colorSchemeId: 'Emerald',
			wallpaper: { kind: 'custom', image, dimLevel: 0.25 }
		})

		assert.deepEqual(calls, [{ method: 'setChatThemeCustomImage', args: [GROUP, image, 'Emerald', 0.25] }])
	})

	it('clears the shared theme', async () => {
		const calls: unknown[] = []
		const { methods } = setup({
			clearChatTheme: async (jid: string) => {
				calls.push(jid)
			}
		})
		await methods.clearChatTheme(GROUP)
		assert.deepEqual(calls, [GROUP])
	})

	it('refuses bad input before any bridge call', async () => {
		let calls = 0
		const counting = async () => {
			calls++
		}
		const { methods } = setup({
			setChatTheme: counting,
			clearChatTheme: counting,
			setChatThemeCustomImage: counting
		})

		const expect400 = async (run: () => Promise<void>) => {
			await assert.rejects(run, error => {
				assert.ok(isBoom(error))
				assert.equal(error.output.statusCode, 400)
				return true
			})
		}

		await expect400(() => methods.setChatTheme('123@newsletter', { colorSchemeId: 'Emerald' }))
		await expect400(() => methods.setChatTheme(DM, {}))
		await expect400(() => methods.setChatTheme(DM, { colorSchemeId: '  ' }))
		await expect400(() =>
			methods.setChatTheme(DM, { wallpaper: { kind: 'stock', stockImageId: '00002', dimLevel: 2 } })
		)
		await expect400(() =>
			methods.setChatTheme(DM, {
				wallpaper: { kind: 'custom', image: new Uint8Array([1]), dimLevel: 1 + Number.EPSILON }
			})
		)
		await expect400(() => methods.setChatTheme(DM, { wallpaper: { kind: 'custom', image: new Uint8Array() } }))
		await expect400(() =>
			methods.setChatTheme(DM, {
				wallpaper: { kind: 'solid', backgroundLightArgb: -1, backgroundDarkArgb: 0, doodleEnabled: true }
			})
		)
		await expect400(() => methods.clearChatTheme('status@broadcast'))
		await expect400(() => methods.setChatTheme(DM, { wallpaper: null } as never))
		await expect400(() => methods.setChatTheme(1234 as never, { colorSchemeId: 'Emerald' }))
		await expect400(() => methods.setChatTheme(DM, { wallpaper: {} as never }))
		await expect400(() => methods.setChatTheme(DM, { wallpaper: { kind: 'bogus' } as never }))
		assert.equal(calls, 0)
	})

	it('refuses with a 501 when the installed bridge has no theme operations', async () => {
		const { methods } = setup({})
		await assert.rejects(methods.setChatTheme(DM, { colorSchemeId: 'Emerald' }), error => {
			assert.ok(isBoom(error))
			assert.equal(error.output.statusCode, 501)
			return true
		})
		await assert.rejects(methods.clearChatTheme(DM), error => {
			assert.ok(isBoom(error))
			assert.equal(error.output.statusCode, 501)
			return true
		})
	})

	it('dispatches one chat-theme.update and keeps normal messages flowing', async () => {
		const logger = { trace() {}, debug() {}, info() {}, warn() {}, error() {}, child: () => logger }
		const client = { sendPresence: async () => {} }
		const ctx: SocketContext = {
			ev: new EventEmitter() as unknown as SocketContext['ev'],
			logger: logger as never,
			fullConfig: {} as never,
			ws: new EventEmitter(),
			getUser: () => undefined,
			getMe: () => undefined,
			setUser: () => {},
			reportUnexpectedError: () => assert.fail('unexpected error'),
			withClient: makeWithClient(() => Promise.resolve(client as never))
		}
		const updates: ChatThemeUpdate[] = []
		const upsertIds: string[] = []
		ctx.ev.on('chat-theme.update', update => updates.push(update))
		ctx.ev.on('messages.upsert', payload => {
			for (const message of payload.messages) if (message.key.id) upsertIds.push(message.key.id)
		})

		const handlers = makeEventHandlers(ctx, {})
		const fileEncSha256 = new Uint8Array(32).fill(7)
		const fileSha256 = new Uint8Array(32).fill(9)
		const emitTheme = (hashes: { file_enc_sha256: unknown; file_sha256: unknown }) =>
			handlers.onEvent?.({
				type: 'chat_theme_update',
				data: {
					chat: { server: 'g.us', user: '120363000000000001' },
					sender: { server: 's.whatsapp.net', user: '15550000001' },
					message_id: 'theme-1',
					timestamp: 1700000000,
					setting_timestamp_ms: 1700000000123,
					clear_theme: false,
					theme: {
						color_scheme_id: 'Emerald',
						wallpaper: {
							Custom: {
								direct_path: '/v/test',
								media_key: new Uint8Array(32),
								file_enc_sha256: hashes.file_enc_sha256,
								file_sha256: hashes.file_sha256,
								dim_level: 0.5
							}
						}
					},
					is_from_me: false
				}
			} as never)
		emitTheme({ file_enc_sha256: fileEncSha256, file_sha256: fileSha256 })

		assert.equal(updates.length, 1)
		assert.deepEqual(upsertIds, [])
		const update = updates[0]!
		assert.equal(update.chatJid, GROUP)
		assert.equal(update.senderJid, DM)
		assert.equal(update.messageId, 'theme-1')
		assert.equal(update.timestamp.getTime(), 1700000000000)
		assert.equal(update.settingTimestampMs, 1700000000123)
		assert.equal(update.clearTheme, false)
		assert.equal(update.theme?.colorSchemeId, 'Emerald')
		const wallpaper = update.theme?.wallpaper
		assert.equal(wallpaper?.kind, 'custom')
		if (wallpaper?.kind === 'custom') {
			assert.equal(wallpaper.directPath, '/v/test')
			assert.equal(wallpaper.fileEncSha256, fileEncSha256)
			assert.equal(wallpaper.fileSha256, fileSha256)
			assert.equal('mediaKey' in wallpaper, false)
		}

		// Array-shaped hashes from other serializers normalize the same
		// way, without copying a byte array that is already typed.
		emitTheme({ file_enc_sha256: [...fileEncSha256], file_sha256: [...fileSha256] })
		assert.equal(updates.length, 2)
		const rebound = updates[1]?.theme?.wallpaper
		assert.equal(rebound?.kind, 'custom')
		if (rebound?.kind === 'custom') {
			assert.ok(rebound.fileEncSha256 instanceof Uint8Array)
			assert.deepEqual([...rebound.fileEncSha256], [...fileEncSha256])
			assert.ok(rebound.fileSha256 instanceof Uint8Array)
			assert.deepEqual([...rebound.fileSha256], [...fileSha256])
			assert.deepEqual(Object.keys(rebound).toSorted(), [
				'dimLevel',
				'directPath',
				'fileEncSha256',
				'fileSha256',
				'kind'
			])
		}

		// A normal message still flows through the same dispatcher,
		// exactly once, alongside the theme updates.
		handlers.onMessageBatch?.(
			encodeMessageWireBatch([
				{
					payload: encodeProto('Message', { conversation: 'NORMAL-1' }),
					info: {
						chat: DM,
						sender: DM,
						isGroup: false,
						isFromMe: false,
						id: 'NORMAL-1',
						timestamp: 1700000001,
						pushName: 'Foo',
						isViewOnce: false,
						isOffline: false
					}
				}
			])
		)
		assert.deepEqual(upsertIds, ['NORMAL-1'])
		assert.equal(updates.length, 2)
	})
})
