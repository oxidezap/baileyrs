import type { EventEmitter } from 'events'
import { unrefTimer } from '../Runtime/bytes.ts'
import type { BinaryNode } from '../Types/BinaryNode.ts'
import { DisconnectReason } from '../Types/index.ts'
import { Boom } from '../Utils/boom.ts'
import type { ILogger } from '../Utils/logger.ts'

/**
 * Wrap a node query with the upstream 7.1 error contract.
 *
 * A second query reusing an in-flight tag rejects with a 409 Boom before
 * anything is sent. A bridge timeout rejection (`kind: 'timeout'`)
 * becomes a 408 Boom carrying the tag and timeout, so consumers branch on
 * one error type. Every other rejection passes through untouched.
 */
export const makeQueryFunction = (
	queryNode: (node: BinaryNode, timeoutMs?: number) => Promise<BinaryNode>,
	generateTag: () => string
) => {
	const inFlight = new Set<string>()
	return async (node: BinaryNode, timeoutMs?: number): Promise<BinaryNode> => {
		if (!node.attrs.id) node.attrs.id = generateTag()
		const msgId = node.attrs.id
		if (inFlight.has(msgId)) {
			throw new Boom('duplicate in-flight query tag', { statusCode: 409, data: { msgId } })
		}
		inFlight.add(msgId)
		try {
			return await queryNode(node, timeoutMs)
		} catch (error) {
			if (typeof error === 'object' && error !== null && (error as { kind?: unknown }).kind === 'timeout') {
				throw new Boom(`Timed out waiting for response to query ${msgId}`, {
					statusCode: DisconnectReason.timedOut,
					data: { msgId, timeoutMs }
				})
			}
			throw error
		} finally {
			inFlight.delete(msgId)
		}
	}
}

/**
 * Build the low-level tagged-response waiter with upstream timeout semantics.
 *
 * A timeout rejects with a 408 Boom carrying the tag and timeout, and a
 * second wait for a tag that is already in flight rejects with a 409 Boom,
 * matching upstream `waitForMessage` since 7.1. The previous waiter
 * resolved `undefined` on timeout, which let callers mistake a timeout for
 * an empty response.
 */
export const makeTaggedMessageWaiter = (
	ws: EventEmitter,
	logger: ILogger,
	defaultTimeoutMs: number | undefined,
	timers: {
		setTimeout: (callback: () => void, ms: number) => unknown
		clearTimeout: (handle: unknown) => void
	}
) => {
	const inFlightTags = new Set<string>()
	return async function waitForMessage<T>(msgId: string, timeoutMs = defaultTimeoutMs): Promise<T> {
		if (inFlightTags.has(msgId)) {
			throw new Boom('duplicate in-flight query tag', { statusCode: 409, data: { msgId } })
		}
		inFlightTags.add(msgId)
		const tag = `TAG:${msgId}`
		let timer: unknown
		let onRecv: ((data: T) => void) | undefined
		let onError: ((error?: unknown) => void) | undefined

		try {
			return await new Promise<T>((resolve, reject) => {
				onRecv = resolve
				onError = error =>
					reject(
						error instanceof Error
							? error
							: new Boom('Connection Closed', { statusCode: DisconnectReason.connectionClosed })
					)
				ws.on(tag, onRecv as (...args: unknown[]) => void)
				ws.on('close', onError)
				ws.on('error', onError)

				if (timeoutMs) {
					timer = unrefTimer(
						timers.setTimeout(
							() =>
								reject(
									new Boom(`Timed out waiting for response to query ${msgId}`, {
										statusCode: DisconnectReason.timedOut,
										data: { msgId, timeoutMs }
									})
								),
							timeoutMs
						)
					)
				}
			})
		} catch (error) {
			if (error instanceof Boom && error.output.statusCode === DisconnectReason.timedOut) {
				logger.warn({ msgId }, 'timed out waiting for message')
			}
			throw error
		} finally {
			inFlightTags.delete(msgId)
			if (timer !== undefined) timers.clearTimeout(timer)
			if (onRecv) ws.off(tag, onRecv as (...args: unknown[]) => void)
			if (onError) {
				ws.off('close', onError)
				ws.off('error', onError)
			}
		}
	}
}
