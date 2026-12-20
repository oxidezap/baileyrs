/**
 * E2E: gated business-directory reads reach a complete state against the
 * Bartender mock (the pinned CI service image, synthetic account only).
 *
 * Fixture contract on the gateway side:
 * - complete-empty: the regular app-state snapshot served on connect
 *   carries no AgentAction / ChatAssignmentAction mutations. The gated
 *   reads then complete with an empty directory. If the mock account
 *   ever seeds business data by default, this test fails on the exact
 *   empty assertion and the seed expectation has to be re-argued with
 *   that evidence, not loosened silently.
 * - complete-populated: the same snapshot carries one AgentAction for
 *   agent `e2e-agent-1` on its primary device and one
 *   ChatAssignmentAction at index `agentChatAssignment/<chatJid>`
 *   pointing at that agent. That seed lives in the mock's own app-state
 *   machinery; until it exists, the populated case is env-gated below
 *   and skips with the reason recorded there.
 *
 * The gated reads themselves trigger the on-demand directory sync, so
 * each read is polled on its 409 refusal until the sync discharge
 * lands or the deadline passes. Offline unit coverage for the
 * incomplete, timeout and legacy paths lives in
 * `business-directory.test.ts`; the SDK pins the discharge semantics
 * in-process. This file adds only the gateway-backed complete states.
 */

import assert from 'node:assert/strict'
import process from 'node:process'
import { after, before, describe, test } from 'node:test'
import { createTestClient, destroyTestClient, type TestClient } from './test-client.ts'

const SEEDED_AGENT_ID = 'e2e-agent-1'
const SEEDED_CHAT_JID = '15550000001@s.whatsapp.net'
const populatedSeeded = process.env.BAILEYS_E2E_ASSIGNMENT_FIXTURE === 'populated'

const statusOf = (error: unknown): number | undefined =>
	(error as { output?: { statusCode?: number } } | undefined)?.output?.statusCode

const untilComplete = async <T>(read: () => Promise<T>): Promise<T> => {
	const deadline = Date.now() + 45_000
	for (;;) {
		try {
			return await read()
		} catch (error) {
			if (statusOf(error) !== 409 || Date.now() > deadline) throw error
			await new Promise(resolve => setTimeout(resolve, 500))
		}
	}
}

describe('E2E: business directory completeness', { timeout: 120_000 }, () => {
	let client: TestClient

	before(async () => {
		client = await createTestClient({ label: 'directory', folderPrefix: 'baileys-e2e-directory' })
	})

	after(async () => {
		await destroyTestClient(client)
	})

	test('complete-empty: gated reads resolve against an empty directory', async () => {
		const agents = await untilComplete(() => client.sock.getAgents())
		assert.deepEqual(agents, [])
		assert.equal(await untilComplete(() => client.sock.getChatAssignment(SEEDED_CHAT_JID)), undefined)
		assert.deepEqual(await untilComplete(() => client.sock.getAssignedChats(SEEDED_AGENT_ID)), [])
	})

	test(
		'complete-populated: seeded agent and assignment are readable',
		{ skip: !populatedSeeded && 'Bartender fixture does not seed AgentAction/ChatAssignmentAction yet' },
		async () => {
			const agents = await untilComplete(() => client.sock.getAgents())
			const agent = agents.find(candidate => candidate.id === SEEDED_AGENT_ID)
			assert.ok(agent, `seeded agent ${SEEDED_AGENT_ID} present`)
			assert.equal(agent.deviceId, 0)
			assert.equal((await untilComplete(() => client.sock.getChatAssignment(SEEDED_CHAT_JID)))?.id, SEEDED_AGENT_ID)
			assert.deepEqual(await untilComplete(() => client.sock.getAssignedChats(SEEDED_AGENT_ID)), [SEEDED_CHAT_JID])
		}
	)
})
