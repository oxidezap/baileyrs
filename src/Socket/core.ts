import type {
	ClientPolicies,
	JsStoreCallbacks,
	WasmWhatsAppClient,
	DevicePlatformType,
	RunCompletionResult,
	UploadMediaResult
} from '@oxidezap/whatsapp-rust-bridge/host'
import type { BaileysRuntime } from '../Runtime/types.ts'
import { base64UrlEncode, unrefTimer } from '../Runtime/bytes.ts'
import { encodeProtoCompat as encodeProtoCompatCore } from '../Compatibility/encode-proto-core.ts'
import { normalizeHostAuthenticationState } from '../Compatibility/internal/host-auth-state.ts'
import { hydrateHostAuthCreds } from '../Compatibility/host-auth-state.ts'
import { makeHistoryRuntime } from '../Runtime/bridge.ts'
import { makeMutex } from '../Compatibility/internal/make-mutex.ts'
import { isNativeMemoryStore } from '../Compatibility/internal/native-memory-store.ts'
import { toBridgeMediaType } from '../Compatibility/media-type.ts'
import { bindSignalRepositoryContext, makeDefaultSignalRepository } from '../Compatibility/signal-repository.ts'
import { bridgeBusinessProfileToBaileys, resolveRecentMessageCacheConfig } from '../Compatibility/socket-results.ts'
import { makeStanzaResponseMethods } from '../Compatibility/stanza-responses.ts'
import { makeParticipatingRefreshHandler } from '../Compatibility/participating-refresh.ts'
import { makeQueryFunction, makeTaggedMessageWaiter } from '../Compatibility/tagged-message-waiter.ts'
import { isRawNodeForwardingEnabled, WebSocketClient } from '../Compatibility/websocket-client.ts'
import { DEFAULT_CONNECTION_CONFIG, MEDIA_TYPES, type MediaType } from '../Defaults/index.ts'
import type {
	BinaryNode,
	AuthenticationCreds,
	ConnectionState,
	Contact,
	ReachoutTimelockState,
	SignalKeyStoreWithTransaction,
	SocketConfig,
	HostSocketConfig,
	UserFacingSocketConfig,
	WABusinessProfile,
	WAMessage,
	WAMessageKey,
	WAPresence,
	ConnectionEndHandler,
	ConnectionEndIntent,
	DisconnectInitiator,
	ReconnectPolicy,
	SocketStatus
} from '../Types/index.ts'
import type Long from 'long'
import { DisconnectReason, WA_PRESENCES } from '../Types/index.ts'
import { assertArgumentDomain } from '../Utils/argument-domain.ts'
import { Boom } from '../Utils/boom.ts'
import { defaultReconnectPolicy } from '../Utils/reconnect.ts'
import { makeEventBuffer } from '../Utils/event-buffer.ts'
import {
	_registerActiveBridgeClient,
	_unregisterActiveBridgeClient,
	downloadMediaMessage,
	MEDIA_DOWNLOAD_TYPES,
	type MediaDownloadType
} from '../Utils/messages-core.ts'
import {
	makeHistorySyncAdmission,
	resolveHistorySyncPolicy,
	isHistorySyncFullyDisabled
} from '../Compatibility/history-sync-admission.ts'
import type { MediaDownloadOptions } from '../Utils/messages-media-core.ts'
import { assertNodeErrorFree } from '../WABinary/generic-utils.ts'
import type { proto } from '../WAProto/runtime.ts'
import { makeBlockingMethods } from './blocking.ts'
import { makeBusinessDirectoryMethods, makeBusinessMethods } from './business.ts'
import { makeChatThemeMethods } from './chat-theme.ts'
import { makeChatActionMethods } from './chat-actions.ts'
import { makeContactMethods } from './contacts.ts'
import { makeCommunityMethods } from './communities.ts'
import { makeBridgeClientOwner } from './bridge-client-owner.ts'
import { warnUnsupportedConfig } from './unsupported-config.ts'
import { wrapBridgeClient } from './bridge-error-boundary.ts'
import { makeTerminalCloseReporter } from './terminal-close-reporter.ts'
import { mapConnectFailureToDisconnect } from './terminal-close.ts'
import { makeEventHandlers } from './events-core.ts'
import { makeGroupMethods } from './groups.ts'
import { makeInternalMethods, makeUnexpectedErrorReporter } from './internals.ts'
import { makeMessageMethodsCore } from './messages-core.ts'
import { makeNewsletterMethods } from './newsletter.ts'
import { makePreKeyMethods } from './prekeys.ts'
import { makePresenceMethods } from './presence.ts'
import { makePrivacyMethods } from './privacy.ts'
import { makeServerQueryMethods } from './server-queries.ts'
import { makeProfileMethods } from './profile.ts'
import { mapReachoutTimelock } from './reachout.ts'
import { makeHttpClient, makeTransport } from './transport.ts'
import type { SocketContext } from './types.ts'
import { makeWithClient } from './client-operations.ts'
import { makeUSyncMethods } from './usync.ts'
import { createRuntimeLogger } from '../Utils/logger.ts'

/**
 * Default mapping for the legacy `browser[1]` slot — preserved so users on the
 * existing `Browsers.macOS('Chrome')` style get the same `DeviceProps.platformType`
 * they always got. Anything outside this set falls back to `CHROME` (matching
 * the prior bridge behavior). Override with the explicit `deviceProps` config.
 */
const browserToPlatformType = (browser: string): DevicePlatformType => {
	switch (browser) {
		case 'Chrome':
			return 'CHROME'
		case 'Firefox':
			return 'FIREFOX'
		case 'Safari':
			return 'SAFARI'
		case 'Edge':
			return 'EDGE'
		case 'Opera':
			return 'OPERA'
		case 'Desktop':
			return 'DESKTOP'
		case 'Android':
			return 'ANDROID_PHONE'
		default:
			return 'CHROME'
	}
}

const COMPLETION_FAILURE_CODES = new Map<string, number>([
	['Generic', 400],
	['LoggedOut', 401],
	['TempBanned', 402],
	['AccountLocked', 403],
	['UnknownLogout', 406],
	['ClientOutdated', 405],
	['BadUserAgent', 409],
	['CatExpired', 413],
	['CatInvalid', 414],
	['NotFound', 415],
	['ClientUnknown', 418],
	['InternalServerError', 500],
	['Experimental', 501],
	['ServiceUnavailable', 503]
])

const completionFailureCode = (reason: string): number | undefined => {
	const named = COMPLETION_FAILURE_CODES.get(reason)
	if (named !== undefined) return named
	const unknown = /^Unknown\((-?\d+)\)$/.exec(reason)?.[1]
	return unknown === undefined ? undefined : Number(unknown)
}

/** Build the ws EventEmitter with auto-enable raw node forwarding */
export const createWASocketFactory = (runtime: BaileysRuntime) => {
	const runtimeLogger = createRuntimeLogger(
		(line, delivered) => runtime.loggerSink(line, delivered),
		runtime.logLevel()
	)
	let engineInitialized = false
	return (config: UserFacingSocketConfig | HostSocketConfig): ReturnType<typeof createWASocketFactoryInner> =>
		createWASocketFactoryInner(
			runtime,
			config,
			() => {
				if (engineInitialized) return false
				engineInitialized = true
				return true
			},
			() => {
				engineInitialized = false
			},
			runtimeLogger
		)
}

