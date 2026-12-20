import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'

const repoRoot = resolve(fileURLToPath(new URL('.', import.meta.url)), '../../..')
const inventoryScript = join(repoRoot, 'scripts/compatibility/inventory.ts')
const fixturePath = join(repoRoot, 'scripts/compatibility/__tests__/fixtures/inventory-7.2.4.json')

interface InventoryOutput {
	target: string
	counts: { upstreamExports: number; localExports: number; missing: number; extra: number }
	classification: {
		missingPublicContract: { items: Array<{ name: string; origin: string }> }
		localOnlyExports: { items: Array<{ name: string; origin: string }> }
	}
}

const runInventory = (upstreamPkg: string, write: boolean): InventoryOutput => {
	const args = [inventoryScript, '--upstream', upstreamPkg]
	if (write) args.push('--write')
	return JSON.parse(execFileSync(process.execPath, args, { encoding: 'utf8' })) as InventoryOutput
}

const runInventoryExpectFailure = (upstreamPkg: string): string => {
	try {
		execFileSync(process.execPath, [inventoryScript, '--upstream', upstreamPkg, '--write'], { encoding: 'utf8' })
	} catch (error) {
		return String((error as { stderr?: unknown }).stderr ?? error)
	}
	throw new Error('inventory run unexpectedly succeeded')
}

/** A minimal unpacked baileys-shaped package. Declaration and runtime siblings disagree on purpose. */
const makeSyntheticPackage = (dir: string, version: string): string => {
	const pkg = join(dir, 'package')
	mkdirSync(join(pkg, 'lib/Types'), { recursive: true })
	writeFileSync(join(pkg, 'package.json'), `${JSON.stringify({ name: 'baileys', version })}\n`)
	writeFileSync(join(pkg, 'lib/index.d.ts'), "export * from './Types/index.js'\n")
	writeFileSync(join(pkg, 'lib/index.js'), "export * from './Types/index.js'\n")
	writeFileSync(
		join(pkg, 'lib/Types/index.d.ts'),
		"export type BaileysEventMap = { 'test.event': { count: number } }\n"
	)
	writeFileSync(join(pkg, 'lib/Types/index.js'), 'export const runtimeOnlyThing = 1\n')
	return pkg
}

const makeSyntheticPackageFromFiles = (dir: string, files: Record<string, string>): string => {
	const pkg = join(dir, 'package')
	mkdirSync(join(pkg, 'lib/Types'), { recursive: true })
	writeFileSync(join(pkg, 'package.json'), `${JSON.stringify({ name: 'baileys', version: '7.2.4' })}\n`)
	for (const [name, content] of Object.entries(files)) {
		writeFileSync(join(pkg, 'lib/Types', name), content)
	}
	writeFileSync(join(pkg, 'lib/index.d.ts'), "export * from './Types/index.js'\n")
	writeFileSync(join(pkg, 'lib/index.js'), "export * from './Types/index.js'\n")
	return pkg
}

