import assert from 'node:assert/strict'
import { spawn, type ChildProcess } from 'node:child_process'
import { once } from 'node:events'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import { createTestClient, destroyTestClient, type TestClient } from '../../src/__tests__/e2e/test-client.ts'
import { waitForMessage } from '../../src/__tests__/e2e/wait.ts'
import { jidNormalizedUser } from '../../src/index.ts'
import { replyTo } from './reply.ts'
import { attachPingPong } from './socket.mjs'

const waitForCompiledBot = (child: ChildProcess): Promise<void> =>
	new Promise((ready, reject) => {
		let output = ''
		const timer = setTimeout(() => reject(new Error(`Compiled bot startup timed out\n${output}`)), 15_000)
		const collect = (chunk: Buffer) => {
			output = (output + chunk.toString()).slice(-65_536)
			// Bartender can replace Signal sessions until the final startup history chunk.
			const history = output.indexOf('Type: Some(NON_BLOCKING_DATA)')
			if (
				output.split('\n').includes('Connected') &&
				history >= 0 &&
				output.includes('Successfully processed HistorySync', history)
			) {
				clearTimeout(timer)
				ready()
			}
		}
		child.stdout?.on('data', collect)
		child.stderr?.on('data', collect)
		child.once('error', error => {
			clearTimeout(timer)
			reject(error)
		})
		child.once('exit', (code, signal) => {
			clearTimeout(timer)
			reject(new Error(`Compiled bot exited during startup (${code ?? signal})\n${output}`))
		})
	})

const binary = process.env.SCRIPTC_MOCK_BOT
test(`the ${binary ? 'Scriptc' : 'Node'} bot replies to a paired Bartender client`, { timeout: 40_000 }, async () => {
	await mkdir('.scriptc', { recursive: true })
	const authRoot = await mkdtemp(resolve('.scriptc/ping-pong-'))
	const clients: TestClient[] = []
	let child: ChildProcess | undefined
	try {
		const bot = await createTestClient({
			label: 'bot',
			authFolder: join(authRoot, 'auth'),
			onSocket: binary ? undefined : sock => attachPingPong(sock, replyTo)
		})
		clients.push(bot)
		if (binary) {
			bot.sock.setAutoReconnect(false)
			await bot.sock.end(undefined)
		}
		const peer = await createTestClient({ label: 'peer', authFolder: join(authRoot, 'peer') })
		clients.push(peer)
		if (binary) {
			child = spawn(resolve(binary), {
				cwd: authRoot,
				env: { ...process.env, PHONE_NUMBER: '', BAILEYRS_LOG_LEVEL: 'info' },
				stdio: ['ignore', 'pipe', 'pipe']
			})
			await waitForCompiledBot(child)
		}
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
		if (child?.pid && child.exitCode === null && child.signalCode === null) {
			const closed = once(child, 'close')
			child.kill()
			await closed
		}
		await Promise.all(clients.map(destroyTestClient))
		await rm(authRoot, { recursive: true, force: true })
	}
})
