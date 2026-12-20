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
import { createScanner, SyntaxKind } from 'typescript/unstable/ast'

/** The only upstream this inventory labels its output for. Anything else fails before collection or writing. */
const EXPECTED_UPSTREAM_VERSION = '7.2.4'

type Collected = Map<string, string>

interface ScanToken {
	kind: SyntaxKind
	text: string
	lineBreakBefore: boolean
}

/**
 * Tokenize a declaration file with the TypeScript scanner (already a dev
 * dependency). Comments are skipped and literals come back as single
 * tokens, so export-shaped text inside them can never fabricate a name.
 */
const tokenize = (file: string): ScanToken[] => {
	const scanner = createScanner(true, undefined, readFileSync(file, 'utf8'))
	const tokens: ScanToken[] = []
	// A `}` that closes a template substitution must be followed by a
	// re-scan: the scanner otherwise reads the rest of the literal as code
	// and the closing backtick as a new template opener, swallowing every
	// declaration up to the next backtick.
	const frames: Array<'brace' | 'template'> = []
	// The scanner reads `/` as division; in expression position a regex
	// literal must be re-scanned whole, or its slashes start comments and
	// swallow closing punctuation (and every export after it).
	let regexAllowed = true
	const endsExpression = (kind: SyntaxKind): boolean =>
		kind === SyntaxKind.Identifier ||
		kind === SyntaxKind.NumericLiteral ||
		kind === SyntaxKind.BigIntLiteral ||
		kind === SyntaxKind.StringLiteral ||
		kind === SyntaxKind.NoSubstitutionTemplateLiteral ||
		kind === SyntaxKind.TemplateTail ||
		kind === SyntaxKind.RegularExpressionLiteral ||
		kind === SyntaxKind.CloseParenToken ||
		kind === SyntaxKind.CloseBracketToken ||
		kind === SyntaxKind.CloseBraceToken ||
		kind === SyntaxKind.PlusPlusToken ||
		kind === SyntaxKind.MinusMinusToken ||
		kind === SyntaxKind.ThisKeyword ||
		kind === SyntaxKind.SuperKeyword ||
		kind === SyntaxKind.TrueKeyword ||
		kind === SyntaxKind.FalseKeyword ||
		kind === SyntaxKind.NullKeyword
	for (;;) {
		let kind = scanner.scan()
		if (kind === SyntaxKind.EndOfFile) break
		if (regexAllowed && (kind === SyntaxKind.SlashToken || kind === SyntaxKind.SlashEqualsToken)) {
			kind = scanner.reScanSlashToken()
		}
		tokens.push({ kind, text: scanner.getTokenText(), lineBreakBefore: scanner.hasPrecedingLineBreak() })
		regexAllowed = kind === SyntaxKind.TemplateHead || kind === SyntaxKind.TemplateMiddle ? true : !endsExpression(kind)
		if (kind === SyntaxKind.OpenBraceToken) frames.push('brace')
		else if (kind === SyntaxKind.TemplateHead) frames.push('template')
		else if (kind === SyntaxKind.CloseBraceToken && frames.at(-1) === 'template') {
			frames.pop()
			const segmentKind = scanner.reScanTemplateToken(false)
			tokens.push({
				kind: segmentKind,
				text: scanner.getTokenText(),
				lineBreakBefore: scanner.hasPrecedingLineBreak()
			})
			regexAllowed = !endsExpression(segmentKind)
			if (segmentKind === SyntaxKind.TemplateMiddle) frames.push('template')
		} else if (kind === SyntaxKind.CloseBraceToken) frames.pop()
	}
	return tokens
}

type ExportForm =
	| { kind: 'named'; exported: string; local: string; specifier?: string }
	| { kind: 'star'; specifier: string }
	| { kind: 'namespace'; exported: string }

