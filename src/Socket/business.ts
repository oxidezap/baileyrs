import type { OrderResult, BusinessProfileUpdateInput } from '@oxidezap/whatsapp-rust-bridge'
import type { CatalogPage, CollectionsPage, GetCatalogOptions, ProductCreate, ProductUpdate } from '../Types/Product.ts'
import type { UpdateBussinesProfileProps } from '../Types/Bussines.ts'
import type { WAMediaUpload } from '../Types/Message.ts'
import { bridgeBusinessAgentToBaileys, type BridgeBusinessAgentResult } from '../Compatibility/socket-results.ts'
import type { BusinessAgent, SignalRepositoryWithLIDStore } from '../Types/index.ts'
import { unrefTimer } from '../Runtime/bytes.ts'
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
	/**
	 * Completeness-gated reads. `complete: false` means the synced regular
	 * collection has not finished a snapshot and the carried value must not
	 * be read as the directory. A complete empty value is a finished
	 * snapshot, distinct from incomplete.
	 */
	getBusinessAgentsIfComplete?(): Promise<BusinessAgentsIfCompleteResult>
	getAssignedAgentIfComplete?(jid: string): Promise<AssignedAgentIfCompleteResult>
	getAssignedChatsIfComplete?(agentId: string): Promise<AssignedChatsIfCompleteResult>
	/** Replay the regular collection so gated reads can complete. */
	syncChatAssignments?(): Promise<void>
}

/** Discriminated gated-read results: incomplete carries no payload. */
export type BusinessAgentsIfCompleteResult =
	| { state: 'complete'; agents: BridgeBusinessAgentResult[] }
	| { state: 'incomplete' }
export type AssignedAgentIfCompleteResult =
	| { state: 'complete'; agent: BridgeBusinessAgentResult | undefined }
	| { state: 'incomplete' }
export type AssignedChatsIfCompleteResult = { state: 'complete'; chats: string[] } | { state: 'incomplete' }

const GATED_READ_METHODS = [
	'getBusinessAgentsIfComplete',
	'getAssignedAgentIfComplete',
	'getAssignedChatsIfComplete',
	'syncChatAssignments'
] as const

/**
 * The gated bridge surface when this client carries it, `undefined` when
 * it carries none of it (the legacy reads then apply unchanged) and a
 * 501 when it carries only part of it, sync included. A partial surface
 * must never degrade into a misleading 409 without any sync attempt.
 */
const gatedBusinessDirectoryBridge = (client: unknown): BusinessDirectoryBridge | undefined => {
	const candidate = client as Partial<BusinessDirectoryBridge>
	if (!GATED_READ_METHODS.some(method => typeof candidate[method] === 'function')) return undefined
	if (GATED_READ_METHODS.some(method => typeof candidate[method] !== 'function')) {
		throw new Boom('business directory operations are not available yet: the installed bridge does not expose them', {
			statusCode: 501
		})
	}
	return candidate as BusinessDirectoryBridge
}

/**
 * End-to-end deadline for one directory read, spanning the wait for
 * the shared client to initialize, every gated or legacy bridge read,
 * and the on-demand sync. One monotonic clock (`performance.now()`)
 * and one timer govern the whole call, sensitive to the phase at
 * expiry: acquiring or reading rejects with 408, while syncing wakes
 * the sync await so it can refuse with 409 — but only after a real
 * incomplete evaluation and a sync that was actually started. Every
 * bridge step is invoked through a thunk that checks expiry first, so
 * an already-expired deadline never starts another read or sync, and
 * a step that settles before the deadline keeps its own result or
 * rejection untouched. The deadline only abandons this call's awaits:
 * it never cancels or restarts the shared client or the coalesced
 * core sync, and the timer is cleared on settle.
 */
type DirectoryDeadline = {
	startedAt: number
	timeoutMs: number
	phase: 'acquiring' | 'reading' | 'syncing'
	expired: boolean
	timeoutPromise: Promise<never>
	syncWakeupPromise: Promise<void>
	wakeSync: () => void
	timer: unknown
}

const directoryAcquireTimeoutError = (): Error =>
	new Boom('Timed out waiting for the client to initialize for a business directory read', { statusCode: 408 })
