import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import {
	BAILEYS_VERSION_PINS,
	resolveDeclarationEntry,
	tarballFileName,
	verifyTarballBytes
} from '../version-matrix-core.ts'

describe('upstream version matrix pins', () => {
	it('pins the eleven releases from rc14 to 7.2.4 in order', () => {
		assert.deepEqual(
			BAILEYS_VERSION_PINS.map(pin => pin.version),
			['7.0.0-rc14', '7.0.0', '7.0.1', '7.0.2', '7.1.0', '7.1.1', '7.2.0', '7.2.1', '7.2.2', '7.2.3', '7.2.4']
		)
		assert.equal(new Set(BAILEYS_VERSION_PINS.map(pin => pin.commit)).size, BAILEYS_VERSION_PINS.length)
		assert.equal(new Set(BAILEYS_VERSION_PINS.map(pin => pin.integrity)).size, BAILEYS_VERSION_PINS.length)
		for (const pin of BAILEYS_VERSION_PINS) {
			assert.match(pin.commit, /^[0-9a-f]{40}$/)
			assert.match(pin.integrity, /^sha512-[A-Za-z0-9+/]+={0,2}$/)
			assert.match(pin.shasum, /^[0-9a-f]{40}$/)
			assert.equal(tarballFileName(pin.version), `baileys-${pin.version}.tgz`)
		}
	})

	it('verifies tarball bytes and rejects a mismatch', () => {
		const bytes = Buffer.from('synthetic tarball bytes')
		const pin = {
			version: '7.2.4',
			commit: 'e3e205501c4f74157332651ea75fa6b7a195c549',
			integrity: `sha512-${createHash('sha512').update(bytes).digest('base64')}`,
			shasum: createHash('sha1').update(bytes).digest('hex')
		}
		verifyTarballBytes(bytes, pin)
		assert.throws(() => verifyTarballBytes(Buffer.from('tampered bytes'), pin), /integrity mismatch/)
	})

	it('resolves the declaration entry from the install manifest and rejects a wrong version', () => {
		const dir = mkdtempSync(join(tmpdir(), 'baileyrs-version-matrix-'))
		try {
			const packageDir = join(dir, 'package')
			mkdirSync(join(packageDir, 'lib'), { recursive: true })
			writeFileSync(join(packageDir, 'lib', 'index.d.ts'), 'export {}\n')
			writeFileSync(join(packageDir, 'package.json'), JSON.stringify({ version: '7.2.4', types: 'lib/index.d.ts' }))
			assert.equal(resolveDeclarationEntry(packageDir, '7.2.4'), join(packageDir, 'lib', 'index.d.ts'))
			assert.throws(() => resolveDeclarationEntry(packageDir, '7.2.3'), /expected 7\.2\.3/)
		} finally {
			rmSync(dir, { recursive: true, force: true })
		}
	})
})
