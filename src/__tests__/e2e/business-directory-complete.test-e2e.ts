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
 * Seed specification for the mock maintainer (no supported seeding
 * interface exists in the materials this repo can access today: the
 * only mock admin endpoint used here is pairing, and CI config exposes
 * no seed knob). The populated fixture needs, through the mock's own
 * regular-collection snapshot pipeline (its normal snapshot MAC/key-id
 * machinery for the synthetic account, no client-side forgery):
 *   - Mutation 1, operation SET, index ["deviceAgent", "e2e-agent-1"],
 *     value SyncActionValue.agentAction { name: "e2e-agent-1",
 *     deviceId: 0, isDeleted: false }.
 *   - Mutation 2, operation SET, index
 *     ["agentChatAssignment", "15550000001@s.whatsapp.net"], value
 *     SyncActionValue.chatAssignment { deviceAgentId: "e2e-agent-1" }.
 *   - Both inside the regular full-sync snapshot the mock already
 *     serves on connect, with a valid snapshot version/hash header.
 * Acceptance is the env-gated populated test below: gated counters
 * increase on all three reads, the agent resolves with deviceId 0,
 * and the chat assignment round-trips. Activation mechanism (env,
 * config or admin route) is the maintainer's choice; this repo must
 * not invent a WhatsApp call or a new endpoint to request it.
 *
 * A legacy-fallback `[]` must never satisfy this file: the serving
 * client is wrapped with counting observers installed before any
 * directory read, and the tests assert the gated IfComplete reads were
 * actually called on that same client. The negative case deletes the
 * gated methods from the client prototype (simulating an older bridge
 * pin) and proves the same assertion rejects the legacy empty result
 * instead of accepting it. Production fallback behavior itself is
 * unchanged and covered offline in `business-directory.test.ts`.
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

const GATED_METHODS = [
	'getBusinessAgentsIfComplete',
	'getAssignedAgentIfComplete',
	'getAssignedChatsIfComplete',
	'syncChatAssignments'
] as const
const READ_METHODS = GATED_METHODS.slice(0, 3)

type GatedCounts = Record<(typeof GATED_METHODS)[number], number>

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

/**
 * Count gated calls on the serving client by wrapping the client
 * prototype's methods with delegating counters. Prototype, not
 * instance: the socket wraps the client in a memoizing proxy whose
 * first access per method wins, so wrapping must be in place before
 * any directory read (startup never touches the gated methods).
 */
const observeGatedCalls = (rawClient: unknown) => {
	const proto = Object.getPrototypeOf(rawClient) as Record<string, unknown>
	const counts = Object.fromEntries(GATED_METHODS.map(method => [method, 0])) as GatedCounts
	const restoreFns: Array<() => void> = []
	for (const method of GATED_METHODS) {
		const original = proto[method]
		if (typeof original !== 'function') continue
		proto[method] = async function (this: unknown, ...args: unknown[]) {
			counts[method]++
			return (original as (...args: unknown[]) => unknown).apply(this, args)
		}
		restoreFns.push(() => {
			proto[method] = original
		})
	}
	return {
		counts,
		restore: () => {
			for (const restore of restoreFns) restore()
		}
	}
}

const assertGatedReadPath = (counts: GatedCounts): void => {
	for (const method of READ_METHODS) {
		assert.ok(counts[method] > 0, `gated read ${method} was never called on the serving client`)
	}
}

describe('E2E: business directory completeness', { timeout: 120_000 }, () => {
	let client: TestClient
	let gated: ReturnType<typeof observeGatedCalls>

	before(async () => {
		client = await createTestClient({ label: 'directory', folderPrefix: 'baileys-e2e-directory' })
		gated = observeGatedCalls(client.sock.waClient)
	})

	after(async () => {
		gated.restore()
		await destroyTestClient(client)
	})

	test('complete-empty: gated reads resolve against an empty directory', async () => {
		const agents = await untilComplete(() => client.sock.getAgents())
		assert.deepEqual(agents, [])
		assert.equal(await untilComplete(() => client.sock.getChatAssignment(SEEDED_CHAT_JID)), undefined)
		assert.deepEqual(await untilComplete(() => client.sock.getAssignedChats(SEEDED_AGENT_ID)), [])
		assertGatedReadPath(gated.counts)
		console.log('gated calls on serving client:', JSON.stringify(gated.counts))
	})

	test('negative: without gated methods the gated assertion rejects the legacy empty result', async () => {
		const proto = Object.getPrototypeOf(client.sock.waClient) as Record<string, unknown>
		const saved = new Map(GATED_METHODS.map(method => [method, proto[method]]))
		try {
			for (const method of GATED_METHODS) delete proto[method]
			const negative = await createTestClient({ label: 'directory-negative', folderPrefix: 'baileys-e2e-directory' })
			try {
				const observed = observeGatedCalls(negative.sock.waClient)
				const agents = await negative.sock.getAgents()
				assert.deepEqual(agents, [])
				assert.throws(() => assertGatedReadPath(observed.counts), /gated read .* was never called/)
				observed.restore()
			} finally {
				await destroyTestClient(negative)
			}
		} finally {
			for (const [method, original] of saved) proto[method] = original
		}
	})

	test(
		'complete-populated: seeded agent and assignment are readable',
		{ skip: !populatedSeeded && 'Bartender fixture does not seed AgentAction/ChatAssignmentAction yet' },
		async () => {
			const beforeReads = READ_METHODS.map(method => gated.counts[method])
			const agents = await untilComplete(() => client.sock.getAgents())
			const agent = agents.find(candidate => candidate.id === SEEDED_AGENT_ID)
			assert.ok(agent, `seeded agent ${SEEDED_AGENT_ID} present`)
			assert.equal(agent.deviceId, 0)
			assert.equal((await untilComplete(() => client.sock.getChatAssignment(SEEDED_CHAT_JID)))?.id, SEEDED_AGENT_ID)
			assert.deepEqual(await untilComplete(() => client.sock.getAssignedChats(SEEDED_AGENT_ID)), [SEEDED_CHAT_JID])
			READ_METHODS.forEach((method, index) => {
				assert.ok(gated.counts[method] > beforeReads[index]!, `gated read ${method} called for populated case`)
			})
		}
	)
})
