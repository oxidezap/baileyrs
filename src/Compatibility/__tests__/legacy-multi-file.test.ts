import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { BufferJSON, initAuthCreds } from '../../Utils/generics.ts'
import { AuthFileCorruptError, useLegacyMultiFileAuthState } from '../legacy-store/multi-file.ts'

const withFolder = async (work: (folder: string) => Promise<void>) => {
	const folder = await mkdtemp(join(tmpdir(), 'baileyrs-legacy-creds-'))
	try {
		await work(folder)
	} finally {
		await rm(folder, { recursive: true, force: true })
	}
}

const writeCreds = async (folder: string, suffix = '') =>
	writeFile(join(folder, `creds.json${suffix}`), JSON.stringify(initAuthCreds(), BufferJSON.replacer))

describe('legacy multi-file creds durability', () => {
	it('throws AuthFileCorruptError for a corrupt creds file with no backup', () =>
		withFolder(async folder => {
			await writeFile(join(folder, 'creds.json'), '{not json')
			await assert.rejects(useLegacyMultiFileAuthState(folder, { migrate: true }), error => {
				assert.ok(error instanceof AuthFileCorruptError)
				assert.match(error.path, /creds\.json$/)
				assert.ok(error.cause instanceof SyntaxError)
				assert.equal(error.name, 'AuthFileCorruptError')
				return true
			})
		}))

	it('falls back to the .bak copy when the main creds file is corrupt', () =>
		withFolder(async folder => {
			await writeCreds(folder)
			await writeCreds(folder, '.bak')
			await writeFile(join(folder, 'creds.json'), '{torn')
			const auth = await useLegacyMultiFileAuthState(folder, { migrate: true })
			assert.equal(auth.state.creds.noiseKey.public.length, 32)
		}))

	it('falls back to the .bak copy when the main creds JSON is not an object', () =>
		withFolder(async folder => {
			await writeCreds(folder, '.bak')
			const goodBackup = await readFile(join(folder, 'creds.json.bak'), 'utf8')
			// Both a falsy value and an array parse fine but are not usable creds.
			for (const invalid of ['null', '[1,2]']) {
				await writeFile(join(folder, 'creds.json'), invalid)
				const auth = await useLegacyMultiFileAuthState(folder, { migrate: true })
				assert.equal(auth.state.creds.noiseKey.public.length, 32)
				await auth.saveCreds()
				assert.equal(await readFile(join(folder, 'creds.json.bak'), 'utf8'), goodBackup)
			}
		}))

	it('two loaders on one folder can save creds at the same time', () =>
		withFolder(async folder => {
			await writeCreds(folder)
			const first = await useLegacyMultiFileAuthState(folder, { migrate: true })
			const second = await useLegacyMultiFileAuthState(folder, { migrate: true })
			for (let round = 0; round < 3; round++) {
				await Promise.all([first.saveCreds(), second.saveCreds()])
			}
			const main = JSON.parse(await readFile(join(folder, 'creds.json'), 'utf8'), BufferJSON.reviver) as {
				noiseKey: { public: Uint8Array }
			}
			assert.equal(main.noiseKey.public.length, 32)
		}))

	it('saveCreds writes atomically and rotates the previous file to .bak', () =>
		withFolder(async folder => {
			await writeCreds(folder)
			const first = await useLegacyMultiFileAuthState(folder, { migrate: true })
			await first.saveCreds()

			const backup = JSON.parse(await readFile(join(folder, 'creds.json.bak'), 'utf8'), BufferJSON.reviver) as {
				noiseKey: { public: Uint8Array }
			}
			assert.equal(backup.noiseKey.public.length, 32)
			const main = JSON.parse(await readFile(join(folder, 'creds.json'), 'utf8'), BufferJSON.reviver) as typeof backup
			assert.deepEqual(main.noiseKey.public, backup.noiseKey.public)
		}))

	it('saving after backup recovery keeps the good backup intact', () =>
		withFolder(async folder => {
			await writeCreds(folder)
			await writeCreds(folder, '.bak')
			const goodBackup = await readFile(join(folder, 'creds.json.bak'), 'utf8')
			await writeFile(join(folder, 'creds.json'), '{torn')
			const auth = await useLegacyMultiFileAuthState(folder, { migrate: true })
			await auth.saveCreds()
			assert.equal(await readFile(join(folder, 'creds.json.bak'), 'utf8'), goodBackup)
			const main = JSON.parse(await readFile(join(folder, 'creds.json'), 'utf8'), BufferJSON.reviver) as {
				noiseKey: { public: Uint8Array }
			}
			assert.equal(main.noiseKey.public.length, 32)
		}))

	it('a failed promotion after recovery keeps the flag and the good backup for the next save', () =>
		withFolder(async folder => {
			await writeCreds(folder)
			await writeCreds(folder, '.bak')
			const goodBackup = await readFile(join(folder, 'creds.json.bak'), 'utf8')
			await writeFile(join(folder, 'creds.json'), '{torn')
			const auth = await useLegacyMultiFileAuthState(folder, { migrate: true })

			// Block the promotion rename by putting a directory where the
			// primary file belongs. The tmp write succeeds, the rename fails.
			await rm(join(folder, 'creds.json'))
			await mkdir(join(folder, 'creds.json'))
			await assert.rejects(auth.saveCreds())
			assert.equal(await readFile(join(folder, 'creds.json.bak'), 'utf8'), goodBackup)

			// Restore the corrupt primary and save again. The retained flag
			// must still skip rotation, so the good backup survives.
			await rm(join(folder, 'creds.json'), { recursive: true })
			await writeFile(join(folder, 'creds.json'), '{torn again')
			await auth.saveCreds()
			assert.equal(await readFile(join(folder, 'creds.json.bak'), 'utf8'), goodBackup)
			const main = JSON.parse(await readFile(join(folder, 'creds.json'), 'utf8'), BufferJSON.reviver) as {
				noiseKey: { public: Uint8Array }
			}
			assert.equal(main.noiseKey.public.length, 32)
		}))

	it('saveCreds writes the creds file with owner-only permissions', () =>
		withFolder(async folder => {
			await writeCreds(folder)
			const auth = await useLegacyMultiFileAuthState(folder, { migrate: true })
			await auth.saveCreds()
			if (process.platform !== 'win32') {
				const mode = (await stat(join(folder, 'creds.json'))).mode & 0o777
				assert.equal(mode, 0o600)
			}
		}))

	it('keys enumeration preserves sender-key IDs containing separators', () =>
		withFolder(async folder => {
			await writeCreds(folder)
			const auth = await useLegacyMultiFileAuthState(folder, { migrate: true })
			const keys = auth.state.keys
			const senderKeyId = '5511@s.whatsapp.net::47'
			await keys.set({ 'sender-key': { [senderKeyId]: new Uint8Array([9, 8, 7]) } })
			// `sender-key-memory` filenames share the `sender-key-` prefix.
			// Enumeration for one type must never return the other's records.
			await keys.set({ 'sender-key-memory': { '12345-67890@g.us': { '5511@s.whatsapp.net': true } } })

			const ids: string[] = []
			for await (const id of keys.listIds!('sender-key')) ids.push(id)
			assert.deepEqual(ids, [senderKeyId])

			// The literal hyphen in a group id is not an escaped colon. Only
			// the sender-key `--` separator decodes, as upstream does.
			const memoryIds: string[] = []
			for await (const id of keys.listIds!('sender-key-memory')) memoryIds.push(id)
			assert.deepEqual(memoryIds, ['12345-67890@g.us'])

			const entries: Array<readonly [string, Uint8Array]> = []
			for await (const entry of keys.list!('sender-key')) entries.push(entry)
			assert.deepEqual(
				entries.map(([id]) => id),
				[senderKeyId]
			)
			assert.deepEqual(Array.from(entries[0]?.[1] ?? []), [9, 8, 7])
		}))

	it('keys list and listIds enumerate stored records', () =>
		withFolder(async folder => {
			await writeCreds(folder)
			const auth = await useLegacyMultiFileAuthState(folder, { migrate: true })
			const keys = auth.state.keys
			assert.ok(keys.list)
			assert.ok(keys.listIds)
			await keys.set({
				'pre-key': {
					'1': { public: new Uint8Array([1, 2, 3]), private: new Uint8Array([4, 5, 6]) },
					'2': { public: new Uint8Array([7]), private: new Uint8Array([8]) }
				}
			})

			const ids: string[] = []
			for await (const id of keys.listIds('pre-key')) ids.push(id)
			assert.deepEqual(ids.toSorted(), ['1', '2'])

			const entries: Array<readonly [string, { public: Uint8Array }]> = []
			for await (const entry of keys.list('pre-key')) entries.push(entry)
			assert.deepEqual(entries.map(([id]) => id).toSorted(), ['1', '2'])
		}))
})