describe('static export inventory', () => {
	it('resolves the declaration sibling ahead of the runtime sibling', () => {
		const dir = mkdtempSync(join(tmpdir(), 'baileyrs-inventory-decl-'))
		try {
			const pkg = makeSyntheticPackage(dir, '7.2.4')
			const output = runInventory(pkg, false)
			const missing = output.classification.missingPublicContract.items.map(item => item.name)
			const extra = output.classification.localOnlyExports.items.map(item => item.name)

			// The shared type-only export is on both sides, so it lands in
			// neither diff. Reading the `.js` sibling instead listed it as
			// local-only and reported the runtime-only name as missing.
			assert.equal(output.counts.upstreamExports, 1)
			assert.equal(missing.includes('BaileysEventMap'), false)
			assert.equal(extra.includes('BaileysEventMap'), false)
			assert.equal(missing.includes('runtimeOnlyThing'), false)
		} finally {
			rmSync(dir, { recursive: true, force: true })
		}
	})

	it('collects exported async functions on both sides, and only exported ones', () => {
		const dir = mkdtempSync(join(tmpdir(), 'baileyrs-inventory-async-'))
		try {
			const pkg = makeSyntheticPackage(dir, '7.2.4')
			// promiseTimeout and getMediaKeys are `export async function` on the
			// local side; extractBuiltInMetadata is a local async function that
			// is never exported, so collecting it would be a false positive.
			writeFileSync(
				join(pkg, 'lib/Types/index.d.ts'),
				[
					"export type BaileysEventMap = { 'test.event': { count: number } }",
					'export declare function promiseTimeout<T>(ms: number): Promise<T>',
					'export declare async function getMediaKeys(): Promise<void>',
					'export declare function extractBuiltInMetadata(): Promise<void>',
					'export declare function asyncOnlyMissing(): Promise<void>'
				].join('\n')
			)
			const output = runInventory(pkg, false)
			const missing = output.classification.missingPublicContract.items.map(item => item.name)
			const extra = output.classification.localOnlyExports.items.map(item => item.name)

			assert.equal(missing.includes('promiseTimeout'), false)
			assert.equal(missing.includes('getMediaKeys'), false)
			assert.equal(extra.includes('promiseTimeout'), false)
			assert.equal(extra.includes('getMediaKeys'), false)
			assert.equal(missing.includes('extractBuiltInMetadata'), true)
			assert.equal(missing.includes('asyncOnlyMissing'), true)
		} finally {
			rmSync(dir, { recursive: true, force: true })
		}
	})

	it('collects export type { ... } re-exports, and only exported names', () => {
		const dir = mkdtempSync(join(tmpdir(), 'baileyrs-inventory-type-'))
		try {
			const pkg = join(dir, 'package')
			mkdirSync(join(pkg, 'lib/Types'), { recursive: true })
			writeFileSync(join(pkg, 'package.json'), `${JSON.stringify({ name: 'baileys', version: '7.2.4' })}\n`)
			writeFileSync(join(pkg, 'lib/index.d.ts'), "export * from './Types/index.js'\n")
			writeFileSync(join(pkg, 'lib/index.js'), "export * from './Types/index.js'\n")
			writeFileSync(
				join(pkg, 'lib/Types/Map.d.ts'),
				[
					'export type EventMapAlias = { count: number }',
					'type PrivateThing = { secret: string }',
					'export type HostMutex = { lock: boolean }'
				].join('\n')
			)
			writeFileSync(
				join(pkg, 'lib/Types/index.d.ts'),
				[
					"export type BaileysEventMap = { 'test.event': { count: number } }",
					"export type { EventMapAlias } from './Map.js'",
					'export { type BaileysEventMap as InlineAlias }',
					"export type { HostMutex } from './Map.js'"
				].join('\n')
			)
			writeFileSync(join(pkg, 'lib/Types/index.js'), 'export const runtimeOnlyThing = 1\n')
			const output = runInventory(pkg, false)
			const missing = output.classification.missingPublicContract.items.map(item => item.name)

			// Both type-only spellings are collected on the upstream side.
			// HostMutex exists locally only as a never-exported type, so it
			// stays missing: collecting it would be a false positive.
			assert.equal(output.counts.upstreamExports, 4)
			assert.equal(missing.includes('BaileysEventMap'), false)
			assert.equal(missing.includes('EventMapAlias'), true)
			assert.equal(missing.includes('InlineAlias'), true)
			assert.equal(missing.includes('HostMutex'), true)
		} finally {
			rmSync(dir, { recursive: true, force: true })
		}
	})

	it('attributes named re-exports to the defining module without expanding it', () => {
		const dir = mkdtempSync(join(tmpdir(), 'baileyrs-inventory-origin-'))
		try {
			const pkg = join(dir, 'package')
			mkdirSync(join(pkg, 'lib/Types'), { recursive: true })
			writeFileSync(join(pkg, 'package.json'), `${JSON.stringify({ name: 'baileys', version: '7.2.4' })}\n`)
			writeFileSync(join(pkg, 'lib/index.d.ts'), "export * from './Types/index.js'\n")
			writeFileSync(join(pkg, 'lib/index.js'), "export * from './Types/index.js'\n")
			writeFileSync(
				join(pkg, 'lib/Types/Map.d.ts'),
				[
					'export type EventMapAlias = { count: number }',
					'export declare function realFn(): void',
					'export type UnreexportedThing = { secret: string }'
				].join('\n')
			)
			writeFileSync(
				join(pkg, 'lib/Types/Barrel.d.ts'),
				["export type { EventMapAlias } from './Map.js'", "export { realFn as chainedFn } from './Map.js'"].join('\n')
			)
			writeFileSync(
				join(pkg, 'lib/Types/index.d.ts'),
				[
					"export type BaileysEventMap = { 'test.event': { count: number } }",
					"export { type EventMapAlias } from './Barrel.js'",
					"export { realFn as aliasedFn } from './Map.js'",
					"export { MissingThing } from './Map.js'"
				].join('\n')
			)
			writeFileSync(join(pkg, 'lib/Types/index.js'), 'export const runtimeOnlyThing = 1\n')
			const output = runInventory(pkg, false)
			const missing = new Map(output.classification.missingPublicContract.items.map(item => [item.name, item.origin]))

			// Only the selected re-exports count: the unreexported sibling and the
			// pre-alias name stay out, so resolving one symbol never expands the module.
			assert.equal(output.counts.upstreamExports, 3)
			assert.equal(missing.has('UnreexportedThing'), false)
			assert.equal(missing.has('realFn'), false)
			// Origins follow the symbol through direct, aliased and chained re-exports.
			assert.equal(missing.get('EventMapAlias'), 'Types/Map.d.ts')
			assert.equal(missing.get('aliasedFn'), 'Types/Map.d.ts')
			assert.equal(missing.get('chainedFn'), undefined)
			// A re-export of a name the target module does not have is not a
			// proven export, so it stays out instead of falling back to the barrel.
			assert.equal(missing.has('MissingThing'), false)
		} finally {
			rmSync(dir, { recursive: true, force: true })
		}
	})

	it('fails on a wrong upstream version before writing the fixture', () => {
		const dir = mkdtempSync(join(tmpdir(), 'baileyrs-inventory-version-'))
		try {
			const pkg = makeSyntheticPackage(dir, '7.0.0')
			const before = readFileSync(fixturePath, 'utf8')

			const stderr = runInventoryExpectFailure(pkg)

			assert.match(stderr, /baileys@7\.2\.4/)
			assert.equal(readFileSync(fixturePath, 'utf8'), before)
		} finally {
			rmSync(dir, { recursive: true, force: true })
		}
	})

	it('fails on a missing entry declaration before writing the fixture', () => {
		const dir = mkdtempSync(join(tmpdir(), 'baileyrs-inventory-entry-'))
		try {
			const pkg = join(dir, 'package')
			mkdirSync(join(pkg, 'lib'), { recursive: true })
			writeFileSync(join(pkg, 'package.json'), '{"name":"baileys","version":"7.2.4"}\n')
			const before = readFileSync(fixturePath, 'utf8')

			const stderr = runInventoryExpectFailure(pkg)

			assert.match(stderr, /lib\/index\.d\.ts/)
			assert.equal(readFileSync(fixturePath, 'utf8'), before)
		} finally {
			rmSync(dir, { recursive: true, force: true })
		}
	})

	it('counts a direct default export on both sides', () => {
		const dir = mkdtempSync(join(tmpdir(), 'baileyrs-inventory-default-'))
		try {
			const pkg = join(dir, 'package')
			mkdirSync(join(pkg, 'lib'), { recursive: true })
			writeFileSync(join(pkg, 'package.json'), `${JSON.stringify({ name: 'baileys', version: '7.2.4' })}\n`)
			writeFileSync(
				join(pkg, 'lib/index.d.ts'),
				[
					"export type BaileysEventMap = { 'test.event': { count: number } }",
					'declare function makeThing(): void',
					'export default makeThing'
				].join('\n')
			)
			const output = runInventory(pkg, false)
			const missing = output.classification.missingPublicContract.items.map(item => item.name)
			const extra = output.classification.localOnlyExports.items.map(item => item.name)

			assert.equal(output.counts.upstreamExports, 2)
			assert.equal(missing.includes('default'), false)
			assert.equal(extra.includes('default'), false)
		} finally {
			rmSync(dir, { recursive: true, force: true })
		}
	})

	it('does not fabricate exports from comments or literals', () => {
		const dir = mkdtempSync(join(tmpdir(), 'baileyrs-inventory-comments-'))
		try {
			const pkg = join(dir, 'package')
			mkdirSync(join(pkg, 'lib/Types'), { recursive: true })
			writeFileSync(join(pkg, 'package.json'), `${JSON.stringify({ name: 'baileys', version: '7.2.4' })}\n`)
			writeFileSync(join(pkg, 'lib/index.d.ts'), "export * from './Types/index.js'\n")
			writeFileSync(join(pkg, 'lib/index.js'), "export * from './Types/index.js'\n")
			writeFileSync(
				join(pkg, 'lib/Types/index.d.ts'),
				[
					"export type BaileysEventMap = { 'test.event': { count: number }; literal: 'export const fakeLiteral = 1' }",
					'// export type FakeComment = { secret: string }',
					'/* export declare function fakeCommentFn(): void */',
					'export declare function realFn(): void'
				].join('\n')
			)
			const output = runInventory(pkg, false)
			const missing = output.classification.missingPublicContract.items.map(item => item.name)

			assert.equal(output.counts.upstreamExports, 2)
			assert.equal(missing.includes('realFn'), true)
			assert.equal(missing.includes('FakeComment'), false)
			assert.equal(missing.includes('fakeCommentFn'), false)
			assert.equal(missing.includes('fakeLiteral'), false)
		} finally {
			rmSync(dir, { recursive: true, force: true })
		}
	})

	it('counts a namespace re-export as one name without expanding its module', () => {
		const dir = mkdtempSync(join(tmpdir(), 'baileyrs-inventory-namespace-'))
		try {
			const pkg = join(dir, 'package')
			mkdirSync(join(pkg, 'lib/Types'), { recursive: true })
			writeFileSync(join(pkg, 'package.json'), `${JSON.stringify({ name: 'baileys', version: '7.2.4' })}\n`)
			writeFileSync(join(pkg, 'lib/index.d.ts'), "export * from './Types/index.js'\n")
			writeFileSync(join(pkg, 'lib/index.js'), "export * from './Types/index.js'\n")
			writeFileSync(
				join(pkg, 'lib/Types/Map.d.ts'),
				[
					'export type ZedAlpha = { a: number }',
					'export type ZedBeta = { b: number }',
					'export declare function zedFn(): void'
				].join('\n')
			)
			writeFileSync(
				join(pkg, 'lib/Types/index.d.ts'),
				["export type BaileysEventMap = { 'test.event': { count: number } }", "export * as ZedNs from './Map.js'"].join(
					'\n'
				)
			)
			writeFileSync(join(pkg, 'lib/Types/index.js'), 'export const runtimeOnlyThing = 1\n')
			const output = runInventory(pkg, false)
			const missing = new Map(output.classification.missingPublicContract.items.map(item => [item.name, item.origin]))

			assert.equal(output.counts.upstreamExports, 2)
			assert.equal(missing.get('ZedNs'), 'Types/Map.d.ts')
			assert.equal(missing.has('ZedAlpha'), false)
			assert.equal(missing.has('ZedBeta'), false)
			assert.equal(missing.has('zedFn'), false)
		} finally {
			rmSync(dir, { recursive: true, force: true })
		}
	})

	it('fails on a nonexistent upstream directory before writing the fixture', () => {
		const before = readFileSync(fixturePath, 'utf8')

		const stderr = runInventoryExpectFailure(join(repoRoot, 'scripts/compatibility/__tests__/fixtures/no-such-package'))

		assert.match(stderr, /package\.json/)
		assert.equal(readFileSync(fixturePath, 'utf8'), before)
	})

	it('does not re-export a default through a simple star', () => {
		const dir = mkdtempSync(join(tmpdir(), 'baileyrs-inventory-star-default-'))
		try {
			const pkg = makeSyntheticPackageFromFiles(dir, {
				'index.d.ts': "export type BaileysEventMap = { 'test.event': { count: number } }\nexport * from './leaf.js'\n",
				'leaf.d.ts':
					'export declare const realThing: number\ndeclare function makeThing(): void\nexport default makeThing\n'
			})
			const output = runInventory(pkg, false)
			const missing = output.classification.missingPublicContract.items.map(item => item.name)
			const extra = output.classification.localOnlyExports.items.map(item => item.name)

			// Star expansion carries named exports only. The local explicit
			// default has no upstream counterpart, so it lands in local-only.
			assert.equal(output.counts.upstreamExports, 2)
			assert.equal(missing.includes('realThing'), true)
			assert.equal(extra.includes('default'), true)
		} finally {
			rmSync(dir, { recursive: true, force: true })
		}
	})

	it('does not re-export a default through a transitive star', () => {
		const dir = mkdtempSync(join(tmpdir(), 'baileyrs-inventory-star-transitive-'))
		try {
			const pkg = makeSyntheticPackageFromFiles(dir, {
				'index.d.ts': "export type BaileysEventMap = { 'test.event': { count: number } }\nexport * from './mid.js'\n",
				'mid.d.ts': "export * from './leaf.js'\n",
				'leaf.d.ts':
					'export declare const realThing: number\ndeclare function makeThing(): void\nexport default makeThing\n'
			})
			const output = runInventory(pkg, false)
			const missing = output.classification.missingPublicContract.items.map(item => item.name)
			const extra = output.classification.localOnlyExports.items.map(item => item.name)

			assert.equal(output.counts.upstreamExports, 2)
			assert.equal(missing.includes('realThing'), true)
			assert.equal(extra.includes('default'), true)
		} finally {
			rmSync(dir, { recursive: true, force: true })
		}
	})

	it('collects an explicit default alias with its defining origin', () => {
		const dir = mkdtempSync(join(tmpdir(), 'baileyrs-inventory-default-alias-'))
		try {
			const pkg = makeSyntheticPackageFromFiles(dir, {
				'index.d.ts':
					"export type BaileysEventMap = { 'test.event': { count: number } }\nexport { default as leafDefault } from './leaf.js'\n",
				'leaf.d.ts': 'declare function makeThing(): void\nexport default makeThing\n'
			})
			const output = runInventory(pkg, false)
			const missing = new Map(output.classification.missingPublicContract.items.map(item => [item.name, item.origin]))

			assert.equal(output.counts.upstreamExports, 2)
			assert.equal(missing.get('leafDefault'), 'Types/leaf.d.ts')
			assert.equal(missing.has('default'), false)
		} finally {
			rmSync(dir, { recursive: true, force: true })
		}
	})

	it('keeps an explicit export ahead of an earlier star with the same name', () => {
		const dir = mkdtempSync(join(tmpdir(), 'baileyrs-inventory-explicit-precedence-'))
		try {
			const pkg = makeSyntheticPackageFromFiles(dir, {
				'index.d.ts': [
					"export * from './leaf.js'",
					"export type BaileysEventMap = { 'test.event': { count: number } }",
					'export declare const sharedThing: number'
				].join('\n'),
				'leaf.d.ts': 'export declare const sharedThing: string\nexport declare const leafOnly: number\n'
			})
			const output = runInventory(pkg, false)
			const missing = new Map(output.classification.missingPublicContract.items.map(item => [item.name, item.origin]))

			assert.equal(output.counts.upstreamExports, 3)
			assert.equal(missing.get('sharedThing'), 'Types/index.d.ts')
			assert.equal(missing.has('leafOnly'), true)
		} finally {
			rmSync(dir, { recursive: true, force: true })
		}
	})

	it('does not count a name brought in by two conflicting stars', () => {
		const dir = mkdtempSync(join(tmpdir(), 'baileyrs-inventory-star-conflict-'))
		try {
			const pkg = makeSyntheticPackageFromFiles(dir, {
				'index.d.ts': [
					"export type BaileysEventMap = { 'test.event': { count: number } }",
					"export * from './left.js'",
					"export * from './right.js'"
				].join('\n'),
				'left.d.ts': 'export declare const clashingThing: string\n',
				'right.d.ts': 'export declare const clashingThing: number\n'
			})
			const output = runInventory(pkg, false)
			const missing = output.classification.missingPublicContract.items.map(item => item.name)

			// An ambiguous star binding is not certain parity, so the name
			// stays out of the collected set instead of keeping the first origin.
			assert.equal(output.counts.upstreamExports, 1)
			assert.equal(missing.includes('clashingThing'), false)
		} finally {
			rmSync(dir, { recursive: true, force: true })
		}
	})

	it('does not fabricate exports from generic parameter lists', () => {
		const dir = mkdtempSync(join(tmpdir(), 'baileyrs-inventory-generics-'))
		try {
			const pkg = makeSyntheticPackageFromFiles(dir, {
				'index.d.ts': "export * from './leaf.js'\n",
				'leaf.d.ts': [
					'export declare const wrap: <K, V>(value: K) => V;',
					'export declare function plain<K, V>(x: K): V;',
					'export type Pair<K, V> = { k: K; v: V };'
				].join('\n')
			})
			const output = runInventory(pkg, false)
			const missing = output.classification.missingPublicContract.items.map(item => item.name)

			assert.equal(output.counts.upstreamExports, 3)
			assert.equal(missing.includes('K'), false)
			assert.equal(missing.includes('V'), false)
			assert.equal(missing.includes('wrap'), true)
		} finally {
			rmSync(dir, { recursive: true, force: true })
		}
	})

	it('does not let one sibling barrel shadow the star of another', () => {
		const dir = mkdtempSync(join(tmpdir(), 'baileyrs-inventory-sibling-barrels-'))
		try {
			const pkg = makeSyntheticPackageFromFiles(dir, {
				'index.d.ts': [
					"export type BaileysEventMap = { 'test.event': { count: number } }",
					"export * from './barrelA.js'",
					"export * from './barrelB.js'"
				].join('\n'),
				'barrelA.d.ts': "export { thing } from './leafA.js'\n",
				'leafA.d.ts': 'export declare const thing: string;\n',
				'barrelB.d.ts': "export * from './leafB.js'\n",
				'leafB.d.ts': 'export declare const thing: number;\n'
			})
			const output = runInventory(pkg, false)
			const missing = output.classification.missingPublicContract.items.map(item => item.name)

			// Both barrels are stars at this level, so neither binding wins.
			assert.equal(output.counts.upstreamExports, 1)
			assert.equal(missing.includes('thing'), false)
		} finally {
			rmSync(dir, { recursive: true, force: true })
		}
	})

	it('resolves a star cycle the same way in both orders', () => {
		for (const order of [
			["export * from './c1.js'", "export * from './c2.js'"],
			["export * from './c2.js'", "export * from './c1.js'"]
		]) {
			const dir = mkdtempSync(join(tmpdir(), 'baileyrs-inventory-star-cycle-'))
			try {
				const pkg = makeSyntheticPackageFromFiles(dir, {
					'index.d.ts': order.join('\n'),
					'c1.d.ts': "export * from './c2.js'\nexport declare const cx: string;\n",
					'c2.d.ts': "export * from './c1.js'\n"
				})
				const output = runInventory(pkg, false)
				const missing = output.classification.missingPublicContract.items.map(item => item.name)

				assert.equal(output.counts.upstreamExports, 1)
				assert.equal(missing.includes('cx'), true)
			} finally {
				rmSync(dir, { recursive: true, force: true })
			}
		}
	})

	it('propagates a child star conflict past a sibling barrel', () => {
		const dir = mkdtempSync(join(tmpdir(), 'baileyrs-inventory-child-conflict-'))
		try {
			const pkg = makeSyntheticPackageFromFiles(dir, {
				'index.d.ts': [
					"export type BaileysEventMap = { 'test.event': { count: number } }",
					"export * from './barrelA.js'",
					"export * from './barrelB.js'"
				].join('\n'),
				'barrelA.d.ts': "export * from './leafL.js'\nexport * from './leafR.js'\n",
				'barrelB.d.ts': "export * from './leafL.js'\n",
				'leafL.d.ts': 'export declare const x: string;\n',
				'leafR.d.ts': 'export declare const x: number;\n'
			})
			const output = runInventory(pkg, false)
			const missing = output.classification.missingPublicContract.items.map(item => item.name)

			// barrelA already conflicts on x, so x is ambiguous at the entry
			// even though barrelB alone would resolve it.
			assert.equal(output.counts.upstreamExports, 1)
			assert.equal(missing.includes('x'), false)
		} finally {
			rmSync(dir, { recursive: true, force: true })
		}
	})

	it('lets an explicit entry export prevail over a child star conflict', () => {
		const dir = mkdtempSync(join(tmpdir(), 'baileyrs-inventory-child-conflict-explicit-'))
		try {
			const pkg = makeSyntheticPackageFromFiles(dir, {
				'index.d.ts': [
					"export type BaileysEventMap = { 'test.event': { count: number } }",
					"export * from './barrelA.js'",
					"export * from './barrelB.js'",
					'export declare const x: boolean;'
				].join('\n'),
				'barrelA.d.ts': "export * from './leafL.js'\nexport * from './leafR.js'\n",
				'barrelB.d.ts': "export * from './leafL.js'\n",
				'leafL.d.ts': 'export declare const x: string;\n',
				'leafR.d.ts': 'export declare const x: number;\n'
			})
			const output = runInventory(pkg, false)
			const missing = new Map(output.classification.missingPublicContract.items.map(item => [item.name, item.origin]))

			assert.equal(output.counts.upstreamExports, 2)
			assert.equal(missing.get('x'), 'Types/index.d.ts')
		} finally {
			rmSync(dir, { recursive: true, force: true })
		}
	})

	it('counts one binding reached through two different paths once', () => {
		const dir = mkdtempSync(join(tmpdir(), 'baileyrs-inventory-two-paths-'))
		try {
			const pkg = makeSyntheticPackageFromFiles(dir, {
				'index.d.ts': [
					"export type BaileysEventMap = { 'test.event': { count: number } }",
					"export * from './midA.js'",
					"export * from './midB.js'"
				].join('\n'),
				'midA.d.ts': "export { thing } from './leaf.js'\n",
				'midB.d.ts': "export * from './leaf.js'\n",
				'leaf.d.ts': 'export declare const thing: string;\n'
			})
			const output = runInventory(pkg, false)
			const missing = new Map(output.classification.missingPublicContract.items.map(item => [item.name, item.origin]))

			assert.equal(output.counts.upstreamExports, 2)
			assert.equal(missing.get('thing'), 'Types/leaf.d.ts')
		} finally {
			rmSync(dir, { recursive: true, force: true })
		}
	})

	it('fails when a reachable star target does not resolve', () => {
		const dir = mkdtempSync(join(tmpdir(), 'baileyrs-inventory-unresolved-star-'))
		try {
			const pkg = makeSyntheticPackageFromFiles(dir, {
				'index.d.ts': "export type BaileysEventMap = { 'test.event': { count: number } }\nexport * from './gone.js'\n"
			})
			const before = readFileSync(fixturePath, 'utf8')

			const stderr = runInventoryExpectFailure(pkg)

			assert.match(stderr, /unresolved/)
			assert.equal(readFileSync(fixturePath, 'utf8'), before)
		} finally {
			rmSync(dir, { recursive: true, force: true })
		}
	})

	it('ignores an unresolved import that no export depends on', () => {
		const dir = mkdtempSync(join(tmpdir(), 'baileyrs-inventory-unresolved-import-'))
		try {
			const pkg = makeSyntheticPackageFromFiles(dir, {
				'index.d.ts': [
					"import type { Whatever } from './gone.js'",
					"export type BaileysEventMap = { 'test.event': { count: number } }",
					"export * from './leaf.js'"
				].join('\n'),
				'leaf.d.ts': 'export declare const realThing: number;\n'
			})
			const output = runInventory(pkg, false)
			const missing = output.classification.missingPublicContract.items.map(item => item.name)

			assert.equal(output.counts.upstreamExports, 2)
			assert.equal(missing.includes('realThing'), true)
		} finally {
			rmSync(dir, { recursive: true, force: true })
		}
	})

	it('does not count a re-export of a name the target module lacks', () => {
		const dir = mkdtempSync(join(tmpdir(), 'baileyrs-inventory-missing-reexport-'))
		try {
			const pkg = makeSyntheticPackageFromFiles(dir, {
				'index.d.ts': [
					"export type BaileysEventMap = { 'test.event': { count: number } }",
					"export { missing as x } from './present.js'"
				].join('\n'),
				'present.d.ts': 'export declare const present: string;\n'
			})
			const output = runInventory(pkg, false)
			const missing = output.classification.missingPublicContract.items.map(item => item.name)

			// The target module exists but has no such binding, so x is not a
			// proven export of the entry.
			assert.equal(output.counts.upstreamExports, 1)
			assert.equal(missing.includes('x'), false)
		} finally {
			rmSync(dir, { recursive: true, force: true })
		}
	})

	it('does not count an alias into an ambiguous barrel', () => {
		const dir = mkdtempSync(join(tmpdir(), 'baileyrs-inventory-ambiguous-alias-'))
		try {
			const pkg = makeSyntheticPackageFromFiles(dir, {
				'index.d.ts': [
					"export type BaileysEventMap = { 'test.event': { count: number } }",
					"export { x as y } from './ambiguous-barrel.js'"
				].join('\n'),
				'ambiguous-barrel.d.ts': "export * from './leafL.js'\nexport * from './leafR.js'\n",
				'leafL.d.ts': 'export declare const x: string;\n',
				'leafR.d.ts': 'export declare const x: number;\n'
			})
			const output = runInventory(pkg, false)
			const missing = output.classification.missingPublicContract.items.map(item => item.name)

			// The barrel's x is ambiguous, so the alias cannot prove y.
			assert.equal(output.counts.upstreamExports, 1)
			assert.equal(missing.includes('y'), false)
		} finally {
			rmSync(dir, { recursive: true, force: true })
		}
	})

	it('keeps a cycle with a conflicting leaf ambiguous in both star orders', () => {
		for (const order of [
			["export * from './a.js'", "export * from './branch.js'"],
			["export * from './branch.js'", "export * from './a.js'"]
		]) {
			const dir = mkdtempSync(join(tmpdir(), 'baileyrs-inventory-cycle-conflict-'))
			try {
				const pkg = makeSyntheticPackageFromFiles(dir, {
					'index.d.ts': ["export type BaileysEventMap = { 'test.event': { count: number } }", ...order].join('\n'),
					'a.d.ts': "export * from './b.js'\nexport declare const x: number;\n",
					'b.d.ts': "export * from './a.js'\nexport * from './leaf.js'\n",
					'branch.d.ts': "export * from './b.js'\n",
					'leaf.d.ts': 'export declare const x: string;\n'
				})
				const output = runInventory(pkg, false)
				const missing = output.classification.missingPublicContract.items.map(item => item.name)

				// Through the cycle, x can reach the entry as a's binding and
				// as leaf's different binding, so neither order proves x.
				assert.equal(output.counts.upstreamExports, 1)
				assert.equal(missing.includes('x'), false)
			} finally {
				rmSync(dir, { recursive: true, force: true })
			}
		}
	})

	it('keeps a default-expression binding apart from the named binding', () => {
		const dir = mkdtempSync(join(tmpdir(), 'baileyrs-inventory-default-expression-'))
		try {
			const pkg = makeSyntheticPackageFromFiles(dir, {
				'index.d.ts': [
					"export type BaileysEventMap = { 'test.event': { count: number } }",
					"export * from './barrelA.js'",
					"export * from './barrelB.js'"
				].join('\n'),
				'barrelA.d.ts': "export { default as x } from './leaf.js'\n",
				'barrelB.d.ts': "export { foo as x } from './leaf.js'\n",
				'leaf.d.ts': 'export declare const foo: string;\nexport default foo;\n'
			})
			const output = runInventory(pkg, false)
			const missing = output.classification.missingPublicContract.items.map(item => item.name)

			// `export default foo` is its own binding, distinct from the
			// named foo binding, so x is ambiguous at the entry.
			assert.equal(output.counts.upstreamExports, 1)
			assert.equal(missing.includes('x'), false)
		} finally {
			rmSync(dir, { recursive: true, force: true })
		}
	})

	it('counts one default-expression reached by two paths once', () => {
		const dir = mkdtempSync(join(tmpdir(), 'baileyrs-inventory-default-diamond-'))
		try {
			const pkg = makeSyntheticPackageFromFiles(dir, {
				'index.d.ts': [
					"export type BaileysEventMap = { 'test.event': { count: number } }",
					"export * from './barrelA.js'",
					"export * from './barrelB.js'"
				].join('\n'),
				'barrelA.d.ts': "export { default as x } from './leaf.js'\n",
				'barrelB.d.ts': "export { default as x } from './leaf.js'\n",
				'leaf.d.ts': 'export declare const foo: string;\nexport default foo;\n'
			})
			const output = runInventory(pkg, false)
			const missing = new Map(output.classification.missingPublicContract.items.map(item => [item.name, item.origin]))

			assert.equal(output.counts.upstreamExports, 2)
			assert.equal(missing.get('x'), 'Types/leaf.d.ts')
		} finally {
			rmSync(dir, { recursive: true, force: true })
		}
	})

	it('collects a re-export from an already-resolved ambient module', () => {
		const dir = mkdtempSync(join(tmpdir(), 'baileyrs-inventory-ambient-'))
		try {
			const pkg = join(dir, 'package')
			mkdirSync(join(pkg, 'lib/Types'), { recursive: true })
			writeFileSync(join(pkg, 'package.json'), `${JSON.stringify({ name: 'baileys', version: '7.2.4' })}\n`)
			writeFileSync(
				join(pkg, 'lib/index.d.ts'),
				[
					'/// <reference path="./ambient.d.ts" />',
					"export type BaileysEventMap = { 'test.event': { count: number } }",
					"export { ambThing } from 'ambient-pkg';",
					"export * from './Types/leaf.js';"
				].join('\n')
			)
			writeFileSync(
				join(pkg, 'lib/ambient.d.ts'),
				"declare module 'ambient-pkg' {\n  export const ambThing: number;\n}\n"
			)
			writeFileSync(join(pkg, 'lib/Types/leaf.d.ts'), 'export declare const leafThing: number;\n')
			const output = runInventory(pkg, false)
			const missing = output.classification.missingPublicContract.items.map(item => item.name)

			assert.equal(output.counts.upstreamExports, 3)
			assert.equal(missing.includes('ambThing'), true)
			assert.equal(missing.includes('leafThing'), true)
		} finally {
			rmSync(dir, { recursive: true, force: true })
		}
	})

	it('fails when an entry holds more than one ambient module', () => {
		const dir = mkdtempSync(join(tmpdir(), 'baileyrs-inventory-ambient-many-'))
		try {
			const pkg = join(dir, 'package')
			mkdirSync(join(pkg, 'lib'), { recursive: true })
			writeFileSync(join(pkg, 'package.json'), `${JSON.stringify({ name: 'baileys', version: '7.2.4' })}\n`)
			writeFileSync(
				join(pkg, 'lib/index.d.ts'),
				["declare module 'one' { export const a: number; }", "declare module 'two' { export const b: number; }"].join(
					'\n'
				)
			)
			const before = readFileSync(fixturePath, 'utf8')

			const stderr = runInventoryExpectFailure(pkg)

			assert.match(stderr, /ambient|external module/)
			assert.equal(readFileSync(fixturePath, 'utf8'), before)
		} finally {
			rmSync(dir, { recursive: true, force: true })
		}
	})

	it('does not count a local export of a missing imported binding', () => {
		const dir = mkdtempSync(join(tmpdir(), 'baileyrs-inventory-import-missing-'))
		try {
			const pkg = makeSyntheticPackageFromFiles(dir, {
				'index.d.ts': [
					"import { missing, present } from './present.js';",
					"export type BaileysEventMap = { 'test.event': { count: number } }",
					'export { missing as x };'
				].join('\n'),
				'present.d.ts': 'export declare const present: string;\n'
			})
			const output = runInventory(pkg, false)
			const missing = output.classification.missingPublicContract.items.map(item => item.name)

			// Neither the unproven re-export nor the unused import is a
			// proven export of the entry.
			assert.equal(output.counts.upstreamExports, 1)
			assert.equal(missing.includes('x'), false)
			assert.equal(missing.includes('present'), false)
		} finally {
			rmSync(dir, { recursive: true, force: true })
		}
	})

	it('does not count a local export of an ambiguous imported binding', () => {
		const dir = mkdtempSync(join(tmpdir(), 'baileyrs-inventory-import-ambiguous-'))
		try {
			const pkg = makeSyntheticPackageFromFiles(dir, {
				'index.d.ts': [
					"import { x } from './ambiguous-barrel.js';",
					"export type BaileysEventMap = { 'test.event': { count: number } }",
					'export { x as y };'
				].join('\n'),
				'ambiguous-barrel.d.ts': "export * from './leafL.js'\nexport * from './leafR.js'\n",
				'leafL.d.ts': 'export declare const x: string;\n',
				'leafR.d.ts': 'export declare const x: number;\n'
			})
			const output = runInventory(pkg, false)
			const missing = output.classification.missingPublicContract.items.map(item => item.name)

			assert.equal(output.counts.upstreamExports, 1)
			assert.equal(missing.includes('y'), false)
		} finally {
			rmSync(dir, { recursive: true, force: true })
		}
	})

	it('counts local exports of imported bindings resolved through one binding', () => {
		const dir = mkdtempSync(join(tmpdir(), 'baileyrs-inventory-import-valid-'))
		try {
			const pkg = makeSyntheticPackageFromFiles(dir, {
				'index.d.ts': [
					"import { thing } from './leaf.js';",
					"import * as ns from './leaf.js';",
					"import leafDefault from './leafdef.js';",
					"export type BaileysEventMap = { 'test.event': { count: number } }",
					'export { thing as renamed, ns as leafNs, leafDefault as defX };'
				].join('\n'),
				'leaf.d.ts': 'export declare const thing: string;\n',
				'leafdef.d.ts': 'export declare const foo: string;\nexport default foo;\n'
			})
			const output = runInventory(pkg, false)
			const missing = new Map(output.classification.missingPublicContract.items.map(item => [item.name, item.origin]))

			assert.equal(output.counts.upstreamExports, 4)
			assert.equal(missing.get('renamed'), 'Types/leaf.d.ts')
			assert.equal(missing.get('leafNs'), 'Types/leaf.d.ts')
			assert.equal(missing.get('defX'), 'Types/leafdef.d.ts')
		} finally {
			rmSync(dir, { recursive: true, force: true })
		}
	})

	it('counts one alias-default binding reached through two paths once', () => {
		const dir = mkdtempSync(join(tmpdir(), 'baileyrs-inventory-alias-default-'))
		try {
			const pkg = makeSyntheticPackageFromFiles(dir, {
				'index.d.ts': [
					"export type BaileysEventMap = { 'test.event': { count: number } }",
					"export * from './barrelA.js'",
					"export * from './barrelB.js'"
				].join('\n'),
				'barrelA.d.ts': "export { default as x } from './leaf.js'\n",
				'barrelB.d.ts': "export { foo as x } from './leaf.js'\n",
				'leaf.d.ts': 'export declare const foo: string;\nexport { foo as default };\n'
			})
			const output = runInventory(pkg, false)
			const missing = new Map(output.classification.missingPublicContract.items.map(item => [item.name, item.origin]))

			// `export { foo as default }` aliases the foo binding itself, so
			// both paths reach one binding.
			assert.equal(output.counts.upstreamExports, 2)
			assert.equal(missing.get('x'), 'Types/leaf.d.ts')
		} finally {
			rmSync(dir, { recursive: true, force: true })
		}
	})

	it('keeps both origins of a merged ambient module', () => {
		const dir = mkdtempSync(join(tmpdir(), 'baileyrs-inventory-ambient-merged-'))
		try {
			const pkg = join(dir, 'package')
			mkdirSync(join(pkg, 'lib'), { recursive: true })
			writeFileSync(join(pkg, 'package.json'), `${JSON.stringify({ name: 'baileys', version: '7.2.4' })}\n`)
			writeFileSync(
				join(pkg, 'lib/index.d.ts'),
				[
					'/// <reference path="./ambient1.d.ts" />',
					'/// <reference path="./ambient2.d.ts" />',
					"export type BaileysEventMap = { 'test.event': { count: number } }",
					"export { firstThing, secondThing } from 'ambient-pkg';"
				].join('\n')
			)
			writeFileSync(
				join(pkg, 'lib/ambient1.d.ts'),
				"declare module 'ambient-pkg' {\n  export const firstThing: number;\n}\n"
			)
			writeFileSync(
				join(pkg, 'lib/ambient2.d.ts'),
				"declare module 'ambient-pkg' {\n  export const secondThing: number;\n}\n"
			)
			const output = runInventory(pkg, false)
			const missing = new Map(output.classification.missingPublicContract.items.map(item => [item.name, item.origin]))

			assert.equal(output.counts.upstreamExports, 3)
			assert.equal(missing.get('firstThing'), 'ambient1.d.ts')
			assert.equal(missing.get('secondThing'), 'ambient2.d.ts')
		} finally {
			rmSync(dir, { recursive: true, force: true })
		}
	})

	it('keeps two distinct bindings of one leaf apart', () => {
		const dir = mkdtempSync(join(tmpdir(), 'baileyrs-inventory-same-leaf-'))
		try {
			const pkg = makeSyntheticPackageFromFiles(dir, {
				'index.d.ts': [
					"export type BaileysEventMap = { 'test.event': { count: number } }",
					"export * from './midA.js'",
					"export * from './midB.js'"
				].join('\n'),
				'midA.d.ts': "export { thing as shared } from './leaf.js'\n",
				'midB.d.ts': "export * from './leaf.js'\n",
				'leaf.d.ts': 'export declare const thing: string;\nexport declare const shared: number;\n'
			})
			const output = runInventory(pkg, false)
			const missing = output.classification.missingPublicContract.items.map(item => item.name)

			// The two shared bindings share one origin file but are distinct
			// declarations, so shared stays out while thing (one binding) stays in.
			assert.equal(output.counts.upstreamExports, 2)
			assert.equal(missing.includes('shared'), false)
			assert.equal(missing.includes('thing'), true)
		} finally {
			rmSync(dir, { recursive: true, force: true })
		}
	})
})
