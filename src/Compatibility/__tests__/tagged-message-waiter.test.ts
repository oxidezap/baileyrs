import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { describe, it } from 'node:test'
import { DisconnectReason } from '../../Types/index.ts'
import { isBoom } from '../../Utils/boom.ts'
import type { ILogger } from '../../Utils/logger.ts'
import { makeQueryFunction, makeTaggedMessageWaiter } from '../tagged-message-waiter.ts'

const makeLogger = () => {
	const warnings: unknown[][] = []
	const logger = {
		level: 'silent',
		child: () => logger,
		trace: () => undefined,
		debug: () => undefined,
		info: () => undefined,
		warn: (...args: unknown[]) => warnings.push(args),
		error: () => undefined
	} as ILogger
	return { logger, warnings }
}

const nodeTimers = {
	setTimeout: (callback: () => void, ms: number) => setTimeout(callback, ms),
	clearTimeout: (handle: unknown) => clearTimeout(handle as ReturnType<typeof setTimeout>)
}

describe('tagged message waiter', () => {
	it('resolves the matching tag and removes every listener', async () => {
		const ws = new EventEmitter()
		const { logger } = makeLogger()
		const waitForMessage = makeTaggedMessageWaiter(ws, logger, 100, nodeTimers)
		const pending = waitForMessage<{ ok: boolean }>('message-id')

		assert.equal(ws.listenerCount('TAG:message-id'), 1)
		assert.equal(ws.listenerCount('close'), 1)
		assert.equal(ws.listenerCount('error'), 1)
		ws.emit('TAG:message-id', { ok: true })

		assert.deepEqual(await pending, { ok: true })
		assert.equal(ws.listenerCount('TAG:message-id'), 0)
		assert.equal(ws.listenerCount('close'), 0)
		assert.equal(ws.listenerCount('error'), 0)
	})

	it('rejects with a 408 Boom and warns on timeout, then frees the tag', async () => {
		const ws = new EventEmitter()
		const { logger, warnings } = makeLogger()
		const waitForMessage = makeTaggedMessageWaiter(ws, logger, undefined, nodeTimers)
		const keepAlive = setTimeout(() => undefined, 100)
		try {
			await assert.rejects(waitForMessage('timeout-id', 5), error => {
				assert.ok(isBoom(error))
				assert.equal(error.output.statusCode, DisconnectReason.timedOut)
				assert.deepEqual(error.data, { msgId: 'timeout-id', timeoutMs: 5 })
				return true
			})
		} finally {
			clearTimeout(keepAlive)
		}
		assert.equal(warnings.length, 1)
		assert.deepEqual(warnings[0]?.[0], { msgId: 'timeout-id' })

		const retry = waitForMessage<{ ok: boolean }>('timeout-id', 100)
		ws.emit('TAG:timeout-id', { ok: true })
		assert.deepEqual(await retry, { ok: true })
	})

	it('rejects a second wait for an in-flight tag with 409', async () => {
		const ws = new EventEmitter()
		const { logger } = makeLogger()
		const waitForMessage = makeTaggedMessageWaiter(ws, logger, 100, nodeTimers)
		const first = waitForMessage<{ ok: boolean }>('dup-id')

		await assert.rejects(waitForMessage('dup-id'), error => {
			assert.ok(isBoom(error))
			assert.equal(error.output.statusCode, 409)
			assert.deepEqual(error.data, { msgId: 'dup-id' })
			return true
		})
		assert.equal(ws.listenerCount('TAG:dup-id'), 1)

		ws.emit('TAG:dup-id', { ok: true })
		assert.deepEqual(await first, { ok: true })
	})

	it('schedules and clears timeouts through the injected runtime', async () => {
		const ws = new EventEmitter()
		const { logger, warnings } = makeLogger()
		const handle = { scheduler: 'host' }
		let timeout: (() => void) | undefined
		let cleared: unknown
		const waitForMessage = makeTaggedMessageWaiter(ws, logger, 100, {
			setTimeout: callback => {
				timeout = callback
				return handle
			},
			clearTimeout: value => {
				cleared = value
			}
		})
		const pending = waitForMessage('runtime-timeout')

		assert.ok(timeout)
		timeout()
		await assert.rejects(pending, error => {
			assert.ok(isBoom(error))
			assert.equal(error.output.statusCode, DisconnectReason.timedOut)
			return true
		})
		assert.equal(cleared, handle)
		assert.equal(warnings.length, 1)
	})

	it('query rejects a duplicate in-flight tag with 409 before sending again', async () => {
		let release: ((node: { tag: string; attrs: Record<string, string> }) => void) | undefined
		let calls = 0
		const query = makeQueryFunction(
			node => {
				calls++
				return new Promise(resolve => {
					release = resolve
				}).then(() => node)
			},
			() => 'generated'
		)
		const node = { tag: 'iq', attrs: { id: 'same-tag' } }
		const first = query(node)

		await assert.rejects(query({ tag: 'iq', attrs: { id: 'same-tag' } }), error => {
			assert.ok(isBoom(error))
			assert.equal(error.output.statusCode, 409)
			assert.deepEqual(error.data, { msgId: 'same-tag' })
			return true
		})
		assert.equal(calls, 1)

		release!(node)
		assert.deepEqual(await first, node)
	})

	it('query turns a bridge timeout into a 408 Boom and passes other errors through', async () => {
		const timeoutError = Object.assign(new Error('timed out'), { kind: 'timeout' })
		const timingOut = makeQueryFunction(
			async () => {
				throw timeoutError
			},
			() => 'generated'
		)
		await assert.rejects(timingOut({ tag: 'iq', attrs: { id: 'q1' } }, 250), error => {
			assert.ok(isBoom(error))
			assert.equal(error.output.statusCode, DisconnectReason.timedOut)
			assert.deepEqual(error.data, { msgId: 'q1', timeoutMs: 250 })
			return true
		})

		const plainTimeout = makeQueryFunction(
			async () => {
				throw { kind: 'timeout' }
			},
			() => 'generated'
		)
		await assert.rejects(plainTimeout({ tag: 'iq', attrs: { id: 'q2' } }, 250), error => {
			assert.ok(isBoom(error))
			assert.equal(error.output.statusCode, DisconnectReason.timedOut)
			assert.deepEqual(error.data, { msgId: 'q2', timeoutMs: 250 })
			return true
		})

		const other = new Error('server exploded')
		const failing = makeQueryFunction(
			async () => {
				throw other
			},
			() => 'generated'
		)
		await assert.rejects(failing({ tag: 'iq', attrs: {} }), error => error === other)
	})

	it('rejects with the connection-closed reason when the socket closes', async () => {
		const ws = new EventEmitter()
		const { logger } = makeLogger()
		const waitForMessage = makeTaggedMessageWaiter(ws, logger, 100, nodeTimers)
		const pending = waitForMessage('closed-id')
		ws.emit('close')

		await assert.rejects(pending, error => {
			assert.ok(isBoom(error))
			assert.equal(error.output.statusCode, DisconnectReason.connectionClosed)
			return true
		})
	})
})
