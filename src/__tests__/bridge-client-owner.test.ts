/**
 * The bridge client's lifetime, tested without a bridge.
 *
 * These races used to need a real wasm client to reach, which meant child
 * processes, loopback listeners and a cuttable TCP proxy — and even then some
 * of them could not be forced deterministically. Owning the lifetime behind a
 * small interface makes the same cases plain unit tests: a fake "client" is
 * only ever adopted, disconnected and freed.
 */

import { describe, it } from 'node:test'

import type { WasmWhatsAppClient } from '@oxidezap/whatsapp-rust-bridge'
import { type BridgeClientOwner, makeBridgeClientOwner } from '../Socket/bridge-client-owner.ts'
import { expect } from './expect.ts'

const noopLogger = {
	trace() {},
	debug() {},
	info() {},
	warn() {},
	error() {},
	child() {
		return noopLogger
	}
}

const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

interface Harness {
	owner: BridgeClientOwner
	/** Ordered log of every lifecycle effect, for asserting sequence not just occurrence. */
	trace: string[]
	client: (name?: string) => WasmWhatsAppClient
	teardownCalls: Array<{ client: WasmWhatsAppClient | undefined; error: Error | undefined; terminal: boolean }>
}

const makeHarness = (
	overrides: {
		teardown?: (client: WasmWhatsAppClient | undefined, error: Error | undefined, terminal: boolean) => Promise<void>
		release?: (client: WasmWhatsAppClient) => Promise<void>
	} = {}
): Harness => {
	const trace: string[] = []
	const teardownCalls: Array<{ client: WasmWhatsAppClient | undefined; error: Error | undefined; terminal: boolean }> =
		[]

	const client = (name = 'client') => ({ name }) as unknown as WasmWhatsAppClient

	const owner = makeBridgeClientOwner({
		logger: noopLogger as never,
		teardown: async (adopted, error, terminal) => {
			teardownCalls.push({ client: adopted, error, terminal })
			trace.push(adopted ? 'teardown(with-client)' : 'teardown(no-client)')
			if (overrides.teardown) await overrides.teardown(adopted, error, terminal)
		},
		release: async adopted => {
			trace.push(`release(${(adopted as unknown as { name: string }).name})`)
			if (overrides.release) await overrides.release(adopted)
		}
	})

	return { owner, trace, client, teardownCalls }
}

describe('bridge client owner: adoption', () => {
	it('publishes the client so the socket can reach it', () => {
		const h = makeHarness()
		const c = h.client()

		expect(h.owner.adopt(c)).toBe(true)
		expect(h.owner.peek()).toBe(c)
	})

	it('refuses and releases a client adopted after close started', async () => {
		// The mid-init teardown window: startup finished building a client that
		// nothing would otherwise own — no owner means nothing frees it and its
		// read loop reconnects forever against a disposed socket.
		const h = makeHarness()
		const closed = h.owner.close(undefined)

		const late = h.client('late')
		expect(h.owner.adopt(late)).toBe(false)
		expect(h.owner.peek()).toBe(undefined)

		await closed
		await wait(10)
		expect(h.trace).toContain('release(late)')
	})

	it('reports isClosing() synchronously, before close() has awaited anything', () => {
		// Startup checks this between awaits; a flag that only flipped a tick
		// later would let it keep issuing calls against a client being released.
		const h = makeHarness()
		expect(h.owner.isClosing()).toBe(false)

		void h.owner.close(undefined)
		expect(h.owner.isClosing()).toBe(true)
	})
})

