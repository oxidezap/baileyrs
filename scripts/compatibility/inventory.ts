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

import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

/** The only upstream this inventory labels its output for. Anything else fails before collection or writing. */
const EXPECTED_UPSTREAM_VERSION = '7.2.4'

const DECLARATION =
	/(?:export\s+(?:declare\s+)?(?:const|let|var|function|async\s+function|class|enum|interface|type|abstract\s+class)\s+)([A-Za-z_$][\w$]*)/g
const NAMED_EXPORTS = /export\s*(?:type\s+)?\{([^}]+)\}(?:\s*from\s*['"]([^'"]+)['"])?/g
const STAR_EXPORT = /export\s*(?:\*\s*(?:as\s+([A-Za-z_$][\w$]*)\s*)?from\s*['"]([^'"]+)['"])/g

const parseExportPart = (part: string): { local: string; exported: string } | undefined => {
	const cleaned = part.trim().replace(/^type\s+/, '')
	if (!cleaned) return undefined
	const local = cleaned.split(' as ')[0]!.trim()
	const exported = cleaned.includes(' as ') ? cleaned.split(' as ').pop()!.trim() : local
	return /^[A-Za-z_$][\w$]*$/.test(exported) ? { local, exported } : undefined
}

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
	// The file that ultimately defines `name` as exported by `file`, following
	// only the re-export chain that carries that one name. Star re-exports are
	// followed for the name alone; visiting the target module would also
	// collect its other symbols.
	const definingModuleOf = (file: string, name: string, chain: Set<string>): string | null => {
		const absolute = resolve(file)
		if (chain.has(absolute) || !existsSync(absolute)) return null
		chain.add(absolute)
		const text = readFileSync(absolute, 'utf8')
		// Fresh regexes per call: nested matching on the shared module-level
		// patterns would corrupt the outer visit's iterators.
		const declaration =
			/(?:export\s+(?:declare\s+)?(?:const|let|var|function|async\s+function|class|enum|interface|type|abstract\s+class)\s+)([A-Za-z_$][\w$]*)/g
		const namedExports = /export\s*(?:type\s+)?\{([^}]+)\}(?:\s*from\s*['"]([^'"]+)['"])?/g
		const starExport = /export\s*(?:\*\s*(?:as\s+([A-Za-z_$][\w$]*)\s*)?from\s*['"]([^'"]+)['"])/g
		for (const match of text.matchAll(declaration)) {
			if (match[1] === name) return absolute
		}
		for (const match of text.matchAll(namedExports)) {
			for (const part of match[1]!.split(',')) {
				const parsed = parseExportPart(part)
				if (!parsed || parsed.exported !== name) continue
				if (!match[2]) return absolute
				const target = resolveModule(dirname(absolute), match[2])
				return target ? definingModuleOf(target, parsed.local, chain) : null
			}
		}
		for (const match of text.matchAll(starExport)) {
			if (match[1]) continue
			const target = resolveModule(dirname(absolute), match[2]!)
			if (target) {
				const defining = definingModuleOf(target, name, chain)
				if (defining) return defining
			}
		}
		return null
	}
	const visit = (file: string): void => {
		const absolute = resolve(file)
		if (seen.has(absolute) || !existsSync(absolute)) return
		seen.add(absolute)
		const text = readFileSync(absolute, 'utf8')
		for (const match of text.matchAll(DECLARATION)) record(match[1]!, absolute)
		for (const match of text.matchAll(NAMED_EXPORTS)) {
			const target = match[2] ? resolveModule(dirname(absolute), match[2]) : null
			for (const part of match[1]!.split(',')) {
				const parsed = parseExportPart(part)
				if (!parsed) continue
				// A named re-export belongs to the module that defines the symbol;
				// when that resolution fails, the barrel stays the honest origin.
				const defining = target ? definingModuleOf(target, parsed.local, new Set()) : null
				record(parsed.exported, defining ?? absolute)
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
	const declarationBase = base.replace(/\.js$/, '')
	// Declaration first. In an unpacked install both siblings exist, and the
	// runtime `.js` drops type-only exports while inventing runtime-only
	// names the declaration never promised. The `.js` stays as the fallback
	// for modules that ship no declaration at all.
	const candidates = [`${declarationBase}.d.ts`, join(declarationBase, 'index.d.ts'), base]
	for (const candidate of candidates) {
		if (existsSync(candidate) && statSync(candidate).isFile()) return candidate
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
	// Bind the input before collecting or writing anything. A mistyped path
	// used to collect an empty upstream set and let `--write` replace the
	// fixture with zero missing exports, and any other version was labelled
	// `baileys@7.2.4` in the output.
	const manifestPath = join(upstreamPkg, 'package.json')
	if (!existsSync(manifestPath)) {
		throw new Error(
			`--upstream ${upstreamPkg} has no package.json; expected an unpacked baileys@${EXPECTED_UPSTREAM_VERSION} package`
		)
	}
	const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as { name?: unknown; version?: unknown }
	if (manifest.name !== 'baileys' || manifest.version !== EXPECTED_UPSTREAM_VERSION) {
		throw new Error(
			`--upstream must point at baileys@${EXPECTED_UPSTREAM_VERSION} (found ${String(manifest.name)}@${String(manifest.version)} at ${upstreamPkg})`
		)
	}
	const upstreamEntry = join(upstreamPkg, 'lib', 'index.d.ts')
	if (!existsSync(upstreamEntry) || !statSync(upstreamEntry).isFile()) {
		throw new Error(`--upstream ${upstreamPkg} has no entry declaration at lib/index.d.ts`)
	}
	const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
	const localNames = collectExports(join(repoRoot, 'src/index.ts'), join(repoRoot, 'src'), localModule)
	const upstreamNames = collectExports(upstreamEntry, join(upstreamPkg, 'lib'), upstreamModule)
	if (upstreamNames.size === 0) {
		throw new Error(
			`--upstream ${upstreamPkg} produced no exports from lib/index.d.ts; refusing to write an empty inventory`
		)
	}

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
	const pinned = snapshot.versions.find(entry => entry.version === EXPECTED_UPSTREAM_VERSION)
	if (!pinned) throw new Error(`committed matrix snapshot has no ${EXPECTED_UPSTREAM_VERSION} entry`)

	const inventory = {
		target: `baileys@${EXPECTED_UPSTREAM_VERSION}`,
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
				description:
					'public export names this package exposes that upstream 7.2.4 does not (internal differences to justify or drop)',
				items: extra
			},
			structuralMismatchCounts: {
				description:
					'auditor mismatched counts per category from the committed matrix snapshot; item detail needs a detailed auditor run',
				categories: pinned.categories
			},
			declarationOnlyEvidence: {
				description:
					'auditor matched counts per category: declaration-level agreement only, no runtime evidence implied',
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
