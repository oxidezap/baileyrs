import type {
	BlocklistEntryResult,
	BusinessProfileResult,
	CacheConfig,
	MembershipRequestResult,
	ParticipantChangeResult
} from '@oxidezap/whatsapp-rust-bridge/host'
import type {
	BinaryNode,
	BusinessAgent,
	RecentMessageCacheOptions,
	WABusinessHoursConfig,
	WABusinessProfile
} from '../Types/index.ts'
import { jidDecode } from '../WABinary/jid-utils.ts'

export type ParticipantUpdateResult = {
	status: string
	jid: string | undefined
	content: BinaryNode
}

export type MembershipRequestUpdateResult = {
	status: string
	jid: string | undefined
}

/**
 * Fold the upstream `recentMessageCache` option into the bridge cache
 * config. An explicit `cache.recentMessages` entry wins, because it is
 * the lower-level knob this package already documented. A zero or
 * infinite TTL means no expiry upstream, so the bridge TTL stays unset.
 */
export const resolveRecentMessageCacheConfig = (
	cache: CacheConfig | undefined,
	recentMessageCache: RecentMessageCacheOptions | undefined
): CacheConfig | undefined => {
	if (!recentMessageCache) return cache
	if (cache?.recentMessages) return cache
	const recentMessages: CacheConfig['recentMessages'] = {}
	if (recentMessageCache.maxMessages !== undefined) recentMessages.capacity = recentMessageCache.maxMessages
	const ttlMs = recentMessageCache.ttlMs
	if (ttlMs !== undefined && ttlMs !== 0 && ttlMs !== Infinity) {
		// Zero and positive infinity mean no time limit. Everything else
		// must be a positive whole number of seconds: the bridge cache
		// config carries whole seconds and its core truncates any
		// fraction, so a sub-second or fractional-second value would
		// silently become a different lifetime than the caller
		// configured. Refuse invalid and fractional values instead of
		// rounding or ignoring them.
		if (!Number.isFinite(ttlMs) || ttlMs < 0 || ttlMs % 1000 !== 0) {
			throw new TypeError(`recentMessageCache.ttlMs must be a whole number of seconds, got ${ttlMs}`)
		}
		recentMessages.ttlSecs = ttlMs / 1000
	}
	return { ...cache, recentMessages }
}

/** Translate the neutral blocklist result without exposing transport metadata. */
export const bridgeBlocklistToBaileys = (entries: readonly BlocklistEntryResult[]): Array<string | undefined> =>
	entries.map(entry => entry.jid)

/**
 * The business agent shape the bridge directory reads return. Declared here
 * structurally so the adapter compiles against released bridge types that
 * predate the directory operations.
 */
export interface BridgeBusinessAgentResult {
	id: string
	name: string
	deviceId?: number
	deleted: boolean
	isMe: boolean
}

/**
 * Map one directory agent to the public shape, deriving the two fields
 * upstream derives at read time in describeAgent: the primary device takes
 * the account name (or verified name), and isMe follows the own device id.
 * An absent deviceId is unknown, upstream's -1.
 */
export const bridgeBusinessAgentToBaileys = (
	agent: BridgeBusinessAgentResult,
	me?: { id?: string; name?: string; verifiedName?: string }
): BusinessAgent => {
	const deviceId = agent.deviceId ?? -1
	const ownDevice = me?.id ? (jidDecode(me.id)?.device ?? 0) : undefined
	return {
		id: agent.id,
		name: deviceId === 0 ? me?.name || me?.verifiedName || agent.name : agent.name,
		deviceId,
		deleted: agent.deleted,
		isMe: ownDevice !== undefined && ownDevice === deviceId
	}
}

/** Rebuild the public participant node from the bridge's typed response. */
export const bridgeParticipantChangeToBaileys = (result: ParticipantChangeResult): ParticipantUpdateResult => {
	const attrs: BinaryNode['attrs'] = {
		jid: result.jid,
		...(result.status === undefined ? {} : { type: result.status }),
		...(result.error === undefined ? {} : { error: result.error }),
		...(result.phoneNumber === undefined ? {} : { phone_number: result.phoneNumber }),
		...(result.username === undefined ? {} : { username: result.username })
	}
	const addRequest = result.addRequest
	const content: BinaryNode = {
		tag: 'participant',
		attrs,
		...(addRequest === undefined
			? {}
			: {
					content: [
						{
							tag: 'add_request',
							attrs: { code: addRequest.code, expiration: String(addRequest.expiration) }
						}
					]
				})
	}

	return { status: result.error || '200', jid: result.jid, content }
}

export const bridgeParticipantChangesToBaileys = (
	results: readonly ParticipantChangeResult[]
): ParticipantUpdateResult[] => results.map(bridgeParticipantChangeToBaileys)

export const bridgeMembershipRequestUpdatesToBaileys = (
	results: readonly ParticipantChangeResult[]
): MembershipRequestUpdateResult[] => results.map(result => ({ status: result.error || '200', jid: result.jid }))

/** Preserve the wire attribute names and string values exposed by the public socket. */
export const bridgeMembershipRequestsToBaileys = (
	results: readonly MembershipRequestResult[]
): Array<Record<string, string>> =>
	results.map(result => ({
		jid: result.jid,
		...(result.requestTime === undefined ? {} : { request_time: String(result.requestTime) })
	}))

/** The bridge exposes a full invite URL; the public socket exposes only its code. */
export const bridgeInviteLinkToCode = (value: string | null | undefined): string | undefined => {
	if (!value) return undefined

	const match = /^https?:\/\/chat\.whatsapp\.com\/(?:invite\/)?([^/?#]+)/i.exec(value)
	return match?.[1] || value
}

const bridgeBusinessHoursConfigToBaileys = (
	config: NonNullable<BusinessProfileResult['businessHours']['businessConfig']>[number]
): WABusinessHoursConfig => ({
	day_of_week: config.dayOfWeek,
	mode: config.mode,
	...(config.openTime === undefined ? {} : { open_time: config.openTime }),
	...(config.closeTime === undefined ? {} : { close_time: config.closeTime })
})

/**
 * Translate the neutral business-profile DTO at the public compatibility
 * boundary. The lower layers retain their own field naming and richer category
 * collection; the public socket exposes the established single-category shape.
 */
export const bridgeBusinessProfileToBaileys = (
	profile: BusinessProfileResult | null | undefined
): WABusinessProfile | undefined => {
	if (!profile) return undefined

	const businessConfig = profile.businessHours.businessConfig?.map(bridgeBusinessHoursConfigToBaileys)
	const category = profile.categories[0]?.name

	return {
		description: profile.description,
		email: profile.email,
		business_hours: {
			...(profile.businessHours.timezone === undefined ? {} : { timezone: profile.businessHours.timezone }),
			...(businessConfig === undefined ? {} : { business_config: businessConfig })
		},
		website: [...profile.website],
		...(category === undefined ? {} : { category }),
		...(profile.wid === undefined ? {} : { wid: profile.wid }),
		...(profile.address === undefined ? {} : { address: profile.address })
	}
}