describe('bridge client owner: close', () => {
	it('tears down with the client still usable, then releases it', async () => {
		// Ordering, not just occurrence: teardown needs the live client to close
		// the transport and drain the store before anything frees it.
		const h = makeHarness()
		const c = h.client()
		h.owner.adopt(c)

		await h.owner.close(undefined)

		expect(h.trace).toEqual(['teardown(with-client)', 'release(client)'])
		expect(h.owner.peek()).toBe(undefined)
	})

	it('still tears down when no client was ever adopted', async () => {
		// A socket disposed mid-init still has a transport to close and a store
		// to drain; skipping that left `ws.readyState` stuck at CONNECTING.
		const h = makeHarness()

		await h.owner.close(undefined)

		expect(h.trace).toEqual(['teardown(no-client)'])
	})

	it('passes the error through to teardown', async () => {
		const h = makeHarness()
		const boom = new Error('terminal')

		await h.owner.close(boom)

		expect(h.teardownCalls[0]?.error).toBe(boom)
	})

	it('marks a terminal close as terminal for teardown', async () => {
		const h = makeHarness()
		h.owner.adopt(h.client())

		await h.owner.close(undefined)

		expect(h.teardownCalls[0]?.terminal).toBe(true)
	})

	it('runs once, and later callers await that same run', async () => {
		// The socket ends itself on a terminal close, so a consumer's own
		// `await sock.end()` is usually the second call. Resolving it early
		// while the first was still flushing is how `close` → `end()` →
		// `makeWASocket()` ended up with two writers on one auth folder.
		let teardownFinished = false
		const h = makeHarness({
			teardown: async () => {
				await wait(150)
				teardownFinished = true
			}
		})
		h.owner.adopt(h.client())

		void h.owner.close(undefined)
		await h.owner.close(undefined)

		expect(teardownFinished).toBe(true)
		expect(h.teardownCalls.length).toBe(1)
	})

	it('is safe against a teardown that re-enters close()', async () => {
		// `close()` reserves its promise before invoking `runClose`, because an
		// async body runs eagerly to its first `await`: teardown starts by
		// closing the transport, and anything it reaches synchronously that
		// calls back into `close()` would otherwise see no in-flight close and
		// start a second teardown — releasing the same wasm client twice.
		const h = makeHarness()
		let reentered: Promise<void> | undefined
		const owner = makeBridgeClientOwner({
			logger: noopLogger as never,
			teardown: async () => {
				h.trace.push('teardown')
				// Synchronous re-entry, before this body's first await.
				reentered = owner.close(undefined)
				await wait(20)
			},
			release: async () => {
				h.trace.push('release')
			}
		})
		owner.adopt(h.client())

		await owner.close(undefined)
		await reentered

		expect(h.trace).toEqual(['teardown', 'release'])
	})

	it('releases the client even when teardown throws', async () => {
		// `teardown` rethrows the first auth-store flush failure. Leaking the
		// wasm client on that path would make a bad shutdown worse.
		const h = makeHarness({
			teardown: async () => {
				throw new Error('flush exploded')
			}
		})
		h.owner.adopt(h.client())

		let thrown: unknown
		await h.owner.close(undefined).catch(err => {
			thrown = err
		})

		expect((thrown as Error | undefined)?.message).toBe('flush exploded')
		expect(h.trace).toContain('release(client)')
	})

	it('does not let a failing release mask the teardown, or throw on its own', async () => {
		const h = makeHarness({
			release: async () => {
				throw new Error('free exploded')
			}
		})
		h.owner.adopt(h.client())

		// Resolving is the assertion: release failures are logged, not surfaced.
		await h.owner.close(undefined)
	})
})

describe('bridge client owner: teardown sees a live client', () => {
	it('keeps peek() published for the whole teardown', async () => {
		// The socket's transport close reads the client back through `peek()` —
		// `ws.close()` is `getClient()?.disconnect()`. Clearing the handle before
		// `teardown` turned that into a silent no-op, which moved the disconnect
		// after the auth-store flush and dropped the closing-session ratchet
		// write it emits. Nothing else in the suite could see that: the owner
		// looked correct in isolation and the damage lived in the wiring.
		const seen: Array<unknown> = []
		const h = makeHarness({
			teardown: async () => {
				seen.push(h.owner.peek())
			}
		})
		const c = h.client()
		h.owner.adopt(c)

		await h.owner.close(undefined)

		expect(seen[0]).toBe(c)
		// …and gone once teardown is done.
		expect(h.owner.peek()).toBe(undefined)
	})

	it('reports isClosing() during teardown, so work can still be gated', () => {
		// `peek()` staying live means it is no longer the "are we shutting down"
		// signal. `isClosing()` is.
		const h = makeHarness()
		h.owner.adopt(h.client())

		void h.owner.close(undefined)

		expect(h.owner.isClosing()).toBe(true)
		expect(h.owner.peek() !== undefined).toBe(true)
	})
})