const directoryReadTimeoutError = (): Error =>
	new Boom('Timed out waiting for a business directory read', { statusCode: 408 })
const directorySyncTimeoutError = (): Error =>
	new Boom('Timed out waiting for chat assignment sync', { statusCode: 408 })

const createDirectoryDeadline = (timeoutMs: number): DirectoryDeadline => {
	let rejectTimeout: (error: unknown) => void = () => {}
	let wakeSync: () => void = () => {}
	const timeoutPromise = new Promise<never>((_resolve, reject) => {
		rejectTimeout = reject
	})
	const syncWakeupPromise = new Promise<void>(resolve => {
		wakeSync = resolve
	})
	const deadline: DirectoryDeadline = {
		startedAt: performance.now(),
		timeoutMs,
		phase: 'acquiring',
		expired: false,
		timeoutPromise,
		syncWakeupPromise,
		wakeSync,
		timer: undefined
	}
	deadline.timer = unrefTimer(
		setTimeout(() => {
			deadline.expired = true
			if (deadline.phase === 'syncing') {
				// The sync await converts this wakeup into the 409 shaped
				// by the incomplete evaluation that preceded it.
				deadline.wakeSync()
			} else if (deadline.phase === 'acquiring') {
				rejectTimeout(directoryAcquireTimeoutError())
			} else {
				rejectTimeout(directoryReadTimeoutError())
			}
		}, timeoutMs)
	)
	return deadline
}

const deadlineExpired = (deadline: DirectoryDeadline): boolean => {
	if (!deadline.expired && performance.now() - deadline.startedAt >= deadline.timeoutMs) {
		deadline.expired = true
	}
	return deadline.expired
}

const withDirectoryDeadline = async <T>(
	ctx: SocketContext,
	operation: (deadline: DirectoryDeadline | undefined) => Promise<T>
): Promise<T> => {
	const timeoutMs = ctx.fullConfig.defaultQueryTimeoutMs
	if (!timeoutMs || timeoutMs <= 0) return operation(undefined)
	const deadline = createDirectoryDeadline(timeoutMs)
	try {
		return await Promise.race([operation(deadline), deadline.timeoutPromise])
	} finally {
		if (deadline.timer !== undefined) clearTimeout(deadline.timer as ReturnType<typeof setTimeout>)
	}
}

/**
 * Invoke one bridge step only if the deadline has not already expired.
 * Checking before invocation means an expired deadline starts no read
 * and no sync at all; a step invoked in time returns or rejects with
 * its own outcome, raced at the top level against the single timer.
 */
const invokeChecked = async <T>(
	deadline: DirectoryDeadline | undefined,
	invoke: () => Promise<T>,
	makeError: () => Error
): Promise<T> => {
	if (deadline && deadlineExpired(deadline)) throw makeError()
	return invoke()
}

/**
 * Serve a gated read, syncing on demand once when the collection is
 * incomplete. A sync failure does not mask the outcome: when the sync
 * settles before the deadline, the recheck decides, and a
 * still-incomplete directory refuses with 409 carrying the sync
 * failure as its cause when there was one. When the deadline itself
 * forecloses a started sync, the refusal is immediate 409 with the
 * 408 sync timeout as cause and no recheck is awaited. A deadline
 * that expires before any sync starts never fabricates a 409: the
 * caller sees the 408 of the phase that was actually in flight.
 */
