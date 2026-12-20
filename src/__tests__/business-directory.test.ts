/**
 * Business directory reads on the socket. The bridge owns the synced
 * directory, this adapter owns the upstream argument validation and the
 * read-time agent description. No live server is involved.
 */

import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { describe, it } from 'node:test'
import { makeBusinessDirectoryMethods } from '../Socket/business.ts'
import { makeChatActionMethods } from '../Socket/chat-actions.ts'
import type { SocketContext } from '../Socket/types.ts'
import { isBoom } from '../Utils/boom.ts'

const primary = { id: 'agent-primary', name: 'Stored Primary', deviceId: 0, deleted: false, isMe: false }
const desk = { id: 'agent-desk', name: 'Desk', deleted: true, isMe: true }

const setup = (
	client: Record<string, unknown>,
	signalRepository?: { lidMapping: { getLIDForPN(pn: string): Promise<string | null> } }
) => {
	const ev = new EventEmitter()
	const logger = {
		level: 'silent',
		child: () => logger,
		trace: () => undefined,
		debug: () => undefined,
		info: () => undefined,
		warn: () => undefined,
		error: () => undefined
	}
	const ctx = {
		ev: ev as unknown as SocketContext['ev'],
		logger,
		fullConfig: {},
		ws: new EventEmitter(),
		getUser: () => ({ id: '15550000000@s.whatsapp.net' }),
		getMe: () => ({ id: '15550000000:0@s.whatsapp.net', name: 'My Business', verifiedName: 'Verified' }),
		setUser: () => {},
		reportUnexpectedError: () => {},
		withClient: async <T>(operation: (client: unknown) => T | Promise<T>) => operation(client)
	} as unknown as SocketContext
	return { methods: makeBusinessDirectoryMethods(ctx, signalRepository as never), ctx }
}

