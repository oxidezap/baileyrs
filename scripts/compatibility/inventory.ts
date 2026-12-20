/**
 * Static export inventory against a Baileys tarball install.
 *
 * This is the cheap half of the compatibility matrix: it diffs the public
 * export names reachable from each entry declaration, resolved with the
 * TypeScript checker (typescript-compat-auditor, the same compiler the
 * declaration auditor uses) without executing either package. Function,
 * field, and event item diffs still come from the auditor (see
 * scripts/compatibility/version-matrix.ts), whose per-category counts for
 * the pinned 7.2.4 run are folded in below. Run:
 *
 *   node scripts/compatibility/inventory.ts --upstream <pkg-dir> [--write]
 *
 * <pkg-dir> is an unpacked Baileys package (its lib/index.d.ts is the
 * entry). The local side is read from src/index.ts. Output is JSON on
 * stdout, or written to the inventory fixture with --write.
 */

import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript-compat-auditor'

/** The only upstream this inventory labels its output for. Anything else fails before collection or writing. */
const EXPECTED_UPSTREAM_VERSION = '7.2.4'

type Collected = Map<string, string>

interface Binding {
	key: string
	origin: string
}

type ResolvedModule = Map<string, Binding>

const COMPILER_OPTIONS: ts.CompilerOptions = {
	target: ts.ScriptTarget.ESNext,
	module: ts.ModuleKind.NodeNext,
	moduleResolution: ts.ModuleResolutionKind.NodeNext,
	strict: true,
	skipLibCheck: true,
	esModuleInterop: true,
	allowSyntheticDefaultImports: true,
	resolveJsonModule: true,
	allowImportingTsExtensions: true,
	noEmit: true,
	types: ['node']
}

const isWithin = (root: string, file: string): boolean => {
	const path = relative(root, file)
	return path === '' || (path !== '..' && !path.startsWith(`..${sep}`) && !isAbsolute(path))
}

/**
 * Export names and resolved origins for one entry module. The checker
 * resolves aliases and star targets per module, but it settles a name two
 * stars carry from different bindings to the first one without any
 * diagnostic, so each module's candidate sets are combined here by
 * terminal binding identity: explicit exports shadow stars, a star never
 * carries a default, and conflicting star bindings are left out.
 */
const collectExports = (
	program: ts.Program,
	checker: ts.TypeChecker,
	entryFile: string,
	rootDir: string
): Collected => {
	const root = resolve(rootDir)
	const sourceBySymbol = new Map<ts.Symbol, ts.SourceFile>()
	for (const file of program.getSourceFiles()) {
		const symbol = checker.getSymbolAtLocation(file)
		if (symbol) sourceBySymbol.set(symbol, file)
	}
	const entry = resolve(entryFile)
	const entrySource = program.getSourceFiles().find(file => resolve(file.fileName) === entry)
	if (!entrySource) throw new Error(`TypeScript program did not load entry: ${entry}`)
	const entrySymbol = checker.getSymbolAtLocation(entrySource)
	if (!entrySymbol) throw new Error(`Entry is not an external module: ${entry}`)

	const bindingOf = (exported: ts.Symbol, modulePath: string): Binding => {
		const terminal = exported.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(exported) : exported
		const declarations = terminal.declarations ?? []
		const key = declarations.length
			? declarations
					.map(declaration => `${resolve(declaration.getSourceFile().fileName)}:${declaration.pos}`)
					.toSorted()
					.join(',')
			: `${exported.name}@${modulePath}`
		const terminalFile = declarations[0] ? resolve(declarations[0].getSourceFile().fileName) : modulePath
		const introducing = exported.declarations?.[0]
		const introducingFile = introducing ? resolve(introducing.getSourceFile().fileName) : modulePath
		// When resolution leaves the tree (external package declarations),
		// the in-tree re-export carrying the name stays the honest origin.
		const originFile = isWithin(root, terminalFile)
			? terminalFile
			: isWithin(root, introducingFile)
				? introducingFile
				: modulePath
		return { key, origin: relative(root, originFile).replaceAll('\\', '/') }
	}

	const memo = new Map<ts.Symbol, ResolvedModule>()
	const visiting = new Set<ts.Symbol>()
	const resolveModule = (moduleSymbol: ts.Symbol): ResolvedModule => {
		const memoized = memo.get(moduleSymbol)
		if (memoized) return memoized
		if (visiting.has(moduleSymbol)) return new Map()
		const sourceFile = sourceBySymbol.get(moduleSymbol)
		if (!sourceFile) return new Map()
		visiting.add(moduleSymbol)
		const modulePath = resolve(sourceFile.fileName)
		const resolved: ResolvedModule = new Map()
		for (const exported of checker.getExportsOfModule(moduleSymbol)) {
			const introducing = exported.declarations?.[0]
			if (!introducing || resolve(introducing.getSourceFile().fileName) !== modulePath) continue
			resolved.set(exported.name, bindingOf(exported, modulePath))
		}
		const explicit = new Set(resolved.keys())
		const ambiguous = new Set<string>()
		for (const statement of sourceFile.statements) {
			if (!ts.isExportDeclaration(statement) || statement.exportClause || !statement.moduleSpecifier) continue
			const childSymbol = checker.getSymbolAtLocation(statement.moduleSpecifier)
			if (!childSymbol) continue
			for (const [name, binding] of resolveModule(childSymbol)) {
				if (name === 'default' || explicit.has(name) || ambiguous.has(name)) continue
				const existing = resolved.get(name)
				if (!existing) {
					resolved.set(name, binding)
				} else if (existing.key !== binding.key) {
					resolved.delete(name)
					ambiguous.add(name)
				}
			}
		}
		visiting.delete(moduleSymbol)
		memo.set(moduleSymbol, resolved)
		return resolved
	}

	return new Map([...resolveModule(entrySymbol).entries()].map(([name, binding]) => [name, binding.origin]))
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
		throw new Error(`--upstream ${upstreamPkg} produced no entry declaration at lib/index.d.ts`)
	}
	const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
	const localEntry = join(repoRoot, 'src/index.ts')
	const program = ts.createProgram({ rootNames: [localEntry, upstreamEntry], options: COMPILER_OPTIONS })
	const checker = program.getTypeChecker()
	const localNames = collectExports(program, checker, localEntry, join(repoRoot, 'src'))
	const upstreamNames = collectExports(program, checker, upstreamEntry, join(upstreamPkg, 'lib'))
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
			'name collection resolves export declarations with the TypeScript checker without executing the package; star re-exports expand their resolved target exports but never carry a default, a name two stars carry from different bindings is left out as ambiguous, and named re-exports resolve to their defining declaration',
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
