/**
 * Managed-socket lifecycle (`autoConnect: false`), driven through the public
 * socket entrypoint with a fake bridge client.
 *
 * The fake stands in for the wasm client only: the socket factory, owner,
 * event dispatch, generation cycling and store flush ordering are the real
 * code. Each `connect()` generation must mint a fresh bridge client through
 * `createWhatsAppClient` — the bridge client cannot be re-run — while the
 * socket object, its listeners and its end handlers survive across
 * generations until a terminal `end()`/`destroy()`.
 */

import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve as resolvePath } from 'node:path'
import { describe, it } from 'node:test'
import { pathToFileURL } from 'node:url'
import P from 'pino'
import { createAuthenticationState } from '../Compatibility/auth-state.ts'
import { nodeRuntime } from '../Runtime/node.ts'
import { makeBridgeClientOwner } from '../Socket/bridge-client-owner.ts'
import { createWASocketFactory } from '../Socket/core.ts'
import { useMemoryStore } from '../Utils/use-memory-store.ts'
import type { ConnectionEndHandler, ConnectionState, ReconnectContext } from '../Types/index.ts'

const logger = P({ level: 'silent' })
const tick = () => new Promise<void>(resolve => setImmediate(resolve))

interface FakeClient {
	name: string
	runStarted: boolean
	disconnected: boolean
	freed: boolean
	logoutStarted: boolean
	logoutCalls: number
	devicePropsStarted: boolean
	sendCount: number
	autoReconnectCalls: boolean[]
	sendNode: (frame: unknown) => Promise<string>
}

interface Harness {
	factory: ReturnType<typeof createWASocketFactory>
	clients: FakeClient[]
	/** The store argument handed to each `createWhatsAppClient` call, in order. */
	stores: unknown[]
	/** Native store owner handles created/freed through the fake bridge. */
	nativeOwners: { created: number; freed: number; instances: unknown[] }
	/** How many times client creation was entered. */
	creationAttempts: () => number
	holdCreation: () => void
	releaseCreation: () => void
	holdLogout: () => void
	releaseLogout: () => void
	holdDeviceProps: () => void
	releaseDeviceProps: () => void
	setFailDeviceProps: (fail: boolean) => void
	setFailCreation: (fail: boolean) => void
	fireConnected: () => void
	fireLoggedOut: () => void
	fireDisconnected: () => void
}

const makeHarness = (): Harness => {
	const clients: FakeClient[] = []
	const stores: unknown[] = []
	const nativeOwners: Harness['nativeOwners'] = { created: 0, freed: 0, instances: [] }
	class FakeNativeStoreOwner {
		constructor() {
			nativeOwners.created++
			nativeOwners.instances.push(this)
		}
		free() {
			nativeOwners.freed++
		}
	}
	let handlers: { onEvent: (event: unknown) => void } | undefined
	let attempts = 0
	let gate: Promise<void> | undefined
	let releaseGate: (() => void) | undefined
	let logoutGate: Promise<void> | undefined
	let releaseLogoutGate: (() => void) | undefined
	let devicePropsGate: Promise<void> | undefined
	let releaseDevicePropsGate: (() => void) | undefined
	let failDeviceProps = false
	let failCreation = false

	const factory = createWASocketFactory({
		...nodeRuntime,
		bridge: {
			...nodeRuntime.bridge,
			NativeStoreOwner: FakeNativeStoreOwner,
			async createWhatsAppClientWithNativeStore(owner: unknown, ...args: unknown[]) {
				const create = this.createWhatsAppClient as (...a: unknown[]) => Promise<never>
				return create(args[0], args[1], args[2], owner, ...args.slice(3))
			},
			initWasmEngine() {},
			async createWhatsAppClient(...args: unknown[]) {
				attempts++
				if (failCreation) throw new Error('creation failed')
				handlers = args[2] as { onEvent: (event: unknown) => void }
				stores.push(args[3])
				if (gate) await gate
				const state = {
					name: `client-${clients.length + 1}`,
					runStarted: false,
					disconnected: false,
					freed: false,
					logoutStarted: false,
					logoutCalls: 0,
					devicePropsStarted: false,
					sendCount: 0,
					autoReconnectCalls: [] as boolean[]
				}
				const fake = {
					...state,
					sendNode: async () => {
						state.sendCount++
						return `sent:${state.name}`
					},
					setAutoReconnect(enabled: boolean) {
						state.autoReconnectCalls.push(enabled)
					},
					setInitialPushName: async () => {},
					setDeviceProps: async () => {
						state.devicePropsStarted = true
						if (devicePropsGate) await devicePropsGate
						if (failDeviceProps) throw new Error('device props failed')
					},
					logout: async () => {
						state.logoutStarted = true
						state.logoutCalls++
						if (logoutGate) await logoutGate
						handlers?.onEvent({ type: 'logged_out', data: { reason: 'test', on_connect: false } })
					},
					getJid: async () => undefined,
					getLid: async () => undefined,
					getAccount: async () => undefined,
					setClientProfile: async () => {},
					setRawNodeForwarding() {},
					run() {
						state.runStarted = true
					},
					waitForRunCompletion: () => new Promise(() => {}),
					disconnect: async () => {
						state.disconnected = true
					},
					connect: async () => {},
					free() {
						state.freed = true
					},
					isConnected: () => state.runStarted && !state.disconnected,
					isLoggedIn: () => true,
					sendPresence: async () => {}
				}
				// The getters above close over `state`; mirror the flags the
				// test reads back through the client record.
				Object.defineProperties(fake, {
					runStarted: { get: () => state.runStarted },
					disconnected: { get: () => state.disconnected },
					freed: { get: () => state.freed },
					logoutStarted: { get: () => state.logoutStarted },
					logoutCalls: { get: () => state.logoutCalls },
					devicePropsStarted: { get: () => state.devicePropsStarted },
					sendCount: { get: () => state.sendCount },
					autoReconnectCalls: { get: () => state.autoReconnectCalls }
				})
				const record = fake as unknown as FakeClient
				clients.push(record)
				return fake as never
			}
		}
	})

	return {
		factory,
		clients,
		stores,
		nativeOwners,
		creationAttempts: () => attempts,
		setFailDeviceProps: fail => {
			failDeviceProps = fail
		},
		setFailCreation: fail => {
			failCreation = fail
		},
		holdCreation: () => {
			gate = new Promise<void>(resolve => {
				releaseGate = resolve
			})
		},
		releaseCreation: () => {
			gate = undefined
			releaseGate?.()
		},
		holdLogout: () => {
			logoutGate = new Promise<void>(resolve => {
				releaseLogoutGate = resolve
			})
		},
		releaseLogout: () => {
			logoutGate = undefined
			releaseLogoutGate?.()
		},
		holdDeviceProps: () => {
			devicePropsGate = new Promise<void>(resolve => {
				releaseDevicePropsGate = resolve
			})
		},
		releaseDeviceProps: () => {
			devicePropsGate = undefined
			releaseDevicePropsGate?.()
		},
		fireConnected: () => handlers!.onEvent({ type: 'connected', data: {} }),
		fireLoggedOut: () => handlers!.onEvent({ type: 'logged_out', data: { reason: 'test', on_connect: false } }),
		fireDisconnected: () => handlers!.onEvent({ type: 'disconnected', data: {} })
	}
}