describe('business directory reads', () => {
	it('lists agents with the upstream read-time description', async () => {
		const { methods } = setup({
			getBusinessAgents: async () => [primary, desk],
			getAssignedAgent: async () => primary,
			getAssignedChats: async () => ['15550000001@s.whatsapp.net']
		})

		const agents = await methods.getAgents()
		assert.deepEqual(agents, [
			{ id: 'agent-primary', name: 'My Business', deviceId: 0, deleted: false, isMe: true },
			{ id: 'agent-desk', name: 'Desk', deviceId: -1, deleted: true, isMe: false }
		])

		const assigned = await methods.getChatAssignment('15550000001@s.whatsapp.net')
		assert.equal(assigned?.id, 'agent-primary')
		assert.equal(assigned?.isMe, true)

		assert.deepEqual(await methods.getAssignedChats('agent-primary'), ['15550000001@s.whatsapp.net'])
		assert.deepEqual(await methods.getAssignedChats(agents[0]!), ['15550000001@s.whatsapp.net'])
	})

	it('returns undefined for an unassigned chat', async () => {
		const { methods } = setup({
			getBusinessAgents: async () => [],
			getAssignedAgent: async () => undefined,
			getAssignedChats: async () => []
		})
		assert.equal(await methods.getChatAssignment('15550000001@s.whatsapp.net'), undefined)
		assert.deepEqual(await methods.getAssignedChats('agent-unknown'), [])
	})

	it('validates arguments before any bridge read', async () => {
		let reads = 0
		const counting = async () => {
			reads++
			return []
		}
		const { methods } = setup({
			getBusinessAgents: counting,
			getAssignedAgent: counting,
			getAssignedChats: counting
		})

		await assert.rejects(methods.getChatAssignment('not-a-jid'), error => {
			assert.ok(isBoom(error))
			assert.equal(error.output.statusCode, 400)
			assert.match(error.message, /Invalid chat JID/)
			return true
		})
		await assert.rejects(methods.getAssignedChats('  '), error => {
			assert.ok(isBoom(error))
			assert.equal(error.output.statusCode, 400)
			assert.match(error.message, /Missing business agent ID/)
			return true
		})
		assert.equal(reads, 0)
	})

	it('assigns through the canonical LID and validates the agent first', async () => {
		const calls: Array<{ method: string; args: unknown[] }> = []
		const { methods } = setup(
			{
				assignChat: async (...args: unknown[]) => {
					calls.push({ method: 'assignChat', args })
				},
				unassignChat: async (...args: unknown[]) => {
					calls.push({ method: 'unassignChat', args })
				}
			},
			{
				lidMapping: {
					getLIDForPN: async pn => (pn === '15550000001@s.whatsapp.net' ? '15550000099@lid' : null)
				}
			}
		)

		await methods.assignChat('15550000001@s.whatsapp.net', { id: 'agent-1' } as never)
		assert.deepEqual(calls, [{ method: 'assignChat', args: ['15550000099@lid', 'agent-1'] }])

		await methods.unassignChat('15550000001@s.whatsapp.net')
		assert.deepEqual(calls[1], { method: 'unassignChat', args: ['15550000099@lid'] })

		// The agent check runs before the chat check, as upstream does.
		await assert.rejects(methods.assignChat('not-a-jid', '  '), error => {
			assert.ok(isBoom(error))
			assert.match(error.message, /Missing business agent ID/)
			return true
		})
		assert.equal(calls.length, 2)
	})

	it('chatModify assignment passes the chat through without conversion', async () => {
		const calls: Array<{ method: string; args: unknown[] }> = []
		const { ctx } = setup({
			assignChat: async (...args: unknown[]) => {
				calls.push({ method: 'assignChat', args })
			},
			unassignChat: async (...args: unknown[]) => {
				calls.push({ method: 'unassignChat', args })
			}
		})
		const actions = makeChatActionMethods(ctx)

		await actions.chatModify({ chatAssignment: { agentId: 'agent-9' } }, '15550000001@s.whatsapp.net')
		assert.deepEqual(calls, [{ method: 'assignChat', args: ['15550000001@s.whatsapp.net', 'agent-9'] }])

		await actions.chatModify({ chatAssignment: { agentId: '' } }, '15550000001@s.whatsapp.net')
		assert.deepEqual(calls[1], { method: 'unassignChat', args: ['15550000001@s.whatsapp.net'] })
	})

	it('writes refuse with a 501 on a reads-only bridge while reads still work', async () => {
		const { methods } = setup({
			getBusinessAgents: async () => [],
			getAssignedAgent: async () => undefined,
			getAssignedChats: async () => []
		})
		assert.deepEqual(await methods.getAgents(), [])
		await assert.rejects(methods.assignChat('15550000001@s.whatsapp.net', 'agent-1'), error => {
			assert.ok(isBoom(error))
			assert.equal(error.output.statusCode, 501)
			return true
		})
	})

	it('serves a complete empty directory without syncing', async () => {
		let syncs = 0
		const { methods } = setup({
			getBusinessAgentsIfComplete: async () => ({ state: 'complete', agents: [] }),
			getAssignedAgentIfComplete: async () => ({ state: 'complete', agent: undefined }),
			getAssignedChatsIfComplete: async () => ({ state: 'complete', chats: [] }),
			syncChatAssignments: async () => {
				syncs++
			}
		})
		assert.deepEqual(await methods.getAgents(), [])
		assert.equal(await methods.getChatAssignment('15550000001@s.whatsapp.net'), undefined)
		assert.deepEqual(await methods.getAssignedChats('agent-1'), [])
		assert.equal(syncs, 0)
	})

	it('syncs on demand once when the gated directory is incomplete', async () => {
		let complete = false
		let syncs = 0
		const { methods } = setup({
			getBusinessAgentsIfComplete: async () => ({
				state: complete ? 'complete' : 'incomplete',
				agents: complete ? [primary] : []
			}),
			getAssignedAgentIfComplete: async () => ({
				state: complete ? 'complete' : 'incomplete',
				agent: complete ? primary : undefined
			}),
			getAssignedChatsIfComplete: async () => ({ state: complete ? 'complete' : 'incomplete', chats: [] }),
			syncChatAssignments: async () => {
				syncs++
				complete = true
			}
		})
		assert.equal((await methods.getAgents())[0]?.id, 'agent-primary')
		assert.equal(syncs, 1)
	})

	it('refuses with 409 when the directory stays incomplete after sync', async () => {
		let legacyReads = 0
		const { methods } = setup({
			getBusinessAgents: async () => {
				legacyReads++
				return [primary]
			},
			getBusinessAgentsIfComplete: async () => ({ state: 'incomplete' }),
			getAssignedAgentIfComplete: async () => ({ state: 'incomplete' }),
			getAssignedChatsIfComplete: async () => ({ state: 'incomplete' }),
			syncChatAssignments: async () => {
				throw new Error('sync unavailable')
			}
		})
		await assert.rejects(methods.getAgents(), error => {
			assert.ok(isBoom(error))
			assert.equal(error.output.statusCode, 409)
			assert.equal((error as { cause?: Error }).cause?.message, 'sync unavailable')
			return true
		})
		assert.equal(legacyReads, 0)
	})

	it('bounds a hanging sync by the query timeout and then refuses with 409', async () => {
		let reads = 0
		const { methods, ctx } = setup({
			getBusinessAgentsIfComplete: async () => {
				reads++
				return { state: 'incomplete' }
			},
			getAssignedAgentIfComplete: async () => ({ state: 'incomplete' }),
			getAssignedChatsIfComplete: async () => ({ state: 'incomplete' }),
			syncChatAssignments: () => new Promise<void>(() => {})
		})
		;(ctx as unknown as { fullConfig: { defaultQueryTimeoutMs: number } }).fullConfig = { defaultQueryTimeoutMs: 20 }

		const startedAt = Date.now()
		// The adapter timer is unref'd, as in production where the live
		// socket keeps the loop busy. Keep a ref'd handle here so the
		// fake's hanging sync cannot drain the loop first.
		const keepAlive = setInterval(() => {}, 1000)
		try {
			await assert.rejects(methods.getAgents(), error => {
				assert.ok(isBoom(error))
				assert.equal(error.output.statusCode, 409)
				const cause = (error as { cause?: { output?: { statusCode?: number } } }).cause
				assert.equal(cause?.output?.statusCode, 408)
				return true
			})
		} finally {
			clearInterval(keepAlive)
		}
		assert.ok(Date.now() - startedAt < 5000, 'the read must not wait on a dead gateway sync')
		// The deadline foreclosed the sync, so no recheck read is awaited.
		assert.equal(reads, 1)
	})

	it('refuses with a 501 when the gated surface lacks the sync operation', async () => {
		const { methods } = setup({
			getBusinessAgentsIfComplete: async () => ({ state: 'incomplete' }),
			getAssignedAgentIfComplete: async () => ({ state: 'incomplete' }),
			getAssignedChatsIfComplete: async () => ({ state: 'incomplete' })
		})
		await assert.rejects(methods.getAgents(), error => {
			assert.ok(isBoom(error))
			assert.equal(error.output.statusCode, 501)
			return true
		})
	})

	it('refuses writes on a reads-only bridge before any LID lookup', async () => {
		let lookups = 0
		const { methods } = setup(
			{},
			{
				lidMapping: {
					getLIDForPN: async () => {
						lookups += 1
						throw new Error('lookup exploded')
					}
				}
			}
		)
		await assert.rejects(methods.assignChat('15550000001@s.whatsapp.net', 'agent-1'), error => {
			assert.ok(isBoom(error))
			assert.equal(error.output.statusCode, 501)
			return true
		})
		assert.equal(lookups, 0)
	})

	it('propagates a LID lookup failure without writing when the bridge can write', async () => {
		const calls: Array<{ method: string; args: unknown[] }> = []
		const failure = new Error('lookup exploded')
		const { methods } = setup(
			{
				assignChat: async (...args: unknown[]) => {
					calls.push({ method: 'assignChat', args })
				},
				unassignChat: async (...args: unknown[]) => {
					calls.push({ method: 'unassignChat', args })
				}
			},
			{
				lidMapping: {
					getLIDForPN: async () => {
						throw failure
					}
				}
			}
		)
		await assert.rejects(methods.assignChat('15550000001@s.whatsapp.net', 'agent-1'), error => {
			assert.equal(error, failure)
			return true
		})
		assert.deepEqual(calls, [])
	})

	it('writes against the normalized chat when the mapping store knows no LID', async () => {
		const calls: Array<{ method: string; args: unknown[] }> = []
		const { methods } = setup(
			{
				assignChat: async (...args: unknown[]) => {
					calls.push({ method: 'assignChat', args })
				},
				unassignChat: async (...args: unknown[]) => {
					calls.push({ method: 'unassignChat', args })
				}
			},
			{
				lidMapping: {
					getLIDForPN: async () => null
				}
			}
		)
		await methods.assignChat('15550000001@s.whatsapp.net', 'agent-1')
		assert.deepEqual(calls, [{ method: 'assignChat', args: ['15550000001@s.whatsapp.net', 'agent-1'] }])
	})

	it('refuses with a 501 when the installed bridge has no directory reads', async () => {
		const { methods } = setup({})
		await assert.rejects(methods.getAgents(), error => {
			assert.ok(isBoom(error))
			assert.equal(error.output.statusCode, 501)
			return true
		})
	})

	it('refuses with 408 when client acquisition outlives the deadline and never syncs late', async () => {
		let reads = 0
		let syncs = 0
		const client = {
			getBusinessAgentsIfComplete: async () => {
				reads++
				return { state: 'incomplete' as const }
			},
			syncChatAssignments: async () => {
				syncs++
			}
		}
		const { methods, ctx } = setup(client)
		;(ctx as unknown as { fullConfig: { defaultQueryTimeoutMs: number } }).fullConfig = { defaultQueryTimeoutMs: 20 }
		let release: () => void = () => {}
		const gate = new Promise<void>(resolve => {
			release = resolve
		})
		;(ctx as unknown as { withClient: unknown }).withClient = async (operation: (client: unknown) => unknown) => {
			await gate
			return operation(client)
		}
		// The deadline timer is unref'd, as in production where the live socket
		// keeps the loop busy. Keep a ref'd handle so the test loop stays alive.
		const keepAlive = setInterval(() => {}, 1000)
		try {
			await assert.rejects(methods.getAgents(), error => {
				assert.ok(isBoom(error))
				assert.equal(error.output.statusCode, 408)
				assert.match(error.message, /initialize/)
				return true
			})
			// The shared client finishes initializing after the caller was
			// refused: no delayed read or sync may fire for the dead call.
			release()
			await new Promise(resolve => setTimeout(resolve, 50))
			assert.equal(reads, 0)
			assert.equal(syncs, 0)
		} finally {
			clearInterval(keepAlive)
			release()
		}
	})

	it('preserves a real client initialization failure instead of masking it', async () => {
		const { methods, ctx } = setup({
			getBusinessAgentsIfComplete: async () => ({ state: 'incomplete' as const })
		})
		const initError = new Error('initialization exploded')
		;(ctx as unknown as { fullConfig: { defaultQueryTimeoutMs: number } }).fullConfig = { defaultQueryTimeoutMs: 20 }
		;(ctx as unknown as { withClient: unknown }).withClient = async () => {
			throw initError
		}
		await assert.rejects(methods.getAgents(), error => {
			assert.equal(error, initError)
			return true
		})
	})

	it('refuses with 408 when the first gated read does not conclude', async () => {
		let syncs = 0
		const { methods, ctx } = setup({
			getBusinessAgentsIfComplete: () => new Promise<never>(() => {}),
			getAssignedAgentIfComplete: async () => ({ state: 'incomplete' as const }),
			getAssignedChatsIfComplete: async () => ({ state: 'incomplete' as const }),
			syncChatAssignments: async () => {
				syncs++
			}
		})
		;(ctx as unknown as { fullConfig: { defaultQueryTimeoutMs: number } }).fullConfig = { defaultQueryTimeoutMs: 20 }
		const keepAlive = setInterval(() => {}, 1000)
		try {
			const startedAt = Date.now()
			await assert.rejects(methods.getAgents(), error => {
				assert.ok(isBoom(error))
				assert.equal(error.output.statusCode, 408)
				assert.match(error.message, /business directory read/)
				return true
			})
			assert.ok(Date.now() - startedAt < 5000)
			assert.equal(syncs, 0)
		} finally {
			clearInterval(keepAlive)
		}
	})

	it('refuses with 408 when the recheck read does not conclude', async () => {
		let reads = 0
		let syncs = 0
		// The first evaluation completes incomplete and the sync succeeds;
		// only the recheck hangs.
		const { methods, ctx } = setup({
			getBusinessAgentsIfComplete: () => {
				reads++
				return reads === 1 ? Promise.resolve({ state: 'incomplete' as const }) : new Promise<never>(() => {})
			},
			getAssignedAgentIfComplete: async () => ({ state: 'incomplete' as const }),
			getAssignedChatsIfComplete: async () => ({ state: 'incomplete' as const }),
			syncChatAssignments: async () => {
				syncs++
			}
		})
		;(ctx as unknown as { fullConfig: { defaultQueryTimeoutMs: number } }).fullConfig = { defaultQueryTimeoutMs: 20 }
		const keepAlive = setInterval(() => {}, 1000)
		try {
			await assert.rejects(methods.getAgents(), error => {
				assert.ok(isBoom(error))
				assert.equal(error.output.statusCode, 408)
				assert.match(error.message, /business directory read/)
				return true
			})
			assert.equal(syncs, 1)
			assert.equal(reads, 2)
		} finally {
			clearInterval(keepAlive)
		}
	})

	it('preserves a bridge read rejection that arrives before the deadline', async () => {
		const readError = new Error('bridge read exploded')
		const { methods, ctx } = setup({
			getBusinessAgentsIfComplete: async () => {
				throw readError
			},
			getAssignedAgentIfComplete: async () => ({ state: 'incomplete' as const }),
			getAssignedChatsIfComplete: async () => ({ state: 'incomplete' as const }),
			syncChatAssignments: async () => {}
		})
		;(ctx as unknown as { fullConfig: { defaultQueryTimeoutMs: number } }).fullConfig = { defaultQueryTimeoutMs: 20 }
		await assert.rejects(methods.getAgents(), error => {
			assert.equal(error, readError)
			return true
		})
	})

	it('refuses with 408 when the legacy fallback read does not conclude', async () => {
		const { methods, ctx } = setup({
			getBusinessAgents: () => new Promise<never>(() => {}),
			getAssignedAgent: async () => undefined,
			getAssignedChats: async () => []
		})
		;(ctx as unknown as { fullConfig: { defaultQueryTimeoutMs: number } }).fullConfig = { defaultQueryTimeoutMs: 20 }
		const keepAlive = setInterval(() => {}, 1000)
		try {
			await assert.rejects(methods.getAgents(), error => {
				assert.ok(isBoom(error))
				assert.equal(error.output.statusCode, 408)
				assert.match(error.message, /business directory read/)
				return true
			})
		} finally {
			clearInterval(keepAlive)
		}
	})
})
