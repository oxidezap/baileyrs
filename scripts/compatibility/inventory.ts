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
 * Export names and resolved origins for one entry module.
 *
 * Collection and resolution are separate passes. The graph pass visits
 * every module reachable through star re-exports and records each
 * module's explicit exports (checker-resolved bindings) and star targets;
 * visited is by module, so collection cannot depend on traversal order or
 * on branches cut mid-flight. Resolution then answers, per name, the ESM
 * ResolveExport question with a guard keyed by (module, name) for that
 * single query: an explicit export wins, a star never carries a default,
 * one binding reached by two paths is still one binding, and two
 * different bindings (or an ambiguous child) make the name ambiguous.
 * The checker settles ambiguous stars to a first binding without any
 * diagnostic, so the tri-state answer it does not expose is computed
 * here over checker-resolved identities. A reachable star or re-export
 * whose target module does not resolve fails the collection instead of
 * silently producing a shorter name list.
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
	// Entries are external modules (a tarball's lib/index.d.ts). An entry
	// that is only ambient declarations fails closed here; ambient modules
	// as re-export targets of an external entry are handled below.
	const entrySymbol = checker.getSymbolAtLocation(entrySource)
	if (!entrySymbol) throw new Error(`Entry is not an external module: ${entry}`)
	const entryPath = resolve(entrySource.fileName)

	// The checker does not resolve a module specifier by location inside an
	// ambient module block, so fall back to the compiler's own resolution.
	const resolveSpecifierTarget = (
		specifier: ts.Expression,
		containingFile: string
	): { symbol: ts.Symbol; source: ts.SourceFile; key: string } | undefined => {
		const byLocation = checker.getSymbolAtLocation(specifier)
		const byLocationSource = byLocation ? sourceBySymbol.get(byLocation) : undefined
		if (byLocation && byLocationSource) {
			return { symbol: byLocation, source: byLocationSource, key: resolve(byLocationSource.fileName) }
		}
		if (!ts.isStringLiteral(specifier)) return undefined
		const ambientDeclaration = byLocation?.declarations?.[0]
		if (
			byLocation &&
			ambientDeclaration &&
			ts.isModuleDeclaration(ambientDeclaration) &&
			ts.isStringLiteral(ambientDeclaration.name) &&
			ambientDeclaration.name.text === specifier.text
		) {
			const source = ambientDeclaration.getSourceFile()
			return {
				symbol: byLocation,
				source,
				key: `${resolve(source.fileName)}\u0000ambient:${ambientDeclaration.name.text}`
			}
		}
		const resolved = ts.resolveModuleName(specifier.text, containingFile, COMPILER_OPTIONS, ts.sys).resolvedModule
			?.resolvedFileName
		const source = resolved
			? program.getSourceFiles().find(file => resolve(file.fileName) === resolve(resolved))
			: undefined
		const symbol = source ? checker.getSymbolAtLocation(source) : undefined
		return symbol && source ? { symbol, source, key: resolve(source.fileName) } : undefined
	}

	const bindingOf = (exported: ts.Symbol, modulePath: string): Binding => {
		const terminal = exported.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(exported) : exported
		const declarations = terminal.declarations ?? []
		const introducing = exported.declarations?.[0]
		const introducingFile = introducing ? resolve(introducing.getSourceFile().fileName) : modulePath
		// `export default <expr>` creates its own binding, distinct from the
		// named binding of the same expression, so it keys by the assignment.
		const key =
			introducing && ts.isExportAssignment(introducing)
				? `${introducingFile}:${introducing.pos}`
				: declarations.length
					? declarations
							.map(declaration => `${resolve(declaration.getSourceFile().fileName)}:${declaration.pos}`)
							.toSorted()
							.join(',')
					: introducing
						? `${introducingFile}:${introducing.pos}`
						: `${exported.name}@${modulePath}`
		const terminalFile = declarations[0] ? resolve(declarations[0].getSourceFile().fileName) : modulePath
		// When resolution leaves the tree (external package declarations),
		// the in-tree re-export carrying the name stays the honest origin.
		const originFile = isWithin(root, terminalFile)
			? terminalFile
			: isWithin(root, introducingFile)
				? introducingFile
				: modulePath
		return { key, origin: relative(root, originFile).replaceAll('\\', '/') }
	}

	interface ModuleNode {
		explicit: Map<string, Binding>
		pending: Map<string, { childPath: string; targetName: string }>
		stars: string[]
	}
	const graph = new Map<string, ModuleNode>()
	const unresolved: string[] = []
	const noteUnresolved = (specifier: ts.Expression, fromPath: string): void => {
		unresolved.push(`${specifier.getText()} imported by ${relative(root, fromPath)}`)
	}
	const visitModule = (moduleSymbol: ts.Symbol): void => {
		const declarations = moduleSymbol.declarations ?? []
		const ambientDeclarations = declarations.filter(
			(declaration): declaration is ts.ModuleDeclaration =>
				ts.isModuleDeclaration(declaration) && ts.isStringLiteral(declaration.name)
		)
		const sourceFile = sourceBySymbol.get(moduleSymbol) ?? ambientDeclarations[0]?.getSourceFile()
		if (!sourceFile) return
		const modulePath = resolve(sourceFile.fileName)
		const ambientName = ambientDeclarations[0]?.name.text
		const nodeKey = ambientName !== undefined ? `${modulePath}\u0000ambient:${ambientName}` : modulePath
		if (graph.has(nodeKey)) return
		const node: ModuleNode = { explicit: new Map(), pending: new Map(), stars: [] }
		graph.set(nodeKey, node)
		// A merged ambient module spreads its declarations over several
		// files; every one of them introduces this module's exports.
		const acceptableFiles = new Set(
			ambientDeclarations.length
				? ambientDeclarations.map(declaration => resolve(declaration.getSourceFile().fileName))
				: [modulePath]
		)
		for (const exported of checker.getExportsOfModule(moduleSymbol)) {
			const introducing = exported.declarations?.[0]
			if (!introducing || !acceptableFiles.has(resolve(introducing.getSourceFile().fileName))) continue
			// A named re-export is proven only through the same tri-state
			// resolution as stars: the target module and name must resolve
			// to one binding. Namespace re-exports bind the module itself.
			// Plain imports are never inspected.
			let ancestor: ts.Node = introducing
			while (ancestor.parent && !ts.isExportDeclaration(ancestor)) ancestor = ancestor.parent
			if (ts.isExportDeclaration(ancestor) && ancestor.moduleSpecifier && ts.isExportSpecifier(introducing)) {
				const target = resolveSpecifierTarget(ancestor.moduleSpecifier, modulePath)
				if (!target) {
					noteUnresolved(ancestor.moduleSpecifier, modulePath)
					continue
				}
				node.pending.set(exported.name, {
					childPath: target.key,
					targetName: (introducing.propertyName ?? introducing.name).text
				})
				visitModule(target.symbol)
				continue
			}
			if (
				ts.isExportDeclaration(ancestor) &&
				ancestor.moduleSpecifier &&
				!resolveSpecifierTarget(ancestor.moduleSpecifier, modulePath)
			) {
				noteUnresolved(ancestor.moduleSpecifier, modulePath)
				continue
			}
			// A local export list over an imported binding is proven only
			// through the same tri-state resolution as a direct re-export:
			// the import's target module and name must resolve to one
			// binding. A namespace import binds the target module itself.
			// Imports no export uses are never inspected.
			if (ts.isExportSpecifier(introducing) && ts.isExportDeclaration(ancestor) && !ancestor.moduleSpecifier) {
				const localTarget = checker.getExportSpecifierLocalTargetSymbol(introducing)
				const localDeclaration = localTarget?.declarations?.[0]
				if (!localTarget || !localDeclaration) continue
				if (
					ts.isImportSpecifier(localDeclaration) ||
					ts.isNamespaceImport(localDeclaration) ||
					ts.isImportClause(localDeclaration)
				) {
					let importNode: ts.Node = localDeclaration
					while (importNode.parent && !ts.isImportDeclaration(importNode)) importNode = importNode.parent
					if (!ts.isImportDeclaration(importNode)) continue
					const target = resolveSpecifierTarget(importNode.moduleSpecifier, modulePath)
					if (!target) {
						noteUnresolved(importNode.moduleSpecifier, modulePath)
						continue
					}
					if (ts.isNamespaceImport(localDeclaration)) {
						const targetPath = resolve(target.source.fileName)
						node.explicit.set(exported.name, {
							key: `namespace:${target.key}`,
							origin: relative(root, isWithin(root, targetPath) ? targetPath : modulePath).replaceAll('\\', '/')
						})
					} else {
						node.pending.set(exported.name, {
							childPath: target.key,
							targetName: ts.isImportSpecifier(localDeclaration)
								? (localDeclaration.propertyName ?? localDeclaration.name).text
								: 'default'
						})
					}
					visitModule(target.symbol)
					continue
				}
			}
			node.explicit.set(exported.name, bindingOf(exported, resolve(introducing.getSourceFile().fileName)))
		}
		const statements = ambientDeclarations.length
			? ambientDeclarations.flatMap(declaration =>
					declaration.body && ts.isModuleBlock(declaration.body) ? [...declaration.body.statements] : []
				)
			: sourceFile.statements
		for (const statement of statements) {
			if (!ts.isExportDeclaration(statement) || statement.exportClause || !statement.moduleSpecifier) continue
			const target = resolveSpecifierTarget(statement.moduleSpecifier, modulePath)
			if (!target) {
				noteUnresolved(statement.moduleSpecifier, modulePath)
				continue
			}
			node.stars.push(target.key)
			visitModule(target.symbol)
		}
	}
	visitModule(entrySymbol)
	if (unresolved.length > 0) {
		throw new Error(`unresolved export target(s): ${[...new Set(unresolved)].toSorted().join('; ')}`)
	}

	const AMBIGUOUS = 'ambiguous'
	type Resolution = Binding | typeof AMBIGUOUS | null
	const resolveExportFrom = (startPath: string, startName: string): Resolution => {
		const seen = new Set<string>()
		const visit = (modulePath: string, name: string): Resolution => {
			const pair = `${modulePath}\u0000${name}`
			if (seen.has(pair)) return null
			seen.add(pair)
			const node = graph.get(modulePath)
			if (!node) return null
			const explicit = node.explicit.get(name)
			if (explicit) return explicit
			const pending = node.pending.get(name)
			if (pending) {
				const resolved = visit(pending.childPath, pending.targetName)
				// When the binding lives outside this tree (external package
				// declarations), the in-tree re-export carrying it is the origin.
				if (resolved && resolved !== AMBIGUOUS && (resolved.origin === '..' || resolved.origin.startsWith('../'))) {
					return { ...resolved, origin: relative(root, modulePath).replaceAll('\\', '/') }
				}
				return resolved
			}
			if (name === 'default') return null
			let result: Binding | null = null
			for (const childPath of node.stars) {
				const child = visit(childPath, name)
				if (child === AMBIGUOUS) return AMBIGUOUS
				if (child) {
					if (result && result.key !== child.key) return AMBIGUOUS
					result = child
				}
			}
			return result
		}
		return visit(startPath, startName)
	}

	const collected: Collected = new Map()
	const candidates = new Set<string>()
	for (const node of graph.values()) {
		for (const name of node.explicit.keys()) candidates.add(name)
		for (const name of node.pending.keys()) candidates.add(name)
	}
	for (const name of candidates) {
		const resolution = resolveExportFrom(entryPath, name)
		if (resolution && resolution !== AMBIGUOUS) collected.set(name, resolution.origin)
	}
	return collected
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
