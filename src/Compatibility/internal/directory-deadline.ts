import { Boom } from '../../Utils/boom.ts'
import { unrefTimer } from '../../Runtime/bytes.ts'

/**
 * Phase-aware monotonic deadline machinery for directory reads. This
 * state machine is internal: its phases are only ever assigned the
 * literals below by this module and its callers in `Socket/business.ts`,
 * never supplied by socket consumers, so it lives outside the socket
 * surface the closed-domain audit scans.
 */

/**
 * End-to-end deadline for one directory read, spanning the wait for
 * the shared client to initialize, every gated or legacy bridge read,
 * and the on-demand sync. One monotonic clock (`performance.now()`)
 * and one timer govern the whole call, sensitive to the phase at
 * expiry: acquiring or reading rejects with 408, while syncing wakes
 * the sync await so it can refuse with 409 — but only after a real
 * incomplete evaluation and a sync that was actually started. Every
 * bridge step is invoked through a thunk that checks expiry first, so
 * an already-expired deadline never starts another read or sync, and
 * a step that settles before the deadline keeps its own result or
 * rejection untouched. The deadline only abandons this call's awaits:
 * it never cancels or restarts the shared client or the coalesced
 * core sync, and the timer is cleared on settle.
 */
export type DirectoryDeadline = {
	startedAt: number
	timeoutMs: number
	phase: 'acquiring' | 'reading' | 'syncing'
	expired: boolean
	timeoutPromise: Promise<never>
	syncWakeupPromise: Promise<void>
	wakeSync: () => void
	timer: unknown
}

export const directoryAcquireTimeoutError = (): Error =>
	new Boom('Timed out waiting for the client to initialize for a business directory read', { statusCode: 408 })
export const directoryReadTimeoutError = (): Error =>
	new Boom('Timed out waiting for a business directory read', { statusCode: 408 })
export const directorySyncTimeoutError = (): Error =>
	new Boom('Timed out waiting for chat assignment sync', { statusCode: 408 })

const createDirectoryDeadline = (timeoutMs: number): DirectoryDeadline => {
	let rejectTimeout: (error: unknown) => void = () => {}
	let wakeSync: () => void = () => {}
	const timeoutPromise = new Promise<never>((_resolve, reject) => {
		rejectTimeout = reject
	})
	const syncWakeupPromise = new Promise<void>(resolve => {
		wakeSync = resolve
	})
	const deadline: DirectoryDeadline = {
		startedAt: performance.now(),
		timeoutMs,
		phase: 'acquiring',
		expired: false,
		timeoutPromise,
		syncWakeupPromise,
		wakeSync,
		timer: undefined
	}
	deadline.timer = unrefTimer(
		setTimeout(() => {
			deadline.expired = true
			if (deadline.phase === 'syncing') {
				// The sync await converts this wakeup into the 409 shaped
				// by the incomplete evaluation that preceded it.
				deadline.wakeSync()
			} else if (deadline.phase === 'acquiring') {
				rejectTimeout(directoryAcquireTimeoutError())
			} else {
				rejectTimeout(directoryReadTimeoutError())
			}
		}, timeoutMs)
	)
	return deadline
}

export const deadlineExpired = (deadline: DirectoryDeadline): boolean => {
	if (!deadline.expired && performance.now() - deadline.startedAt >= deadline.timeoutMs) {
		deadline.expired = true
	}
	return deadline.expired
}

export const withDirectoryDeadline = async <T>(
	timeoutMs: number | undefined,
	operation: (deadline: DirectoryDeadline | undefined) => Promise<T>
): Promise<T> => {
	if (!timeoutMs || timeoutMs <= 0) return operation(undefined)
	const deadline = createDirectoryDeadline(timeoutMs)
	try {
		return await Promise.race([operation(deadline), deadline.timeoutPromise])
	} finally {
		if (deadline.timer !== undefined) clearTimeout(deadline.timer as ReturnType<typeof setTimeout>)
	}
}

/**
 * Invoke one bridge step only if the deadline has not already expired.
 * Checking before invocation means an expired deadline starts no read
 * and no sync at all; a step invoked in time returns or rejects with
 * its own outcome, raced at the top level against the single timer.
 */
export const invokeChecked = async <T>(
	deadline: DirectoryDeadline | undefined,
	invoke: () => Promise<T>,
	makeError: () => Error
): Promise<T> => {
	if (deadline && deadlineExpired(deadline)) throw makeError()
	return invoke()
}
