import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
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