describe('bridge client owner: settled', () => {
	it('joins the release a refused adopt started', async () => {
		// `adopt` refuses and releases detached so startup can bail on a plain
		// `return`. Startup joins it here, keeping that work inside
		// `initPromise` — otherwise `await using` returns while the discarded
		// client is still disconnecting, possibly writing to a store the caller
		// is about to delete.
		let releaseFinished = false
		const h = makeHarness({
			release: async () => {
				await wait(120)
				releaseFinished = true
			}
		})
		void h.owner.close(undefined)

		expect(h.owner.adopt(h.client('late'))).toBe(false)
		await h.owner.settled()

		expect(releaseFinished).toBe(true)
	})

	it('does not adopt the failure of a close it joined', async () => {
		// `discard()` is best-effort cleanup called from `init()`'s catch, and
		// `close()` rejects when teardown rethrows the first auth-store flush
		// error. Propagating that would make `initPromise` reject — which the
		// socket documents as impossible, relies on for `getClient()`'s error
		// message, and does not always await, so it could surface as an
		// unhandled rejection.
		const h = makeHarness({
			teardown: async () => {
				throw new Error('flush exploded')
			}
		})
		h.owner.adopt(h.client())

		const closing = h.owner.close(undefined)
		// Resolving is the assertion.
		await h.owner.discard()

		// …and the close itself still reports the failure to its own callers.
		let thrown: unknown
		await closing.catch(err => {
			thrown = err
		})
		expect((thrown as Error | undefined)?.message).toBe('flush exploded')
	})

	it('close() waits for a release a concurrent discard() started', async () => {
		// `discard()` puts the client back in `starting` before awaiting its
		// release, so a `close()` landing in that window captures no client and
		// runs teardown without it. The release is still going — settling
		// `close()` there lets the caller start a replacement socket, or delete
		// the auth folder, while a client is mid-disconnect.
		let releaseFinished = false
		const h = makeHarness({
			release: async () => {
				await wait(150)
				releaseFinished = true
			}
		})
		h.owner.adopt(h.client())

		const discarding = h.owner.discard()
		await h.owner.close(undefined)

		expect(releaseFinished).toBe(true)
		await discarding
	})

	it('resolves immediately when nothing is in flight', async () => {
		const h = makeHarness()
		await h.owner.settled()
	})
})

describe('bridge client owner: discard', () => {
	it('releases an adopted client without running teardown', async () => {
		// Startup that failed after adopting: the client exists but its read
		// loop never started, so the socket has nothing to tear down — while
		// the standalone helpers would happily keep reaching the half-built one.
		const h = makeHarness()
		h.owner.adopt(h.client('half-built'))

		await h.owner.discard()

		expect(h.trace).toEqual(['release(half-built)'])
		expect(h.owner.peek()).toBe(undefined)
		expect(h.teardownCalls.length).toBe(0)
	})

	it('joins an in-flight close instead of releasing its client again', async () => {
		// `close()` keeps the client published for the whole of `teardown`, so a
		// discard landing in that window used to take the same handle and
		// release it a second time — two disconnect/free sequences on one wasm
		// client. Reachable for real: a teardown's disconnect can make an
		// in-flight `init()` bridge call reject, and that failure path discards.
		let teardownDone = false
		const h = makeHarness({
			teardown: async () => {
				await wait(120)
				teardownDone = true
			}
		})
		h.owner.adopt(h.client())

		const closing = h.owner.close(undefined)
		await h.owner.discard()

		// Joined the close rather than racing it…
		expect(teardownDone).toBe(true)
		await closing
		// …and the client was released exactly once.
		expect(h.trace).toEqual(['teardown(with-client)', 'release(client)'])
	})

	it('is a no-op when nothing was adopted', async () => {
		const h = makeHarness()

		await h.owner.discard()

		expect(h.trace).toEqual([])
	})
})