const waitFor = async (check: () => boolean, what: string) => {
	const deadline = Date.now() + 5_000
	while (!check()) {
		if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`)
		await tick()
	}
}

const makeSocket = async (h: Harness, config: Record<string, unknown> = {}) => {
	const auth = await createAuthenticationState(useMemoryStore())
	return h.factory({ auth, logger, waWebSocketUrl: 'ws://127.0.0.1:1', ...config } as never)
}

const connectAndOpen = async (sock: ReturnType<Harness['factory']>, h: Harness, clientIndex: number) => {
	const connecting = sock.connect()
	await waitFor(() => (h.clients[clientIndex]?.runStarted ?? false) === true, `client ${clientIndex + 1} to start`)
	h.fireConnected()
	await connecting
}

describe('managed socket lifecycle', { timeout: 10_000 }, () => {
	it('stays idle until connect(), then cycles fresh bridge generations under one socket', async () => {
		const h = makeHarness()
		const sock = await makeSocket(h, { autoConnect: false })
		const updates: Partial<ConnectionState>[] = []
		sock.ev.on('connection.update', update => updates.push(update))
		try {
			assert.equal(sock.getStatus(), 'idle')
			assert.equal(sock.status, 'idle')
			await tick()
			assert.equal(h.clients.length, 0)

			await connectAndOpen(sock, h, 0)
			assert.equal(sock.getStatus(), 'open')
			assert.equal(await sock.sendNode({ tag: 'iq', attrs: {} }), 'sent:client-1')

			await sock.disconnect()
			assert.equal(sock.getStatus(), 'closed')
			const closeUpdate = updates.find(update => update.connection === 'close')
			assert.equal(closeUpdate?.lastDisconnect?.initiatedBy, 'local')
			assert.equal(h.clients[0]?.freed, true)
			await assert.rejects(sock.sendNode({ tag: 'iq', attrs: {} }), /Connection Closed/)

			await connectAndOpen(sock, h, 1)
			assert.equal(sock.getStatus(), 'open')
			assert.equal(await sock.sendNode({ tag: 'iq', attrs: {} }), 'sent:client-2')
			// Generation isolation: the first client never sees the second
			// generation's traffic.
			assert.equal(h.clients[0]?.sendCount, 1)
		} finally {
			await sock.end(undefined)
		}
		assert.equal(sock.getStatus(), 'destroyed')
		assert.equal(h.clients[1]?.freed, true)
		await assert.rejects(sock.connect(), /destroyed/)
	})

	it('consults the reconnect policy after a server close, but not after a manual disconnect', async () => {
		const h = makeHarness()
		const seen: ReconnectContext[] = []
		const sock = await makeSocket(h, {
			autoConnect: false,
			reconnect: (info: ReconnectContext) => {
				seen.push(info)
				return 20
			}
		})
		try {
			await connectAndOpen(sock, h, 0)
			assert.equal(await sock.sendNode({ tag: 'iq', attrs: {} }), 'sent:client-1')

			await sock.disconnect()
			assert.equal(seen.length, 0)
			assert.equal(sock.getStatus(), 'closed')
			await tick()
			await tick()
			assert.equal(h.clients.length, 1)

			await connectAndOpen(sock, h, 1)
			h.fireLoggedOut()
			await waitFor(() => seen.length === 1, 'reconnect policy to be consulted')
			await waitFor(() => h.clients.length === 3, 'policy reconnect to mint a new client')
			assert.equal(seen[0]?.statusCode, 401)
			assert.equal(seen[0]?.initiatedBy, 'server')
			assert.equal(seen[0]?.attempt, 1)
			assert.equal(sock.getStatus(), 'connecting')

			await waitFor(() => (h.clients[2]?.runStarted ?? false) === true, 'reconnected client to start')
			h.fireConnected()
			await waitFor(() => sock.getStatus() === 'open', 'reconnected socket to open')
			assert.equal(await sock.sendNode({ tag: 'iq', attrs: {} }), 'sent:client-3')
		} finally {
			await sock.end(undefined)
		}
	})

	it('destroy() is terminal: local close, connection and socket end handlers, then destroyed', async () => {
		const h = makeHarness()
		const sock = await makeSocket(h, { autoConnect: false })
		const updates: Partial<ConnectionState>[] = []
		let connectionEnds = 0
		let socketEnds = 0
		sock.ev.on('connection.update', update => updates.push(update))
		sock.registerConnectionEndHandler(() => {
			connectionEnds++
		})
		sock.registerSocketEndHandler(() => {
			socketEnds++
		})
		try {
			await connectAndOpen(sock, h, 0)
			await sock.destroy()

			assert.equal(sock.getStatus(), 'destroyed')
			const closes = updates.filter(update => update.connection === 'close')
			assert.equal(closes.length, 1)
			assert.equal(closes[0]?.lastDisconnect?.initiatedBy, 'local')
			assert.equal(connectionEnds, 1)
			assert.equal(socketEnds, 1)
			assert.equal(h.clients[0]?.freed, true)
			await assert.rejects(sock.connect(), /destroyed/)
		} finally {
			await sock.end(undefined).catch(() => {})
		}
	})

	it('a disconnect landing mid-startup cancels the generation before it runs', async () => {
		const h = makeHarness()
		const sock = await makeSocket(h, { autoConnect: false })
		try {
			h.holdCreation()
			const connecting = sock.connect()
			const connectOutcome = connecting.then(
				() => '<resolved>',
				(error: Error) => error.message
			)
			await waitFor(() => h.creationAttempts() === 1, 'client creation to be entered')

			const disconnecting = sock.disconnect()
			h.releaseCreation()
			await disconnecting

			assert.match(await connectOutcome, /Disconnected/)
			assert.equal(sock.getStatus(), 'closed')
			// The cancelled startup never ran its client, and the disconnect
			// joined it instead of leaving it to connect behind our back.
			assert.equal(h.clients[0]?.runStarted, false)
			assert.equal(h.clients[0]?.freed, true)

			await connectAndOpen(sock, h, 1)
			assert.equal(await sock.sendNode({ tag: 'iq', attrs: {} }), 'sent:client-2')
		} finally {
			h.releaseCreation()
			await sock.end(undefined)
		}
	})

	it('reconnect: false stops at a transport drop instead of retrying inside the bridge client', async () => {
		const h = makeHarness()
		const sock = await makeSocket(h, { autoConnect: false, reconnect: false })
		const updates: Partial<ConnectionState>[] = []
		sock.ev.on('connection.update', update => updates.push(update))
		try {
			await connectAndOpen(sock, h, 0)
			// The managed generation starts with bridge retries disabled, so
			// the drop reaches the managed close path and the policy.
			assert.deepEqual(h.clients[0]?.autoReconnectCalls, [false])

			h.fireDisconnected()
			await waitFor(() => sock.getStatus() === 'closed', 'socket to close after the drop')
			const closeUpdate = updates.find(update => update.connection === 'close')
			assert.equal(closeUpdate?.lastDisconnect?.initiatedBy, 'transport')
			await tick()
			assert.equal(h.clients.length, 1)
		} finally {
			await sock.end(undefined)
		}
	})

	it('a connect() from a close listener is not settled with the closing generation error', async () => {
		const h = makeHarness()
		const sock = await makeSocket(h, { autoConnect: false, reconnect: false })
		let reconnected: Promise<void> | undefined
		sock.ev.on('connection.update', update => {
			if (update.connection === 'close' && !reconnected) {
				reconnected = sock.connect()
			}
		})
		try {
			await connectAndOpen(sock, h, 0)
			h.fireLoggedOut()
			await waitFor(() => h.clients.length === 2, 'listener reconnect to mint a new client')
			await waitFor(() => (h.clients[1]?.runStarted ?? false) === true, 'second client to start')
			h.fireConnected()
			await reconnected
			assert.equal(sock.getStatus(), 'open')
			assert.equal(await sock.sendNode({ tag: 'iq', attrs: {} }), 'sent:client-2')
		} finally {
			await sock.end(undefined)
		}
	})

	it('destroy() publishes one close even when a server close lands during teardown', async () => {
		const h = makeHarness()
		const sock = await makeSocket(h, { autoConnect: false })
		const updates: Partial<ConnectionState>[] = []
		sock.ev.on('connection.update', update => updates.push(update))
		sock.registerSocketEndHandler(() => {
			h.fireLoggedOut()
		})
		try {
			await connectAndOpen(sock, h, 0)
			await sock.destroy()
			await tick()
			await tick()

			assert.equal(sock.getStatus(), 'destroyed')
			assert.equal(updates.filter(update => update.connection === 'close').length, 1)
		} finally {
			await sock.end(undefined).catch(() => {})
		}
	})

	it('managed sockets pass the host-backed store to every generation, native memory included', async () => {
		const h = makeHarness()
		const store = useMemoryStore({ native: true })
		const auth = await createAuthenticationState(store)
		const sock = h.factory({ auth, logger, waWebSocketUrl: 'ws://127.0.0.1:1', autoConnect: false } as never)
		try {
			await connectAndOpen(sock, h, 0)
			// The socket-local native backend dies with its bridge client, so
			// a managed socket must hand the reusable host store instead.
			assert.equal(h.stores[0], store)
			await sock.disconnect()
			await connectAndOpen(sock, h, 1)
			assert.equal(h.stores[1], store)
			assert.equal(h.nativeOwners.created, 0)
		} finally {
			await sock.end(undefined)
		}

		// A default socket keeps the native backend it asked for, inside
		// one socket-owned handle reused by every generation.
		const h2 = makeHarness()
		const auth2 = await createAuthenticationState(useMemoryStore({ native: true }))
		const sock2 = h2.factory({ auth: auth2, logger, waWebSocketUrl: 'ws://127.0.0.1:1' } as never)
		try {
			await waitFor(() => h2.clients.length === 1, 'default native client to be created')
			assert.equal(h2.nativeOwners.created, 1)
			assert.equal(h2.stores[0], h2.nativeOwners.instances[0])
		} finally {
			await sock2.end(undefined)
		}
		assert.equal(h2.nativeOwners.freed, 1)
	})

	it('a default native socket survives an explicit cycle on one owner and frees it only at terminal end', async () => {
		const h = makeHarness()
		const auth = await createAuthenticationState(useMemoryStore({ native: true }))
		const sock = h.factory({ auth, logger, waWebSocketUrl: 'ws://127.0.0.1:1' } as never)
		try {
			await waitFor(() => h.clients[0]?.runStarted === true, 'first native client to start')
			h.fireConnected()
			await tick()
			assert.equal(h.nativeOwners.created, 1)
			assert.equal(h.stores[0], h.nativeOwners.instances[0])

			await sock.disconnect()
			assert.equal(h.nativeOwners.freed, 0)

			const reconnecting = sock.connect()
			await waitFor(() => h.clients[1]?.runStarted === true, 'second native client to start')
			h.fireConnected()
			await reconnecting
			assert.equal(h.nativeOwners.created, 1)
			assert.equal(h.stores[1], h.nativeOwners.instances[0])
			assert.equal(h.nativeOwners.freed, 0)

			await sock.destroy()
			assert.equal(h.nativeOwners.freed, 1)
		} finally {
			await sock.end(undefined).catch(() => {})
		}
	})

	it('a terminal end before adoption frees the socket-owned native handle once', async () => {
		const h = makeHarness()
		const auth = await createAuthenticationState(useMemoryStore({ native: true }))
		h.holdCreation()
		const sock = h.factory({ auth, logger, waWebSocketUrl: 'ws://127.0.0.1:1' } as never)
		try {
			await waitFor(() => h.creationAttempts() === 1, 'creation to be entered')
			assert.equal(h.nativeOwners.created, 1)
			const destroying = sock.destroy()
			h.releaseCreation()
			await destroying
			assert.equal(h.nativeOwners.freed, 1)
			assert.equal(h.clients[0]?.freed, true)
			assert.equal(sock.getStatus(), 'destroyed')
		} finally {
			h.releaseCreation()
			await sock.end(undefined).catch(() => {})
		}
	})

	it('a factory rejection before adoption does not orphan the native handle after destroy', async () => {
		const h = makeHarness()
		const auth = await createAuthenticationState(useMemoryStore({ native: true }))
		h.setFailCreation(true)
		const sock = h.factory({ auth, logger, waWebSocketUrl: 'ws://127.0.0.1:1' } as never)
		try {
			await waitFor(() => h.nativeOwners.freed === 1, 'native handle to be freed after failed startup')
			assert.equal(h.nativeOwners.created, 1)
			assert.equal(h.clients.length, 0)
			assert.equal(sock.getStatus(), 'destroyed')
		} finally {
			h.setFailCreation(false)
			await sock.end(undefined).catch(() => {})
		}
	})

	it('disconnect() rejects with the flush failure after publishing the close', async () => {
		const h = makeHarness()
		const failingStore = {
			...useMemoryStore(),
			flush: async () => {
				throw new Error('flush failed')
			}
		}
		const auth = { ...(await createAuthenticationState(failingStore)), store: failingStore }
		const sock = h.factory({
			auth,
			logger,
			waWebSocketUrl: 'ws://127.0.0.1:1',
			autoConnect: false
		} as never)
		const updates: Partial<ConnectionState>[] = []
		sock.ev.on('connection.update', update => updates.push(update))
		try {
			await connectAndOpen(sock, h, 0)
			await assert.rejects(sock.disconnect(), /flush failed/)
			assert.equal(sock.getStatus(), 'closed')
			assert.equal(
				updates.some(update => update.connection === 'close'),
				true
			)
			assert.equal(h.clients[0]?.freed, true)
		} finally {
			await sock.end(undefined).catch(() => {})
		}
	})

	it('a second destroy() joins the in-flight teardown instead of resolving early', async () => {
		const h = makeHarness()
		let releaseFlush!: () => void
		const flushGate = new Promise<void>(resolve => {
			releaseFlush = resolve
		})
		let flushEntered = false
		const gatedStore = {
			...useMemoryStore(),
			flush: async () => {
				flushEntered = true
				await flushGate
			}
		}
		const auth = { ...(await createAuthenticationState(gatedStore)), store: gatedStore }
		const sock = h.factory({
			auth,
			logger,
			waWebSocketUrl: 'ws://127.0.0.1:1',
			autoConnect: false
		} as never)
		let handlerRuns = 0
		sock.registerSocketEndHandler(() => {
			handlerRuns++
		})
		try {
			await connectAndOpen(sock, h, 0)
			const first = sock.destroy()
			await waitFor(() => flushEntered, 'teardown flush to start')
			let secondSettled = false
			const second = sock.destroy().then(() => {
				secondSettled = true
			})
			await tick()
			await tick()
			await tick()
			assert.equal(secondSettled, false)
			releaseFlush()
			await Promise.all([first, second])
			assert.equal(handlerRuns, 1)
			assert.equal(sock.getStatus(), 'destroyed')
			assert.equal(h.clients[0]?.freed, true)
		} finally {
			releaseFlush()
			await sock.end(undefined).catch(() => {})
		}
	})

	it('end() without an error rejects a pending connect() instead of resolving it', async () => {
		const h = makeHarness()
		const sock = await makeSocket(h, { autoConnect: false })
		try {
			h.holdCreation()
			const connecting = sock.connect()
			const outcome = connecting.then(
				() => '<resolved>',
				(error: Error) => error.message
			)
			await waitFor(() => h.creationAttempts() === 1, 'client creation to be entered')
			h.releaseCreation()
			await waitFor(() => h.clients[0]?.runStarted === true, 'client to start')
			await sock.end(undefined)
			assert.match(await outcome, /Connection Closed/)
		} finally {
			h.releaseCreation()
			await sock.end(undefined).catch(() => {})
		}
	})

	it('a transport close after a manual disconnect is not reported as local', async () => {
		const h = makeHarness()
		const sock = await makeSocket(h, { autoConnect: false, reconnect: false })
		const updates: Partial<ConnectionState>[] = []
		sock.ev.on('connection.update', update => updates.push(update))
		try {
			await connectAndOpen(sock, h, 0)
			await sock.disconnect()
			await connectAndOpen(sock, h, 1)
			h.fireDisconnected()
			await waitFor(() => sock.getStatus() === 'closed', 'socket to close after the drop')
			const closes = updates.filter(update => update.connection === 'close')
			assert.equal(closes.at(-1)?.lastDisconnect?.initiatedBy, 'transport')
		} finally {
			await sock.end(undefined)
		}
	})

	it('returning disconnect intent from a connection end handler does not deadlock teardown', async () => {
		const h = makeHarness()
		const sock = await makeSocket(h, { autoConnect: false })
		let reentered = false
		sock.registerConnectionEndHandler(async () => {
			if (reentered) return
			reentered = true
			return { disconnect: true }
		})
		try {
			await connectAndOpen(sock, h, 0)
			await Promise.race([
				sock.disconnect(),
				new Promise((_, reject) => setTimeout(() => reject(new Error('disconnect deadlocked')), 4_000))
			])
			assert.equal(sock.getStatus(), 'closed')
			assert.equal(h.clients[0]?.freed, true)
		} finally {
			await sock.end(undefined).catch(() => {})
		}
	})

	it('disconnect() during a gated end handler still stops the reconnect policy', async () => {
		const h = makeHarness()
		let policyCalls = 0
		const sock = await makeSocket(h, {
			autoConnect: false,
			reconnect: () => {
				policyCalls++
				return 20
			}
		})
		let releaseHandler!: () => void
		const handlerGate = new Promise<void>(resolve => {
			releaseHandler = resolve
		})
		let handlerEntered = false
		sock.registerConnectionEndHandler(async () => {
			handlerEntered = true
			await handlerGate
		})
		try {
			await connectAndOpen(sock, h, 0)
			h.fireLoggedOut()
			await waitFor(() => handlerEntered, 'connection end handler to start')

			// External disconnect during the connection-handler window joins
			// generation completion instead of resolving on intent: it stays
			// pending while the handler is gated, then settles at 'closed'
			// with the reconnect policy stopped.
			let settled = false
			const disconnecting = sock.disconnect().then(() => {
				settled = true
			})
			await tick()
			await tick()
			assert.equal(settled, false)
			releaseHandler()
			await disconnecting
			assert.equal(settled, true)
			await waitFor(() => sock.getStatus() === 'closed', 'socket to close')
			await new Promise(resolve => setTimeout(resolve, 100))
			assert.equal(policyCalls, 0)
			assert.equal(h.clients.length, 1)
		} finally {
			releaseHandler()
			await sock.end(undefined).catch(() => {})
		}
	})

	it('a stale handler invocation cannot shut down a later generation', async () => {
		const h = makeHarness()
		const sock = await makeSocket(h, { autoConnect: false, reconnect: false })
		let destroyOnInvoke = false
		let retained: ConnectionEndHandler | undefined
		const handler: ConnectionEndHandler = async () => {
			retained = handler
			return destroyOnInvoke ? { destroy: true } : undefined
		}
		sock.registerConnectionEndHandler(handler)
		try {
			await connectAndOpen(sock, h, 0)
			h.fireDisconnected()
			await waitFor(() => retained !== undefined, 'handler captured during first generation')
			await waitFor(() => sock.getStatus() === 'closed', 'first generation to close')

			await connectAndOpen(sock, h, 1)
			destroyOnInvoke = true
			const intent = await retained!(new Error('late invocation'))
			assert.equal(intent?.destroy, true)
			await tick()
			await tick()
			assert.equal(sock.getStatus(), 'open')
		} finally {
			await sock.end(undefined).catch(() => {})
		}
	})

	it('external disconnect during a gated handler waits for generation completion', async () => {
		const h = makeHarness()
		const sock = await makeSocket(h, { autoConnect: false, reconnect: false })
		let releaseHandler!: () => void
		const handlerGate = new Promise<void>(resolve => {
			releaseHandler = resolve
		})
		let handlerEntered = false
		sock.registerConnectionEndHandler(async () => {
			handlerEntered = true
			await handlerGate
		})
		try {
			await connectAndOpen(sock, h, 0)
			h.fireDisconnected()
			await waitFor(() => handlerEntered, 'connection end handler to start')

			let settled = false
			const disconnecting = sock.disconnect().then(() => {
				settled = true
			})
			await tick()
			await tick()
			assert.equal(settled, false)

			releaseHandler()
			await disconnecting
			assert.equal(settled, true)
			assert.equal(sock.getStatus(), 'closed')
			assert.equal(h.clients[0]?.freed, true)
		} finally {
			releaseHandler()
			await sock.end(undefined).catch(() => {})
		}
	})

	it('external destroy() during a gated connection handler settles only with real completion', async () => {
		const h = makeHarness()
		const sock = await makeSocket(h, { autoConnect: false, reconnect: false })
		let releaseHandler!: () => void
		const handlerGate = new Promise<void>(resolve => {
			releaseHandler = resolve
		})
		let handlerEntered = false
		let socketEnds = 0
		sock.registerConnectionEndHandler(async () => {
			handlerEntered = true
			await handlerGate
		})
		sock.registerSocketEndHandler(() => {
			socketEnds++
		})
		try {
			await connectAndOpen(sock, h, 0)
			h.fireLoggedOut()
			await waitFor(() => handlerEntered, 'connection end handler to start')

			// External callers join the real completion: the promise stays
			// pending while the handler (and teardown) is gated, then
			// resolves once the owner finishes. A handler that needs intent
			// without waiting returns it instead (see below).
			let settled = false
			const destroying = sock.destroy().then(() => {
				settled = true
			})
			await tick()
			await tick()
			assert.equal(settled, false)

			releaseHandler()
			await destroying
			assert.equal(settled, true)
			// Outside the handler window a later call joins/reports the real completion.
			await waitFor(() => sock.getStatus() === 'destroyed', 'socket to reach destroyed after handler release')
			await sock.destroy()
			assert.equal(socketEnds, 1)
			assert.equal(h.clients.length, 1)
			assert.equal(h.clients[0]?.freed, true)
			await assert.rejects(sock.connect(), /destroyed/)
		} finally {
			releaseHandler()
			await sock.end(undefined).catch(() => {})
		}
	})

	it('end() from a socket end handler after an await records intent without joining its own teardown', async () => {
		const h = makeHarness()
		const sock = await makeSocket(h, { autoConnect: false, reconnect: false })
		let releaseHandler!: () => void
		const handlerGate = new Promise<void>(resolve => {
			releaseHandler = resolve
		})
		let handlerEntered = false
		let handlerEndSettled = false
		let innerEnd: Promise<void> | undefined
		let socketEnds = 0
		sock.registerSocketEndHandler(async () => {
			socketEnds++
			handlerEntered = true
			await handlerGate
			// Legacy handlers use end(): intent-only, never a join on the
			// teardown awaiting this handler. Awaiting destroy() here
			// would wait on that same teardown.
			innerEnd = sock.end(undefined)
			await innerEnd
			handlerEndSettled = true
		})
		try {
			await connectAndOpen(sock, h, 0)

			// The external destroy creates the cached teardown promise first;
			// the handler's own end() must not join (and wait on) it.
			const destroying = sock.destroy()
			await waitFor(() => handlerEntered, 'socket end handler to start')

			releaseHandler()
			await waitFor(() => handlerEndSettled, 'handler end() to settle without joining its own teardown')
			await destroying
			assert.notEqual(innerEnd, destroying)
			await waitFor(() => sock.getStatus() === 'destroyed', 'socket to reach destroyed after handler release')
			await sock.destroy()
			assert.equal(socketEnds, 1)
			assert.equal(h.clients.length, 1)
			assert.equal(h.clients[0]?.freed, true)
		} finally {
			releaseHandler()
			await sock.end(undefined).catch(() => {})
		}
	})

	it('external end() during a gated connection handler waits for real completion, then completes once', async () => {
		const h = makeHarness()
		const sock = await makeSocket(h, { autoConnect: false, reconnect: false })
		let releaseHandler!: () => void
		const handlerGate = new Promise<void>(resolve => {
			releaseHandler = resolve
		})
		let handlerEntered = false
		let socketEnds = 0
		sock.registerConnectionEndHandler(async () => {
			handlerEntered = true
			await handlerGate
		})
		sock.registerSocketEndHandler(() => {
			socketEnds++
		})
		try {
			await connectAndOpen(sock, h, 0)
			h.fireDisconnected()
			await waitFor(() => handlerEntered, 'connection end handler to start')

			// External end() during a NEW connection handler is not the
			// legacy intent-only window: it joins the real completion
			// (flush, handlers, release) instead of resolving on intent.
			// Only calls from inside a legacy socket end handler keep the
			// intent-only early return (see the socket handler test).
			let endSettled = false
			const ending = sock.end(undefined).then(() => {
				endSettled = true
			})
			await tick()
			await tick()
			await tick()
			assert.equal(endSettled, false)
			releaseHandler()
			await ending
			assert.equal(endSettled, true)
			await waitFor(() => sock.getStatus() === 'destroyed', 'socket to reach destroyed after end intent')
			assert.equal(socketEnds, 1)
			assert.equal(h.clients.length, 1)
			assert.equal(h.clients[0]?.freed, true)
		} finally {
			releaseHandler()
			await sock.end(undefined).catch(() => {})
		}
	})

	it('external logout() during a gated connection handler waits for terminal completion', async () => {
		const h = makeHarness()
		let flushCalls = 0
		const countingStore = {
			...useMemoryStore(),
			flush: async () => {
				flushCalls++
			}
		}
		const auth = { ...(await createAuthenticationState(countingStore)), store: countingStore }
		const sock = h.factory({
			auth,
			logger,
			waWebSocketUrl: 'ws://127.0.0.1:1',
			autoConnect: false,
			reconnect: false
		} as never)
		const updates: Partial<ConnectionState>[] = []
		sock.ev.on('connection.update', update => updates.push(update))
		let releaseHandler!: () => void
		const handlerGate = new Promise<void>(resolve => {
			releaseHandler = resolve
		})
		let handlerEntered = false
		sock.registerConnectionEndHandler(async () => {
			handlerEntered = true
			await handlerGate
		})
		try {
			await connectAndOpen(sock, h, 0)
			h.fireDisconnected()
			await waitFor(() => handlerEntered, 'connection end handler to start')

			let settled = false
			const loggingOut = sock.logout().then(() => {
				settled = true
			})
			await tick()
			await tick()
			await tick()
			assert.equal(settled, false)
			assert.equal(h.clients[0]?.freed, false)

			releaseHandler()
			await Promise.race([
				loggingOut,
				new Promise((_, reject) => setTimeout(() => reject(new Error('logout deadlocked')), 4_000))
			])
			assert.equal(settled, true)
			await waitFor(() => sock.getStatus() === 'destroyed', 'socket to reach destroyed after logout')
			assert.ok(flushCalls >= 1, 'teardown flushed the auth store')
			assert.equal(h.clients[0]?.freed, true)
			assert.equal(updates.filter(update => update.connection === 'close').length, 1)
		} finally {
			releaseHandler()
			await sock.end(undefined).catch(() => {})
		}
	})

	it('destroy() during a gated handler with a failing flush rejects on confirmation', async () => {
		const h = makeHarness()
		const failingStore = {
			...useMemoryStore(),
			flush: async () => {
				throw new Error('flush failed')
			}
		}
		const auth = { ...(await createAuthenticationState(failingStore)), store: failingStore }
		const sock = h.factory({
			auth,
			logger,
			waWebSocketUrl: 'ws://127.0.0.1:1',
			autoConnect: false,
			reconnect: false
		} as never)
		const updates: Partial<ConnectionState>[] = []
		sock.ev.on('connection.update', update => updates.push(update))
		let releaseHandler!: () => void
		const handlerGate = new Promise<void>(resolve => {
			releaseHandler = resolve
		})
		let handlerEntered = false
		let socketEnds = 0
		sock.registerConnectionEndHandler(async () => {
			handlerEntered = true
			await handlerGate
		})
		sock.registerSocketEndHandler(() => {
			socketEnds++
		})
		try {
			await connectAndOpen(sock, h, 0)
			h.fireDisconnected()
			await waitFor(() => handlerEntered, 'connection end handler to start')

			// External destroy joins the real completion, so the flush
			// failure surfaces on this very promise once the gate opens.
			let settled = false
			const destroyingRaw = sock.destroy()
			void destroyingRaw.then(
				() => {
					settled = true
				},
				() => {
					settled = true
				}
			)
			await tick()
			await tick()
			assert.equal(settled, false)
			releaseHandler()

			await assert.rejects(destroyingRaw, /flush failed/)
			await waitFor(() => sock.getStatus() === 'destroyed', 'socket to reach destroyed after handler release')
			// The cached promise keeps reporting the same failure afterwards.
			await assert.rejects(sock.destroy(), /flush failed/)
			await assert.rejects(sock.end(undefined), /flush failed/)
			assert.equal(socketEnds, 1)
			assert.equal(updates.filter(update => update.connection === 'close').length, 1)
			assert.equal(h.clients[0]?.freed, true)
		} finally {
			releaseHandler()
			await sock.end(undefined).catch(() => {})
		}
	})

	it('returning destroy intent after an await inside a handler escalates the cycle', async () => {
		const h = makeHarness()
		let policyCalls = 0
		const sock = await makeSocket(h, {
			autoConnect: false,
			reconnect: () => {
				policyCalls++
				return 20
			}
		})
		let releaseWork!: () => void
		const workGate = new Promise<void>(resolve => {
			releaseWork = resolve
		})
		let requested = false
		let socketEnds = 0
		sock.registerConnectionEndHandler(async () => {
			if (requested) return
			requested = true
			await workGate
			return { destroy: true }
		})
		sock.registerSocketEndHandler(() => {
			socketEnds++
		})
		try {
			await connectAndOpen(sock, h, 0)
			h.fireDisconnected()
			await waitFor(() => requested, 'connection end handler to reach its destroy call')
			releaseWork()
			await waitFor(() => sock.getStatus() === 'destroyed', 'socket to reach destroyed after handler destroy')
			assert.equal(policyCalls, 0)
			assert.equal(socketEnds, 1)
			assert.equal(h.clients.length, 1)
			assert.equal(h.clients[0]?.freed, true)
			await assert.rejects(sock.connect(), /destroyed/)
		} finally {
			await sock.end(undefined).catch(() => {})
		}
	})

	it('returning destroy intent from a connection end handler ends terminally without joining itself', async () => {
		const h = makeHarness()
		const sock = await makeSocket(h, { autoConnect: false })
		let reentered = false
		let socketEnds = 0
		sock.registerConnectionEndHandler(async () => {
			if (reentered) return
			reentered = true
			return { destroy: true }
		})
		sock.registerSocketEndHandler(() => {
			socketEnds++
		})
		try {
			await connectAndOpen(sock, h, 0)
			await Promise.race([
				sock.disconnect(),
				new Promise((_, reject) => setTimeout(() => reject(new Error('destroy in handler deadlocked')), 4_000))
			])
			await waitFor(() => sock.getStatus() === 'destroyed', 'socket to reach destroyed after handler request')
			assert.equal(socketEnds, 1)
			assert.equal(h.clients[0]?.freed, true)
			await assert.rejects(sock.connect(), /destroyed/)
		} finally {
			await sock.end(undefined).catch(() => {})
		}
	})

	it('two joined disconnect() callers both receive the flush failure', async () => {
		const h = makeHarness()
		let releaseFlush!: () => void
		const flushGate = new Promise<void>(resolve => {
			releaseFlush = resolve
		})
		let flushEntered = false
		const failingStore = {
			...useMemoryStore(),
			flush: async () => {
				flushEntered = true
				await flushGate
				throw new Error('flush failed')
			}
		}
		const auth = { ...(await createAuthenticationState(failingStore)), store: failingStore }
		const sock = h.factory({
			auth,
			logger,
			waWebSocketUrl: 'ws://127.0.0.1:1',
			autoConnect: false
		} as never)
		const updates: Partial<ConnectionState>[] = []
		sock.ev.on('connection.update', update => updates.push(update))
		try {
			await connectAndOpen(sock, h, 0)
			const first = sock.disconnect().then(
				() => '<resolved>',
				(error: Error) => error.message
			)
			await waitFor(() => flushEntered, 'teardown flush to start')
			const second = sock.disconnect().then(
				() => '<resolved>',
				(error: Error) => error.message
			)
			releaseFlush()
			assert.match(await first, /flush failed/)
			assert.match(await second, /flush failed/)
			assert.equal(sock.getStatus(), 'closed')
			assert.equal(updates.filter(update => update.connection === 'close').length, 1)
			assert.equal(h.clients[0]?.freed, true)
		} finally {
			releaseFlush()
			await sock.end(undefined).catch(() => {})
		}
	})

	it('connect() from a connection end handler rejects instead of deadlocking teardown', async () => {
		const h = makeHarness()
		const sock = await makeSocket(h, { autoConnect: false })
		let connectOutcome = '<not called>'
		sock.registerConnectionEndHandler(async () => {
			try {
				await sock.connect()
				connectOutcome = '<resolved>'
			} catch (error) {
				connectOutcome = (error as Error).message
			}
		})
		try {
			await connectAndOpen(sock, h, 0)
			await Promise.race([
				sock.disconnect(),
				new Promise((_, reject) => setTimeout(() => reject(new Error('connect in handler deadlocked')), 4_000))
			])
			assert.match(connectOutcome, /Connection Closed/)
			assert.equal(sock.getStatus(), 'closed')
			assert.equal(h.clients[0]?.freed, true)
		} finally {
			await sock.end(undefined).catch(() => {})
		}
	})

	// Subprocess proof: with nothing else pending, only a referenced
	// reconnect timer keeps a Node process alive until the attempt fires.
	// The script's main flow ends right after the drop, so an unref'd
	// timer would let the process exit before CREATED:2 is ever printed.
	it(
		'the reconnect timer keeps a bare Node process alive until it fires, and cancellation releases it',
		{ timeout: 30_000 },
		async () => {
			const repoRoot = resolvePath(import.meta.dirname, '../..')
			const fileUrl = (rel: string) => pathToFileURL(join(repoRoot, rel)).href
			const script = [
				`import { createWASocketFactory } from '${fileUrl('src/Socket/core.ts')}'`,
				`import { nodeRuntime } from '${fileUrl('src/Runtime/node.ts')}'`,
				`import { createAuthenticationState } from '${fileUrl('src/Compatibility/auth-state.ts')}'`,
				`import { useMemoryStore } from '${fileUrl('src/Utils/use-memory-store.ts')}'`,
				`const mode = process.argv[2]`,
				`const logger = { debug() {}, info() {}, warn() {}, error() {}, trace() {}, child() { return this } }`,
				`let created = 0`,
				`let started = 0`,
				`let handlers`,
				`const bridge = { ...nodeRuntime.bridge, initWasmEngine() {}, async createWhatsAppClient(...args) {`,
				`  created++; console.log('CREATED:' + created); handlers = args[2]`,
				`  const fake = {`,
				`    sendNode: async () => 'sent', setAutoReconnect() {}, setInitialPushName: async () => {},`,
				`    setDeviceProps: async () => {}, getJid: async () => undefined, getLid: async () => undefined,`,
				`    getAccount: async () => undefined, setClientProfile: async () => {}, setRawNodeForwarding() {},`,
				`    run() { started++; console.log('RUN:' + started) },`,
				`    waitForRunCompletion: () => new Promise(() => {}), disconnect: async () => {}, connect: async () => {},`,
				`    free() {}, isConnected: () => true, isLoggedIn: () => true, sendPresence: async () => {} }`,
				`  return fake } }`,
				`const factory = createWASocketFactory({ ...nodeRuntime, bridge })`,
				`const auth = await createAuthenticationState(useMemoryStore())`,
				`const sock = factory({ auth, logger, waWebSocketUrl: 'ws://127.0.0.1:1', autoConnect: false, reconnect: () => mode === 'cancel' ? 5000 : 250 })`,
				`const connecting = sock.connect()`,
				`while (started < 1) await new Promise(r => setImmediate(r))`,
				`handlers.onEvent({ type: 'connected', data: {} })`,
				`await connecting`,
				`handlers.onEvent({ type: 'disconnected', data: {} })`,
				`console.log('ARMED')`,
				`if (mode === 'cancel') { await sock.disconnect(); console.log('DISCONNECTED') }`
			].join('\n')
			const runProbe = async (mode: 'fire' | 'cancel') => {
				const dir = mkdtempSync(join(tmpdir(), 'baileyrs-reconnect-probe-'))
				const scriptPath = join(dir, 'probe.mjs')
				writeFileSync(scriptPath, script)
				const startedAt = Date.now()
				const stdout = await new Promise<string>((resolvePromise, rejectPromise) => {
					execFile(process.execPath, [scriptPath, mode], { timeout: 15_000 }, (error, out, err) => {
						if (error) rejectPromise(new Error(`probe ${mode} failed: ${String(err || out || error.message)}`))
						else resolvePromise(out)
					})
				})
				return { stdout, elapsed: Date.now() - startedAt }
			}

			const fired = await runProbe('fire')
			assert.match(fired.stdout, /ARMED/)
			assert.match(fired.stdout, /CREATED:2/)

			const cancelled = await runProbe('cancel')
			assert.match(cancelled.stdout, /ARMED/)
			assert.match(cancelled.stdout, /DISCONNECTED/)
			assert.doesNotMatch(cancelled.stdout, /CREATED:2/)
			assert.ok(cancelled.elapsed < 3_000, `cancelled probe exited promptly (${cancelled.elapsed}ms)`)
		}
	)

	it('a post-adopt startup failure still runs connection end handlers', async () => {
		const h = makeHarness()
		const sock = await makeSocket(h, { autoConnect: false })
		let handlerRuns = 0
		sock.registerConnectionEndHandler(() => {
			handlerRuns++
		})
		try {
			h.setFailDeviceProps(true)
			const connecting = sock.connect()
			const outcome = connecting.then(
				() => '<resolved>',
				(error: Error) => error.message
			)
			assert.match(await outcome, /Bridge client failed to initialize/)
			assert.equal(handlerRuns, 1)
			assert.equal(h.clients[0]?.freed, true)
			assert.equal(sock.getStatus(), 'closed')

			h.setFailDeviceProps(false)
			await connectAndOpen(sock, h, 1)
			assert.equal(await sock.sendNode({ tag: 'iq', attrs: {} }), 'sent:client-2')
		} finally {
			h.setFailDeviceProps(false)
			await sock.end(undefined).catch(() => {})
		}
	})

	it('destroy requested from a connection handler during failed-init discard settles terminally', async () => {
		const h = makeHarness()
		const sock = await makeSocket(h, { autoConnect: false })
		const updates: Partial<ConnectionState>[] = []
		sock.ev.on('connection.update', update => updates.push(update))
		let socketEnds = 0
		sock.registerConnectionEndHandler(async () => ({ destroy: true }))
		sock.registerSocketEndHandler(() => {
			socketEnds++
		})
		try {
			h.setFailDeviceProps(true)
			const outcome = sock.connect().then(
				() => '<resolved>',
				(error: Error) => error.message
			)
			await waitFor(
				() => sock.getStatus() === 'destroyed',
				'socket to reach destroyed after handler-requested destroy during discard'
			)
			assert.match(await outcome, /Socket destroyed|Bridge client failed/)
			assert.equal(socketEnds, 1)
			assert.equal(h.clients[0]?.freed, true)
			assert.equal(updates.filter(update => update.connection === 'close').length, 1)
		} finally {
			h.setFailDeviceProps(false)
			await sock.end(undefined).catch(() => {})
		}
	})

	it('a disconnect joining a failed-init discard surfaces the flush failure', async () => {
		const h = makeHarness()
		const failingStore = {
			...useMemoryStore(),
			flush: async () => {
				throw new Error('flush failed')
			}
		}
		const auth = { ...(await createAuthenticationState(failingStore)), store: failingStore }
		const sock = h.factory({
			auth,
			logger,
			waWebSocketUrl: 'ws://127.0.0.1:1',
			autoConnect: false
		} as never)
		let handlerRuns = 0
		let handlerEntered = false
		let releaseHandler: (() => void) | undefined
		const handlerGate = new Promise<void>(resolve => {
			releaseHandler = resolve
		})
		sock.registerConnectionEndHandler(async () => {
			handlerRuns++
			handlerEntered = true
			await handlerGate
		})
		try {
			h.setFailDeviceProps(true)
			const outcome = sock.connect().then(
				() => '<resolved>',
				(error: Error) => error.message
			)
			await waitFor(() => handlerEntered, 'discard handler to run')
			const disconnecting = sock.disconnect()
			releaseHandler?.()
			await assert.rejects(disconnecting, /flush failed/)
			assert.match(await outcome, /Bridge client failed to initialize/)
			assert.equal(handlerRuns, 1)
			assert.equal(h.clients[0]?.freed, true)
		} finally {
			h.setFailDeviceProps(false)
			await sock.end(undefined).catch(() => {})
		}
	})

	it('destroy called synchronously from a discard handler joins the assigned generation promise', async () => {
		const h = makeHarness()
		const sock = await makeSocket(h, { autoConnect: false })
		let handlerRuns = 0
		let socketEnds = 0
		sock.registerConnectionEndHandler(() => {
			handlerRuns++
			void sock.destroy().catch(() => {})
		})
		sock.registerSocketEndHandler(() => {
			socketEnds++
		})
		try {
			h.setFailDeviceProps(true)
			const outcome = sock.connect().then(
				() => '<resolved>',
				(error: Error) => error.message
			)
			await waitFor(
				() => sock.getStatus() === 'destroyed',
				'socket to reach destroyed after synchronous destroy during discard'
			)
			assert.match(await outcome, /Socket destroyed|Bridge client failed/)
			assert.equal(handlerRuns, 1)
			assert.equal(socketEnds, 1)
			assert.equal(h.clients[0]?.freed, true)
		} finally {
			h.setFailDeviceProps(false)
			await sock.end(undefined).catch(() => {})
		}
	})

	it('a synchronous handler returning destroy intent escalates the cycle', async () => {
		const h = makeHarness()
		const sock = await makeSocket(h, { autoConnect: false, reconnect: false })
		let socketEnds = 0
		const handler: ConnectionEndHandler = () => ({ destroy: true })
		sock.registerConnectionEndHandler(handler)
		sock.registerSocketEndHandler(() => {
			socketEnds++
		})
		try {
			await connectAndOpen(sock, h, 0)
			h.fireDisconnected()
			await waitFor(() => sock.getStatus() === 'destroyed', 'socket to reach destroyed after sync intent')
			assert.equal(socketEnds, 1)
			assert.equal(h.clients[0]?.freed, true)
		} finally {
			await sock.end(undefined).catch(() => {})
		}
	})

	it('external disconnect during a gated handler surfaces the flush failure on join', async () => {
		const h = makeHarness()
		const failingStore = {
			...useMemoryStore(),
			flush: async () => {
				throw new Error('flush failed')
			}
		}
		const auth = { ...(await createAuthenticationState(failingStore)), store: failingStore }
		const sock = h.factory({
			auth,
			logger,
			waWebSocketUrl: 'ws://127.0.0.1:1',
			autoConnect: false,
			reconnect: false
		} as never)
		let releaseHandler!: () => void
		const handlerGate = new Promise<void>(resolve => {
			releaseHandler = resolve
		})
		let handlerEntered = false
		sock.registerConnectionEndHandler(async () => {
			handlerEntered = true
			await handlerGate
		})
		try {
			await connectAndOpen(sock, h, 0)
			h.fireDisconnected()
			await waitFor(() => handlerEntered, 'connection end handler to start')

			// No terminal intent here: generation completion is the
			// contract, and the flush failure behind it must surface on
			// this joined call exactly like on the other join branch.
			let settled = false
			const disconnectingRaw = sock.disconnect()
			void disconnectingRaw.then(
				() => {
					settled = true
				},
				() => {
					settled = true
				}
			)
			await tick()
			await tick()
			assert.equal(settled, false)
			releaseHandler()
			await assert.rejects(disconnectingRaw, /flush failed/)
			assert.equal(settled, true)
			await waitFor(() => sock.getStatus() === 'closed', 'generation to close after flush failure')
			assert.equal(h.clients[0]?.freed, true)
		} finally {
			releaseHandler()
			await sock.end(undefined).catch(() => {})
		}
	})

	it('a second disconnect joined during a manual disconnect surfaces the same flush failure', async () => {
		const h = makeHarness()
		const failingStore = {
			...useMemoryStore(),
			flush: async () => {
				throw new Error('flush failed')
			}
		}
		const auth = { ...(await createAuthenticationState(failingStore)), store: failingStore }
		const sock = h.factory({
			auth,
			logger,
			waWebSocketUrl: 'ws://127.0.0.1:1',
			autoConnect: false,
			reconnect: false
		} as never)
		let releaseHandler!: () => void
		const handlerGate = new Promise<void>(resolve => {
			releaseHandler = resolve
		})
		let handlerEntered = false
		sock.registerConnectionEndHandler(async () => {
			handlerEntered = true
			await handlerGate
		})
		try {
			await connectAndOpen(sock, h, 0)
			const first = assert.rejects(sock.disconnect(), /flush failed/)
			await waitFor(() => handlerEntered, 'connection end handler to start')

			// The manual disconnect owns this generation end; a second caller
			// joining it from inside the handler window must observe the same
			// flush failure, not a swallowed success.
			let secondSettled = false
			const secondRaw = sock.disconnect()
			void secondRaw.then(
				() => {
					secondSettled = true
				},
				() => {
					secondSettled = true
				}
			)
			await tick()
			await tick()
			assert.equal(secondSettled, false)
			releaseHandler()
			await first
			await assert.rejects(secondRaw, /flush failed/)
			assert.equal(secondSettled, true)
			await waitFor(() => sock.getStatus() === 'closed', 'generation to close after flush failure')
			assert.equal(h.clients[0]?.freed, true)
		} finally {
			releaseHandler()
			await sock.end(undefined).catch(() => {})
		}
	})

	it('terminal intent does not mask the generation flush failure', async () => {
		const h = makeHarness()
		let flushCalls = 0
		const transientStore = {
			...useMemoryStore(),
			flush: async () => {
				flushCalls++
				if (flushCalls === 1) throw new Error('flush failed')
			}
		}
		const auth = { ...(await createAuthenticationState(transientStore)), store: transientStore }
		const sock = h.factory({
			auth,
			logger,
			waWebSocketUrl: 'ws://127.0.0.1:1',
			autoConnect: false,
			reconnect: false
		} as never)
		const updates: Partial<ConnectionState>[] = []
		sock.ev.on('connection.update', update => updates.push(update))
		let releaseHandler!: () => void
		const handlerGate = new Promise<void>(resolve => {
			releaseHandler = resolve
		})
		let handlerEntered = false
		let socketEnds = 0
		sock.registerConnectionEndHandler(async () => {
			handlerEntered = true
			await handlerGate
			return { destroy: true }
		})
		sock.registerSocketEndHandler(() => {
			socketEnds++
		})
		try {
			await connectAndOpen(sock, h, 0)
			h.fireDisconnected()
			await waitFor(() => handlerEntered, 'connection end handler to start')

			let settled = false
			const disconnectingRaw = sock.disconnect()
			void disconnectingRaw.then(
				() => {
					settled = true
				},
				() => {
					settled = true
				}
			)
			await tick()
			await tick()
			assert.equal(settled, false)
			releaseHandler()
			// The generation flush failed even though the terminal close
			// afterwards flushed fine: the joined caller still sees the
			// failure, and the terminal cleanup still completed.
			await assert.rejects(disconnectingRaw, /flush failed/)
			assert.equal(settled, true)
			await waitFor(() => sock.getStatus() === 'destroyed', 'socket to reach destroyed')
			assert.equal(socketEnds, 1)
			assert.equal(h.clients[0]?.freed, true)
			assert.ok(flushCalls >= 2, 'terminal close flushed again after the generation failure')
			assert.equal(updates.filter(update => update.connection === 'close').length, 1)
		} finally {
			releaseHandler()
			await sock.end(undefined).catch(() => {})
		}
	})

	it('a close listener reconnect does not erase the joined flush failure', async () => {
		const h = makeHarness()
		const failingStore = {
			...useMemoryStore(),
			flush: async () => {
				throw new Error('flush failed')
			}
		}
		const auth = { ...(await createAuthenticationState(failingStore)), store: failingStore }
		const sock = h.factory({
			auth,
			logger,
			waWebSocketUrl: 'ws://127.0.0.1:1',
			autoConnect: false,
			reconnect: false
		} as never)
		let releaseHandler!: () => void
		const handlerGate = new Promise<void>(resolve => {
			releaseHandler = resolve
		})
		let handlerEntered = false
		sock.registerConnectionEndHandler(async () => {
			handlerEntered = true
			await handlerGate
		})
		let reconnectAttempted = false
		sock.ev.on('connection.update', update => {
			if (update.connection === 'close' && !reconnectAttempted) {
				reconnectAttempted = true
				void sock.connect().catch(() => {})
			}
		})
		try {
			await connectAndOpen(sock, h, 0)
			h.fireDisconnected()
			await waitFor(() => handlerEntered, 'connection end handler to start')

			const disconnectingRaw = sock.disconnect()
			void disconnectingRaw.then(
				() => {},
				() => {}
			)
			await tick()
			await tick()
			releaseHandler()
			await assert.rejects(disconnectingRaw, /flush failed/)

			// The listener's reconnect still starts its own generation and
			// opens normally; the old generation's failure stays with the
			// callers that joined that generation.
			await waitFor(() => h.clients.length === 2, 'listener reconnect to mint a new client')
			h.fireConnected()
			await waitFor(() => sock.getStatus() === 'open', 'reconnected socket to open')
		} finally {
			releaseHandler()
			await sock.end(undefined).catch(() => {})
		}
	})

	it('an open transition arriving after startup cancellation does not reopen the socket', async () => {
		const h = makeHarness()
		const sock = await makeSocket(h, { autoConnect: false })
		const publicConnections: Array<string | undefined> = []
		sock.ev.on('connection.update', update => publicConnections.push(update.connection))
		try {
			h.holdCreation()
			const connecting = sock.connect()
			const connectOutcome = connecting.then(
				() => '<resolved>',
				(error: Error) => error.message
			)
			await waitFor(() => h.creationAttempts() === 1, 'client creation to be entered')

			const disconnecting = sock.disconnect()
			// The handshake completes while the cancelled startup is still
			// being joined: the stale open must not flip the socket back to
			// open or resolve the cancelled connect attempt.
			h.fireConnected()
			h.releaseCreation()
			await disconnecting

			assert.match(await connectOutcome, /Disconnected/)
			assert.equal(sock.getStatus(), 'closed')
			// The stale open must not reach public listeners either: the
			// internal status gate alone still let the dispatcher emit it.
			assert.equal(publicConnections.includes('open'), false)

			await connectAndOpen(sock, h, 1)
			assert.equal(await sock.sendNode({ tag: 'iq', attrs: {} }), 'sent:client-2')
		} finally {
			h.releaseCreation()
			await sock.end(undefined)
		}
	})

	it('a startup failure during cancellation still runs generation teardown and flush', async () => {
		const h = makeHarness()
		let flushCalls = 0
		const countingStore = {
			...useMemoryStore(),
			flush: async () => {
				flushCalls++
			}
		}
		const auth = { ...(await createAuthenticationState(countingStore)), store: countingStore }
		const sock = h.factory({
			auth,
			logger,
			waWebSocketUrl: 'ws://127.0.0.1:1',
			autoConnect: false,
			reconnect: false
		} as never)
		let connectionEnds = 0
		let socketEnds = 0
		sock.registerConnectionEndHandler(async () => {
			connectionEnds++
		})
		sock.registerSocketEndHandler(() => {
			socketEnds++
		})
		try {
			h.setFailDeviceProps(true)
			h.holdDeviceProps()
			const connecting = sock.connect()
			const connectOutcome = connecting.then(
				() => '<resolved>',
				(error: Error) => error.message
			)
			await waitFor(() => h.clients[0]?.devicePropsStarted === true, 'setDeviceProps to be in flight')

			// Cancel while setDeviceProps is in flight, then let it reject.
			// The disconnect awaiting startup must still get the full
			// generation teardown: end handlers, store flush and client
			// release, exactly once.
			const disconnecting = sock.disconnect()
			h.releaseDeviceProps()
			await disconnecting

			assert.match(await connectOutcome, /Disconnected/)
			assert.equal(connectionEnds, 1)
			assert.equal(socketEnds, 0)
			assert.ok(flushCalls >= 1, 'teardown flushed the auth store')
			assert.equal(h.clients[0]?.freed, true)
			assert.equal(sock.getStatus(), 'closed')
		} finally {
			h.releaseDeviceProps()
			h.setFailDeviceProps(false)
			await sock.end(undefined).catch(() => {})
		}
	})

	it('a disconnect joining in the closing state before the handler surfaces the flush failure', async () => {
		const h = makeHarness()
		let releaseFlush!: () => void
		const flushGate = new Promise<void>(resolve => {
			releaseFlush = resolve
		})
		let flushEntered = false
		const failingStore = {
			...useMemoryStore(),
			flush: async () => {
				flushEntered = true
				await flushGate
				throw new Error('flush failed')
			}
		}
		const auth = { ...(await createAuthenticationState(failingStore)), store: failingStore }
		const sock = h.factory({
			auth,
			logger,
			waWebSocketUrl: 'ws://127.0.0.1:1',
			autoConnect: false,
			reconnect: false
		} as never)
		let handlerEntered = false
		sock.registerConnectionEndHandler(async () => {
			handlerEntered = true
		})
		try {
			await connectAndOpen(sock, h, 0)
			h.fireDisconnected()
			// Same tick as the transport drop: the generation is already in
			// `closing`, but teardown has not reached the flush or the end
			// handler yet, so this caller joins through the closing-state
			// branch rather than the handler-window branch.
			let settled = false
			const joinedRaw = sock.disconnect()
			void joinedRaw.then(
				() => {
					settled = true
				},
				() => {
					settled = true
				}
			)
			await waitFor(() => flushEntered, 'teardown flush to start')
			assert.equal(handlerEntered, false)
			assert.equal(settled, false)
			releaseFlush()
			await assert.rejects(joinedRaw, /flush failed/)
			assert.equal(settled, true)
			await waitFor(() => sock.getStatus() === 'closed', 'generation to close after flush failure')
			assert.equal(handlerEntered, true)
			assert.equal(h.clients[0]?.freed, true)
		} finally {
			releaseFlush()
			await sock.end(undefined).catch(() => {})
		}
	})

	it('a reconnect policy that disconnects does not arm the reconnect timer', async () => {
		const h = makeHarness()
		let sock!: Awaited<ReturnType<typeof makeSocket>>
		sock = await makeSocket(h, {
			autoConnect: false,
			reconnect: () => {
				void sock.disconnect()
				return 40
			}
		})
		try {
			await connectAndOpen(sock, h, 0)
			h.fireDisconnected()
			await new Promise(resolve => setTimeout(resolve, 150))
			assert.equal(sock.getStatus(), 'closed')
			assert.equal(h.clients.length, 1)
		} finally {
			await sock.end(undefined).catch(() => {})
		}
	})

	it('a manual disconnect that escalates joins terminal completion and keeps the flush failure', async () => {
		const h = makeHarness()
		const failingStore = {
			...useMemoryStore(),
			flush: async () => {
				throw new Error('flush failed')
			}
		}
		const auth = { ...(await createAuthenticationState(failingStore)), store: failingStore }
		const sock = h.factory({
			auth,
			logger,
			waWebSocketUrl: 'ws://127.0.0.1:1',
			autoConnect: false,
			reconnect: false
		} as never)
		sock.registerConnectionEndHandler(async () => ({ destroy: true }))
		let releaseSocket!: () => void
		const socketGate = new Promise<void>(resolve => {
			releaseSocket = resolve
		})
		let socketEntered = false
		let socketEnds = 0
		sock.registerSocketEndHandler(async () => {
			socketEnds++
			socketEntered = true
			await socketGate
		})
		try {
			await connectAndOpen(sock, h, 0)
			let settled = false
			const disconnectingRaw = sock.disconnect()
			void disconnectingRaw.then(
				() => {
					settled = true
				},
				() => {
					settled = true
				}
			)
			await waitFor(() => socketEntered, 'socket end handler to start in terminal teardown')
			await tick()
			await tick()
			await tick()
			// The generation cycle already failed its flush, but terminal
			// teardown is still gated in the socket handler: the manual
			// caller must not settle until it joins that completion.
			assert.equal(settled, false)
			releaseSocket()
			await assert.rejects(disconnectingRaw, /flush failed/)
			assert.equal(settled, true)
			await waitFor(() => sock.getStatus() === 'destroyed', 'socket to reach destroyed')
			assert.equal(socketEnds, 1)
			assert.equal(h.clients[0]?.freed, true)
		} finally {
			releaseSocket()
			await sock.end(undefined).catch(() => {})
		}
	})

	it('a disconnect joining in the closing state joins terminal completion after destroy intent', async () => {
		const h = makeHarness()
		const sock = await makeSocket(h, { autoConnect: false, reconnect: false })
		let releaseConnection!: () => void
		const connectionGate = new Promise<void>(resolve => {
			releaseConnection = resolve
		})
		let connectionEntered = false
		sock.registerConnectionEndHandler(async () => {
			connectionEntered = true
			await connectionGate
			return { destroy: true }
		})
		let releaseSocket!: () => void
		const socketGate = new Promise<void>(resolve => {
			releaseSocket = resolve
		})
		let socketEntered = false
		let socketEnds = 0
		sock.registerSocketEndHandler(async () => {
			socketEnds++
			socketEntered = true
			await socketGate
		})
		try {
			await connectAndOpen(sock, h, 0)
			h.fireDisconnected()
			// Same tick as the drop: this caller joins through the
			// closing-state branch, before any handler has run.
			let settled = false
			const disconnecting = sock.disconnect().then(() => {
				settled = true
			})
			await waitFor(() => connectionEntered, 'connection end handler to start')
			releaseConnection()
			await waitFor(() => socketEntered, 'socket end handler to start in terminal teardown')
			await tick()
			await tick()
			assert.equal(settled, false)
			releaseSocket()
			await disconnecting
			assert.equal(settled, true)
			await waitFor(() => sock.getStatus() === 'destroyed', 'socket to reach destroyed')
			assert.equal(socketEnds, 1)
			assert.equal(h.clients[0]?.freed, true)
		} finally {
			releaseConnection()
			releaseSocket()
			await sock.end(undefined).catch(() => {})
		}
	})

	it('external destroy during a gated legacy socket end handler waits for real completion', async () => {
		const h = makeHarness()
		const sock = await makeSocket(h, { autoConnect: false, reconnect: false })
		const updates: Partial<ConnectionState>[] = []
		sock.ev.on('connection.update', update => updates.push(update))
		let releaseSocket!: () => void
		const socketGate = new Promise<void>(resolve => {
			releaseSocket = resolve
		})
		let socketEntered = false
		let socketEnds = 0
		sock.registerSocketEndHandler(async () => {
			socketEnds++
			socketEntered = true
			await socketGate
		})
		try {
			await connectAndOpen(sock, h, 0)
			const first = sock.destroy()
			await waitFor(() => socketEntered, 'socket end handler to start')

			let secondSettled = false
			const secondRaw = sock.destroy()
			void secondRaw.then(
				() => {
					secondSettled = true
				},
				() => {
					secondSettled = true
				}
			)
			await tick()
			await tick()
			await tick()
			assert.equal(secondSettled, false)
			releaseSocket()
			await first
			await secondRaw
			assert.equal(secondSettled, true)
			await waitFor(() => sock.getStatus() === 'destroyed', 'socket to reach destroyed')
			assert.equal(socketEnds, 1)
			assert.equal(h.clients[0]?.freed, true)
			assert.equal(updates.filter(update => update.connection === 'close').length, 1)
		} finally {
			releaseSocket()
			await sock.end(undefined).catch(() => {})
		}
	})

	it('external disconnect during a gated legacy socket end handler waits for real completion', async () => {
		const h = makeHarness()
		const sock = await makeSocket(h, { autoConnect: false, reconnect: false })
		let releaseSocket!: () => void
		const socketGate = new Promise<void>(resolve => {
			releaseSocket = resolve
		})
		let socketEntered = false
		let socketEnds = 0
		sock.registerSocketEndHandler(async () => {
			socketEnds++
			socketEntered = true
			await socketGate
		})
		try {
			await connectAndOpen(sock, h, 0)
			const destroying = sock.destroy()
			await waitFor(() => socketEntered, 'socket end handler to start')

			let settled = false
			const disconnectingRaw = sock.disconnect()
			void disconnectingRaw.then(
				() => {
					settled = true
				},
				() => {
					settled = true
				}
			)
			await tick()
			await tick()
			await tick()
			assert.equal(settled, false)
			releaseSocket()
			await destroying
			await disconnectingRaw
			assert.equal(settled, true)
			await waitFor(() => sock.getStatus() === 'destroyed', 'socket to reach destroyed')
			assert.equal(socketEnds, 1)
			assert.equal(h.clients[0]?.freed, true)
		} finally {
			releaseSocket()
			await sock.end(undefined).catch(() => {})
		}
	})

	it('destroy() settles after the close publication when a server close claimed it first', async () => {
		const h = makeHarness()
		const sock = await makeSocket(h, {})
		const order: string[] = []
		sock.ev.on('connection.update', update => {
			if (update.connection === 'close') order.push('published')
		})
		let releaseSocket!: () => void
		const socketGate = new Promise<void>(resolve => {
			releaseSocket = resolve
		})
		let socketEntered = false
		sock.registerSocketEndHandler(async () => {
			socketEntered = true
			await socketGate
		})
		try {
			await waitFor(() => h.clients[0]?.runStarted === true, 'client to start')
			h.fireConnected()
			await tick()
			await tick()

			// The server close claims the single publication first; its
			// teardown is gated in the socket handler, holding the publish.
			h.fireLoggedOut()
			await waitFor(() => socketEntered, 'socket end handler to start')

			const destroying = sock.destroy().then(() => {
				order.push('destroy-resolved')
			})
			await tick()
			await tick()
			assert.deepEqual(order, [])

			releaseSocket()
			await Promise.race([
				destroying,
				new Promise((_, reject) => setTimeout(() => reject(new Error('destroy deadlocked on publication')), 4_000))
			])
			assert.deepEqual(order, ['published', 'destroy-resolved'])
			await waitFor(() => sock.getStatus() === 'destroyed', 'socket to reach destroyed')
			assert.equal(h.clients[0]?.freed, true)
		} finally {
			releaseSocket()
			await sock.end(undefined).catch(() => {})
		}
	})

	it('destroy() settles after its own claimed close publication', async () => {
		const h = makeHarness()
		const sock = await makeSocket(h, { autoConnect: false, reconnect: false })
		const order: string[] = []
		sock.ev.on('connection.update', update => {
			if (update.connection === 'close') order.push('published')
		})
		try {
			await connectAndOpen(sock, h, 0)
			await sock.destroy().then(() => {
				order.push('destroy-resolved')
			})
			assert.deepEqual(order, ['published', 'destroy-resolved'])
			assert.equal(h.clients[0]?.freed, true)
		} finally {
			await sock.end(undefined).catch(() => {})
		}
	})

	it('a close listener calling destroy() without awaiting it does not cycle the publication', async () => {
		const h = makeHarness()
		const sock = await makeSocket(h, { autoConnect: false, reconnect: false })
		const order: string[] = []
		let closes = 0
		sock.ev.on('connection.update', update => {
			if (update.connection !== 'close') return
			closes++
			order.push('listener-called')
			// Fire-and-forget only: awaiting destroy() here would wait on
			// the publication this listener is running inside.
			void sock.destroy()
		})
		try {
			await connectAndOpen(sock, h, 0)
			await Promise.race([
				sock.destroy().then(() => {
					order.push('destroy-resolved')
				}),
				new Promise((_, reject) =>
					setTimeout(() => reject(new Error('destroy deadlocked on its own publication')), 4_000)
				)
			])
			assert.deepEqual(order, ['listener-called', 'destroy-resolved'])
			assert.equal(closes, 1)
			assert.equal(h.clients[0]?.freed, true)
		} finally {
			await sock.end(undefined).catch(() => {})
		}
	})

	it('destroy during the handshake suppresses the late open publicly and settles connect as destroyed', async () => {
		const h = makeHarness()
		const sock = await makeSocket(h, { autoConnect: false, reconnect: false })
		const publicConnections: Array<string | undefined> = []
		sock.ev.on('connection.update', update => publicConnections.push(update.connection))
		try {
			h.holdCreation()
			const connecting = sock.connect()
			const connectOutcome = connecting.then(
				() => '<resolved>',
				(error: Error) => error.message
			)
			await waitFor(() => h.creationAttempts() === 1, 'client creation to be entered')

			const destroying = sock.destroy()
			h.releaseCreation()
			// Handshake completes after terminal shutdown started: neither
			// the public event nor the pending connect may report success.
			h.fireConnected()
			await destroying

			assert.match(await connectOutcome, /Socket destroyed/)
			assert.equal(publicConnections.includes('open'), false)
			assert.equal(sock.getStatus(), 'destroyed')
		} finally {
			h.releaseCreation()
			await sock.end(undefined).catch(() => {})
		}
	})

	it('end during the handshake suppresses the late open publicly and settles connect as closed', async () => {
		const h = makeHarness()
		const sock = await makeSocket(h, { autoConnect: false, reconnect: false })
		const publicConnections: Array<string | undefined> = []
		sock.ev.on('connection.update', update => publicConnections.push(update.connection))
		try {
			h.holdCreation()
			const connecting = sock.connect()
			const connectOutcome = connecting.then(
				() => '<resolved>',
				(error: Error) => error.message
			)
			await waitFor(() => h.creationAttempts() === 1, 'client creation to be entered')

			const ending = sock.end(undefined)
			h.releaseCreation()
			h.fireConnected()
			await ending

			assert.match(await connectOutcome, /Connection Closed/)
			assert.equal(publicConnections.includes('open'), false)
			assert.equal(sock.getStatus(), 'destroyed')
		} finally {
			h.releaseCreation()
			await sock.end(undefined).catch(() => {})
		}
	})

	it('external end during failed-init discard cleanup joins it instead of running handlers again', async () => {
		const h = makeHarness()
		let flushCalls = 0
		const countingStore = {
			...useMemoryStore(),
			flush: async () => {
				flushCalls++
			}
		}
		const auth = { ...(await createAuthenticationState(countingStore)), store: countingStore }
		const sock = h.factory({
			auth,
			logger,
			waWebSocketUrl: 'ws://127.0.0.1:1',
			autoConnect: false,
			reconnect: false
		} as never)
		let releaseHandler!: () => void
		const handlerGate = new Promise<void>(resolve => {
			releaseHandler = resolve
		})
		let connectionEnds = 0
		let socketEnds = 0
		sock.registerConnectionEndHandler(async () => {
			connectionEnds++
			await handlerGate
		})
		sock.registerSocketEndHandler(() => {
			socketEnds++
		})
		try {
			h.setFailDeviceProps(true)
			const connecting = sock.connect()
			const connectOutcome = connecting.then(
				() => '<resolved>',
				(error: Error) => error.message
			)
			await waitFor(() => connectionEnds === 1, 'discard cleanup handler to start')

			// Discard cleanup owns this generation's handlers right now.
			// External end must join that cleanup, not start a second
			// terminal teardown against the same client.
			let endSettled = false
			const ending = sock.end(undefined).then(() => {
				endSettled = true
			})
			await tick()
			await tick()
			await tick()
			assert.equal(connectionEnds, 1)
			assert.equal(endSettled, false)

			releaseHandler()
			await Promise.race([
				ending,
				new Promise((_, reject) => setTimeout(() => reject(new Error('end deadlocked on discard cleanup')), 4_000))
			])
			assert.match(await connectOutcome, /Bridge client failed|Connection Closed|Logged out/)
			assert.equal(connectionEnds, 1)
			assert.equal(socketEnds, 1)
			assert.ok(flushCalls >= 1, 'terminal teardown flushed the auth store')
			assert.equal(h.clients[0]?.freed, true)
			assert.equal(sock.getStatus(), 'destroyed')
		} finally {
			releaseHandler()
			h.setFailDeviceProps(false)
			await sock.end(undefined).catch(() => {})
		}
	})

	it('external logout during failed-init discard cleanup joins it instead of running handlers again', async () => {
		const h = makeHarness()
		const sock = await makeSocket(h, { autoConnect: false, reconnect: false })
		let releaseHandler!: () => void
		const handlerGate = new Promise<void>(resolve => {
			releaseHandler = resolve
		})
		let connectionEnds = 0
		let socketEnds = 0
		sock.registerConnectionEndHandler(async () => {
			connectionEnds++
			await handlerGate
		})
		sock.registerSocketEndHandler(() => {
			socketEnds++
		})
		try {
			h.setFailDeviceProps(true)
			const connecting = sock.connect()
			const connectOutcome = connecting.then(
				() => '<resolved>',
				(error: Error) => error.message
			)
			await waitFor(() => connectionEnds === 1, 'discard cleanup handler to start')

			let logoutSettled = false
			const loggingOut = sock.logout().then(() => {
				logoutSettled = true
			})
			await tick()
			await tick()
			await tick()
			assert.equal(connectionEnds, 1)
			assert.equal(logoutSettled, false)

			releaseHandler()
			await Promise.race([
				loggingOut,
				new Promise((_, reject) => setTimeout(() => reject(new Error('logout deadlocked on discard cleanup')), 4_000))
			])
			assert.match(await connectOutcome, /Bridge client failed|Connection Closed|Logged out/)
			assert.equal(connectionEnds, 1)
			assert.equal(socketEnds, 1)
			assert.equal(h.clients[0]?.freed, true)
			assert.equal(sock.getStatus(), 'destroyed')
		} finally {
			releaseHandler()
			h.setFailDeviceProps(false)
			await sock.end(undefined).catch(() => {})
		}
	})

	it('external end during a manual disconnect teardown joins it once across the window', async () => {
		const h = makeHarness()
		const sock = await makeSocket(h, { autoConnect: false, reconnect: false })
		let releaseHandler!: () => void
		const handlerGate = new Promise<void>(resolve => {
			releaseHandler = resolve
		})
		let connectionEnds = 0
		let socketEnds = 0
		sock.registerConnectionEndHandler(async () => {
			connectionEnds++
			await handlerGate
		})
		sock.registerSocketEndHandler(() => {
			socketEnds++
		})
		try {
			await connectAndOpen(sock, h, 0)

			// Manual teardown owns this generation's handlers right now.
			// A concurrent terminal end() joins that same cleanup across
			// the manual/managed window instead of starting a second one.
			const disconnecting = sock.disconnect()
			await waitFor(() => connectionEnds === 1, 'manual teardown handler to start')
			let endSettled = false
			const ending = sock.end(undefined).then(() => {
				endSettled = true
			})
			await tick()
			await tick()
			await tick()
			assert.equal(connectionEnds, 1)
			assert.equal(endSettled, false)

			releaseHandler()
			await Promise.race([
				Promise.all([disconnecting, ending]),
				new Promise((_, reject) => setTimeout(() => reject(new Error('cross-window end deadlocked')), 4_000))
			])
			assert.equal(connectionEnds, 1)
			assert.equal(socketEnds, 1)
			assert.equal(h.clients[0]?.freed, true)
			assert.equal(sock.getStatus(), 'destroyed')
		} finally {
			releaseHandler()
			await sock.end(undefined).catch(() => {})
		}
	})

	it('external disconnect during a gated handler that requested destroy waits for terminal completion', async () => {
		const h = makeHarness()
		const sock = await makeSocket(h, { autoConnect: false, reconnect: false })
		const updates: Partial<ConnectionState>[] = []
		sock.ev.on('connection.update', update => updates.push(update))
		let releaseHandler!: () => void
		const handlerGate = new Promise<void>(resolve => {
			releaseHandler = resolve
		})
		let handlerEntered = false
		let socketEnds = 0
		sock.registerConnectionEndHandler(async () => {
			handlerEntered = true
			await handlerGate
			return { destroy: true }
		})
		sock.registerSocketEndHandler(() => {
			socketEnds++
		})
		try {
			await connectAndOpen(sock, h, 0)
			h.fireDisconnected()
			await waitFor(() => handlerEntered, 'connection end handler to start')

			// Generation completion must not be reported while terminal
			// resources are still in use: the external disconnect joins the
			// terminal completion the handler requested.
			let settled = false
			const disconnecting = sock.disconnect().then(() => {
				settled = true
			})
			await tick()
			await tick()
			assert.equal(settled, false)
			assert.notEqual(sock.getStatus(), 'destroyed')

			releaseHandler()
			await disconnecting
			assert.equal(settled, true)
			await waitFor(() => sock.getStatus() === 'destroyed', 'socket to reach destroyed after handler release')
			assert.equal(socketEnds, 1)
			assert.equal(h.clients[0]?.freed, true)
			assert.equal(updates.filter(update => update.connection === 'close').length, 1)
		} finally {
			releaseHandler()
			await sock.end(undefined).catch(() => {})
		}
	})

	it('external destroy during failed-init discard settles terminally', async () => {
		const h = makeHarness()
		const sock = await makeSocket(h, { autoConnect: false })
		const updates: Partial<ConnectionState>[] = []
		sock.ev.on('connection.update', update => updates.push(update))
		let socketEnds = 0
		let releaseHandler!: () => void
		const handlerGate = new Promise<void>(resolve => {
			releaseHandler = resolve
		})
		let handlerEntered = false
		sock.registerConnectionEndHandler(async () => {
			handlerEntered = true
			await handlerGate
		})
		sock.registerSocketEndHandler(() => {
			socketEnds++
		})
		try {
			h.setFailDeviceProps(true)
			const outcome = sock.connect().then(
				() => '<resolved>',
				(error: Error) => error.message
			)
			await waitFor(() => handlerEntered, 'connection end handler to start during discard')
			// External destroy joins the real completion: it must stay pending
			// while the discard handler is still gated, unlike an in-handler
			// request which records intent and returns immediately.
			let externalSettled = false
			const destroying = sock.destroy().then(() => {
				externalSettled = true
			})
			await tick()
			await tick()
			assert.equal(externalSettled, false)
			releaseHandler()
			await waitFor(
				() => sock.getStatus() === 'destroyed',
				'socket to reach destroyed after external destroy during discard'
			)
			await destroying
			assert.match(await outcome, /Socket destroyed|Bridge client failed/)
			assert.equal(socketEnds, 1)
			assert.equal(h.clients[0]?.freed, true)
			assert.equal(updates.filter(update => update.connection === 'close').length, 1)
		} finally {
			releaseHandler()
			h.setFailDeviceProps(false)
			await sock.end(undefined).catch(() => {})
		}
	})

	it('app-initiated logout publishes a locally initiated close', async () => {
		const h = makeHarness()
		const sock = await makeSocket(h, { autoConnect: false })
		const updates: Partial<ConnectionState>[] = []
		sock.ev.on('connection.update', update => updates.push(update))
		try {
			await connectAndOpen(sock, h, 0)
			await sock.logout()
			const closes = updates.filter(update => update.connection === 'close')
			assert.equal(closes.length, 1)
			assert.equal(closes[0]?.lastDisconnect?.initiatedBy, 'local')
			assert.equal(sock.getStatus(), 'destroyed')
		} finally {
			await sock.end(undefined).catch(() => {})
		}
	})

	it('external disconnect during a gated logout waits for terminal completion', async () => {
		const h = makeHarness()
		const sock = await makeSocket(h, { autoConnect: false })
		const updates: Partial<ConnectionState>[] = []
		sock.ev.on('connection.update', update => updates.push(update))
		try {
			await connectAndOpen(sock, h, 0)
			h.holdLogout()
			const loggingOut = sock.logout()
			await waitFor(() => h.clients[0]?.logoutStarted === true, 'bridge logout to start')

			// Logout owns the client until its bridge call, teardown and
			// published close finish: disconnect must join it instead of
			// reporting done while the client is still live.
			let settled = false
			const disconnecting = sock.disconnect().then(() => {
				settled = true
			})
			await tick()
			await tick()
			await tick()
			assert.equal(settled, false)
			assert.equal(h.clients[0]?.freed, false)

			h.releaseLogout()
			await loggingOut
			await disconnecting
			assert.equal(settled, true)
			await waitFor(() => sock.getStatus() === 'destroyed', 'socket to reach destroyed after logout')
			assert.equal(h.clients[0]?.freed, true)
			assert.equal(updates.filter(update => update.connection === 'close').length, 1)
		} finally {
			h.releaseLogout()
			await sock.end(undefined).catch(() => {})
		}
	})

	it('later logout() calls run fresh but reach the same terminal outcome', async () => {
		const h = makeHarness()
		const sock = await makeSocket(h, { autoConnect: false })
		try {
			await connectAndOpen(sock, h, 0)
			const first = sock.logout()
			const second = sock.logout()
			// Legacy shape: every call executes its own run (no shared
			// promise identity); the first run is the completion that
			// disconnect() joins, later runs settle through the same
			// terminal state.
			assert.notEqual(second, first)
			await first
			await second
			await sock.logout()
			assert.equal(sock.getStatus(), 'destroyed')
			assert.equal(h.clients[0]?.freed, true)
		} finally {
			await sock.end(undefined).catch(() => {})
		}
	})

	it('a failed logout outcome is preserved for later logout() callers', async () => {
		const h = makeHarness()
		const failingStore = {
			...useMemoryStore(),
			flush: async () => {
				throw new Error('flush failed')
			}
		}
		const auth = { ...(await createAuthenticationState(failingStore)), store: failingStore }
		const sock = h.factory({
			auth,
			logger,
			waWebSocketUrl: 'ws://127.0.0.1:1',
			autoConnect: false
		} as never)
		try {
			await connectAndOpen(sock, h, 0)
			const first = sock.logout()
			const outcomes = [first, sock.logout()].map(p =>
				p.then(
					() => '<resolved>',
					(error: Error) => error.message
				)
			)
			assert.deepEqual(await Promise.all(outcomes), ['flush failed', 'flush failed'])
			await assert.rejects(sock.logout(), /flush failed/)
			assert.equal(h.clients[0]?.freed, true)
		} finally {
			await sock.end(undefined).catch(() => {})
		}
	})

	it('await logout() inside a legacy socket end handler does not deadlock the logout teardown', async () => {
		const h = makeHarness()
		const sock = await makeSocket(h, { autoConnect: false })
		const updates: Partial<ConnectionState>[] = []
		sock.ev.on('connection.update', update => updates.push(update))
		let socketEnds = 0
		let handlerLogoutSettled = false
		sock.registerSocketEndHandler(async () => {
			socketEnds++
			// Legacy reentrancy: this must settle through the fresh run's
			// guarded end() instead of joining the teardown that is
			// awaiting this handler.
			await sock.logout()
			handlerLogoutSettled = true
		})
		try {
			await connectAndOpen(sock, h, 0)
			await Promise.race([
				sock.logout(),
				new Promise((_, reject) => setTimeout(() => reject(new Error('logout deadlocked')), 4_000))
			])
			assert.equal(handlerLogoutSettled, true)
			assert.equal(socketEnds, 1)
			// One fresh bridge logout per invocation, exactly as legacy:
			// the external run and the handler's run.
			assert.equal(h.clients[0]?.logoutCalls, 2)
			assert.equal(h.clients[0]?.freed, true)
			assert.equal(updates.filter(update => update.connection === 'close').length, 1)
			assert.equal(sock.getStatus(), 'destroyed')
		} finally {
			await sock.end(undefined).catch(() => {})
		}
	})

	it('a concurrent external logout() during a gated legacy handler keeps the legacy settle', async () => {
		const h = makeHarness()
		const sock = await makeSocket(h, { autoConnect: false })
		const updates: Partial<ConnectionState>[] = []
		sock.ev.on('connection.update', update => updates.push(update))
		let releaseSocket!: () => void
		const socketGate = new Promise<void>(resolve => {
			releaseSocket = resolve
		})
		let socketEntered = false
		let socketEnds = 0
		sock.registerSocketEndHandler(async () => {
			socketEnds++
			socketEntered = true
			await socketGate
			await sock.logout()
		})
		try {
			await connectAndOpen(sock, h, 0)
			const first = sock.logout()
			await waitFor(() => socketEntered, 'socket end handler to start')

			// Legacy tradeoff, unchanged from main: a concurrent external
			// logout() runs fresh and settles through the guarded end()
			// without joining the teardown. disconnect() remains the
			// barrier that joins the first logout completion.
			let concurrentSettled = false
			const concurrent = sock.logout().then(() => {
				concurrentSettled = true
			})
			await tick()
			await tick()
			await tick()
			assert.equal(concurrentSettled, true)
			assert.equal(h.clients[0]?.freed, false)

			releaseSocket()
			await first
			await concurrent
			assert.equal(socketEnds, 1)
			assert.equal(h.clients[0]?.freed, true)
			assert.equal(updates.filter(update => update.connection === 'close').length, 1)
			assert.equal(sock.getStatus(), 'destroyed')
		} finally {
			releaseSocket()
			await sock.end(undefined).catch(() => {})
		}
	})

	it('a queued connect is superseded by a later disconnect', async () => {
		const h = makeHarness()
		let releaseFlush!: () => void
		const flushGate = new Promise<void>(resolve => {
			releaseFlush = resolve
		})
		let flushEntered = false
		const gatedStore = {
			...useMemoryStore(),
			flush: async () => {
				flushEntered = true
				await flushGate
			}
		}
		const auth = { ...(await createAuthenticationState(gatedStore)), store: gatedStore }
		const sock = h.factory({
			auth,
			logger,
			waWebSocketUrl: 'ws://127.0.0.1:1',
			autoConnect: false
		} as never)
		try {
			await connectAndOpen(sock, h, 0)
			const first = sock.disconnect()
			await waitFor(() => flushEntered, 'teardown flush to start')
			const queued = sock.connect().then(
				() => '<resolved>',
				(error: Error) => error.message
			)
			const second = sock.disconnect()
			releaseFlush()
			await first
			await second
			assert.match(await queued, /Connection Closed/)
			assert.equal(h.clients.length, 1)
			assert.equal(sock.getStatus(), 'closed')
		} finally {
			releaseFlush()
			await sock.end(undefined).catch(() => {})
		}
	})

	it('a default socket still connects on creation without connect() being called', async () => {
		const h = makeHarness()
		const sock = await makeSocket(h)
		try {
			assert.equal(sock.getStatus(), 'connecting')
			await waitFor(() => h.clients.length === 1, 'default socket to create its client')
			await waitFor(() => (h.clients[0]?.runStarted ?? false) === true, 'default client to start')
			h.fireConnected()
			assert.equal(await sock.sendNode({ tag: 'iq', attrs: {} }), 'sent:client-1')
		} finally {
			await sock.end(undefined)
		}
		assert.equal(sock.getStatus(), 'destroyed')
	})
})

describe('bridge client owner cycle joining', () => {
	it('keeps a cycle joinable until release finishes, so a terminal close joins it', async () => {
		const events: string[] = []
		let releaseTeardown!: () => void
		let releaseRelease!: () => void
		const teardownGate = new Promise<void>(resolve => {
			releaseTeardown = resolve
		})
		const releaseGate = new Promise<void>(resolve => {
			releaseRelease = resolve
		})
		const owner = makeBridgeClientOwner({
			logger,
			teardown: async (_client, _error, terminal) => {
				events.push(`teardown:${terminal}`)
				if (!terminal) await teardownGate
			},
			release: async () => {
				events.push('release:start')
				await releaseGate
				events.push('release:end')
			}
		})
		assert.equal(owner.adopt({} as never), true)

		const cycling = owner.cycle(undefined)
		await waitFor(() => events.includes('teardown:false'), 'cycle teardown to start')
		releaseTeardown()
		await waitFor(() => events.includes('release:start'), 'cycle release to start')

		let closeSettled = false
		const closing = owner.close(undefined).then(() => {
			closeSettled = true
		})
		await tick()
		await tick()
		await tick()
		// The terminal close joins the cycle: no second teardown starts and
		// nothing settles while the cycle's release is still in flight.
		assert.equal(closeSettled, false)
		assert.deepEqual(
			events.filter(event => event.startsWith('teardown')),
			['teardown:false']
		)

		releaseRelease()
		await cycling
		await closing
		assert.deepEqual(events, ['teardown:false', 'release:start', 'release:end', 'teardown:true'])
		assert.equal(owner.peek(), undefined)
	})
})