/** Parsed top-level export statements, in source order. */
const exportFormsOf = (tokens: ScanToken[]): ExportForm[] => {
	const forms: ExportForm[] = []
	const isName = (token: ScanToken | undefined): boolean =>
		token?.kind === SyntaxKind.Identifier ||
		token?.kind === SyntaxKind.StringLiteral ||
		token?.kind === SyntaxKind.NumericLiteral ||
		token?.kind === SyntaxKind.DefaultKeyword
	let depth = 0
	let atStart = true
	for (let index = 0; index < tokens.length; index++) {
		const token = tokens[index]!
		if (
			token.kind === SyntaxKind.OpenBraceToken ||
			token.kind === SyntaxKind.TemplateHead ||
			token.kind === SyntaxKind.TemplateMiddle
		)
			depth++
		if (token.kind === SyntaxKind.CloseBraceToken) {
			depth--
			atStart = depth === 0
			continue
		}
		if (depth === 0 && token.kind === SyntaxKind.SemicolonToken) atStart = true
		if (depth !== 0 || token.kind !== SyntaxKind.ExportKeyword || !(atStart || token.lineBreakBefore)) {
			if (token.kind !== SyntaxKind.SemicolonToken) atStart = false
			continue
		}
		// Parse one export statement starting at `index`; returns the last consumed token index.
		const parseExport = (): number => {
			let cursor = index + 1
			const peek = (): ScanToken | undefined => tokens[cursor]
			if (peek()?.kind === SyntaxKind.DefaultKeyword || peek()?.kind === SyntaxKind.EqualsToken) {
				forms.push({ kind: 'named', exported: 'default', local: 'default' })
				return cursor
			}
			if (peek()?.kind === SyntaxKind.AsteriskToken) {
				cursor++
				if (peek()?.kind === SyntaxKind.AsKeyword) {
					const name = tokens[cursor + 1]
					if (name && isName(name)) forms.push({ kind: 'namespace', exported: name.text })
					return cursor + 1
				}
				if (peek()?.kind === SyntaxKind.FromKeyword) {
					const specifier = tokens[cursor + 1]
					if (specifier) forms.push({ kind: 'star', specifier: specifier.text.slice(1, -1) })
					return cursor + 1
				}
				return cursor
			}
			if (peek()?.kind === SyntaxKind.TypeKeyword && tokens[cursor + 1]?.kind === SyntaxKind.OpenBraceToken) {
				cursor++
			}
			if (peek()?.kind === SyntaxKind.OpenBraceToken) {
				cursor++
				const entries: Array<{ local: string; exported: string }> = []
				while (cursor < tokens.length && tokens[cursor]!.kind !== SyntaxKind.CloseBraceToken) {
					const current = tokens[cursor]!
					if (current.kind === SyntaxKind.CommaToken) {
						cursor++
						continue
					}
					if (current.kind === SyntaxKind.TypeKeyword) {
						cursor++
						continue
					}
					if (!isName(current)) break
					const local = current.text
					cursor++
					let exported = local
					if (tokens[cursor]?.kind === SyntaxKind.AsKeyword) {
						const alias = tokens[cursor + 1]
						if (alias && isName(alias)) {
							exported = alias.text
							cursor += 2
						} else {
							cursor++
						}
					}
					entries.push({ local, exported })
				}
				const closeIndex = cursor
				cursor++
				let specifier: string | undefined
				if (tokens[cursor]?.kind === SyntaxKind.FromKeyword) {
					specifier = tokens[cursor + 1]?.text.slice(1, -1)
					cursor++
				}
				for (const entry of entries) forms.push({ kind: 'named', ...entry, specifier })
				return specifier !== undefined ? cursor : closeIndex
			}
			// Declaration export: consume modifiers, then the declaration head.
			while (
				peek()?.kind === SyntaxKind.DeclareKeyword ||
				peek()?.kind === SyntaxKind.AbstractKeyword ||
				peek()?.kind === SyntaxKind.AsyncKeyword
			) {
				cursor++
			}
			const head = peek()
			if (!head) return cursor
			if (
				head.kind === SyntaxKind.ConstKeyword ||
				head.kind === SyntaxKind.LetKeyword ||
				head.kind === SyntaxKind.VarKeyword
			) {
				cursor++
				let nested = 0
				let expectName = true
				while (cursor < tokens.length) {
					const current = tokens[cursor]!
					if (nested === 0 && expectName && isName(current)) {
						forms.push({ kind: 'named', exported: current.text, local: current.text })
						expectName = false
						cursor++
						continue
					}
					if (
						current.kind === SyntaxKind.OpenBraceToken ||
						current.kind === SyntaxKind.OpenParenToken ||
						current.kind === SyntaxKind.OpenBracketToken ||
						current.kind === SyntaxKind.TemplateHead ||
						current.kind === SyntaxKind.TemplateMiddle
					) {
						nested++
					} else if (
						current.kind === SyntaxKind.CloseBraceToken ||
						current.kind === SyntaxKind.CloseParenToken ||
						current.kind === SyntaxKind.CloseBracketToken
					) {
						nested--
					} else if (nested === 0 && current.kind === SyntaxKind.CommaToken) {
						expectName = true
					} else if (nested === 0 && current.kind === SyntaxKind.SemicolonToken) {
						break
					} else if (nested === 0 && current.kind === SyntaxKind.ExportKeyword && current.lineBreakBefore) {
						cursor--
						break
					}
					cursor++
				}
				return cursor
			}
			if (isName(tokens[cursor + 1]) && tokens[cursor + 1]!.kind === SyntaxKind.Identifier) {
				forms.push({ kind: 'named', exported: tokens[cursor + 1]!.text, local: tokens[cursor + 1]!.text })
				return cursor + 1
			}
			return cursor
		}
		index = parseExport()
		atStart = tokens[index]?.kind === SyntaxKind.SemicolonToken
	}
	return forms
}