describe('bridge client owner: cycle', () => {
	it('tears down one generation as non-terminal and returns to starting', async () => {
		const h = makeHarness()
		const first = h.client('first')
		h.owner.adopt(first)

		await h.owner.cycle(new Error('generation over'))

		expect(h.teardownCalls[0]?.terminal).toBe(false)
		expect(h.teardownCalls[0]?.client).toBe(first)
		expect(h.trace).toEqual(['teardown(with-client)', 'release(first)'])
		expect(h.owner.peek()).toBe(undefined)
		expect(h.owner.isClosing()).toBe(false)

		// The next generation can adopt immediately.
		const second = h.client('second')
		expect(h.owner.adopt(second)).toBe(true)
		await h.owner.close(undefined)
		expect(h.trace).toEqual(['teardown(with-client)', 'release(first)', 'teardown(with-client)', 'release(second)'])
		expect(h.teardownCalls[1]?.terminal).toBe(true)
	})

	it('runs the terminal teardown once when close() lands during a cycle', async () => {
		let cycleTeardownDone = false
		const h = makeHarness({
			teardown: async (_client, _error, terminal) => {
				if (!terminal) {
					await wait(120)
					cycleTeardownDone = true
				}
			}
		})
		h.owner.adopt(h.client())

		const cycling = h.owner.cycle(undefined)
		const closing = h.owner.close(undefined)
		await cycling
		expect(cycleTeardownDone).toBe(true)
		await closing

		// Non-terminal generation teardown, then the terminal one over the
		// fresh starting state — socket teardown still runs exactly once as
		// terminal.
		expect(h.teardownCalls.map(call => call.terminal)).toEqual([false, true])
		expect(h.owner.isClosing()).toBe(true)
	})

	it('runs the terminal teardown when a cycle in flight rejects', async () => {
		// The cycle teardown rethrows the first store flush error. A
		// terminal close joining that cycle must still run its own
		// teardown exactly once, or the socket end handlers never fire
		// and the owner is left in `starting` instead of `closed`.
		const h = makeHarness({
			teardown: async (_client, _error, terminal) => {
				await wait(30)
				if (!terminal) throw new Error('cycle flush exploded')
			}
		})
		h.owner.adopt(h.client())

		const cycling = h.owner.cycle(undefined)
		const closing = h.owner.close(undefined)

		await expect(cycling).rejects.toThrow(/cycle flush exploded/)
		await closing

		expect(h.teardownCalls.map(call => call.terminal)).toEqual([false, true])
		expect(h.owner.isClosing()).toBe(true)
		expect(h.trace).toEqual(['teardown(with-client)', 'release(client)', 'teardown(no-client)'])
	})

	it('surfaces the terminal teardown error when a joined cycle also rejected', async () => {
		const h = makeHarness({
			teardown: async (_client, _error, terminal) => {
				throw new Error(terminal ? 'terminal flush exploded' : 'cycle flush exploded')
			}
		})
		h.owner.adopt(h.client())

		const cycling = h.owner.cycle(undefined)
		const closing = h.owner.close(undefined)

		await expect(cycling).rejects.toThrow(/cycle flush exploded/)
		await expect(closing).rejects.toThrow(/terminal flush exploded/)
		expect(h.teardownCalls.map(call => call.terminal)).toEqual([false, true])
		expect(h.owner.isClosing()).toBe(true)
	})

	it('is a no-op when nothing is running, and joins a terminal close', async () => {
		const h = makeHarness()

		await h.owner.cycle(undefined)
		expect(h.trace).toEqual([])

		h.owner.adopt(h.client())
		const closing = h.owner.close(undefined)
		await h.owner.cycle(undefined)
		await closing
		expect(h.teardownCalls.length).toBe(1)
		expect(h.teardownCalls[0]?.terminal).toBe(true)
	})
})