const createWASocketFactoryInner = (
	runtime: BaileysRuntime,
	config: UserFacingSocketConfig | HostSocketConfig,
	claimEngineInitialization: () => boolean,
	resetEngineInitialization: () => void,
	runtimeLogger: ReturnType<typeof createRuntimeLogger>
) => {
	const platform = config.browser === undefined ? runtime.platformInfo?.() : undefined
	const mergedConfig = {
		...DEFAULT_CONNECTION_CONFIG,
		...config,
		...(platform ? { browser: [platform.os, 'Chrome', platform.release] as [string, string, string] } : {}),
		logger: config.logger ?? runtime.defaultLogger ?? runtimeLogger
	}
	const { logger } = mergedConfig
	// Against `config`, not `fullConfig`: only what this caller actually passed
	// is worth naming. Merging the defaults first would report every unsupported
	// option on every socket, including the ones nobody chose.
	warnUnsupportedConfig(config, logger)
	// `Partial<SocketConfig>` lets an explicit `undefined` overwrite the default
	// in the shallow merge above; resolve against the raw config so the socket
	// keeps the default policy instead of throwing on the first notification.
	const shouldSyncHistoryMessage = resolveHistorySyncPolicy(config.shouldSyncHistoryMessage)
	if (isHistorySyncFullyDisabled(shouldSyncHistoryMessage)) {
		logger.warn(
			'⚠️ DANGER: DISABLING ALL SYNC BY shouldSyncHistoryMsg PREVENTS BAILEYS FROM ACCESSING INITIAL LID MAPPINGS, LEADING TO INSTABILIY AND SESSION ERRORS'
		)
	}
	const auth = (runtime.normalizeAuth ?? normalizeHostAuthenticationState)(mergedConfig.auth)
	const fullConfig = { ...mergedConfig, auth } as SocketConfig
	const getExposedKeys = runtime.makeTransactionKeyStore
		? (runtime.makeTransactionKeyStore(
				auth.keys,
				logger,
				fullConfig.transactionOpts
			) as () => SignalKeyStoreWithTransaction)
		: () => auth.keys as SignalKeyStoreWithTransaction

	const ev = makeEventBuffer(
		logger,
		{
			setTimeout: runtime.setTimeout,
			clearTimeout: runtime.clearTimeout
		},
		runtime.events.createEmitter()
	)
	// Upstream mutates authState.creds before notifying user listeners. Register
	// this first so `ev.on('creds.update', saveCreds)` persists the merged state
	// rather than the pre-pair placeholder.
	ev.on('creds.update', update => {
		// App-state emits partial account settings. Preserve sibling settings
		// before saveCreds listeners read the updated credentials.
		const merged = update.accountSettings
			? { ...update, accountSettings: { ...auth.creds.accountSettings, ...update.accountSettings } }
			: update
		Object.assign(auth.creds, merged)
	})
	let user: { id?: string; lid?: string } | undefined
	/** True once `init()` has finished wiring the client and started its read loop. */
	let initialized = false
	/**
	 * Handler-phase flags. The combined flag gates `connect()` and the
	 * handler-window joins of `disconnect()`/`logout()`. The socket flag
	 * exists for `end()` only: legacy socket handlers keep its
	 * intent-only early return on main, while an external `end()` during
	 * the new connection-handler phase must join real completion. They
	 * mark teardown phase, never caller identity: `destroy()` and
	 * `disconnect()` do not branch on any of them.
	 */
	let runningEndHandlers = false
	let runningSocketEndHandlers = false

	/**
	 * Consumer teardown hooks, plus the socket's own. Declared here rather than
	 * beside their registrations so the owner below can close over the list
	 * before anything fills it.
	 */
	const socketEndHandlers: Array<(error: Error | undefined) => void | Promise<void>> = []

	/**
	 * Consumer hooks that run on every connection generation end, before the
	 * close is published. Declared beside the socket end handlers so the
	 * owner teardown below can run both lists.
	 */
	const connectionEndHandlers: Array<ConnectionEndHandler> = []

	/**
	 * Internal per-connection cleanups (the history-sync pause timer, the
	 * live call contexts). Unlike consumer socket end handlers these belong
	 * to one generation, so they run on every cycle as well as terminally.
	 */
	const connectionCleanups: Array<() => void> = []

	const runConnectionCleanups = () => {
		for (const cleanup of connectionCleanups) {
			try {
				cleanup()
			} catch (err) {
				logger.error({ err }, 'error in socket connection cleanup')
			}
		}
	}

	/**
	 * Apply one connection handler's returned intent. There is no retained
	 * capability object: intent exists only as the return value of the
	 * active invocation, so nothing a handler kept can act on a later
	 * generation. Destroy intent is a superset of disconnect intent.
	 */
	const applyConnectionEndIntent = (intent: void | ConnectionEndIntent) => {
		if (!intent) return
		if (intent.disconnect) {
			cancelReconnectTimer()
			stopReconnecting = true
			disconnectSeq++
		}
		if (intent.destroy) {
			destroying = true
			stopReconnecting = true
			cancelReconnectTimer()
			if (status !== 'destroyed') status = 'closing'
		}
	}

	const runConnectionEndHandlers = async (error: Error | undefined) => {
		for (const handler of connectionEndHandlers) {
			try {
				applyConnectionEndIntent(await handler(error))
			} catch (handlerError) {
				logger.error({ err: handlerError }, 'error in socket end handler')
			}
		}
	}

	/**
	 * Drain both auth stores, returning the FIRST failure rather than throwing
	 * so the caller can finish the rest of its work and still report it.
	 *
	 * Called through their owners on purpose: collecting the two methods into
	 * an array and invoking them bare drops the receiver, so a consumer store
	 * whose `flush()` touches `this` throws on `undefined` and the teardown
	 * publishes a close with the auth writes unpersisted.
	 */
	const flushStores = async (): Promise<unknown> => {
		let firstError: unknown
		try {
			await auth.store?.flush?.()
		} catch (e) {
			firstError ??= e
		}
		try {
			await autoWrappedStore?.flush?.()
		} catch (e) {
			firstError ??= e
		}
		return firstError
	}

	/**
	 * Single home for the bridge client's lifetime. `ws` below reads the current
	 * client from it, and this teardown closes `ws` — the cycle is fine because
	 * both directions only run once the socket is live.
	 */
	const owner = makeBridgeClientOwner({
		logger,
		/**
		 * Everything the socket owns beyond the client itself. Runs once, with
		 * the client still usable, whether or not one was ever adopted — a
		 * teardown that landed mid-init still has a transport to close and a
		 * store to drain.
		 */
		teardown: async (client, error, terminal) => {
			try {
				await ws.close()
			} catch {
				// The transport refused to close cleanly. Go straight at the
				// client so the disconnect still happens *before* the barrier
				// and flush below: `release` retries it, but that runs after the
				// flush, and the closing-session ratchet writes a disconnect
				// enqueues would then have nothing left to persist them.
				try {
					await client?.disconnect()
				} catch {
					/* ignore */
				}
			}

			if (client) {
				// Barrier: bridge cleanup paths fired during `disconnect()` may
				// emit `set()` calls that are still queued as microtasks /
				// `setImmediate` callbacks at this point. Two yields to the
				// event loop drain (1) the microtask queue and (2) the next
				// macrotask tick where wasm-bindgen async callbacks land.
				// Without this barrier the flushes below run before the bridge
				// has finished writing — a race that loses the last few sets
				// (typically the closing-session ratchet step).
				await new Promise<void>(resolve => {
					if (runtime.setImmediate) runtime.setImmediate(() => resolve())
					else runtime.setTimeout(() => resolve(), 0)
				})
				await new Promise<void>(resolve => {
					if (runtime.setImmediate) runtime.setImmediate(() => resolve())
					else runtime.setTimeout(() => resolve(), 0)
				})
			}

			const firstFlushError = await flushStores()

			// End handlers run before the flush error is rethrown: they are the
			// consumer's teardown hook, and a corrupt-on-shutdown auth store is
			// exactly when they most need to run.
			//
			// The flags mark execution inside handlers. Legacy socket
			// handlers keep `end()`'s intent-only behaviour, connection
			// handlers return intent, and destroy()/disconnect() callers
			// always join the real completion (see Types/Socket.ts).
			runningEndHandlers = true
			try {
				// Per-connection cleanups run on every generation end, cycle
				// included: a timer armed by a partial sync must not fire
				// into the closed gap or the next connection.
				runConnectionCleanups()
				// Connection handlers run on every generation that had a client:
				// a managed cycle as well as the terminal close.
				if (client) await runConnectionEndHandlers(error)
				// Socket end handlers belong to the terminal close only. A
				// generation cycle must leave them (and their once-only
				// resources) untouched for the next connection.
				if (terminal) {
					runningSocketEndHandlers = true
					try {
						for (const handler of socketEndHandlers) {
							try {
								await handler(error)
							} catch (handlerError) {
								logger.error({ err: handlerError }, 'error in socket end handler')
							}
						}
					} finally {
						runningSocketEndHandlers = false
					}
				}
			} finally {
				runningEndHandlers = false
			}

			// Terminal teardown is the one release point for the
			// socket-owned native backend; generation cycles keep it.
			if (terminal) {
				nativeStoreOwner?.free()
				nativeStoreOwner = undefined
			}

			if (firstFlushError) throw firstFlushError
		},

		release: async client => {
			// `disconnect()` before `free()` drains exactly one shape: a
			// `disconnect()` still in flight. Since bridge 0.21.1, freeing
			// with ordinary calls pending (`fetchBlocklist()`, `logout()`) is
			// safe — its `Drop` signals shutdown and aborts the background
			// tasks — but freeing mid-`disconnect()` still aborts the process
			// (recursively acquiring the teardown mutex). See
			// `__tests__/bridge-free-safety.test.ts`.
			//
			// That shape is reachable: `WebSocketClient.close()` early-returns
			// when `closing`/`closed` is already set without awaiting the
			// disconnect it skipped, so `void sock.ws.close(); await sock.end()`
			// could otherwise reach `free()` with the first disconnect still
			// running. Awaiting it here is the belt to `ws.close()`'s braces.
			let disconnected = true
			try {
				await client.disconnect()
			} catch {
				disconnected = false
			}

			// Disconnect may schedule the final store callback on later ticks;
			// drain those callbacks before the last durability flush.
			if (disconnected) {
				await new Promise<void>(resolve => {
					if (runtime.setImmediate) runtime.setImmediate(() => resolve())
					else runtime.setTimeout(() => resolve(), 0)
				})
				await new Promise<void>(resolve => {
					if (runtime.setImmediate) runtime.setImmediate(() => resolve())
					else runtime.setTimeout(() => resolve(), 0)
				})
			}

			// Teardown already flushed, but only after its own disconnect
			// attempts. If those all failed and this one succeeded, the
			// closing-session ratchet writes it enqueues arrived after that
			// flush — with nothing left to persist them. Cheap enough to just
			// drain again.
			let lateFlushError: unknown
			if (disconnected) {
				lateFlushError = await flushStores()
			}

			// Unregister before freeing: `free()` is swallowed, so ordering it
			// last would leave the module-level pointer aimed at a client that is
			// already gone if anything between them threw.
			_unregisterActiveBridgeClient(wrapBridgeClient(client))
			try {
				client.free()
			} catch {
				/* ignore */
			}
			// The flush failure reaches discard() callers only after the
			// client is freed above: best effort stays best effort for
			// the release itself, but a generation completion joined
			// through `closingPromise` must not resolve as if the last
			// writes were persisted.
			if (lateFlushError !== undefined) throw lateFlushError
		}
	})

	const ws = new WebSocketClient(
		fullConfig.waWebSocketUrl,
		fullConfig,
		() => owner.peek(),
		runtime.events.createEmitter()
	)

	let tagEpoch = 0
	// Per-socket random prefix avoids collisions between sockets created
	// in the same millisecond. Date.now()-based prefixes (the previous
	// implementation) collided in test loops and worker pools — every
	// socket started at `tagEpoch=0` and a tagged message-id collision
	// breaks waitForMessage routing.
	const tagPrefix = `${base64UrlEncode(runtime.randomBytes(6))}.`
	const generateMessageTag = () => `${tagPrefix}${tagEpoch++}`

	let pairedAccount: { platform?: string; businessName?: string } | undefined
	let cachedAccount: proto.IADVSignedDeviceIdentity | undefined
	// Holds the wrapped store created when the user passed legacy
	// `auth: { creds, keys }` instead of `auth.store`. We need it in
	// `end()` to drain the debounced `saveCreds` timer — `auth.store?.flush?.()`
	// covers the explicit-store path but not this one.
	let autoWrappedStore: { flush?: () => Promise<void> } | undefined
	/** Socket-owned native backend handle, created once for a native-memory socket and freed at terminal teardown. */
	let nativeStoreOwner: { free(): void } | undefined
	// Managed-socket lifecycle. With `autoConnect: false` the socket owns its
	// connection: it starts idle, `connect()` builds a fresh bridge client
	// generation per connection (a bridge client cannot be re-run), and a
	// generation end cycles the owner back to `starting` instead of ending
	// the socket. The default (`autoConnect: true`) keeps the legacy
	// one-shot behaviour where the first terminal close destroys the socket.
	const autoConnect = fullConfig.autoConnect !== false
	// Mirrors the engine's `enable_auto_reconnect`. Default sockets leave it
	// on and the engine retries transient drops itself. Managed sockets
	// start with it off: every drop must reach the managed close path so the
	// reconnect policy governs it, including `reconnect: false`. Only
	// `sock.setAutoReconnect()` moves it from there, and the dispatcher
	// reads it to tell a transient drop from a generation end.
	let autoReconnectEnabled = autoConnect
	const reconnectPolicy: ReconnectPolicy | false = !autoConnect
		? fullConfig.reconnect === false
			? false
			: typeof fullConfig.reconnect === 'function'
				? fullConfig.reconnect
				: defaultReconnectPolicy
		: false
	if (autoConnect && fullConfig.reconnect !== undefined) {
		logger.warn('the reconnect option only applies to sockets created with autoConnect: false; ignoring it')
	}
	let status: SocketStatus = autoConnect ? 'connecting' : 'idle'
	/** Set once `end()`, `destroy()`, or a terminal close starts: no further generation may start. */
	let destroying = false
	/** Set by `disconnect()`/`destroy()`: the policy is not consulted until `connect()` runs again. */
	let stopReconnecting = false
	let reconnectAttempt = 0
	let reconnectTimer: unknown
	let pendingConnect: { promise: Promise<void>; resolve: () => void; reject: (error: Error) => void } | undefined
	/** The generation teardown currently in flight, if any. `connect()` joins it before starting. */
	let closingPromise: Promise<void> | undefined
	/** The in-flight `destroy()`, so concurrent and later callers join the real teardown. */
	let destroyPromise: Promise<void> | undefined
	/** The in-flight `logout()`, so a joined `disconnect()` waits for the same terminal completion. */
	let logoutPromise: Promise<void> | undefined
	/**
	 * Capture and join the in-flight generation cleanup, if any. Returns
	 * undefined synchronously when none is pending so callers keep their
	 * synchronous fallthrough; cleanup failures are swallowed here
	 * because each terminal entry's own teardown outcome governs its
	 * caller, exactly as the inline joins did.
	 */
	const joinGenerationCleanup = (): Promise<void> | undefined => {
		const closing = closingPromise
		return closing ? closing.catch(() => {}) : undefined
	}
	/** Bumped per generation; stale async completions compare against it before acting. */
	let generationSeq = 0
	/** Bumped on every `disconnect()` intent; a queued `connect()` compares its entry value after joining teardown. */
	let disconnectSeq = 0
	/** True while a generation's `init()` (including its failure handling) has not settled. */
	let generationInFlight = false
	/**
	 * Set by `disconnect()` while a generation is still starting. `init()`
	 * checks it between awaits and bails before `run()`, and `disconnect()`
	 * joins `initPromise` so no startup outlives the disconnect.
	 */
	let generationCancelled = false
	/** Initiator for the next published close, when this factory initiated it (`disconnect()`/`destroy()`). */
	let pendingInitiator: DisconnectInitiator | undefined
	/**
	 * A `logout()` in progress keeps the legacy terminal path even on a
	 * managed socket: its close is claimed by the terminal-close reporter,
	 * exactly as before managed sockets existed.
	 */
	let terminalLogout = false

	/** Owns reporting the terminal close: once, after teardown, never not at all. */
	const terminalClose = makeTerminalCloseReporter({
		logger,
		setTimeout: runtime.setTimeout,
		clearTimeout: runtime.clearTimeout
	})
	const runCompletionError = (completion: RunCompletionResult): Boom => {
		let statusCode = DisconnectReason.connectionClosed
		let message = 'Connection closed'
		if (completion.reason === 'unknown') {
			message = `Connection run ended: ${completion.detail}`
		} else if (completion.reason === 'stopped') {
			message = 'Connection run stopped'
		} else if (completion.reason === 'already-running') {
			message = 'Connection run was already running'
		} else if (completion.reason === 'auto-reconnect-disabled') {
			const protocol = completion.protocolError
			if (protocol?.kind === 'conflict') {
				statusCode = protocol.cause === 'replaced' ? DisconnectReason.connectionReplaced : DisconnectReason.loggedOut
				message = protocol.cause === 'replaced' ? 'Connection replaced' : `Logged out: ${protocol.cause}`
			} else if (protocol?.kind === 'stream-error') {
				statusCode = mapConnectFailureToDisconnect(protocol.code)
			} else if (protocol?.kind === 'connect-failure') {
				statusCode = mapConnectFailureToDisconnect(completionFailureCode(protocol.reason))
			} else if (completion.connection?.kind === 'server-close') {
				message = completion.connection.reason
			}
		}
		return new Boom(message, { statusCode, data: { runCompletion: completion } })
	}
	const reportTerminalClose = (error: Error, publish: () => void) => {
		destroying = true
		stopReconnecting = true
		if (reconnectTimer !== undefined) {
			runtime.clearTimeout(reconnectTimer)
			reconnectTimer = undefined
		}
		if (status !== 'destroyed') status = 'closing'
		terminalClose.reportAfter(async () => {
			// Join any generation cleanup already in flight (cycle or
			// failed-init discard) before closing the owner: that cleanup
			// is the single authority for this generation's handlers, and
			// starting terminal teardown beside it would run them twice.
			const pendingCleanup = joinGenerationCleanup()
			if (pendingCleanup) await pendingCleanup
			try {
				await owner.close(error).finally(() => initPromise)
			} finally {
				status = 'destroyed'
				settleConnect(error)
			}
		}, publish)
	}

	const statusCodeOf = (error: Error): number | undefined => {
		const output = (error as { output?: { statusCode?: unknown } }).output
		return typeof output?.statusCode === 'number' ? output.statusCode : undefined
	}

	/** The initiator a managed close carries when this factory did not initiate it. */
	const initiatorForStatusCode = (statusCode: number | undefined): DisconnectInitiator =>
		statusCode === DisconnectReason.loggedOut ||
		statusCode === DisconnectReason.forbidden ||
		statusCode === DisconnectReason.connectionReplaced ||
		statusCode === DisconnectReason.multideviceMismatch
			? 'server'
			: 'transport'

	const settleConnect = (error?: Error) => {
		const pending = pendingConnect
		pendingConnect = undefined
		if (!pending) return
		if (error) pending.reject(error)
		else pending.resolve()
	}

	/** The in-flight `connect()` promise, created on first use. Existing attempts keep theirs. */
	const ensurePendingConnect = (): Promise<void> => {
		if (!pendingConnect) {
			let resolve!: () => void
			let reject!: (error: Error) => void
			const promise = new Promise<void>((res, rej) => {
				resolve = res
				reject = rej
			})
			// A caller who never awaits this attempt must not crash the
			// process when it rejects; awaiting callers still see the error.
			promise.catch(() => {})
			pendingConnect = { promise, resolve, reject }
		}
		return pendingConnect.promise
	}

	const cancelReconnectTimer = () => {
		if (reconnectTimer !== undefined) {
			runtime.clearTimeout(reconnectTimer)
			reconnectTimer = undefined
		}
	}

	/** Publish a generation close without letting a throwing listener escape teardown. */
	const publishSafely = (publish: () => void) => {
		try {
			publish()
		} catch (err) {
			logger.error({ err }, 'connection.update listener threw on the socket close')
		}
	}

	const makeClosePublish = (error: Error, initiatedBy: DisconnectInitiator) => () =>
		ev.emit('connection.update', {
			connection: 'close',
			lastDisconnect: { error, date: new Date(), initiatedBy }
		} as Partial<ConnectionState>)

	// Track the open transition centrally: it settles a pending `connect()`
	// and resets the reconnect attempt counter, mirroring upstream.
	ev.on('connection.update', update => {
		if (update.connection === 'open') {
			// A handshake completing after `disconnect()` cancelled this
			// generation, or after terminal shutdown started, must not
			// reopen it or settle its connect attempt as success: the
			// cancellation/shutdown already owns this generation's
			// outcome, and their completions reject the pending attempt.
			if (generationCancelled || destroying) return
			status = 'open'
			reconnectAttempt = 0
			settleConnect()
		} else if (update.connection === 'connecting' && status === 'open') {
			status = 'connecting'
		}
	})

	/**
	 * End one managed generation: cycle (or discard) the bridge client,
	 * publish the close, then let the reconnect policy decide whether a
	 * fresh generation follows. The first caller wins — `status` flips to
	 * `closing` synchronously, so a racing terminal event from the same
	 * generation (dispatcher and run completion both fire) is ignored.
	 * Settles with the teardown failure (flush) after publication and
	 * reconnect scheduling, so callers that joined this generation through
	 * `closingPromise` observe it bound to this generation's own promise —
	 * never through shared state a later generation could clear. Detached
	 * callers catch it (see the call sites); the internal clear branch
	 * handles it, so it never surfaces unobserved.
	 */
	const handleManagedGenerationEnd = (error: Error, publish: () => void, mode: 'cycle' | 'discard'): Promise<void> => {
		if (
			destroying ||
			terminalLogout ||
			status === 'closing' ||
			status === 'closed' ||
			status === 'reconnecting' ||
			status === 'idle' ||
			status === 'destroyed'
		) {
			return Promise.resolve()
		}
		const seq = generationSeq
		status = 'closing'
		let endError: Error | undefined
		// Deferred by a microtask so `closingPromise` below is assigned
		// before any connection end handler runs: an async body would
		// otherwise execute eagerly to its first await — through the
		// discard branch's handler invocation — and a handler calling
		// `destroy()` synchronously would bypass the join and start a
		// second teardown for the same generation.
		const done = Promise.resolve().then(async () => {
			try {
				if (mode === 'cycle') await owner.cycle(error)
				else {
					// A failed attempt that already adopted a client still owes
					// its connection cleanups: discard frees the client without
					// teardown, which is the only other place handlers run.
					if (owner.peek()) {
						runningEndHandlers = true
						try {
							runConnectionCleanups()
							await runConnectionEndHandlers(error)
						} finally {
							runningEndHandlers = false
						}
					}
					await owner.discard()
				}
			} catch (err) {
				endError = err instanceof Error ? err : new Error(String(err))
				logger.error({ err }, 'failed to tear down the socket generation')
			}
			initialized = false
			generationInFlight = false
			if (generationSeq !== seq || terminalLogout) {
				if (endError) throw endError
				return
			}
			if (destroying) {
				// Terminal intent landed while this cycle ran (a racing
				// destroy()/end() from a handler or outside): escalate through
				// destroy() so socket handlers, the terminal publish and the
				// once-only close still happen exactly once instead of the
				// cycle silently returning to a reconnectable state. Detached:
				// destroy() joins end(), whose finally awaits initPromise —
				// this very generation end on the discard path — so awaiting
				// it here would deadlock against itself. The teardown still
				// runs to completion in the background, and `destroying`
				// keeps any new generation from starting meanwhile.
				void destroy(error).catch(() => {})
				if (endError) throw endError
				return
			}
			status = 'closed'
			publishSafely(publish)
			// A close listener may have called `connect()`: that generation
			// owns the lifecycle from here, and consulting the policy again
			// would schedule a second one behind it.
			if (destroying || terminalLogout || generationSeq !== seq) {
				if (endError) throw endError
				return
			}

			const statusCode = statusCodeOf(error)
			let delay: number | false = false
			if (!stopReconnecting && reconnectPolicy) {
				try {
					delay = reconnectPolicy({
						error,
						statusCode,
						initiatedBy: initiatorForStatusCode(statusCode),
						attempt: reconnectAttempt + 1,
						isLoggedIn: Boolean(auth.creds.me?.id ?? user?.id)
					})
				} catch (err) {
					logger.error({ err }, 'reconnect policy threw; not reconnecting')
				}
			}
			// The policy itself may have recorded stop intent while it ran
			// (a disconnect()/destroy() call inside it lands before any
			// timer exists to cancel): a delay returned after that must
			// not arm a timer or resurrect the reconnecting status.
			if (delay !== false && (destroying || terminalLogout || stopReconnecting || generationSeq !== seq)) {
				delay = false
			}
			if (delay === false) {
				reconnectAttempt = 0
				settleConnect(error)
				if (endError) throw endError
				return
			}
			reconnectAttempt += 1
			status = 'reconnecting'
			logger.info({ attempt: reconnectAttempt, delayMs: delay, statusCode }, 'reconnecting')
			// Referenced on purpose, unlike auxiliary timers: a managed bot
			// whose only pending work is this reconnect must not let the
			// process exit before the attempt fires. It is cleared on
			// fire, cancel, disconnect and destroy, so it cannot leak.
			reconnectTimer = runtime.setTimeout(() => {
				reconnectTimer = undefined
				if (!stopReconnecting && !destroying && status === 'reconnecting') {
					startGeneration()
				}
			}, delay)
			if (endError) throw endError
		})
		closingPromise = done
		// `.then(clear, clear)`, not `.finally`: the derived branch handles a
		// rejection instead of leaving an unobserved rejected promise behind.
		const clearClosing = () => {
			if (closingPromise === done) closingPromise = undefined
		}
		void done.then(clearClosing, clearClosing)
		return done
	}
	/**
	 * Held in a reporter rather than captured, because `sock.onUnexpectedError`
	 * is an assignable property: a consumer that replaces it has to be the one
	 * the socket's own failure paths reach afterwards.
	 */
	const unexpectedErrors = makeUnexpectedErrorReporter(logger)

	const ctx: SocketContext = {
		ev,
		logger,
		fullConfig,
		encodeProto: (path, message) =>
			encodeProtoCompatCore(path, message, runtime.bridge.encodeProto.bind(runtime.bridge)),
		randomBytes: runtime.randomBytes,
		ws,
		reportUnexpectedError: unexpectedErrors.report,
		isGenerationCancelled: () => generationCancelled,
		isDestroying: () => destroying,
		getUser: () => user,
		getMe: () => {
			const me = auth.creds.me
			const id = user?.id ?? me?.id
			if (!id) return undefined
			return { ...me, id, ...(user?.lid ? { lid: user.lid } : {}) }
		},
		setUser: u => {
			user = u
		},
		withClient: makeWithClient(getClient)
	}
	function getClient(): Promise<WasmWhatsAppClient> {
		if (initError) return Promise.reject(initError)
		// Teardown retains the client through closing to disconnect the transport.
		// Ordinary operations must stop being admitted when close() is called.
		if (owner.isClosing() || destroying) {
			return Promise.reject(new Boom('Connection Closed', { statusCode: DisconnectReason.connectionClosed }))
		}

		// Otherwise gated on `initialized`, not merely on the client
		// existing. `adopt()` publishes it several awaits before
		// `setDeviceProps`, the account lookups and `run()`, so keying off
		// `peek()` alone would hand ordinary calls like `sendMessage()` a
		// half-built client whose read loop has not started — and skip the
		// `initError` check when startup later fails.
		if (initialized) {
			const ready = owner.peek()
			if (ready) return Promise.resolve(wrapBridgeClient(ready))
		}

		// A managed socket between generations (idle, closed, or waiting on
		// the reconnect timer) has no startup to queue behind: the settled
		// `initPromise` is a previous generation's, and awaiting it would
		// only rediscover there is no client.
		if (!autoConnect && !generationInFlight) {
			return Promise.reject(new Boom('Connection Closed', { statusCode: DisconnectReason.connectionClosed }))
		}

		return initPromise.then(() => {
			if (initError) throw initError
			// Closing may have started while initialization was pending.
			// This gate does not track admitted operations. Bridge 0.21.1 tolerates
			// free() during ordinary calls, but not during disconnect(); release
			// still awaits that drain before freeing the client.
			if (owner.isClosing() || destroying) {
				throw new Boom('Connection Closed', { statusCode: DisconnectReason.connectionClosed })
			}
			// The generation this call queued behind ended while it waited
			// (a managed init failure, say): there is no client to hand out
			// and none coming until `connect()` runs again.
			if (!initialized && !generationInFlight) {
				throw new Boom('Connection Closed', { statusCode: DisconnectReason.connectionClosed })
			}

			const built = owner.peek()
			if (!built) throw new Boom('Client not initialized', { statusCode: 500 })
			return wrapBridgeClient(built)
		})
	}
	// The native repository delegates Signal state directly to the core and does
	// not need the standalone transaction facade. Keep that facade lazy for the
	// public authState and custom repository contracts that can observe it.
	const signalAuthState = {
		creds: auth.creds,
		keys: fullConfig.makeSignalRepository === makeDefaultSignalRepository ? auth.keys : getExposedKeys()
	}
	bindSignalRepositoryContext(signalAuthState, ctx)
	const signalRepository = fullConfig.makeSignalRepository(signalAuthState, logger)
	const devicesMutex = makeMutex()
	const messageMutex = makeMutex()
	const receiptMutex = makeMutex()
	const appStatePatchMutex = makeMutex()
	const notificationMutex = makeMutex()
	const activeCallContexts = new Map<string, { peer: string; callCreator: string }>()
	connectionCleanups.push(() => activeCallContexts.clear())
	const groupMethods = makeGroupMethods(ctx)
	const communityMethods = makeCommunityMethods(ctx, groupMethods)
	const refreshParticipating = makeParticipatingRefreshHandler(ctx, {
		groupFetchAllParticipating: groupMethods.groupFetchAllParticipating,
		communityFetchAllParticipating: communityMethods.communityFetchAllParticipating
	})

	const eventHandlers = makeEventHandlers(
		ctx,
		{
			onPairSuccess: data => {
				pairedAccount = data
				owner
					.peek()
					?.getAccount?.()
					.then((acc: proto.IADVSignedDeviceIdentity | undefined) => {
						cachedAccount = acc ?? undefined
					})
					.catch(() => {})
				if (auth.store) {
					const refreshAuthState =
						runtime.refreshAuthState ?? (state => hydrateHostAuthCreds(state.store!, state.creds).then(() => undefined))
					void refreshAuthState(auth).then(
						() => ev.emit('creds.update', auth.creds),
						error => ctx.reportUnexpectedError(error, 'refreshing credentials after pairing')
					)
				}
			},
			onIncomingCall: event => {
				const { callId, callCreator, type } = event.action
				if (type === 'reject' || type === 'accept' || type === 'timeout' || type === 'terminate') {
					activeCallContexts.delete(callId)
				} else if (callCreator) {
					activeCallContexts.set(callId, { peer: event.from, callCreator })
				}
			},
			onDirtyState: event => refreshParticipating(event.dirtyType),
			/**
			 * The engine has stopped reconnecting, so this client is dead weight
			 * that only `free()` reclaims — `run()` returns `void`, so its loop
			 * exiting is otherwise invisible from here.
			 *
			 * Tearing down and reporting are both handed to the reporter: the close
			 * has to reach the consumer exactly once and only after this socket has
			 * released what it owns, or a replacement built in response overlaps it
			 * on the same auth folder.
			 */
			onTerminalClose: (error, publish) => {
				// A managed socket ends only the generation: the client cycles,
				// the close publishes, and the reconnect policy decides what
				// follows. The socket itself stays alive for `connect()`.
				if (!autoConnect && !terminalLogout && !destroying) {
					void handleManagedGenerationEnd(error, publish, 'cycle').catch(() => {})
					return
				}
				// `owner.close()`, not `end()`. `end()` short-circuits when called
				// from inside an end handler — it has to, or the handler awaits the
				// teardown waiting for it — and a terminal event raised from one of
				// those would then publish against an already-resolved promise,
				// letting a close listener build a replacement while the old client
				// is still owned. This waits for the real teardown, and cannot
				// deadlock because `reportAfter` runs it detached; nothing in the
				// teardown is waiting on this.
				reportTerminalClose(error, publish)
			},
			isAutoReconnectEnabled: () => autoReconnectEnabled,
			isManagedSocket: () => !autoConnect,
			takeDisconnectInitiator: () => {
				const initiator = pendingInitiator
				pendingInitiator = undefined
				return initiator
			},
			// Timers the dispatcher armed outlive the events that armed them, and
			// only the terminal-close path clears them. Ending the socket any other
			// way — `sock.end()`, an `await using` scope exiting — has to as well,
			// or one fires from a socket whose client is already freed.
			onCleanup: cleanup => connectionCleanups.push(cleanup)
		},
		{
			...makeHistoryRuntime(runtime),
			BinaryReader: runtime.bridge.BinaryReader,
			Long: runtime.Long,
			setTimeout: runtime.setTimeout,
			clearTimeout: runtime.clearTimeout
		} as never
	)

	const init = async () => {
		// Announce startup before awaiting storage, and allow callers to attach
		// listeners first. A slow or failed hydration still has a lifecycle.
		runtime.queueMicrotask(() => {
			if (owner.isClosing() || generationCancelled) return
			ev.emit('connection.update', {
				connection: 'connecting',
				receivedPendingNotifications: false,
				qr: undefined
			} as Partial<ConnectionState>)
		})
		await runtime.waitForAuthState?.(auth)
		// `initWasmEngine` reads `logger.level` synchronously while installing
		// the Rust-side logger: a consumer logger without the pino shape
		// (notably the throwing test double, which has no `level` at all)
		// throws here, before any socket exists. That throw is inside `init()`,
		// so without this guard it becomes an `initError` and `getClient()`
		// reports "Bridge client failed to initialize" instead of connecting.
		// The engine keeps its previous logger in that case, which is fine:
		// Rust-side log routing is process-global and outlives any one socket.
		// A throwing `logger.error` here would surface as an unhandled
		// rejection on a chain the caller never sees, so the fallback call is
		// guarded too.
		try {
			if (claimEngineInitialization()) {
				const bridgeLogger =
					typeof logger.level === 'string'
						? logger
						: {
								level: 'silent',
								trace: () => {},
								debug: () => {},
								info: () => {},
								warn: () => {},
								error: () => {}
							}
				runtime.bridge.initWasmEngine(bridgeLogger, runtime.nativeCrypto)
			}
		} catch (err) {
			resetEngineInitialization()
			throw err
		}

		// Auto-promote upstream-Baileys-style `auth: { creds, keys }` to a
		// `JsStoreCallbacks`-shaped store via `wrapLegacyStore`. The synthetic
		// `saveCreds` callback re-emits `creds.update` so the bot's existing
		// `ev.on('creds.update', saveCreds)` listener handles persistence —
		// matches the lifecycle hook every upstream-Baileys setup already
		// wires, so migration needs zero changes to the auth block.
		// The native memory backend lives inside one bridge client, so a
		// managed socket (which frees and replaces that client per
		// connection) would lose its paired session on reconnect. Managed
		// sockets therefore always pass the host-backed store, which the
		// socket closure reuses for every generation.
		const useNativeMemory = autoConnect && auth.store ? isNativeMemoryStore(auth.store) : false
		// Default native sockets pass one socket-owned handle in the
		// existing store slot so every generation shares the same
		// in-WASM backend. Bridges without the export keep today's
		// ephemeral null store; no state crosses this boundary.
		let bridgeStore: JsStoreCallbacks | null = useNativeMemory ? null : (auth.store ?? null)
		if (useNativeMemory && runtime.bridge.NativeStoreOwner && runtime.bridge.createWhatsAppClientWithNativeStore) {
			nativeStoreOwner ??= new runtime.bridge.NativeStoreOwner()
		}
		if (!bridgeStore && !useNativeMemory && auth.creds && auth.keys) {
			if (!runtime.wrapLegacyStore) throw new Error('legacy auth requires the Node runtime')
			const legacyState = { creds: auth.creds, keys: auth.keys }
			const wrapped = await runtime.wrapLegacyStore(
				legacyState,
				async () => {
					ev.emit('creds.update', auth.creds!)
				},
				logger
			)
			bridgeStore = wrapped
			// Stash on the closure so `end()` can drain the debounced
			// `saveCreds` timer. `auth.store?.flush?.()` only runs when the
			// caller passed an explicit store — this auto-wrap path needs
			// its own hook.
			autoWrappedStore = wrapped
			logger.debug('auth: auto-wrapped legacy {creds, keys} via wrapLegacyStore')
		}
		if (useNativeMemory) logger.debug('auth: using socket-local native memory backend')

		const transport = makeTransport({
			...fullConfig,
			setTimeout: runtime.setTimeout,
			clearTimeout: runtime.clearTimeout
		})
		const httpClient = makeHttpClient(fullConfig)
		const cacheConfig = resolveRecentMessageCacheConfig(fullConfig.cache, fullConfig.recentMessageCache) ?? null
		// Passed through exactly as configured, never normalized by truthiness:
		// the bridge only honours a literal `true` here and rejects any
		// other truthy value at construction, so a `!!`/ternary-style
		// coercion could promote a malformed opt-out into an opt-in.
		// Absent stays strict.
		const dangerSkipCertChainVerify = fullConfig.dangerSkipCertChainVerify
		const policies: ClientPolicies = {
			...makeHistorySyncAdmission(shouldSyncHistoryMessage),
			additionalStaticMediaHosts: fullConfig.additionalStaticMediaHosts,
			presencePolicy: fullConfig.markOnlineOnConnect === false ? 'manual' : 'automatic'
		}
		const created =
			nativeStoreOwner && runtime.bridge.createWhatsAppClientWithNativeStore
				? await runtime.bridge.createWhatsAppClientWithNativeStore(
						nativeStoreOwner,
						transport,
						httpClient,
						eventHandlers,
						cacheConfig,
						fullConfig.version,
						fullConfig.wantedPreKeyCount ?? null,
						dangerSkipCertChainVerify,
						policies
					)
				: await runtime.bridge.createWhatsAppClient(
						transport,
						httpClient,
						eventHandlers,
						bridgeStore,
						cacheConfig,
						fullConfig.version,
						fullConfig.wantedPreKeyCount ?? null,
						dangerSkipCertChainVerify,
						policies
					)

		// `end()` can land while the client is still being built — a `sock.end()`
		// or `await using` right after `makeWASocket()` does exactly that. When
		// it has, `adopt` frees this client and tells us to stop: nothing else
		// would ever own it, and `run()` below would reconnect it forever
		// against a socket the caller already disposed.
		// `adopt` starts releasing the refused client; joining it here keeps
		// that work inside `initPromise`, which `Symbol.asyncDispose` awaits.
		// `adopt` also refuses when `discard()` already reset a half-built
		// client to `starting` (init failure after adopt): the client is being
		// released by that path, and `run()` below would reconnect a freed
		// handle forever, so stop the same way.
		// Bridge 0.23 can finish the constructor before its initial store
		// enumeration has settled. If teardown won the race, wait on a normal
		// client operation before releasing the refused client so that this
		// initialization work cannot outlive async disposal.
		if (owner.isClosing()) await created.getJid().catch(() => undefined)
		if (!owner.adopt(created)) return owner.settled()

		// A previous generation closed the transport facade; reopen it for
		// this one. The run loop below, not `ws.connect()`, owns connecting.
		ws.reopen()

		// Fallback for standalone helpers like `downloadContentFromMessage`
		// that carry no socket reference. Registered wrapped so those helpers
		// reject with a caller stack too; the memoized wrap keeps the
		// unregister identity check working.
		_registerActiveBridgeClient(wrapBridgeClient(created), logger)

		// Replay a preference set before the client existed. `setAutoReconnect`
		// forwards through `client?.`, so `makeWASocket(cfg).setAutoReconnect(false)`
		// — the idiomatic first line — used to move only the JS mirror and leave
		// the engine retrying.
		if (!autoReconnectEnabled) created.setAutoReconnect(false)

		// Everything below talks to `created`, which stays valid for the whole
		// body, and re-checks `isClosing()` between awaits: once teardown has
		// started it owns this client, and issuing more bridge calls against it
		// races the release.
		if (fullConfig.pushName) {
			await created.setInitialPushName(fullConfig.pushName)
		}
		if (owner.isClosing() || generationCancelled) return

		const [osName, browserName] = fullConfig.browser

		const deviceOs = browserName === 'Android' ? 'Android' : osName
		await created.setDeviceProps({
			os: deviceOs,
			platformType: browserToPlatformType(browserName),
			...fullConfig.deviceProps
		})
		if (owner.isClosing() || generationCancelled) return

		const [jid, lid, account] = await Promise.all([
			created.getJid(),
			created.getLid(),
			created.getAccount().catch(() => undefined)
		])
		if (owner.isClosing() || generationCancelled) return

		if (jid) {
			user = { id: jid, lid: lid ?? undefined }
		}

		if (account) {
			cachedAccount = account
		}

		// Android browser slot flips the noise-handshake identity to
		// `UserAgent.platform = ANDROID` (no `web_info`), mirroring upstream
		// Baileys PR #2201. Required for the server to deliver view_once payloads.
		if (browserName === 'Android') {
			await created.setClientProfile({ preset: 'android', osVersion: osName })
			if (owner.isClosing() || generationCancelled) return
		}

		if (isRawNodeForwardingEnabled(ws)) {
			created.setRawNodeForwarding(true)
		}

		// Same race as above: teardown already owns and releases this client, so
		// starting the read loop now would run against a handle about to go.
		if (owner.isClosing() || generationCancelled) return

		// `run()` deliberately returns immediately so callers can use the
		// client while supervision owns its background task. Registering the
		// completion observer after it is started is safe: bridge 0.21.0 admits
		// late observers against the stored result for this run generation.
		created.run()
		const observedClient = created
		void created
			.waitForRunCompletion()
			.then(
				completion => {
					// The owner identity is the socket generation fence. A completion
					// from a client that teardown already released must never close a
					// later socket using the same auth state.
					if (owner.isClosing() || owner.peek() !== observedClient) return
					const error = runCompletionError(completion)
					if (!autoConnect && !terminalLogout && !destroying) {
						void handleManagedGenerationEnd(
							error,
							makeClosePublish(error, initiatorForStatusCode(statusCodeOf(error))),
							'cycle'
						).catch(() => {})
						return
					}
					reportTerminalClose(error, () =>
						ev.emit('connection.update', {
							connection: 'close',
							lastDisconnect: { error, date: new Date() }
						} as Partial<ConnectionState>)
					)
				},
				error => {
					if (owner.isClosing() || owner.peek() !== observedClient) return
					const closeError = new Boom('Connection run ended without a completion result', {
						statusCode: DisconnectReason.connectionClosed
					})
					if (!autoConnect && !terminalLogout && !destroying) {
						void handleManagedGenerationEnd(
							closeError,
							makeClosePublish(closeError, initiatorForStatusCode(statusCodeOf(closeError))),
							'cycle'
						).catch(() => {})
						try {
							logger.error({ err: error }, 'bridge run completion observation failed')
						} catch {
							// A consumer logger cannot prevent the generation cleanup above.
						}
						return
					}
					reportTerminalClose(closeError, () =>
						ev.emit('connection.update', {
							connection: 'close',
							lastDisconnect: { error: closeError, date: new Date() }
						} as Partial<ConnectionState>)
					)
					try {
						logger.error({ err: error }, 'bridge run completion observation failed')
					} catch {
						// A consumer logger cannot prevent the terminal cleanup above.
					}
				}
			)
			.catch(() => {
				// The reporter contains teardown and publish failures; this final guard
				// also contains a consumer logger that throws from an observation path.
			})
		initialized = true
	}

	/**
	 * Joins startup too, not just the teardown.
	 *
	 * `owner.close()` covers the client it can see. A close landing while
	 * `createWhatsAppClient()` is still pending sees none — the client arrives
	 * afterwards, `adopt()` refuses it, and the release runs detached. Without
	 * waiting for `init()` to finish, `await sock.end()` therefore returns while
	 * that client is still disconnecting and being freed, and the replacement
	 * socket the consumer builds next overlaps it on the same auth folder.
	 *
	 * `initPromise` is declared below and swallows its own failures, so this
	 * neither hits its TDZ (nothing can call `end` during the synchronous
	 * construction below) nor masks the teardown error.
	 */
	const end = (error: Error | undefined): Promise<void> => {
		// Intent lands first, unconditionally: a call arriving while end
		// handlers run must not lose the terminal shutdown. Inside the
		// legacy socket-handler phase the call then resolves without
		// joining — the teardown is waiting for that handler, and handing
		// it that promise would deadlock. In the new connection-handler
		// phase there is no legacy early return: external callers join
		// the real teardown below, and new handlers return intent
		// instead of awaiting this method. The owner completes the
		// recorded intent once handlers settle.
		destroying = true
		stopReconnecting = true
		cancelReconnectTimer()
		if (status !== 'destroyed') status = 'closing'
		if (runningSocketEndHandlers) return Promise.resolve()
		return (async () => {
			// Join any generation cleanup already in flight (cycle or
			// failed-init discard) before closing the owner, as destroy()
			// does: that cleanup is the single authority for this
			// generation's handlers, and external callers settle only
			// after it and the terminal teardown both complete.
			const pendingCleanup = joinGenerationCleanup()
			if (pendingCleanup) await pendingCleanup
			return owner
				.close(error)
				.finally(() => initPromise)
				.finally(() => {
					status = 'destroyed'
					// Fulfillment means the connection opened: an end with no
					// supplied error still rejects a pending attempt, it must
					// not resolve it on a destroyed socket.
					settleConnect(error ?? new Boom('Connection Closed', { statusCode: DisconnectReason.connectionClosed }))
				})
		})()
	}

	let initError: Error | undefined
	let initPromise: Promise<void> = Promise.resolve()
	// Started only once `end` exists. `init()`'s synchronous prefix reaches
	// `await createWhatsAppClient(...)` before the bridge can dispatch anything,
	// so today nothing can call `onTerminalClose` — and therefore `end` — that
	// early. But that is an argument about the current shape of `init()`, not a
	// rule the code enforces: dispatch a terminal close any sooner and line 401
	// becomes a `ReferenceError` inside a bridge callback, where no `try/catch`
	// of ours can reach it. Ordering it here makes the dependency structural.
	const runInit = () =>
		init().catch(err => {
			// A failure caused by an explicit shutdown must keep its existing
			// Connection Closed behavior and must not publish a second lifecycle.
			if (owner.isClosing()) return owner.discard()
			if (generationCancelled) {
				// The disconnect that cancelled this generation is awaiting
				// initPromise and then cycles the owner. Leaving an adopted
				// client in place lets that cycle run the full generation
				// teardown (handlers, flush, release); discarding here
				// would return the owner to starting and skip it entirely.
				return owner.peek() ? Promise.resolve() : owner.discard()
			}
			initError = new Boom(
				'Bridge client failed to initialize: ' + (err instanceof Error ? err.message : String(err)),
				{
					statusCode: 500,
					decorate: { cause: err }
				}
			)
			try {
				logger.error({ err }, 'failed to initialize bridge client')
			} catch {
				// A consumer logger cannot prevent the half-built-client
				// cleanup below — and an unguarded throw here surfaces as an
				// unhandled rejection on a chain the caller never sees.
			}

			// Initialization can fail before run() installs its completion observer.
			// Report that failure through the same once-only lifecycle as a run exit.
			// Keep this detached: the reporter joins initPromise after teardown, so
			// awaiting it here would make initialization wait for itself.
			if (!owner.isClosing()) {
				const error = initError
				// A managed generation that failed to start ends like any other
				// generation: discard the half-built client (no socket teardown),
				// publish the close, and let the policy decide. Returning its
				// promise keeps the cleanup inside this generation's initPromise.
				if (!autoConnect && !terminalLogout && !destroying) {
					// The generation promise carries a teardown failure to
					// callers that joined it through `closingPromise`; this
					// starter promise never rejects, as documented above.
					return handleManagedGenerationEnd(
						error,
						makeClosePublish(error, initiatorForStatusCode(statusCodeOf(error))),
						'discard'
					).catch(() => {})
				}
				reportTerminalClose(error, () =>
					ev.emit('connection.update', {
						connection: 'close',
						lastDisconnect: { error, date: new Date() }
					} as Partial<ConnectionState>)
				)
			}
			// Join teardown without allowing its failure to reject initPromise.
			return owner.discard().catch(() => {})
		})

	/**
	 * Start one bridge client generation. Function declaration so the
	 * reconnect timer and `connect()` below can reach it regardless of the
	 * textual order the construction sequence imposes.
	 */
	function startGeneration() {
		generationSeq++
		const seq = generationSeq
		initialized = false
		initError = undefined
		generationInFlight = true
		generationCancelled = false
		// A fresh generation never inherits a previous one's initiator intent.
		pendingInitiator = undefined
		status = 'connecting'
		initPromise = runInit()
		const clearInFlight = () => {
			if (generationSeq === seq) generationInFlight = false
		}
		void initPromise.then(clearInFlight, clearInFlight)
	}

	if (autoConnect) startGeneration()

	/**
	 * Idempotent shutdown that later callers can actually await — the socket
	 * now ends *itself* on a terminal disconnect, so a consumer's
	 * `await sock.end()` is usually the second call. Resolving it early while
	 * the first was still flushing turned
	 * `close` → `await sock.end()` → `makeWASocket()` into two writers on one
	 * auth folder.
	 */

	const runLogout = async (msg?: string) => {
		terminalLogout = true
		// Recorded before the bridge call so its loggedOut dispatch (and
		// our fallback below) publish as locally initiated, not server.
		pendingInitiator = 'local'
		user = undefined
		const logoutError = new Boom(msg || 'Logged out', { statusCode: DisconnectReason.loggedOut })

		// `Client::logout()` dispatches `LoggedOut` itself, which the dispatcher
		// turns into the terminal close. Reporting our own on top of that gave
		// consumers two `close` events for one logout, and upstream guarantees
		// at most one — so watch for the dispatcher's instead of assuming
		// either way. Counting rather than flagging, because a terminal close
		// may already have happened earlier in this socket's life.
		// `Client::logout()` dispatches `LoggedOut` itself, which the dispatcher
		// turns into the terminal close. Reporting our own on top of that gave
		// consumers two closes for one logout, and upstream guarantees at most
		// one — so watch for the dispatcher's instead of assuming either way.
		const reportedBefore = terminalClose.hasReported()
		const live = owner.peek()
		if (live) {
			try {
				await live.logout()
			} catch {
				/* ignore */
			}
		}

		// Nothing announced it: no client at all, or `logout()` threw before the
		// bridge got to it. Upstream always reports exactly one close for a
		// logout, so emitting none would be worse than emitting one too many.
		// Keyed on a close having been *reported*, not on the socket closing —
		// a plain `end()` reports nothing, so keying off that would let a logout
		// racing one finish with no close at all.
		const mayNeedFallback = !reportedBefore && !terminalClose.hasReported()

		try {
			await end(logoutError)
		} finally {
			// After the teardown, like the dispatcher's own close: doing it
			// before would hand a logged-out handler a socket still flushing the
			// auth folder it is about to delete. In a `finally` because `end()`
			// rethrows the first flush failure and the owner releases the client
			// regardless — on that path listeners would otherwise see no
			// terminal close at all for a socket that has definitely ended.
			// Rechecked here, not just before the await: a dispatcher close
			// arriving while `end()` ran would otherwise be followed by this
			// stale decision, giving consumers two closes for one logout.
			if (mayNeedFallback && !terminalClose.hasReported()) {
				terminalClose.reportNow(() => {
					pendingInitiator = undefined
					ev.emit('connection.update', {
						connection: 'close',
						lastDisconnect: {
							error: logoutError,
							date: new Date(),
							initiatedBy: 'local'
						}
					} as Partial<ConnectionState>)
				})
			}
		}

		// The close is published on a chain one hop further out than the
		// teardown both paths await, so without this `await sock.logout()`
		// returns just before the event it caused.
		//
		// Skipped when re-entered from an end handler, for the same reason
		// `end()` short-circuits there: the publish waits for the teardown, the
		// teardown waits for the handler, and the handler would be waiting here
		// — stalled until the watchdog fires.
		if (!runningEndHandlers) await terminalClose.published()
	}

	// The first run is the completion disconnect() joins while a logout
	// is in flight. Every logout() call still executes a fresh run, as
	// legacy: a handler awaiting logout() must settle through the
	// guarded end() inside its own run instead of joining the teardown
	// awaiting that handler. Tradeoff, unchanged from legacy: a second
	// external logout() during a gated handler likewise settles through
	// its fresh run without joining, so disconnect() — not logout() —
	// is the barrier that waits for the first logout's completion.
	const logout = (msg?: string): Promise<void> => {
		const run = runLogout(msg)
		logoutPromise ??= run
		return run
	}

	const registerSocketEndHandler = (handler: (error: Error | undefined) => void | Promise<void>) => {
		socketEndHandlers.push(handler)
	}

	const registerConnectionEndHandler = (handler: ConnectionEndHandler) => {
		connectionEndHandlers.push(handler)
	}

	/**
	 * Connect to WhatsApp, or join the connection attempt already running.
	 * Resolves once the socket is open and rejects with the error that
	 * closed the connection if it closes first and no reconnect follows.
	 * Each call after a disconnect mints a fresh bridge client generation;
	 * the socket, its listeners, and its handlers stay the same objects.
	 */
	const connect = async (): Promise<void> => {
		// From inside a connection end handler, joining the closing
		// generation would await the very teardown that is waiting for
		// this handler to return. Reject explicitly instead; a close
		// listener (published after teardown) can still reconnect.
		if (runningEndHandlers) {
			throw new Boom('Connection Closed', { statusCode: DisconnectReason.connectionClosed })
		}
		if (destroying || terminalLogout) {
			throw new Boom('The socket was destroyed', { statusCode: DisconnectReason.connectionClosed })
		}
		const disconnectSeqAtEntry = disconnectSeq
		stopReconnecting = false
		if (status === 'open') return
		if (status === 'connecting') return ensurePendingConnect()
		// Join the closing generation before registering this attempt. A
		// `connect()` from a close listener must not share the closing
		// generation's pending promise: that path settles it with the old
		// close error when no reconnect follows, which would fail this new
		// attempt even though its own connection later opens.
		// A failed previous teardown (flush) was already delivered to its
		// own callers; this new attempt proceeds regardless.
		const pendingCleanup = joinGenerationCleanup()
		if (pendingCleanup) await pendingCleanup
		// A disconnect issued after this attempt queued wins over it: the
		// consumer awaited a shutdown, so starting a generation now would
		// reopen the socket behind their back.
		if (disconnectSeq !== disconnectSeqAtEntry) {
			throw new Boom('Connection Closed', { statusCode: DisconnectReason.connectionClosed })
		}
		if (destroying || terminalLogout) {
			throw new Boom('The socket was destroyed', { statusCode: DisconnectReason.connectionClosed })
		}
		// A concurrent `connect()` may have started (or opened) the generation
		// while this call was joining the closing one.
		const settledStatus = ((): SocketStatus => status)()
		if (settledStatus === 'open') return
		if (settledStatus === 'connecting') return ensurePendingConnect()
		cancelReconnectTimer()
		reconnectAttempt = 0
		const promise = ensurePendingConnect()
		startGeneration()
		return promise
	}

	/**
	 * Close the current connection and keep the socket: the bridge client
	 * generation is torn down and freed, the close is published as locally
	 * initiated, and no reconnect happens until `connect()` is called again.
	 */
	const disconnect = async (error?: Error): Promise<void> => {
		// Cancellation lands first, even when this call cannot join the
		// teardown: an external disconnect during an end handler must
		// still stop the reconnect policy from firing after it returns.
		cancelReconnectTimer()
		stopReconnecting = true
		disconnectSeq++
		// Terminal intent already landed (e.g. a connection handler
		// returned destroy intent): this disconnect joins the terminal completion
		// instead of reporting generation completion while terminal
		// resources are still in use. Generation completion without
		// terminal intent still settles at the cycle below.
		if (destroying) return destroy()
		if (terminalLogout) {
			// Logout owns the client until its bridge call, teardown and
			// published close settle: join that same completion instead
			// of reporting done with the client still live.
			if (logoutPromise) await logoutPromise
			return
		}
		const reason = error ?? new Boom('Disconnected', { statusCode: DisconnectReason.connectionClosed })
		// This method never branches on who is calling: outside a handler
		// it joins the generation completion below instead of reporting
		// done while handlers still run. Legacy socket handlers that need
		// intent-only shutdown use `end()` (see Types/Socket.ts) and must
		// not await this method from inside the handler.
		if (runningEndHandlers) {
			// Join this generation's own promise: its rejection is bounded
			// to this generation, whichever teardown route (managed or
			// manual) produced it and whether or not a later generation
			// has already started by the time this caller observes it.
			const closing = closingPromise
			let closingError: unknown
			let hasClosingError = false
			if (closing) {
				try {
					await closing
				} catch (err) {
					closingError = err
					hasClosingError = true
				}
			}
			// Terminal intent may have landed while joining (a handler
			// returning destroy intent as the generation settled): this
			// disconnect then joins the terminal completion instead of
			// reporting generation completion with resources still in use.
			// The generation failure stays observable after that join.
			if (destroying) {
				try {
					await destroy()
				} catch (err) {
					if (!hasClosingError) throw err
				}
				if (hasClosingError) throw closingError
				return
			}
			if (hasClosingError) throw closingError
			return
		}

		if (status === 'idle' || status === 'closed' || status === 'destroyed') {
			settleConnect(reason)
			return
		}
		if (status === 'reconnecting') {
			// The generation already ended and published its close; only the
			// scheduled reconnect is cancelled.
			status = 'closed'
			settleConnect(reason)
			return
		}
		if (status === 'closing') {
			if (closingPromise) {
				let closingError: unknown
				let hasClosingError = false
				try {
					await closingPromise
				} catch (err) {
					closingError = err
					hasClosingError = true
				}
				settleConnect(reason)
				// Terminal intent may have landed while joining (the
				// generation escalated through a detached destroy()):
				// join that completion too, keeping this generation's
				// failure (flush) as the reported error.
				if (destroying) {
					try {
						await destroy()
					} catch (err) {
						if (!hasClosingError) throw err
					}
				}
				if (hasClosingError) throw closingError
				return
			}
			settleConnect(reason)
			return
		}

		pendingInitiator = 'local'
		const seq = generationSeq
		status = 'closing'
		generationCancelled = true
		let cycleError: unknown
		let hasCycleError = false
		const done = (async () => {
			// Join startup first. A disconnect landing mid-init cancels the
			// generation (`init()` bails before `run()`), and joining its
			// promise keeps the old startup from adopting or connecting a
			// client after this disconnect has settled.
			if (generationInFlight) await initPromise.catch(() => {})
			try {
				await owner.cycle(reason)
			} catch (err) {
				// Cleanup and publication still complete below; the failure
				// is then thrown from this shared promise itself, so every
				// joined caller sees it — like `end()`, a durable disconnect
				// stays distinguishable from one whose auth writes were
				// never persisted.
				cycleError = err
				hasCycleError = true
				logger.error({ err }, 'failed to tear down the socket generation')
			}
			// The manual publish below carries its own 'local' initiator and
			// bypasses the dispatcher's consumption, so the pending value
			// must not survive into the next generation's transport close.
			pendingInitiator = undefined
			initialized = false
			generationInFlight = false
			if (generationSeq !== seq || terminalLogout) {
				if (hasCycleError) throw cycleError
				return
			}
			if (destroying) {
				// Terminal intent landed while this cycle ran: escalate through
				// destroy() (as the managed-generation path does) so the socket
				// handlers and terminal publish still happen exactly once.
				// Detached for the same reason as there: destroy()'s
				// completion waits for this generation end to settle first.
				void destroy(reason).catch(() => {})
				if (hasCycleError) throw cycleError
				return
			}
			status = 'closed'
			publishSafely(makeClosePublish(reason, 'local'))
			if (generationSeq === seq && !destroying && !terminalLogout) {
				settleConnect(reason)
			}
			if (hasCycleError) throw cycleError
		})()
		closingPromise = done
		const clearClosing = () => {
			if (closingPromise === done) closingPromise = undefined
		}
		// `.then(clear, clear)`, not `.finally`: a rejected shared teardown
		// must not leave an unobserved rejected branch behind.
		void done.then(clearClosing, clearClosing)
		try {
			await done
		} catch (err) {
			// The same terminal join as the other disconnect paths, after
			// this generation operation has settled (joining from inside
			// it would cycle through `closingPromise`): terminal intent
			// keeps its completion, the flush failure stays reported.
			if (destroying) {
				try {
					await destroy()
				} catch {
					// The generation failure below governs this caller;
					// destroy()'s own callers still see its rejection.
				}
			}
			throw err
		}
		if (destroying) await destroy()
	}

	/**
	 * Release the socket for good: terminal teardown (connection and socket
	 * end handlers, store flush, client free), then a locally initiated
	 * close if a connection existed. The socket cannot connect again.
	 */
	const destroy = (error?: Error): Promise<void> => {
		const reason = error ?? new Boom('Socket destroyed', { statusCode: DisconnectReason.connectionClosed })
		// Intent lands synchronously, before any join: a call arriving while
		// end handlers run must not lose the terminal shutdown. This method
		// never branches on who is calling: every caller joins the real
		// completion below, so an external call during a gated handler
		// waits for flush, handlers and client release to finish. Legacy
		// socket handlers keep `end()` for intent-only shutdown and must
		// not await this method from inside the handler (see
		// Types/Socket.ts); connection handlers return intent instead.
		destroying = true
		stopReconnecting = true
		cancelReconnectTimer()
		const hadConnection =
			status === 'connecting' || status === 'open' || status === 'closing' || status === 'reconnecting'
		if (status !== 'destroyed') status = 'closing'
		if (destroyPromise) return destroyPromise
		destroyPromise = (async () => {
			// A generation teardown may still be finishing (connection
			// handlers running): let it settle first — its own destroy
			// escalation joins this same promise — then close terminally.
			const pendingCleanup = joinGenerationCleanup()
			if (pendingCleanup) await pendingCleanup
			try {
				await owner.close(reason).finally(() => initPromise)
			} finally {
				status = 'destroyed'
				settleConnect(reason)
				if (hadConnection) {
					// Publish through the once-only terminal claim itself. A server
					// close that landed during teardown already claimed it and
					// will publish its own close; publishing ours beside it would
					// report the close twice. Either way this destroy settles
					// only after that single publication: the reporter's own
					// teardown chain never awaits this promise, and its
					// watchdog bounds the wait if teardown hangs. A close
					// listener must not await destroy() either: it runs
					// inside this publication, so it may only call it
					// without awaiting.
					terminalClose.reportNow(() => publishSafely(makeClosePublish(reason, 'local')))
					await terminalClose.published()
				}
			}
		})()
		return destroyPromise
	}

	const waitForConnectionUpdate = (
		check: (u: Partial<ConnectionState>) => Promise<boolean | undefined>,
		timeoutMs?: number
	) => {
		return new Promise<void>((resolve, reject) => {
			let timeout: unknown
			const cleanup = () => {
				ev.off('connection.update', listener)
				if (timeout !== undefined) runtime.clearTimeout(timeout)
			}
			const listener = async (update: Partial<ConnectionState>) => {
				if (update.connection === 'close') {
					cleanup()
					reject(
						update.lastDisconnect?.error ??
							new Boom('Connection Closed', { statusCode: DisconnectReason.connectionClosed })
					)
					return
				}
				try {
					if (!(await check(update))) return
					cleanup()
					resolve()
				} catch (error) {
					cleanup()
					reject(error)
				}
			}

			ev.on('connection.update', listener)
			if (timeoutMs) {
				timeout = unrefTimer(
					runtime.setTimeout(() => {
						cleanup()
						reject(new Boom('Timed out waiting for connection update', { statusCode: 408 }))
					}, timeoutMs)
					// Don't keep the process alive if the caller has already stopped
					// awaiting (e.g. sock.end() during shutdown with in-flight queries).
				)
			}
		})
	}

	const fetchReachoutTimelock = async (): Promise<ReachoutTimelockState> => {
		const payload = await ctx.withClient(client => client.fetchReachoutTimelock())
		const state = mapReachoutTimelock(payload) ?? { isActive: false }
		ev.emit('connection.update', { reachoutTimeLock: state } as Partial<ConnectionState>)
		return state
	}
	const query = makeQueryFunction(async (node, timeoutMs) => {
		const result = (await ctx.withClient(client => client.queryNode(node, timeoutMs))) as BinaryNode
		assertNodeErrorFree(result)
		return result
	}, generateMessageTag)
	const waitForMessage = makeTaggedMessageWaiter(ws, logger, fullConfig.defaultQueryTimeoutMs, {
		setTimeout: runtime.setTimeout,
		clearTimeout: runtime.clearTimeout
	})
	const usyncMethods = makeUSyncMethods({
		queryNode: query,
		queryUsync: async typedQuery => ctx.withClient(client => client.queryUsync(typedQuery))
	})

	const sock = {
		ev,
		logger,
		ws,
		type: 'md' as const,
		/**
		 * `await using sock = makeWASocket(config)` — frees the wasm client on
		 * scope exit. Nothing else can: the bridge holds the JS event callbacks
		 * as wasm-bindgen externrefs and those callbacks reach back to this
		 * closure, so the reference cycle crosses the JS/wasm boundary and no
		 * `FinalizationRegistry` will ever fire for the client.
		 *
		 * Delegates to `end()`, so it flushes the auth store and is idempotent.
		 *
		 * Then awaits `initPromise`, because `end()` alone does not satisfy the
		 * async-disposal contract: called before `createWhatsAppClient()`
		 * settles, it sees `client === undefined`, frees nothing, and resolves
		 * while initialization is still running. What actually disposes that
		 * client is the `ended` guard inside `init()` — so code after the
		 * `await using` scope would otherwise overlap with bridge construction,
		 * event callbacks, and store access. `end()` runs first because it sets
		 * `ended` synchronously, which is what makes `init()` bail out early.
		 *
		 * The `finally` is load-bearing: `end()` rethrows the first auth-store
		 * flush failure, and letting that propagate directly would skip the wait
		 * and resolve the disposer with `init()` still in flight — losing the
		 * one guarantee it exists to provide, in exactly the situation where
		 * cleanup already went wrong. `initPromise` swallows its own failures,
		 * so awaiting it here cannot mask the flush error.
		 */
		async [Symbol.asyncDispose]() {
			try {
				await end(undefined)
			} finally {
				await initPromise
			}
		},
		// Upstream `socket.ts:1106-1108` returns `authState.creds.me`, which
		// carries `{ id, lid, name, verifiedName, ... }` — full Contact
		// shape. Returning the bare `{id, lid}` like before broke
		// upstream-port code that read `sock.user.name` /
		// `sock.user.verifiedName`. Build the same structure on the fly
		// from the merged auth.creds + paired-account state.
		get user(): Contact | undefined {
			if (!user?.id) return undefined
			return {
				id: user.id,
				lid: user.lid,
				name: pairedAccount?.businessName ?? auth.creds?.me?.name,
				verifiedName: auth.creds?.me?.verifiedName,
				...(auth.creds?.me?.phoneNumber ? { phoneNumber: auth.creds.me.phoneNumber } : {})
			}
		},
		get waClient() {
			const live = owner.peek()
			return live && wrapBridgeClient(live)
		},
		/** Where the socket is in its life. `sock.getStatus()` reads the same value. */
		get status(): SocketStatus {
			return status
		},
		get isConnected() {
			return owner.peek()?.isConnected() ?? false
		},
		get isLoggedIn() {
			return owner.peek()?.isLoggedIn() ?? false
		},
		get authState(): { creds: AuthenticationCreds; keys: SignalKeyStoreWithTransaction } {
			return {
				creds: {
					...auth.creds,
					...(user ? { me: { ...auth.creds.me, id: user.id, lid: user.lid } as Contact } : {}),
					...(cachedAccount ? { account: cachedAccount } : {}),
					...(pairedAccount?.platform ? { platform: pairedAccount.platform } : {})
				},
				keys: getExposedKeys()
			}
		},
		devicesMutex,
		messageMutex,
		receiptMutex,
		appStatePatchMutex,
		notificationMutex,
		generateMessageTag,
		sendNode: async (frame: BinaryNode) => {
			return ctx.withClient(client => client.sendNode(frame))
		},
		assertSessions: async (jids: string[], force?: boolean) => {
			return ctx.withClient(client => client.assertSessions(jids, force ?? false))
		},
		getUSyncDevices: async (jids: string[], useCache: boolean, ignoreZeroDevices: boolean) => {
			return ctx.withClient(client => client.getUSyncDevices(jids, useCache, ignoreZeroDevices))
		},
		waitForMessage,
		query,
		sendRawMessage: async (data: Uint8Array | Buffer) => {
			return ctx.withClient(client => client.sendRawMessage(data instanceof Uint8Array ? data : new Uint8Array(data)))
		},
		/**
		 * `dsmMessage` is accepted so the signature matches upstream, and
		 * refused rather than ignored. Upstream uses it to encrypt a different
		 * plaintext for the caller's own other devices; the engine encrypts one
		 * payload for every recipient, so honouring it is not possible here and
		 * dropping it would send those devices the wrong message.
		 */
		createParticipantNodes: async (
			jids: string[],
			message: proto.IMessage,
			extraAttrs?: BinaryNode['attrs'],
			dsmMessage?: proto.IMessage
		): Promise<{ nodes: BinaryNode[]; shouldIncludeDeviceIdentity: boolean }> => {
			if (dsmMessage) {
				throw new Boom(
					'createParticipantNodes: dsmMessage is not supported, the engine encrypts one payload for every recipient and cannot substitute a different one for your own devices',
					{ statusCode: 501 }
				)
			}
			const bytes = ctx.encodeProto!('Message', message as Record<string, unknown>)
			return ctx.withClient(client => client.createParticipantNodesBytes(jids, bytes, extraAttrs ?? {}))
		},
		signalRepository,
		...makePreKeyMethods(ctx),
		end,
		logout,
		connect,
		disconnect,
		destroy,
		getStatus: () => status,
		registerSocketEndHandler,
		registerConnectionEndHandler,
		waitForConnectionUpdate,
		setAutoReconnect: (enabled: boolean) => {
			// Mirrored locally because the dispatcher has to know: with this off,
			// a plain drop is terminal rather than the start of a backoff.
			autoReconnectEnabled = enabled
			owner.peek()?.setAutoReconnect(enabled)
		},
		/**
		 * Update presence either globally (`available`/`unavailable`) or per-chat
		 * (`composing`/`recording`/`paused`), matching upstream Baileys' overload.
		 * Chat-state updates require `toJid`; omitting it raises `Boom(400)` so the
		 * caller hears about the protocol mistake instead of the bridge silently
		 * sending nothing.
		 */
		sendPresenceUpdate: async (type: WAPresence, toJid?: string) => {
			// Ahead of the client: an off-union value used to fall through to the
			// chat-state branch and be reported as a missing jid.
			assertArgumentDomain('sendPresenceUpdate', 'type', type, WA_PRESENCES)
			return ctx.withClient(async c => {
				if (type === 'available' || type === 'unavailable') {
					return c.sendPresence(type)
				}

				if (!toJid) {
					throw new Boom(`sendPresenceUpdate('${type}') requires a target jid`, { statusCode: 400 })
				}

				return c.sendChatState(toJid, type)
			})
		},
		/**
		 * Plaintext media upload helper, source-compatible with the upstream
		 * Baileys `sock.waUploadToServer(buf, { mediaType })` shape so existing
		 * callers (or `prepareWAMessageMedia(msg, { upload: sock.waUploadToServer })`)
		 * keep working. Delegates to the bridge's encrypt + CDN-failover upload.
		 */
		waUploadToServer: async (data: Uint8Array | Buffer, opts: { mediaType: MediaType }): Promise<UploadMediaResult> => {
			// The upstream set, which is wider than what the bridge uploads:
			// `toBridgeMediaType` below still refuses the ones it cannot map.
			assertArgumentDomain('waUploadToServer', 'mediaType', opts?.mediaType, MEDIA_TYPES)
			const bytes = data instanceof Uint8Array ? data : new Uint8Array(data)
			return ctx.withClient(client => client.uploadMedia(bytes, toBridgeMediaType(opts.mediaType)))
		},
		...makePrivacyMethods(ctx),
		updateDefaultDisappearingMode: async (duration: number) => {
			await ctx.withClient(client => client.updateDefaultDisappearingMode(duration))
		},
		rejectCall: async (callId: string, callFrom: string) => {
			const context = activeCallContexts.get(callId)
			await ctx.withClient(client =>
				client.rejectCall(callId, context?.peer ?? callFrom, context?.callCreator ?? callFrom)
			)
			activeCallContexts.delete(callId)
		},
		/**
		 * Fetch the account's current reachout-timelock state from the server.
		 *
		 * The same state is also pushed proactively via the
		 * `NotificationUserReachoutTimelockUpdate` MEX notification, which is
		 * surfaced on `connection.update.reachoutTimeLock` automatically. Use
		 * this method to query on demand (e.g. on app start, or after a 463
		 * nack hints that the timelock just kicked in).
		 *
		 * Emits the result on `connection.update.reachoutTimeLock` as a side
		 * effect for parity with the push path. Returns the same state for
		 * callers that prefer awaiting.
		 */
		fetchReachoutTimelock,
		/** Upstream Baileys-compatible name. */
		fetchAccountReachoutTimelock: fetchReachoutTimelock,
		getBusinessProfile: async (jid: string): Promise<WABusinessProfile | void> => {
			return bridgeBusinessProfileToBaileys(await ctx.withClient(client => client.getBusinessProfile(jid)))
		},
		fetchMessageHistory: async (count: number, oldestMsgKey: WAMessageKey, oldestMsgTimestamp: number | Long) => {
			return ctx.withClient(client =>
				client.fetchMessageHistory(
					count,
					oldestMsgKey.remoteJid || '',
					oldestMsgKey.id || '',
					oldestMsgKey.fromMe || false,
					typeof oldestMsgTimestamp === 'number' ? oldestMsgTimestamp : oldestMsgTimestamp.toNumber()
				)
			)
		},
		sendStatusMessage: async (message: Record<string, unknown>, recipients: string[]): Promise<string> => {
			const bytes = ctx.encodeProto!('Message', message)
			return ctx.withClient(client => client.sendStatusMessageBytes(bytes, recipients))
		},
		...makeMessageMethodsCore(ctx, ctx.encodeProto!, runtime.Long),
		...groupMethods,
		...communityMethods,
		...makeContactMethods(ctx),
		...makeProfileMethods(ctx),
		...makeChatActionMethods(ctx),
		...makeInternalMethods(ctx),
		...usyncMethods,
		...makeStanzaResponseMethods(ctx),
		...makePresenceMethods(ctx),
		...makeBlockingMethods(ctx),
		...makeBusinessDirectoryMethods(ctx, signalRepository),
		...makeNewsletterMethods(ctx),
		...makeBusinessMethods(ctx),
		...makeChatThemeMethods(ctx),
		...makeServerQueryMethods(ctx),
		downloadMedia: async <T extends MediaDownloadType>(
			message: WAMessage,
			type: T,
			options: MediaDownloadOptions = {}
		) => {
			// Checked here as well as in the helper: the client is awaited while
			// the context below is built, and a check past that await reports a
			// stack without the caller in it.
			assertArgumentDomain('downloadMedia', 'type', type, MEDIA_DOWNLOAD_TYPES)
			return ctx.withClient(client =>
				downloadMediaMessage(message, type, options, {
					logger,
					reuploadRequest: (m: WAMessage) => sock.updateMediaMessage(m),
					waClient: client
				})
			)
		}
	}

	// Assigning replaces the handler the socket itself reports through, rather
	// than shadowing it with a second one only a consumer could reach.
	Object.defineProperty(sock, 'onUnexpectedError', {
		get: () => unexpectedErrors.handler,
		set: (handler: (err: unknown, msg: string) => void) => {
			unexpectedErrors.handler = handler
		},
		enumerable: true,
		configurable: true
	})

	return sock
}
