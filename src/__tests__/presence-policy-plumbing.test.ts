import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createWASocketFactory } from '../Socket/core.ts'
import { nodeRuntime } from '../Runtime/node.ts'
import { createAuthenticationState } from '../Compatibility/auth-state.ts'
import { useMemoryStore } from '../Utils/use-memory-store.ts'
import type { ClientPolicies } from '@oxidezap/whatsapp-rust-bridge'

const observePolicies = async (markOnlineOnConnect: boolean | undefined) => {
	let observed: ClientPolicies | null | undefined
	let resolveConstructed!: () => void
	const constructed = new Promise<void>(resolve => {
		resolveConstructed = resolve
	})
	const makeSocket = createWASocketFactory({
		...nodeRuntime,
		bridge: {
			...nodeRuntime.bridge,
			async createWhatsAppClient(_transport, http, events, store, cache, version, count, skip, policies) {
				observed = policies
				const client = await nodeRuntime.bridge.createWhatsAppClient(
					{ connect() {}, send() {}, disconnect() {} },
					http,
					events,
					store,
					cache,
					version,
					count,
					skip,
					policies
				)
				resolveConstructed()
				return client
			}
		}
	})
	const auth = await createAuthenticationState(useMemoryStore())
	const socket = makeSocket(markOnlineOnConnect === undefined ? { auth } : { auth, markOnlineOnConnect })
	try {
		await constructed
		return observed?.presencePolicy
	} finally {
		await socket[Symbol.asyncDispose]()
	}
}

test('markOnlineOnConnect: false hands the presence to the caller', { timeout: 10_000 }, async () => {
	assert.equal(await observePolicies(false), 'manual')
})

test(
	'markOnlineOnConnect left to its default, or true, keeps the automatic announcement',
	{ timeout: 10_000 },
	async () => {
		assert.equal(await observePolicies(undefined), 'automatic')
		assert.equal(await observePolicies(true), 'automatic')
	}
)
