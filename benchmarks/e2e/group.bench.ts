import { test } from 'vitest'
import { createTestClient, destroyClients, roundtrip, settle, type TestClient } from './fixture.ts'
import { integrationOptions } from '../options.ts'

test('bartender/group with three members', async ({ bench }) => {
	const clients: TestClient[] = []
	try {
		for (const label of ['group-sender', 'group-receiver', 'group-observer']) {
			clients.push(await createTestClient({ label }))
		}
		const [sender, receiver, observer] = clients
		const group = await sender!.sock.groupCreate('CodSpeed synthetic group', [receiver!.jid, observer!.jid])
		if (!group.id.endsWith('@g.us')) throw new Error('group creation failed')
		// Match the group E2E fixture: warm group traffic directly, independently
		// of the DM fixture and its Signal ratchets.
		// Each roundtrip waits for both members' delivery and receipts, so the
		// observer's decryption and receipt are always inside the measured call.
		for (let i = 0; i < 8; i++) await roundtrip(sender!, [receiver!, observer!], 64, group.id)
		// Measure a burst of 16 roundtrips, not one. The memory instrument runs
		// the call once and reports peak native memory, so one roundtrip is one
		// sample of how socket, persistence and decrypt buffers happened to
		// overlap across three clients in one process. Unchanged code reported
		// about 39 KB and about 102 KB peaks on different runs, the same failure
		// that removed the single-message DM memory rows. Sixteen sequential
		// roundtrips reach the allocator steady state that the 16-message DM
		// row already relies on.
		const retained: Buffer[] = []
		await bench('warmed sender-key send through delivery (16 roundtrips)', { beforeEach: () => settle() }, async () => {
			for (let i = 0; i < 16; i++) {
				await roundtrip(sender!, [receiver!, observer!], 64, group.id)
				retained.push(Buffer.alloc(256 * 1024))
			}
		}).run(integrationOptions)
	} finally {
		await destroyClients(clients)
	}
})
