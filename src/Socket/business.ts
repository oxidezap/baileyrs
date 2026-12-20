import type { OrderResult, BusinessProfileUpdateInput } from '@oxidezap/whatsapp-rust-bridge'
import type { CatalogPage, CollectionsPage, GetCatalogOptions, ProductCreate, ProductUpdate } from '../Types/Product.ts'
import type { UpdateBussinesProfileProps } from '../Types/Bussines.ts'
import type { WAMediaUpload } from '../Types/Message.ts'
import { bridgeBusinessAgentToBaileys, type BridgeBusinessAgentResult } from '../Compatibility/socket-results.ts'
import type { BusinessAgent, SignalRepositoryWithLIDStore } from '../Types/index.ts'
import { Boom } from '../Utils/boom.ts'
import { isPnUser, jidDecode, jidNormalizedUser } from '../WABinary/jid-utils.ts'
import type { SocketContext } from './types.ts'

/**
 * Product create, update and delete exist only in Baileys: the operations they
 * send appear in no WhatsApp Web bundle. Declared so a migrating caller reads
 * why instead of a bare TypeError, and rejecting because there is nothing to
 * call.
 */
const noProductWriteRoute = (method: string, ...ignored: unknown[]): never => {
	void ignored
	throw new Boom(
		`${method} is not supported: the WhatsApp Web client has no product create, edit or delete operation, so there is nothing for this to call. Manage the catalog from the WhatsApp Business app.`,
		{ statusCode: 501 }
	)
}

/**
 * Upstream types these as strings, so an empty one is reachable from an
 * unfilled form. `Number('')` is midnight, which would quietly rewrite the
 * schedule instead of being refused.
 */
const minutesPastMidnight = (value: string, which: 'open' | 'close'): number => {
	const minutes = Number(value)
	if (value.trim() === '' || !Number.isInteger(minutes) || minutes < 0 || minutes > 1440) {
		throw new Boom(`updateBussinesProfile: ${which} time '${value}' is not a count of minutes past midnight`, {
			statusCode: 400
		})
	}
	return minutes
}

/**
 * Both catalog reads take an optional jid and mean "mine" without one, as
 * upstream does. `getMe` rather than `getUser`, because it reads through to the
 * persisted credentials, which is the same place upstream reads from and is
 * populated before the socket finishes its own initialisation.
 */
const catalogSubject = (method: string, ctx: SocketContext, jid?: string): string => {
	const subject = jidNormalizedUser(jid || ctx.getMe()?.id)
	if (!subject) {
		throw new Boom(
			`${method}: no jid was given and there is no authenticated account, so there is no own catalog to read`,
			{
				statusCode: 400
			}
		)
	}
	return subject
}

export const makeBusinessMethods = (ctx: SocketContext) => {
	return {
		getCatalog: async ({ jid, limit, cursor }: GetCatalogOptions): Promise<CatalogPage> => {
			const subject = catalogSubject('getCatalog', ctx, jid)
			return await ctx.withClient(client => client.getCatalog(subject, { limit, after: cursor }))
		},

		getCollections: async (jid?: string, limit?: number): Promise<CollectionsPage> => {
			const subject = catalogSubject('getCollections', ctx, jid)
			return await ctx.withClient(client => client.getCollections(subject, { collectionLimit: limit }))
		},

		/**
		 * `sellerJid` is not in upstream's signature because upstream reads orders
		 * over the legacy `fb:thrift_iq` route, which addresses the server. The
		 * route the real client uses is a MEX query keyed by the seller, so the JID
		 * is required here. It is on the order message the token came from.
		 */
		getOrderDetails: async (orderId: string, tokenBase64: string, sellerJid?: string): Promise<OrderResult> => {
			if (!sellerJid) {
				throw new Boom(
					'getOrderDetails: a third argument with the seller jid is required, because orders are read through a query keyed by the business rather than the legacy server-addressed one',
					{ statusCode: 400 }
				)
			}
			return await ctx.withClient(client => client.getOrder(sellerJid, orderId, tokenBase64))
		},

		updateBussinesProfile: async (args: UpdateBussinesProfileProps): Promise<void> => {
			const update: BusinessProfileUpdateInput = {
				address: args.address,
				description: args.description,
				email: args.email,
				websites: args.websites,
				...(args.hours !== undefined
					? {
							businessHours: {
								timezone: args.hours.timezone,
								// Minutes past midnight as a number; upstream types the two
								// as strings and the core rejects them on the other modes.
								config: args.hours.days.map(day => ({
									dayOfWeek: day.day,
									mode: day.mode,
									openTime:
										day.mode === 'specific_hours' ? minutesPastMidnight(day.openTimeInMinutes, 'open') : undefined,
									closeTime:
										day.mode === 'specific_hours' ? minutesPastMidnight(day.closeTimeInMinutes, 'close') : undefined
								}))
							}
						}
					: {})
			}
			await ctx.withClient(client => client.updateBusinessProfile(update))
		},

		/**
		 * Declared but not callable end to end. The core and the bridge take the
		 * `{fbid, meta_hmac, ts}` receipt of a cover photo upload, and this
		 * package's upload path cannot produce one: it requires a url and a
		 * direct path, which that endpoint does not return.
		 */
		updateCoverPhoto: async (photo: WAMediaUpload): Promise<never> => {
			void photo
			throw new Boom(
				'updateCoverPhoto is not available yet: the cover photo upload returns an {fbid, meta_hmac, ts} receipt that this package cannot obtain. removeCoverPhoto works.',
				{ statusCode: 501 }
			)
		},

		removeCoverPhoto: async (id: string): Promise<void> => {
			await ctx.withClient(client => client.removeBusinessCoverPhoto(id))
		},

		productCreate: async (create: ProductCreate): Promise<never> => noProductWriteRoute('productCreate', create),

		productUpdate: async (productId: string, update: ProductUpdate): Promise<never> =>
			noProductWriteRoute('productUpdate', productId, update),

		productDelete: async (productIds: string[]): Promise<never> => noProductWriteRoute('productDelete', productIds)
	}
}

