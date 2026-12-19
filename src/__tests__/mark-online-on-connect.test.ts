/**
 * Upstream Baileys sends `available` on open when `markOnlineOnConnect` is true
 * and `unavailable` when it is false. The socket mirrors that send itself, so
 * the announcement does not depend on the engine automatic send firing. `false`
 * also reaches the bridge as the manual presence policy, so the engine does
 * not announce available on its own in that case.
 */

import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { describe, it } from 'node:test'
import type { ClientPolicies, WasmWhatsAppClient } from '@oxidezap/whatsapp-rust-bridge'
import { createAuthenticationState } from '../Compatibility/auth-state.ts'
import { nodeRuntime } from '../Runtime/node.ts'
import { makeWithClient } from '../Socket/client-operations.ts'
import { createWASocketFactory } from '../Socket/core.ts'
import { makeEventHandlers } from '../Socket/events.ts'
import type { SocketContext } from '../Socket/types.ts'
import { useMemoryStore } from '../Utils/use-memory-store.ts'

const policiesFor = async (markOnlineOnConnect: boolean | undefined) => {
	let resolvePolicies!: (policies: ClientPolicies | null | undefined) => void
	const policies = new Promise<ClientPolicies | null | undefined>(resolve => {
		resolvePolicies = resolve
	})
	const makeSocket = createWASocketFactory({
		...nodeRuntime,
		bridge: {
			...nodeRuntime.bridge,
			async createWhatsAppClient(_transport, http, events, store, cache, version, count, skip, observed) {
				resolvePolicies(observed)
				return nodeRuntime.bridge.createWhatsAppClient(
					{ connect() {}, send() {}, disconnect() {} },
					http,
					events,
					store,
					cache,
					version,
					count,
					skip,
					observed
				)
			}
		}
	})
	const auth = await createAuthenticationState(useMemoryStore())
	const socket = makeSocket(markOnlineOnConnect === undefined ? { auth } : { auth, markOnlineOnConnect })
	try {
		return (await policies)?.presencePolicy
	} finally {
		await socket[Symbol.asyncDispose]()
	}
}

const presencesSentOnOpen = async (
	markOnlineOnConnect: boolean | undefined,
	onOpen?: (ctx: SocketContext) => void,
	clientState: 'resolved' | 'pending' = 'resolved'
) => {
	const sent: string[] = []
	const reported: unknown[] = []
	const logger = { trace() {}, debug() {}, info() {}, warn() {}, error() {}, child: () => logger }
	const client = {
		async sendPresence(type) {
			sent.push(type)
		}
	} satisfies Pick<WasmWhatsAppClient, 'sendPresence'>
	let resolveClient!: () => void
	const clientReady = new Promise<WasmWhatsAppClient>(resolve => {
		resolveClient = () => resolve(client as WasmWhatsAppClient)
	})
	if (clientState === 'resolved') resolveClient()

	const ctx: SocketContext = {
		ev: new EventEmitter() as unknown as SocketContext['ev'],
		logger: logger as never,
		fullConfig: { markOnlineOnConnect } as never,
		ws: new EventEmitter(),
		getUser: () => undefined,
		getMe: () => undefined,
		setUser: () => {},
		reportUnexpectedError: error => reported.push(error),
		withClient: makeWithClient(() => clientReady)
	}
	let opened = false
	ctx.ev.on('connection.update', ({ connection }) => {
		if (connection === 'open') {
			opened = true
			onOpen?.(ctx)
		}
	})
	makeEventHandlers(ctx, { onTerminalClose: (_, publish) => publish() }).onEvent?.({ type: 'connected', data: {} })
	assert.equal(opened, true)
	if (clientState === 'pending') await Promise.resolve()
	assert.deepEqual(sent, [])
	if (clientState === 'pending') resolveClient()
	await new Promise(resolve => setImmediate(resolve))
	assert.deepEqual(reported, [])
	return sent
}

describe('markOnlineOnConnect', () => {
	it('false hands the presence to the caller and marks the account unavailable on open', async () => {
		assert.equal(await policiesFor(false), 'manual')
		assert.deepEqual(await presencesSentOnOpen(false), ['unavailable'])
	})

	for (const clientState of ['resolved', 'pending'] as const) {
		it(`false still lets the caller's open listener mark the account available with a ${clientState} client promise`, async () => {
			const markAvailable = (ctx: SocketContext) => void ctx.withClient(client => client.sendPresence('available'))
			assert.deepEqual(await presencesSentOnOpen(false, markAvailable, clientState), ['unavailable', 'available'])
		})
	}

	it('true, or left to its default, marks the account available on open', async () => {
		assert.equal(await policiesFor(true), 'automatic')
		assert.equal(await policiesFor(undefined), 'automatic')
		assert.deepEqual(await presencesSentOnOpen(true), ['available'])
		assert.deepEqual(await presencesSentOnOpen(undefined), ['available'])
	})
})
