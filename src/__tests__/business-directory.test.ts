/**
 * Business directory reads on the socket. The bridge owns the synced
 * directory, this adapter owns the upstream argument validation and the
 * read-time agent description. No live server is involved.
 */

import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { describe, it } from 'node:test'
import { makeBusinessDirectoryMethods } from '../Socket/business.ts'
import type { SocketContext } from '../Socket/types.ts'
import { isBoom } from '../Utils/boom.ts'

const primary = { id: 'agent-primary', name: 'Stored Primary', deviceId: 0, deleted: false, isMe: false }
const desk = { id: 'agent-desk', name: 'Desk', deleted: true, isMe: true }

const setup = (client: Record<string, unknown>) => {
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
	return makeBusinessDirectoryMethods(ctx)
}

describe('business directory reads', () => {
	it('lists agents with the upstream read-time description', async () => {
		const methods = setup({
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
		const methods = setup({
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
		const methods = setup({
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

	it('refuses with a 501 when the installed bridge has no directory reads', async () => {
		const methods = setup({})
		await assert.rejects(methods.getAgents(), error => {
			assert.ok(isBoom(error))
			assert.equal(error.output.statusCode, 501)
			return true
		})
	})
})
