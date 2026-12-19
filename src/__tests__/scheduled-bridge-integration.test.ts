/**
 * Adapter wiring for bridge scheduled sends. The bridge owns sealing and
 * publication. This suite proves the adapter translates the public option
 * into that operation, returns the reserved id and sealed envelope, retains
 * the reveal data, and cancels through the bridge operation. No live server
 * is involved. The fake client stands in for the preview bridge methods.
 */

import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { describe, it } from 'node:test'
import { makeMessageMethods } from '../Socket/messages.ts'
import type { SocketContext } from '../Socket/types.ts'
import { WAProto } from '../Types/index.ts'

const DM = '15550000001@s.whatsapp.net'
const SCHEDULED_ID = '3EB0SCHEDULEDID00001'

const envelope = WAProto.Message.encode({
	conditionalRevealMessage: {
		conditionalRevealMessageType:
			WAProto.Message.ConditionalRevealMessage.ConditionalRevealMessageType.SCHEDULED_MESSAGE,
		encIv: new Uint8Array(12),
		encPayload: new Uint8Array([1, 2, 3]),
		revealKeyId: 'reveal-1'
	}
}).finish()

const makeDurableCache = () => {
	const store = new Map<string, unknown>()
	return {
		get: <T>(key: string) => store.get(key) as T | undefined,
		set: (key: string, value: unknown) => {
			store.set(key, value)
		},
		del: (key: string) => {
			store.delete(key)
		},
		flushAll: () => store.clear()
	}
}

const setup = (publishAcknowledgement = 'accepted', scheduledMessageCache?: ReturnType<typeof makeDurableCache>) => {
	const calls: Array<{ method: string; args: unknown[] }> = []
	const logger = {
		level: 'silent',
		child: () => logger,
		trace: () => undefined,
		debug: () => undefined,
		info: () => undefined,
		warn: () => undefined,
		error: () => undefined
	}
	const client = {
		prepareScheduledMessage: async (jid: string, bytes: Uint8Array, sendAt: number) => {
			calls.push({ method: 'prepareScheduledMessage', args: [jid, bytes, sendAt] })
			return {
				messageId: SCHEDULED_ID,
				revealKeyId: 'reveal-1',
				revealKey: new Uint8Array(32).fill(7),
				scheduledAt: sendAt,
				envelope
			}
		},
		publishScheduledMessage: async (revealKeyId: string) => {
			calls.push({ method: 'publishScheduledMessage', args: [revealKeyId] })
			return { messageId: SCHEDULED_ID, acknowledgement: publishAcknowledgement }
		},
		discardPreparedScheduledMessage: async (revealKeyId: string) => {
			calls.push({ method: 'discardPreparedScheduledMessage', args: [revealKeyId] })
			return true
		},
		unscheduleMessage: async (...args: unknown[]) => {
			calls.push({ method: 'unscheduleMessage', args })
			return { messageId: SCHEDULED_ID, acknowledgement: 'accepted' }
		},
		relayMessageBytesWithOptions: async () => {
			throw new Error('scheduled sends must not relay')
		}
	}
	const ev = Object.assign(new EventEmitter(), {
		createBufferedFunction: <A extends unknown[], R>(work: (...a: A) => Promise<R>) => work
	})
	const ctx = {
		ev,
		logger,
		fullConfig: { options: {}, emitOwnEvents: false, ...(scheduledMessageCache ? { scheduledMessageCache } : {}) },
		getUser: () => ({ id: '15550000000@s.whatsapp.net' }),
		getMe: () => ({ id: '15550000000@s.whatsapp.net' }),
		withClient: async <T>(operation: (client: unknown) => T | Promise<T>) => operation(client)
	} as unknown as SocketContext
	const methods = makeMessageMethods(ctx)
	return { calls, ev, methods }
}

describe('scheduled sends through the bridge operation', () => {
	it('schedules through the bridge, returns the reserved id and sealed envelope, and cancels by reveal id', async () => {
		const { calls, ev, methods } = setup()
		const sendAt = Math.floor(Date.now() / 1000) + 3600
		const revoked: unknown[] = []
		ev.on('messages.update', (payload: unknown) => revoked.push(payload))

		const sent = await methods.sendMessage(DM, { text: 'later' }, { scheduledTimestamp: sendAt })

		assert.equal(calls.length, 2)
		assert.equal(calls[0]?.method, 'prepareScheduledMessage')
		assert.equal(calls[0]?.args[0], DM)
		assert.ok(calls[0]?.args[1] instanceof Uint8Array)
		assert.equal(calls[0]?.args[2], sendAt)
		assert.equal(calls[1]?.method, 'publishScheduledMessage')
		assert.deepEqual(calls[1]?.args, ['reveal-1'])
		assert.equal(sent.key.id, SCHEDULED_ID)
		assert.ok(sent.message?.conditionalRevealMessage, 'returned message carries the sealed envelope')

		await methods.unscheduleMessage(DM, sent.key)

		assert.equal(calls.length, 3)
		assert.equal(calls[2]?.method, 'unscheduleMessage')
		assert.deepEqual(calls[2]?.args.slice(0, 3), [DM, SCHEDULED_ID, 'reveal-1'])
		assert.equal(revoked.length, 1)
	})

	it('a restarted socket can still cancel through the shared durable cache', async () => {
		const cache = makeDurableCache()
		const sendAt = Math.floor(Date.now() / 1000) + 3600

		const before = setup('accepted', cache)
		const sent = await before.methods.sendMessage(DM, { text: 'later' }, { scheduledTimestamp: sendAt })
		assert.equal(sent.key.id, SCHEDULED_ID)

		// Restart: fresh socket and bridge client, same caller-owned cache.
		const after = setup('accepted', cache)
		await after.methods.unscheduleMessage(DM, sent.key)
		assert.deepEqual(
			after.calls.filter(call => call.method === 'unscheduleMessage').map(call => call.args.slice(0, 3)),
			[[DM, SCHEDULED_ID, 'reveal-1']]
		)
	})

	it('an indeterminate acknowledgement publishes once and stays cancellable', async () => {
		const { calls, methods } = setup('indeterminate')
		const sendAt = Math.floor(Date.now() / 1000) + 3600

		const sent = await methods.sendMessage(DM, { text: 'later' }, { scheduledTimestamp: sendAt })
		assert.equal(sent.key.id, SCHEDULED_ID)
		assert.equal(calls.filter(call => call.method === 'publishScheduledMessage').length, 1)

		await methods.unscheduleMessage(DM, sent.key)
		assert.equal(calls.filter(call => call.method === 'unscheduleMessage').length, 1)
	})

	it('forgets the reveal record when the server rejects the publication', async () => {
		const { calls, methods } = setup('rejected')
		const sendAt = Math.floor(Date.now() / 1000) + 3600

		await assert.rejects(
			methods.sendMessage(DM, { text: 'later' }, { scheduledTimestamp: sendAt }),
			(error: unknown) => {
				assert.equal((error as { output?: { statusCode?: number } }).output?.statusCode, 502)
				return true
			}
		)

		// The rejected send retained nothing, so its key cannot be cancelled.
		await assert.rejects(
			methods.unscheduleMessage(DM, { remoteJid: DM, id: SCHEDULED_ID, fromMe: true }),
			(error: unknown) => {
				assert.equal((error as { output?: { statusCode?: number } }).output?.statusCode, 404)
				return true
			}
		)
		assert.equal(calls.filter(call => call.method === 'unscheduleMessage').length, 0)
		assert.deepEqual(
			calls.filter(call => call.method === 'discardPreparedScheduledMessage').map(call => call.args),
			[['reveal-1']]
		)
	})
})
