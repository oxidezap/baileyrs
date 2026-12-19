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
import { describe, it } from 'node:test'
import P from 'pino'
import { createAuthenticationState } from '../Compatibility/auth-state.ts'
import { nodeRuntime } from '../Runtime/node.ts'
import { createWASocketFactory } from '../Socket/core.ts'
import { useMemoryStore } from '../Utils/use-memory-store.ts'
import type { ConnectionState, ReconnectContext } from '../Types/index.ts'

const logger = P({ level: 'silent' })
const tick = () => new Promise<void>(resolve => setImmediate(resolve))

interface FakeClient {
	name: string
	runStarted: boolean
	disconnected: boolean
	freed: boolean
	sendCount: number
	autoReconnectCalls: boolean[]
	sendNode: (frame: unknown) => Promise<string>
}

interface Harness {
	factory: ReturnType<typeof createWASocketFactory>
	clients: FakeClient[]
	/** The store argument handed to each `createWhatsAppClient` call, in order. */
	stores: unknown[]
	/** How many times client creation was entered. */
	creationAttempts: () => number
	holdCreation: () => void
	releaseCreation: () => void
	fireConnected: () => void
	fireLoggedOut: () => void
	fireDisconnected: () => void
}

const makeHarness = (): Harness => {
	const clients: FakeClient[] = []
	const stores: unknown[] = []
	let handlers: { onEvent: (event: unknown) => void } | undefined
	let attempts = 0
	let gate: Promise<void> | undefined
	let releaseGate: (() => void) | undefined

	const factory = createWASocketFactory({
		...nodeRuntime,
		bridge: {
			...nodeRuntime.bridge,
			initWasmEngine() {},
			async createWhatsAppClient(...args: unknown[]) {
				attempts++
				handlers = args[2] as { onEvent: (event: unknown) => void }
				stores.push(args[3])
				if (gate) await gate
				const state = {
					name: `client-${clients.length + 1}`,
					runStarted: false,
					disconnected: false,
					freed: false,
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
					setDeviceProps: async () => {},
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
		creationAttempts: () => attempts,
		holdCreation: () => {
			gate = new Promise<void>(resolve => {
				releaseGate = resolve
			})
		},
		releaseCreation: () => {
			gate = undefined
			releaseGate?.()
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
		} finally {
			await sock.end(undefined)
		}

		// A default socket keeps the native backend it asked for.
		const h2 = makeHarness()
		const auth2 = await createAuthenticationState(useMemoryStore({ native: true }))
		const sock2 = h2.factory({ auth: auth2, logger, waWebSocketUrl: 'ws://127.0.0.1:1' } as never)
		try {
			await waitFor(() => h2.clients.length === 1, 'default native client to be created')
			assert.equal(h2.stores[0], null)
		} finally {
			await sock2.end(undefined)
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
