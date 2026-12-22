/**
 * Shared chat themes. This is an explicit Baileyrs extension, not part of
 * upstream Baileys 7.2.4 parity: upstream exposes no setter, clear, or
 * dedicated event for shared themes. It exists for parity counting only
 * as a documented local addition.
 *
 * A shared theme applies to everyone in a DM or group. Either half may
 * be set alone, and what receivers do with an omitted half is not
 * verified against a live client, so set both halves for a deterministic
 * result. Color scheme IDs are opaque strings from the official
 * clients, such as `"Default-Blue@Minimal"`.
 */
export type ChatWallpaper =
	| { kind: 'default'; doodleEnabled: boolean }
	| {
			kind: 'solid'
			backgroundLightArgb: number
			backgroundDarkArgb: number
			doodleEnabled: boolean
			doodleLightArgb?: number
			doodleDarkArgb?: number
	  }
	| { kind: 'stock'; stockImageId: string; dimLevel?: number }
	| { kind: 'animated'; animatedWallpaperId: string; dimLevel?: number }
	| { kind: 'custom'; image: Uint8Array; dimLevel?: number }

/** A theme an outgoing `setChatTheme` call may carry. */
export interface ChatTheme {
	colorSchemeId?: string
	wallpaper?: ChatWallpaper
}

/**
 * A wallpaper as received. The custom variant carries the encrypted
 * media reference only; the media key never crosses this surface.
 */
export type ReceivedChatWallpaper =
	| { kind: 'default'; doodleEnabled: boolean }
	| {
			kind: 'solid'
			backgroundLightArgb: number
			backgroundDarkArgb: number
			doodleEnabled: boolean
			doodleLightArgb?: number
			doodleDarkArgb?: number
	  }
	| { kind: 'stock'; stockImageId: string; dimLevel?: number }
	| { kind: 'animated'; animatedWallpaperId: string; dimLevel?: number }
	| {
			kind: 'custom'
			directPath: string
			fileEncSha256: Uint8Array
			fileSha256: Uint8Array
			dimLevel?: number
	  }

export interface ReceivedChatTheme {
	colorSchemeId?: string
	wallpaper?: ReceivedChatWallpaper
}

/**
 * Payload of the `chat-theme.update` event: a shared-theme change in a
 * DM or group, as set by `senderJid` for everyone in `chatJid`. The
 * underlying protocol message is still delivered normally; this event
 * is additive and never replaces it.
 */
export interface ChatThemeUpdate {
	chatJid: string
	senderJid: string
	messageId: string
	timestamp: Date
	settingTimestampMs?: number | string
	clearTheme: boolean
	theme?: ReceivedChatTheme
	isFromMe: boolean
}
