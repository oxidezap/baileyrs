import { Boom } from '../Utils/boom.ts'
import { jidDecode, jidNormalizedUser } from '../WABinary/jid-utils.ts'
import type { ChatTheme, ChatWallpaper } from '../Types/ChatTheme.ts'
import type { SocketContext } from './types.ts'

type PresetWallpaper = Exclude<ChatWallpaper, { kind: 'custom' }>

interface ChatThemeBridge {
	setChatTheme(jid: string, theme: { colorSchemeId?: string; wallpaper?: PresetWallpaper }): Promise<void>
	clearChatTheme(jid: string): Promise<void>
	setChatThemeCustomImage(jid: string, image: Uint8Array, colorSchemeId?: string, dimLevel?: number): Promise<void>
}

const requireChatThemeBridge = (client: unknown, required: ReadonlyArray<keyof ChatThemeBridge>): ChatThemeBridge => {
	const candidate = client as Partial<ChatThemeBridge>
	if (required.some(method => typeof candidate[method] !== 'function')) {
		throw new Boom('chat theme operations are not available yet: the installed bridge does not expose them', {
			statusCode: 501
		})
	}
	return candidate as ChatThemeBridge
}

// Shared themes exist only for DMs and groups. Anything else is refused
// before any bridge call, so a bad target never reaches an upload.
const requireThemeChat = (jid: string): string => {
	if (typeof jid !== 'string') {
		throw new Boom('shared chat themes require a DM or group JID', { statusCode: 400 })
	}
	const chat = /^[^@\s]+@[^@\s]+$/.test(jid) && jidDecode(jid)?.user ? jidNormalizedUser(jid) : undefined
	const server = chat ? jidDecode(chat)?.server : undefined
	const isDm = server === 's.whatsapp.net' || server === 'lid' || server === 'hosted' || server === 'hosted.lid'
	if (!chat || (!isDm && server !== 'g.us')) {
		throw new Boom('shared chat themes require a DM or group JID', { statusCode: 400 })
	}
	return chat
}

const requireNonBlank = (value: unknown, field: string): string => {
	if (typeof value !== 'string' || !value.trim()) {
		throw new Boom(`setChatTheme: ${field} must be a non-empty string`, { statusCode: 400 })
	}
	return value
}

const validateDimLevel = (value: unknown): number | undefined => {
	if (value === undefined) return undefined
	if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 1) {
		throw new Boom('setChatTheme: dimLevel must be a finite number between 0 and 1', { statusCode: 400 })
	}
	return value
}

const validateArgb = (value: unknown, field: string): number => {
	if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > 0xffffffff) {
		throw new Boom(`setChatTheme: ${field} must be a 32-bit ARGB integer`, { statusCode: 400 })
	}
	return value
}

const validateWallpaper = (wallpaper: ChatWallpaper): void => {
	if (!wallpaper || typeof wallpaper !== 'object') {
		throw new Boom('setChatTheme: wallpaper must be an object', { statusCode: 400 })
	}
	switch (wallpaper.kind) {
		case 'default':
			if (typeof wallpaper.doodleEnabled !== 'boolean') {
				throw new Boom('setChatTheme: doodleEnabled must be a boolean', { statusCode: 400 })
			}
			return
		case 'solid':
			validateArgb(wallpaper.backgroundLightArgb, 'backgroundLightArgb')
			validateArgb(wallpaper.backgroundDarkArgb, 'backgroundDarkArgb')
			if (typeof wallpaper.doodleEnabled !== 'boolean') {
				throw new Boom('setChatTheme: doodleEnabled must be a boolean', { statusCode: 400 })
			}
			if (wallpaper.doodleLightArgb !== undefined) validateArgb(wallpaper.doodleLightArgb, 'doodleLightArgb')
			if (wallpaper.doodleDarkArgb !== undefined) validateArgb(wallpaper.doodleDarkArgb, 'doodleDarkArgb')
			return
		case 'stock':
			requireNonBlank(wallpaper.stockImageId, 'stockImageId')
			validateDimLevel(wallpaper.dimLevel)
			return
		case 'animated':
			requireNonBlank(wallpaper.animatedWallpaperId, 'animatedWallpaperId')
			validateDimLevel(wallpaper.dimLevel)
			return
		case 'custom':
			if (!(wallpaper.image instanceof Uint8Array) || wallpaper.image.length === 0) {
				throw new Boom('setChatTheme: custom wallpaper image must be non-empty bytes', { statusCode: 400 })
			}
			validateDimLevel(wallpaper.dimLevel)
			return
		default:
			throw new Boom('setChatTheme: wallpaper kind must be default, solid, stock, animated, or custom', {
				statusCode: 400
			})
	}
}

/**
 * Shared chat theme methods. Explicit Baileyrs extension: upstream
 * Baileys 7.2.4 exposes no setter, clear, or dedicated event for shared
 * themes, so these names are additive and excluded from parity counts.
 */
export const makeChatThemeMethods = (ctx: SocketContext) => ({
	setChatTheme: async (jid: string, theme: ChatTheme): Promise<void> => {
		const chat = requireThemeChat(jid)
		if (!theme || typeof theme !== 'object') {
			throw new Boom('setChatTheme: theme must be an object', { statusCode: 400 })
		}
		const colorSchemeId =
			theme.colorSchemeId !== undefined ? requireNonBlank(theme.colorSchemeId, 'colorSchemeId') : undefined
		if (theme.wallpaper !== undefined) validateWallpaper(theme.wallpaper)
		if (!colorSchemeId && !theme.wallpaper) {
			throw new Boom('setChatTheme: theme must carry a colorSchemeId or a wallpaper', { statusCode: 400 })
		}

		await ctx.withClient(async client => {
			if (theme.wallpaper?.kind === 'custom') {
				const bridge = requireChatThemeBridge(client, ['setChatThemeCustomImage'])
				await bridge.setChatThemeCustomImage(chat, theme.wallpaper.image, colorSchemeId, theme.wallpaper.dimLevel)
				return
			}
			const bridge = requireChatThemeBridge(client, ['setChatTheme'])
			await bridge.setChatTheme(chat, {
				...(colorSchemeId ? { colorSchemeId } : {}),
				...(theme.wallpaper ? { wallpaper: theme.wallpaper as PresetWallpaper } : {})
			})
		})
	},

	clearChatTheme: async (jid: string): Promise<void> => {
		const chat = requireThemeChat(jid)
		await ctx.withClient(async client => {
			const bridge = requireChatThemeBridge(client, ['clearChatTheme'])
			await bridge.clearChatTheme(chat)
		})
	}
})