const collectExports = (
	entryFile: string,
	rootDir: string,
	resolveModule: (fromDir: string, specifier: string) => string | null
): Collected => {
	const seen = new Set<string>()
	const names: Collected = new Map()
	// Each record carries the number of star hops between the entry and the
	// module whose explicit form introduced it. A shallower record shadows
	// deeper ones (an explicit export beats what the same module's stars
	// carry); two records at the same depth from different origins make
	// the binding ambiguous, and ambiguous names are not counted.
	const depths = new Map<string, number>()
	const ambiguous = new Map<string, number>()
	const record = (name: string, file: string, depth: number): void => {
		if (name === 'default' && depth > 0) return
		const origin = relative(rootDir, file).replaceAll('\\', '/')
		const ambiguousDepth = ambiguous.get(name)
		if (ambiguousDepth !== undefined) {
			if (depth < ambiguousDepth) {
				ambiguous.delete(name)
				names.set(name, origin)
				depths.set(name, depth)
			}
			return
		}
		const existing = names.get(name)
		if (existing === undefined) {
			names.set(name, origin)
			depths.set(name, depth)
			return
		}
		const existingDepth = depths.get(name)!
		if (existing === origin) {
			if (depth < existingDepth) depths.set(name, depth)
			return
		}
		if (depth < existingDepth) {
			names.set(name, origin)
			depths.set(name, depth)
			return
		}
		if (depth > existingDepth) return
		names.delete(name)
		depths.delete(name)
		ambiguous.set(name, depth)
	}
	const tokenCache = new Map<string, ScanToken[]>()
	const tokensOf = (file: string): ScanToken[] => {
		const cached = tokenCache.get(file)
		if (cached) return cached
		const tokens = tokenize(file)
		tokenCache.set(file, tokens)
		return tokens
	}
	// The file that ultimately defines `name` as exported by `file`, following
	// only the re-export chain that carries that one name. Star re-exports are
	// followed for the name alone; visiting the target module would also
	// collect its other symbols.
	const definingModuleOf = (file: string, name: string, chain: Set<string>): string | null => {
		const absolute = resolve(file)
		if (chain.has(absolute) || !existsSync(absolute)) return null
		chain.add(absolute)
		for (const form of exportFormsOf(tokensOf(absolute))) {
			if (form.kind === 'named') {
				if (form.exported !== name) continue
				if (!form.specifier) return absolute
				const target = resolveModule(dirname(absolute), form.specifier)
				return target ? definingModuleOf(target, form.local, chain) : null
			}
			if (form.kind === 'namespace') {
				if (form.exported === name) return absolute
				continue
			}
			// A star re-export never carries a default binding.
			if (name === 'default') continue
			const target = resolveModule(dirname(absolute), form.specifier)
			if (target) {
				const defining = definingModuleOf(target, name, chain)
				if (defining) return defining
			}
		}
		return null
	}
	const visit = (file: string, starDepth: number): void => {
		const absolute = resolve(file)
		if (seen.has(absolute) || !existsSync(absolute)) return
		seen.add(absolute)
		const forms = exportFormsOf(tokensOf(absolute))
		// Explicit forms first, so they keep precedence over a name a star
		// in the same module also carries, regardless of source order.
		for (const form of forms) {
			if (form.kind === 'star') continue
			if (form.kind === 'namespace') {
				// A namespace re-export is one name; its target module is not expanded.
				record(form.exported, absolute, starDepth)
				continue
			}
			const target = form.specifier ? resolveModule(dirname(absolute), form.specifier) : null
			// A named re-export belongs to the module that defines the symbol;
			// when that resolution fails, the barrel stays the honest origin.
			const defining = target ? definingModuleOf(target, form.local, new Set()) : null
			record(form.exported, defining ?? absolute, starDepth)
		}
		for (const form of forms) {
			if (form.kind !== 'star') continue
			const target = resolveModule(dirname(absolute), form.specifier)
			if (target) visit(target, starDepth + 1)
		}
	}
	visit(entryFile, 0)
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
			'name collection scans export declarations with the TypeScript scanner without executing the package; star re-exports expand their target module but never carry a default, a name two stars carry from different modules is left out as ambiguous, and named re-exports resolve per selected symbol',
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
