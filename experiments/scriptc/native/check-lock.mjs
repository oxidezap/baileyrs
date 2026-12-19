import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { closeSync, mkdtempSync, openSync, rmSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { tryLock } from 'fs-native-extensions'

const folder = mkdtempSync(resolve('.scriptc/lock-check-'))
const path = join(folder, 'session.lock')
const nodeFd = openSync(path, 'a+', 0o600)
const initial = statSync(path).ino
let nodeFdOpen = true
let contender
let child
try {
	assert.ok(tryLock(nodeFd))
	child = spawn(resolve('.scriptc/native-lock-smoke'), [folder, 'hold'], { stdio: ['ignore', 'pipe', 'inherit'] })
	await once(child, 'spawn')
	let output = ''
	child.stdout.on('data', chunk => {
		output += chunk.toString()
	})
	const waitFor = async marker => {
		const deadline = Date.now() + 4_000
		while (!output.includes(marker)) {
			assert.ok(child.exitCode === null && child.signalCode === null && Date.now() < deadline, output)
			await delay(20)
		}
	}
	await waitFor('WAITING')
	await delay(200)
	assert.ok(!output.includes('LOCKED'), 'native process entered while Node held the lock')
	closeSync(nodeFd)
	nodeFdOpen = false
	await waitFor('LOCKED')
	contender = openSync(path, 'a+', 0o600)
	assert.equal(tryLock(contender), false)
	const closed = once(child, 'close')
	child.kill('SIGKILL')
	const [, signal] = await closed
	assert.equal(signal, 'SIGKILL')
	assert.ok(tryLock(contender))
	assert.equal(statSync(path).ino, initial)
	console.log('NATIVE_LOCK_INTEROPERABILITY_OK')
} finally {
	if (child?.pid && child.exitCode === null && child.signalCode === null) {
		const closed = once(child, 'close')
		child.kill('SIGKILL')
		await closed
	}
	if (nodeFdOpen) closeSync(nodeFd)
	if (contender !== undefined) closeSync(contender)
	rmSync(folder, { recursive: true, force: true })
}
