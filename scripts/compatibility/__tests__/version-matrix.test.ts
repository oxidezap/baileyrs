import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, it } from 'node:test'
import type { CompatibilityReport } from '../audit-core.ts'
import {
	BAILEYS_VERSION_PINS,
	normalizeReport,
	repoRoot,
	resolveDeclarationEntry,
	tarballFileName,
	verifyInstallMatchesTarball,
	strictMatrixFailed,
	verifyTarballBytes,
	type VersionMatrixSnapshot
} from '../version-matrix-core.ts'
import { runCli } from '../version-matrix.ts'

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

	it('normalizes cwd-relative upstream locations and absolute local locations', () => {
		const category = { matched: 0, missing: 1, mismatched: 0, extra: 0, total: 1, coverage: 0 }
		const report = {
			localEntry: resolve(repoRoot, 'lib/index.d.ts'),
			upstreamEntry: resolve(repoRoot, '.cache/sandboxes/7.2.4/package/lib/index.d.ts'),
			maxDepth: 3,
			maxItems: 50000,
			truncated: false,
			droppedItems: 0,
			scopes: ['exports'],
			diagnostics: [],
			summary: {
				...category,
				categories: { exports: category, functions: category, fields: category, events: category }
			},
			items: [
				{
					category: 'exports',
					path: 'missingThing',
					status: 'missing',
					upstreamLocation: '.cache/sandboxes/7.2.4/package/lib/Types/Events.d.ts:3:5',
					localLocation: `${repoRoot}/lib/Socket/core.d.ts:9:1`
				}
			]
		} as unknown as CompatibilityReport
		const pin = BAILEYS_VERSION_PINS.find(candidate => candidate.version === '7.2.4')!
		const entry = normalizeReport(report, pin, {
			installPackageDir: resolve(repoRoot, '.cache/sandboxes/7.2.4/package'),
			declarationEntry: resolve(repoRoot, '.cache/sandboxes/7.2.4/package/lib/index.d.ts'),
			includeItems: true
		})
		assert.equal(entry.items?.[0]?.upstreamLocation, 'baileys@7.2.4/lib/Types/Events.d.ts:3:5')
		assert.equal(entry.items?.[0]?.localLocation, 'lib/Socket/core.d.ts:9:1')
		assert.equal(entry.declarationEntry, 'baileys@7.2.4/lib/index.d.ts')
	})

	it('binds the audited install tree to the verified tarball bytes', () => {
		const dir = mkdtempSync(join(tmpdir(), 'baileyrs-matrix-bind-'))
		try {
			const sourcePackage = join(dir, 'source', 'package')
			mkdirSync(join(sourcePackage, 'lib'), { recursive: true })
			writeFileSync(join(sourcePackage, 'lib', 'index.d.ts'), 'export {}\n')
			writeFileSync(join(sourcePackage, 'package.json'), '{"version":"7.2.4"}\n')
			const tarballPath = join(dir, 'baileys-7.2.4.tgz')
			execFileSync('tar', ['-czf', tarballPath, '-C', join(dir, 'source'), 'package'])

			const installPackage = join(dir, 'install', 'package')
			mkdirSync(join(installPackage, 'lib'), { recursive: true })
			writeFileSync(join(installPackage, 'lib', 'index.d.ts'), 'export {}\n')
			writeFileSync(join(installPackage, 'package.json'), '{"version":"7.2.4"}\n')
			verifyInstallMatchesTarball(tarballPath, installPackage)

			writeFileSync(join(installPackage, 'lib', 'index.d.ts'), 'export const patched = true\n')
			assert.throws(() => verifyInstallMatchesTarball(tarballPath, installPackage), /does not match verified tarball/)
		} finally {
			rmSync(dir, { recursive: true, force: true })
		}
	})

	it('evidence completeness requires a verified tarball and non-zero event evidence', () => {
		const category = { matched: 1, missing: 0, mismatched: 0, extra: 0, total: 1, coverage: 100 }
		const base = {
			localEntry: 'lib/index.d.ts',
			upstreamEntry: 'upstream.d.ts',
			maxDepth: 3,
			maxItems: 50000,
			truncated: false,
			droppedItems: 0,
			scopes: ['exports'],
			diagnostics: [],
			summary: {
				...category,
				categories: { exports: category, functions: category, fields: category, events: category }
			},
			items: []
		} as unknown as CompatibilityReport
		const pin = BAILEYS_VERSION_PINS.find(candidate => candidate.version === '7.2.4')!
		const options = {
			installPackageDir: resolve(repoRoot, '.cache/sandboxes/7.2.4/package'),
			declarationEntry: resolve(repoRoot, '.cache/sandboxes/7.2.4/package/lib/index.d.ts'),
			includeItems: false
		}
		assert.equal(normalizeReport(base, pin, options).evidenceComplete, false)
		assert.equal(normalizeReport(base, pin, { ...options, tarballVerified: true }).evidenceComplete, true)
		assert.equal(
			normalizeReport({ ...base, truncated: true }, pin, { ...options, tarballVerified: true }).evidenceComplete,
			false
		)
		assert.equal(
			normalizeReport({ ...base, diagnostics: ['boom'] }, pin, { ...options, tarballVerified: true }).evidenceComplete,
			false
		)
		// The missing-map placeholder makes events.total nonzero without any
		// real event evidence. It must not mark the entry complete.
		const eventless = {
			...base,
			items: [{ category: 'events', path: 'BaileysEventMap', status: 'missing' }]
		} as unknown as CompatibilityReport
		assert.equal(normalizeReport(eventless, pin, { ...options, tarballVerified: true }).evidenceComplete, false)
	})

	it('strict gate fails on incomplete evidence but never on version differences', () => {
		const entry = (overrides: Record<string, unknown>) =>
			({
				version: '7.2.4',
				commit: 'e3e205501c4f74157332651ea75fa6b7a195c549',
				integrity: 'sha512-x',
				shasum: 'x',
				tarballVerified: true,
				evidenceComplete: true,
				declarationEntry: 'baileys@7.2.4/lib/index.d.ts',
				categories: {},
				truncated: false,
				droppedItems: 0,
				diagnostics: 0,
				strictFailed: true,
				...overrides
			}) as VersionMatrixSnapshot['versions'][number]
		const snapshot = (versions: VersionMatrixSnapshot['versions']): VersionMatrixSnapshot => ({
			compiler: 'typescript-compat-auditor@6.0.3',
			localEntry: 'lib/index.d.ts',
			maxDepth: 3,
			versions
		})

		// A release with many missing and mismatched declarations is still a
		// complete inventory. Differences are findings, not execution errors.
		assert.equal(strictMatrixFailed(snapshot([entry({ strictFailed: true })])), false)
		assert.equal(strictMatrixFailed(snapshot([entry({ tarballVerified: false, evidenceComplete: false })])), true)
		assert.equal(strictMatrixFailed(snapshot([entry({ truncated: true, evidenceComplete: false })])), true)
		assert.equal(strictMatrixFailed(snapshot([entry({ diagnostics: 2, evidenceComplete: false })])), true)
		assert.equal(strictMatrixFailed(snapshot([])), true)
	})

	it('normalizes locations and type text for installs and builds outside the repository', () => {
		const category = { matched: 0, missing: 1, mismatched: 0, extra: 0, total: 1, coverage: 0 }
		const installDir = resolve('/tmp/matrix-A/7.2.4/package')
		const report = {
			localEntry: resolve('/tmp/some-build/lib/index.d.ts'),
			upstreamEntry: resolve(installDir, 'lib/index.d.ts'),
			maxDepth: 3,
			maxItems: 50000,
			truncated: false,
			droppedItems: 0,
			scopes: ['exports'],
			diagnostics: [],
			summary: {
				...category,
				categories: { exports: category, functions: category, fields: category, events: category }
			},
			items: [
				{
					category: 'exports',
					path: 'missingThing',
					status: 'missing',
					upstreamLocation: `${relative(process.cwd(), resolve(installDir, 'lib/Types/Events.d.ts'))}:3:5`,
					localLocation: `${relative(process.cwd(), resolve('/tmp/some-build/lib/Socket/core.d.ts'))}:9:1`,
					expected: 'typeof import("/tmp/matrix-A/7.2.4/package/lib/hidden")'
				}
			]
		} as unknown as CompatibilityReport
		const pin = BAILEYS_VERSION_PINS.find(candidate => candidate.version === '7.2.4')!
		const entry = normalizeReport(report, pin, {
			installPackageDir: installDir,
			declarationEntry: resolve(installDir, 'lib/index.d.ts'),
			includeItems: true,
			localEntryDir: resolve('/tmp/some-build/lib')
		})
		assert.equal(entry.items?.[0]?.upstreamLocation, 'baileys@7.2.4/lib/Types/Events.d.ts:3:5')
		assert.equal(entry.items?.[0]?.localLocation, 'lib/Socket/core.d.ts:9:1')
		assert.equal(entry.items?.[0]?.expected, 'typeof import("baileys@7.2.4/lib/hidden")')
	})

	it('committed summary snapshot covers all eleven pins with complete evidence', () => {
		const fixturePath = resolve(fileURLToPath(new URL('.', import.meta.url)), 'fixtures', 'version-matrix-summary.json')
		const snapshot = JSON.parse(readFileSync(fixturePath, 'utf8')) as VersionMatrixSnapshot
		assert.equal(snapshot.maxDepth, 3)
		assert.deepEqual(
			snapshot.versions.map(entry => entry.version),
			BAILEYS_VERSION_PINS.map(pin => pin.version)
		)
		for (const entry of snapshot.versions) {
			const pin = BAILEYS_VERSION_PINS.find(candidate => candidate.version === entry.version)!
			assert.equal(entry.commit, pin.commit, entry.version)
			assert.equal(entry.integrity, pin.integrity, entry.version)
			assert.equal(entry.shasum, pin.shasum, entry.version)
			assert.equal(entry.tarballVerified, true, entry.version)
			assert.equal(entry.evidenceComplete, true, entry.version)
			assert.equal(entry.truncated, false, entry.version)
			assert.equal(entry.diagnostics, 0, entry.version)
			assert.equal(entry.droppedItems, 0, entry.version)
			for (const [category, value] of Object.entries(entry.categories)) {
				assert.equal(value.matched + value.missing + value.mismatched, value.total, `${entry.version}/${category}`)
				assert.equal(
					value.coverage,
					value.total === 0 ? 100 : Number(((value.matched / value.total) * 100).toFixed(2)),
					`${entry.version}/${category}`
				)
			}
		}
		assert.equal(strictMatrixFailed(snapshot), false)
		const rc14 = snapshot.versions[0]!
		assert.equal(rc14.categories.events.coverage, 100)
	})

	it('strict CLI mode requires tarballs', () => {
		assert.throws(() => runCli(['--installs', 'somewhere', '--strict']), /--strict requires --tarballs/)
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
