/**
 * Static export inventory against a Baileys tarball install.
 *
 * This is the cheap half of the compatibility matrix: it diffs the public
 * export names reachable from each entry declaration without running the
 * declaration auditor. Function, field, and event item diffs still come
 * from the auditor (see scripts/compatibility/version-matrix.ts), whose
 * per-category counts for the pinned 7.2.4 run are folded in below. Run:
 *
 *   node scripts/compatibility/inventory.ts --upstream <pkg-dir> [--write]
 *
 * <pkg-dir> is an unpacked Baileys package (its lib/index.d.ts is the
 * entry). The local side is read from src/index.ts. Output is JSON on
 * stdout, or written to the inventory fixture with --write.
 */

import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const DECLARATION = /(?:export\s+(?:declare\s+)?(?:const|let|var|function|class|enum|interface|type|abstract\s+class)\s+)([A-Za-z_$][\w$]*)/g
const NAMED_EXPORTS = /export\s*\{([^}]+)\}/g
const STAR_EXPORT = /export\s*(?:\*\s*(?:as\s+([A-Za-z_$][\w$]*)\s*)?from\s*['"]([^'"]+)['"])/g

type Collected = Map<string, string>

const collectExports = (
	entryFile: string,
	rootDir: string,
	resolveModule: (fromDir: string, specifier: string) => string | null
): Collected => {
	const seen = new Set<string>()
	const names: Collected = new Map()
	const record = (name: string, file: string): void => {
		const origin = relative(rootDir, file).replaceAll('\\', '/')
		if (!names.has(name)) names.set(name, origin)
	}
	const visit = (file: string): void => {
		const absolute = resolve(file)
		if (seen.has(absolute) || !existsSync(absolute)) return
		seen.add(absolute)
		const text = readFileSync(absolute, 'utf8')
		for (const match of text.matchAll(DECLARATION)) record(match[1]!, absolute)
		for (const match of text.matchAll(NAMED_EXPORTS)) {
			for (const part of match[1]!.split(',')) {
				const cleaned = part.trim().replace(/^type\s+/, '')
				if (!cleaned) continue
				const exported = cleaned.includes(' as ') ? cleaned.split(' as ').pop()!.trim() : cleaned
				if (/^[A-Za-z_$][\w$]*$/.test(exported)) record(exported, absolute)
			}
		}
		for (const match of text.matchAll(STAR_EXPORT)) {
			if (match[1]) record(match[1], absolute)
			const target = resolveModule(dirname(absolute), match[2]!)
			if (target) visit(target)
		}
	}
	visit(entryFile)
	return names
}

const localModule = (fromDir: string, specifier: string): string | null => {
	if (!specifier.startsWith('.')) return null
	const base = resolve(fromDir, specifier)
	for (const candidate of [base, `${base}.ts`, join(base, 'index.ts')]) {
		if (existsSync(candidate)) return candidate
	}
	return null
}

const upstreamModule = (fromDir: string, specifier: string): string | null => {
	if (!specifier.startsWith('.')) return null
	const base = resolve(fromDir, specifier)
	const candidates = [base, base.replace(/\.js$/, '.d.ts'), `${base}.d.ts`, join(base.replace(/\.js$/, ''), 'index.d.ts')]
	for (const candidate of candidates) {
		if (existsSync(candidate)) return candidate
	}
	return null
}

const ownerForOrigin = (origin: string): string => {
	if (origin.startsWith('WAProto/') || origin.includes('WAProto')) return 'proto-facade'
	if (origin.startsWith('Types/')) return 'baileyrs-types'
	if (origin.startsWith('Socket/')) return 'baileyrs-socket'
	if (origin.startsWith('Defaults/')) return 'baileyrs-constants'
	if (origin.startsWith('WABinary/')) return 'baileyrs-binary'
	if (origin.startsWith('WAUSync/')) return 'baileyrs-usync'
	if (origin.startsWith('Utils/')) return 'baileyrs-runtime'
	return 'baileyrs'
}

interface AuditorSummary {
	categories: Record<string, { matched: number; missing: number; mismatched: number; extra: number; total: number }>
}

const main = (): void => {
	const args = process.argv.slice(2)
	const upstreamIndex = args.indexOf('--upstream')
	if (upstreamIndex < 0 || !args[upstreamIndex + 1]) {
		throw new Error('usage: inventory.ts --upstream <baileys-pkg-dir> [--write]')
	}
	const upstreamPkg = resolve(args[upstreamIndex + 1]!)
	const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
	const localNames = collectExports(join(repoRoot, 'src/index.ts'), join(repoRoot, 'src'), localModule)
	const upstreamNames = collectExports(join(upstreamPkg, 'lib/index.d.ts'), join(upstreamPkg, 'lib'), upstreamModule)

	const missing = [...upstreamNames.entries()]
		.filter(([name]) => !localNames.has(name))
		.map(([name, origin]) => ({ name, origin, owner: ownerForOrigin(origin) }))
		.toSorted((a, b) => a.name.localeCompare(b.name))
	const extra = [...localNames.entries()]
		.filter(([name]) => !upstreamNames.has(name))
		.map(([name, origin]) => ({ name, origin, owner: ownerForOrigin(origin) }))
		.toSorted((a, b) => a.name.localeCompare(b.name))

	const snapshot = JSON.parse(
		readFileSync(join(repoRoot, 'scripts/compatibility/__tests__/fixtures/version-matrix-summary.json'), 'utf8')
	) as { versions: Array<{ version: string } & AuditorSummary> }
	const pinned = snapshot.versions.find(entry => entry.version === '7.2.4')
	if (!pinned) throw new Error('committed matrix snapshot has no 7.2.4 entry')

	const inventory = {
		target: 'baileys@7.2.4',
		localEntry: 'src/index.ts',
		counts: {
			upstreamExports: upstreamNames.size,
			localExports: localNames.size,
			missing: missing.length,
			extra: extra.length
		},
		classification: {
			missingPublicContract: {
				description: 'public export names upstream 7.2.4 exposes that this package does not',
				items: missing
			},
			localOnlyExports: {
				description: 'public export names this package exposes that upstream 7.2.4 does not (internal differences to justify or drop)',
				items: extra
			},
			structuralMismatchCounts: {
				description: 'auditor mismatched counts per category from the committed matrix snapshot; item detail needs a detailed auditor run',
				categories: pinned.categories
			},
			declarationOnlyEvidence: {
				description: 'auditor matched counts per category: declaration-level agreement only, no runtime evidence implied',
				categories: Object.fromEntries(
					Object.entries(pinned.categories).map(([name, category]) => [name, category.matched])
				)
			}
		},
		limits: [
			'export names only: function, field, and event item diffs require the declaration auditor',
			'name collection is textual and undercounts re-export chains the auditor resolves through the compiler',
			'matched names are declaration-level only and carry no runtime evidence by themselves'
		]
	}
	const rendered = `${JSON.stringify(inventory, null, '\t')}\n`
	if (args.includes('--write')) {
		const fixture = join(repoRoot, 'scripts/compatibility/__tests__/fixtures/inventory-7.2.4.json')
		writeFileSync(fixture, rendered)
		console.log(`wrote ${fixture}: ${missing.length} missing, ${extra.length} extra`)
	} else {
		process.stdout.write(rendered)
	}
}

main()