const readWhenComplete = async <T extends { state: string }>(
	bridge: BusinessDirectoryBridge,
	read: () => Promise<T>,
	deadline?: DirectoryDeadline
): Promise<Extract<T, { state: 'complete' }>> => {
	let result = await invokeChecked(deadline, read, directoryReadTimeoutError)
	if (result.state === 'complete') return result as Extract<T, { state: 'complete' }>
	if (deadline && deadlineExpired(deadline)) throw directoryReadTimeoutError()
	let syncError: unknown
	let syncDeadlineHit = false
	if (deadline) deadline.phase = 'syncing'
	try {
		const syncing = bridge.syncChatAssignments?.()
		if (syncing) {
			if (deadline) {
				const winner = await Promise.race([
					syncing.then(() => 'sync' as const),
					deadline.syncWakeupPromise.then(() => 'deadline' as const)
				])
				syncDeadlineHit = winner === 'deadline'
			} else {
				await syncing
			}
		}
	} catch (error) {
		syncError = error
	}
	if (syncDeadlineHit) {
		throw new Boom('Chat assignment directory is not synced yet', {
			statusCode: 409,
			decorate: { cause: directorySyncTimeoutError() }
		})
	}
	if (deadline) deadline.phase = 'reading'
	result = await invokeChecked(deadline, read, directoryReadTimeoutError)
	if (result.state !== 'complete') {
		throw new Boom('Chat assignment directory is not synced yet', {
			statusCode: 409,
			...(syncError ? { decorate: { cause: syncError } } : {})
		})
	}
	return result as Extract<T, { state: 'complete' }>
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
	// Mirrors upstream setChatAssignment: validate the chat, then write
	// against its LID when the mapping store knows one without a network
	// lookup, else against the normalized chat as given.
	const setChatAssignment = async (jid: string, agentId: string): Promise<void> => {
		const chat = requireChatJid(jid)
		let target = chat
		if (isPnUser(chat)) {
			const lid = await signalRepository?.lidMapping.getLIDForPN(chat)
			if (lid) target = jidNormalizedUser(lid) ?? chat
		}
		await ctx.withClient(client => {
			const bridge = requireBusinessDirectoryBridge(client, WRITE_METHODS)
			return agentId ? bridge.assignChat(target, agentId) : bridge.unassignChat(target)
		})
	}

	return {
		getAgents: async (): Promise<BusinessAgent[]> => {
			const agents = await withDirectoryDeadline(ctx, deadline =>
				ctx.withClient(async client => {
					// The deadline may already have refused this call while
					// the shared client was initializing; when that client
					// later arrives, skip every bridge operation instead of
					// firing a delayed read or sync nobody is waiting for.
					if (deadline && deadlineExpired(deadline)) throw directoryAcquireTimeoutError()
					if (deadline) deadline.phase = 'reading'
					const gated = gatedBusinessDirectoryBridge(client)
					if (!gated) {
						return invokeChecked(
							deadline,
							() => requireBusinessDirectoryBridge(client, READ_METHODS).getBusinessAgents(),
							directoryReadTimeoutError
						)
					}
					const result = await readWhenComplete(gated, () => gated.getBusinessAgentsIfComplete!(), deadline)
					return result.agents
				})
			)
			return agents.map(agent => bridgeBusinessAgentToBaileys(agent, ctx.getMe() ?? undefined))
		},

		getChatAssignment: async (jid: string): Promise<BusinessAgent | undefined> => {
			const chat = requireChatJid(jid)
			const agent = await withDirectoryDeadline(ctx, deadline =>
				ctx.withClient(async client => {
					if (deadline && deadlineExpired(deadline)) throw directoryAcquireTimeoutError()
					if (deadline) deadline.phase = 'reading'
					const gated = gatedBusinessDirectoryBridge(client)
					if (!gated) {
						return invokeChecked(
							deadline,
							() => requireBusinessDirectoryBridge(client, READ_METHODS).getAssignedAgent(chat),
							directoryReadTimeoutError
						)
					}
					const result = await readWhenComplete(gated, () => gated.getAssignedAgentIfComplete!(chat), deadline)
					return result.agent
				})
			)
			return agent ? bridgeBusinessAgentToBaileys(agent, ctx.getMe() ?? undefined) : undefined
		},

		getAssignedChats: async (agent: string | BusinessAgent): Promise<string[]> => {
			const agentId = businessAgentIdOf(agent)
			return withDirectoryDeadline(ctx, deadline =>
				ctx.withClient(async client => {
					if (deadline && deadlineExpired(deadline)) throw directoryAcquireTimeoutError()
					if (deadline) deadline.phase = 'reading'
					const gated = gatedBusinessDirectoryBridge(client)
					if (!gated) {
						return invokeChecked(
							deadline,
							() => requireBusinessDirectoryBridge(client, READ_METHODS).getAssignedChats(agentId),
							directoryReadTimeoutError
						)
					}
					const result = await readWhenComplete(gated, () => gated.getAssignedChatsIfComplete!(agentId), deadline)
					return result.chats
				})
			)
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
