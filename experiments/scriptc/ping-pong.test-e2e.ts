import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { on, once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import { createTestClient, destroyTestClient, type TestClient } from '../../src/__tests__/e2e/test-client.ts'
import { waitForMessage } from '../../src/__tests__/e2e/wait.ts'
import { jidNormalizedUser } from '../../src/index.ts'

test('the compiled bot restores its session and replies to ping', { timeout: 40_000 }, async () => {
	const native = process.env.SCRIPTC_NATIVE_MOCK === '1'
	const authRoot = await mkdtemp(resolve('.scriptc/ping-pong-'))
	const clients: TestClient[] = []
	try {
		const bot = await createTestClient({ label: 'bot', authFolder: join(authRoot, 'auth') })
		clients.push(bot)
		bot.sock.setAutoReconnect(false)
		await bot.sock.end(undefined)
		const peer = await createTestClient({ label: 'peer', authFolder: join(authRoot, 'peer') })
		clients.push(peer)

		const child = spawn(resolve(native ? '.scriptc/native-mock-bot' : '.scriptc/mock-bot'), {
			cwd: authRoot,
			env: { ...process.env, PHONE_NUMBER: '', BAILEYRS_LOG_LEVEL: 'info' },
			stdio: ['ignore', 'pipe', 'inherit']
		})
		try {
			await once(child, 'spawn')
			let output = ''
			let ready = false
			const deadline = AbortSignal.timeout(15_000)
			// Bartender can replace Signal sessions until the final startup history chunk.
			try {
				for await (const [chunk] of on(child.stdout, 'data', { signal: deadline, close: ['end'] })) {
					output = (output + chunk.toString()).slice(-65_536)
					const history = output.indexOf('Type: Some(NON_BLOCKING_DATA)')
					ready = history >= 0 && output.includes('Successfully processed HistorySync', history)
					if (ready) break
				}
				if (!ready && child.exitCode === null && child.signalCode === null) {
					await once(child, 'exit', { signal: deadline })
				}
			} catch (cause) {
				throw new Error(`Compiled bot startup failed\n${output}`, { cause })
			}
			const status = child.signalCode ?? child.exitCode
			assert.ok(ready && status === null, `Compiled bot exited during startup (${status ?? 'stdout ended'})\n${output}`)
			if (native) assert.doesNotMatch(readFileSync(`/proc/${child.pid}/maps`, 'utf8'), /libnode|libscr_node_bridge/)
			const [reply] = await Promise.all([
				waitForMessage(
					peer.sock,
					({ key, message }) => !key.fromMe && (message?.conversation ?? message?.extendedTextMessage?.text) === 'pong',
					8_000
				),
				peer.sock.sendMessage(bot.jid, { text: ' PiNg ' })
			])
			const sender = [reply.key.remoteJid, reply.key.remoteJidAlt].map(jid => jidNormalizedUser(jid ?? undefined))
			assert.ok(sender.includes(bot.jid) || (bot.lid && sender.includes(jidNormalizedUser(bot.lid))))
		} finally {
			if (child.pid && child.exitCode === null && child.signalCode === null) {
				const closed = once(child, 'close')
				child.kill()
				await closed
			}
		}
	} finally {
		await Promise.all(clients.map(destroyTestClient))
		await rm(authRoot, { recursive: true, force: true })
	}
})
