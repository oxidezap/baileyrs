import assert from 'node:assert/strict'
import { test } from 'node:test'
import { restrictCreatedFile, type CreatedFileHandle } from '../sqlite-created-file.ts'

const fakeHandle = (
	initialMode: number,
	behaviour: { tighten?: boolean; chmodThrows?: boolean; statThrows?: boolean; closeThrows?: boolean } = {}
) => {
	let mode = initialMode
	const calls = { chmod: 0, close: 0 }
	const handle: CreatedFileHandle = {
		stat: async () => {
			if (behaviour.statThrows) throw new Error('synthetic stat failure')
			return { mode }
		},
		chmod: async nextMode => {
			calls.chmod++
			if (behaviour.chmodThrows) throw new Error('synthetic chmod failure')
			if (behaviour.tighten) mode = nextMode
		},
		close: async () => {
			calls.close++
			if (behaviour.closeThrows) throw new Error('synthetic close failure')
		}
	}
	return { handle, calls }
}

const dbPath = '/synthetic/auth.db'

test('a file already owner-only is closed without chmod', async () => {
	const { handle, calls } = fakeHandle(0o600)
	await restrictCreatedFile(handle, dbPath)
	assert.deepEqual(calls, { chmod: 0, close: 1 })
})

test('a loose created file is tightened through its own handle', async () => {
	const { handle, calls } = fakeHandle(0o644, { tighten: true })
	await restrictCreatedFile(handle, dbPath)
	assert.deepEqual(calls, { chmod: 1, close: 1 })
})

test('a filesystem that cannot tighten refuses and still closes', async () => {
	const { handle, calls } = fakeHandle(0o644)
	await assert.rejects(restrictCreatedFile(handle, dbPath), /newly created file has permissive mode 644/)
	assert.deepEqual(calls, { chmod: 1, close: 1 })
})

test('a failing chmod refuses with the sustain message and still closes', async () => {
	const { handle, calls } = fakeHandle(0o644, { chmodThrows: true })
	await assert.rejects(restrictCreatedFile(handle, dbPath), /did not sustain owner-only \(0600\)/)
	assert.deepEqual(calls, { chmod: 1, close: 1 })
})

test('a close failure never masks the primary stat failure', async () => {
	const { handle, calls } = fakeHandle(0o644, { statThrows: true, closeThrows: true })
	await assert.rejects(restrictCreatedFile(handle, dbPath), /synthetic stat failure/)
	assert.deepEqual(calls, { chmod: 0, close: 1 })
})

test('a close failure never masks a chmod refusal', async () => {
	const { handle, calls } = fakeHandle(0o644, { chmodThrows: true, closeThrows: true })
	await assert.rejects(restrictCreatedFile(handle, dbPath), /did not sustain owner-only \(0600\)/)
	assert.deepEqual(calls, { chmod: 1, close: 1 })
})

test('a close failure surfaces when it is the only failure', async () => {
	const { handle, calls } = fakeHandle(0o600, { closeThrows: true })
	await assert.rejects(restrictCreatedFile(handle, dbPath), /synthetic close failure/)
	assert.deepEqual(calls, { chmod: 0, close: 1 })
})
