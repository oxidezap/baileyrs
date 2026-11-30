import { useMemoryStore } from '../../Utils/use-memory-store.ts'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { setTimeout } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { initSync } from '@oxidezap/whatsapp-rust-bridge/host'
import { makeWASocket, createAuthenticationState, type HostStoreCallbacks } from '../../host.ts'

// Node-only harness for the real /host WASM and socket; no live server or QR required.
initSync({ module: readFileSync(fileURLToPath(import.meta.resolve('@oxidezap/whatsapp-rust-bridge/wasm'))) })

const logger = {
	level: 'silent',
	child() {
		return this
	},
	trace() {},
	debug() {},
	info() {},
	warn() {},
	error() {}
}

test('a fresh host socket persists a device that the next auth state can hydrate', { timeout: 20_000 }, async () => {
	const store: HostStoreCallbacks = useMemoryStore()
	const auth = await createAuthenticationState(store)
	assert.equal(auth.creds.registered, false)
	assert.equal(await store.get('device', 'device'), null)

	const socket = makeWASocket({ auth, logger, waWebSocketUrl: 'ws://127.0.0.1:1' })
	socket.setAutoReconnect(false)
	try {
		for (let tries = 0; tries < 750 && (await store.get('device', 'device')) === null; tries++) await setTimeout(20)
		assert.ok((await store.get('device', 'device')) !== null, 'socket did not persist its new device')
	} finally {
		await socket.end()
	}
	const persisted: unknown = JSON.parse(new TextDecoder().decode((await store.get('device', 'device'))!))
	assert.ok(persisted && typeof persisted === 'object' && 'registration_id' in persisted && 'noise_key' in persisted)
	const { registration_id, noise_key } = persisted
	assert.ok(typeof registration_id === 'number' && registration_id >= 1 && registration_id <= 2_147_483_647)
	assert.ok(Array.isArray(noise_key) && noise_key.length === 64 && noise_key.every(byte => Number.isInteger(byte)))
	// Initial auth creds are a throwaway mirror; Rust materializes different keys and registration ID.
	// The persisted device, not the initial mirror, is the identity a restart must preserve.
	const restored = await createAuthenticationState(store)
	assert.equal(restored.creds.registrationId, registration_id)
	assert.deepEqual(Array.from(restored.creds.noiseKey.private), noise_key.slice(0, 32))
	assert.deepEqual(Array.from(restored.creds.noiseKey.public), noise_key.slice(32))
	assert.equal(restored.creds.registered, false)
})

test('host auth rejects an unmigrated three-callback store before storage I/O', async () => {
	let reads = 0
	const oldStore = {
		get: async () => {
			reads++
			return null
		},
		set: async () => {},
		delete: async () => {}
	}
	await assert.rejects(createAuthenticationState(oldStore as unknown as HostStoreCallbacks), /requires commitPatch/)
	assert.equal(reads, 0)
})

test('host auth requires the snapshot callback before storage I/O', async () => {
	let reads = 0
	const oldStore = {
		...useMemoryStore(),
		commitSnapshot: undefined,
		get: async () => {
			reads++
			return null
		}
	}
	await assert.rejects(createAuthenticationState(oldStore as unknown as HostStoreCallbacks), /requires commitSnapshot/)
	assert.equal(reads, 0)
})