/**
 * The directory reads this adapter needs from the bridge client. Declared
 * locally until a released bridge carries them in its own types, so this
 * compiles against older bridge builds and refuses cleanly on them.
 */
export interface BusinessDirectoryBridge {
	getBusinessAgents(): Promise<BridgeBusinessAgentResult[]>
	getAssignedAgent(jid: string): Promise<BridgeBusinessAgentResult | undefined>
	getAssignedChats(agentId: string): Promise<string[]>
	assignChat(jid: string, agentId: string): Promise<void>
	unassignChat(jid: string): Promise<void>
}

/**
 * Resolve the directory operations this call needs, refusing cleanly on a
 * bridge build that predates them. Reads and writes are guarded separately,
 * so a bridge with only the reads still serves them.
 */
export const requireBusinessDirectoryBridge = (
	client: unknown,
	required: ReadonlyArray<keyof BusinessDirectoryBridge>
): BusinessDirectoryBridge => {
	const candidate = client as Partial<BusinessDirectoryBridge>
	if (required.some(method => typeof candidate[method] !== 'function')) {
		throw new Boom('business directory operations are not available yet: the installed bridge does not expose them', {
			statusCode: 501
		})
	}
	return candidate as BusinessDirectoryBridge
}

const READ_METHODS = ['getBusinessAgents', 'getAssignedAgent', 'getAssignedChats'] as const
const WRITE_METHODS = ['assignChat', 'unassignChat'] as const

// Mirrors upstream requireChat: the JID must look like user@server with a
// decodable user part, and reads use the normalized form.
const requireChatJid = (jid: string): string => {
	const chat = /^[^@\s]+@[^@\s]+$/.test(jid) && jidDecode(jid)?.user ? jidNormalizedUser(jid) : undefined
	if (!chat) throw new Boom('Invalid chat JID', { statusCode: 400 })
	return chat
}

// Mirrors upstream agentIdOf: a string passes through untrimmed, an agent
// object contributes its id, and a blank result is a 400 before any read.
const businessAgentIdOf = (agent: string | BusinessAgent): string => {
	const id = typeof agent === 'string' ? agent : agent?.id
	if (!id?.trim()) throw new Boom('Missing business agent ID', { statusCode: 400 })
	return id
}

export const makeBusinessDirectoryMethods = (
	ctx: SocketContext,
	signalRepository?: Pick<SignalRepositoryWithLIDStore, 'lidMapping'>
) => {
	// Mirrors upstream setChatAssignment: validate the chat, refuse bridges
	// without writes before any lookup, then write against its LID when the
	// mapping store knows one without a network lookup, else against the
	// normalized chat as given. The lookup runs inside the same withClient
	// call as the write, on the same client the guard just resolved.
	const setChatAssignment = async (jid: string, agentId: string): Promise<void> => {
		const chat = requireChatJid(jid)
		await ctx.withClient(async client => {
			const bridge = requireBusinessDirectoryBridge(client, WRITE_METHODS)
			let target = chat
			if (isPnUser(chat)) {
				const lid = await signalRepository?.lidMapping.getLIDForPN(chat)
				if (lid) target = jidNormalizedUser(lid) ?? chat
			}
			return agentId ? bridge.assignChat(target, agentId) : bridge.unassignChat(target)
		})
	}

	return {
		getAgents: async (): Promise<BusinessAgent[]> => {
			const agents = await ctx.withClient(client =>
				requireBusinessDirectoryBridge(client, READ_METHODS).getBusinessAgents()
			)
			return agents.map(agent => bridgeBusinessAgentToBaileys(agent, ctx.getMe() ?? undefined))
		},

		getChatAssignment: async (jid: string): Promise<BusinessAgent | undefined> => {
			const chat = requireChatJid(jid)
			const agent = await ctx.withClient(client =>
				requireBusinessDirectoryBridge(client, READ_METHODS).getAssignedAgent(chat)
			)
			return agent ? bridgeBusinessAgentToBaileys(agent, ctx.getMe() ?? undefined) : undefined
		},

		getAssignedChats: async (agent: string | BusinessAgent): Promise<string[]> => {
			const agentId = businessAgentIdOf(agent)
			return ctx.withClient(client => requireBusinessDirectoryBridge(client, READ_METHODS).getAssignedChats(agentId))
		},

		assignChat: async (jid: string, agent: string | BusinessAgent): Promise<void> => {
			// The agent check runs before the chat check, as upstream does.
			const agentId = businessAgentIdOf(agent)
			await setChatAssignment(jid, agentId)
		},

		unassignChat: async (jid: string): Promise<void> => {
			await setChatAssignment(jid, '')
		}
	}
}
