import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, lstatSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { runCompatibilityAudit, strictAuditFailed, type AuditItem, type CompatibilityReport } from './audit-core.ts'

export interface BaileysVersionPin {
	version: string
	commit: string
	integrity: string
	shasum: string
}

/**
 * Exact npm artifacts for the inventory. `commit` is the peeled tag commit on
 * WhiskeySockets/Baileys, and `integrity`/`shasum` are the registry values
 * (`npm view baileys@<version> dist.integrity dist.shasum`). The runner
 * recomputes both hashes from the downloaded tarball bytes and refuses to
 * audit an install whose tarball does not match.
 */
export const BAILEYS_VERSION_PINS: readonly BaileysVersionPin[] = [
	{
		version: '7.0.0-rc14',
		commit: '7e7b0757e3f9f3c7789fb1cfd2f241d5002a199a',
		integrity: 'sha512-pewtrljhWx5JTUBvvkXZz1fL3JPiwzjBsnhx/DWf2LWBx1cZNH7J/sF22xDehba5mySWUQU4a1Pwt7lWARUxaA==',
		shasum: 'd4495d44c839b16bc6da0eb3e3f2aeda38376040'
	},
	{
		version: '7.0.0',
		commit: '8e2544459b1e3015e278896aacd8f1f47045d82b',
		integrity: 'sha512-qKDIq+N0xOqHoGYAfLCpWLrww36WN4ppJsrlFYMxPJlOo9860Nph0n3r9ezo3Jj29axBikpRXobxrzHETQhmcg==',
		shasum: '75f7da671242d1cc363ccc76cf8568859faf7b2c'
	},
	{
		version: '7.0.1',
		commit: '6d89e12bbe6d1520505e8df8ea3cd405a25cd116',
		integrity: 'sha512-gLuOD/PTpU/TIVyorPpBsnRmdZA4CpMOhHzbxCwB1QXTjwFuTmSiRagS9TQQub2rDW695hdKtUrx7jhiTGgzKw==',
		shasum: '7c9d8261fa3fe141b9ed82f3cbd2067792fe3daf'
	},
	{
		version: '7.0.2',
		commit: '161a8bf3096a6e1096035bd9b0b065594edf2140',
		integrity: 'sha512-p3U5hZlzzCcKwz2HC6kMv467Kfl51iUzQoGz1epvjCz2VwJHIOYp4O2EIc/L6yybR77fSLXvbfOCuHWsrk/tdg==',
		shasum: '29c5dc85b9c45e4ce4c81c1c6b70f6c584147460'
	},
	{
		version: '7.1.0',
		commit: '67ddb767f7c9ee01b744bf43e32c2b1f8c2b44dc',
		integrity: 'sha512-vufBUn1NL7jguzinFGfvpApduwDIrgSp1mynTFiQx1BKqEzqaAbz+tJZCqsVpOCwdFLL9kMvmAytFT6oEIvraQ==',
		shasum: 'df2f282b251bf970cc439631e4eb01440421bfe1'
	},
	{
		version: '7.1.1',
		commit: '46c93ffb2c1d90400abcb14a4c31b7e4be732e66',
		integrity: 'sha512-oN/OY4A/n9Yd2LiGuOxZuI38pR8IRKmLTUY30vYclRZI/13Pf1PU6oerz/6wO7tg3ddNvEaYkFNgbF130/RKIQ==',
		shasum: '24b587946c996d36a09456ea1146228a906a1851'
	},
	{
		version: '7.2.0',
		commit: 'a21a6e4cdc23aaaed7d75ef8435c2279705c307c',
		integrity: 'sha512-gnaIalct437AIBpjLUEMSUDTqllhtFZ6gHJ9nHaZPihW7TEEzGwSpfk65TrUAgyfObMx/wGpDBi8ERv2reW4Xg==',
		shasum: '454fa7bd31f54571114871c6ed1e164430d528ee'
	},
	{
		version: '7.2.1',
		commit: 'ad949a85666cad3447b530e651e501f447e75486',
		integrity: 'sha512-RjYsBBICJIGRixq8a4KyWHeklhOQNtDGzfAhmPPKoSGeIWgCX5xTpINOPqim1WRlyEPCn1K/Lhjjr2HNZ6qhlg==',
		shasum: '399f865d17be3991e8d22f0150baae1a7f65583d'
	},
	{
		version: '7.2.2',
		commit: '4e5039ebdc5c76aa156e2665982d6cdb3a043973',
		integrity: 'sha512-B1YJH6wNxbp7aU0/9yLslBZECYhkXhSsriuebKuoJA+m5wFMo61YMReZIxNRwLhEaE8+040wA8fRXNubUOSf7g==',
		shasum: 'd5f0a26fd26c8b81924fc1f90d16988f7755f1d5'
	},
	{
		version: '7.2.3',
		commit: '20e78d40fc25d378b3b396209e428dac3d79905f',
		integrity: 'sha512-tBWd54VCnOCbmkwbawb/C1jLY7ngv1+v90+QK/qOCIw/Iu0JHWNU68J6bZpBoPPt/iYYC3h4bh3tsVf6oj6oLQ==',
		shasum: 'd5f81d33d6bbfe3715d9df205db55ec344444b31'
	},
	{
		version: '7.2.4',
		commit: 'e3e205501c4f74157332651ea75fa6b7a195c549',
		integrity: 'sha512-4uw+0ZRzDiaJAuFtdDBqXTPObv1WvuPAXg7u1W+G4fApugXCbR0x8HJOtgkx78kpzuL87M39Ikkp0QNKgoM/vg==',
		shasum: 'ec9da26a491d48ee9bffe5e628914d14e5ce1872'
	}
]

export const tarballFileName = (version: string): string => `baileys-${version}.tgz`

/** Repository root, derived from this module so custom `--local` paths work. */
export const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..')

const listRelativeFiles = (rootDir: string, dir = rootDir, out: string[] = []): string[] => {
	for (const name of readdirSync(dir)) {
		const full = join(dir, name)
		if (lstatSync(full).isDirectory()) listRelativeFiles(rootDir, full, out)
		else out.push(relative(rootDir, full).replaceAll(sep, '/'))
	}
	return out
}

const fileDigest = (filePath: string): string => {
	if (lstatSync(filePath).isSymbolicLink()) return `link:${readlinkSync(filePath)}`
	return `sha256:${createHash('sha256').update(readFileSync(filePath)).digest('hex')}`
}

/**
 * Bind the audited install tree to the verified tarball bytes. The tarball
 * is extracted to a scratch directory and every file in the install must
 * match the extracted file with the same relative path, so a locally
 * patched extraction cannot pass as the verified artifact.
 */
export const verifyInstallMatchesTarball = (tarballPath: string, packageDir: string): void => {
	const scratch = mkdtempSync(join(tmpdir(), 'baileyrs-matrix-tarball-'))
	try {
		try {
			execFileSync('tar', ['-xzf', tarballPath, '-C', scratch], { stdio: 'pipe' })
		} catch (error) {
			throw new Error(
				`failed to extract ${tarballPath} with the system tar for install verification: ${error instanceof Error ? error.message : String(error)}`,
				{ cause: error }
			)
		}
		const extractedDir = join(scratch, 'package')
		const expected = new Set(listRelativeFiles(extractedDir))
		const actual = new Set(listRelativeFiles(packageDir))
		const differences: string[] = []
		for (const name of expected) if (!actual.has(name)) differences.push(`missing ${name}`)
		for (const name of actual) if (!expected.has(name)) differences.push(`extra ${name}`)
		for (const name of expected) {
			if (!actual.has(name)) continue
			if (fileDigest(join(extractedDir, name)) !== fileDigest(join(packageDir, name))) {
				differences.push(`changed ${name}`)
			}
		}
		if (differences.length > 0) {
			throw new Error(
				`install at ${packageDir} does not match verified tarball ${tarballPath}: ${differences.slice(0, 10).join('; ')}`
			)
		}
	} finally {
		rmSync(scratch, { recursive: true, force: true })
	}
}

export const verifyTarballBytes = (bytes: Uint8Array, pin: BaileysVersionPin): void => {
	const integrity = `sha512-${createHash('sha512').update(bytes).digest('base64')}`
	if (integrity !== pin.integrity) {
		throw new Error(
			`baileys@${pin.version} tarball integrity mismatch: computed ${integrity}, expected ${pin.integrity}`
		)
	}
	const shasum = createHash('sha1').update(bytes).digest('hex')
	if (shasum !== pin.shasum) {
		throw new Error(`baileys@${pin.version} tarball shasum mismatch: computed ${shasum}, expected ${pin.shasum}`)
	}
}

interface PackageManifest {
	version?: string
	types?: string
	typings?: string
}

/**
 * Resolve the declaration entry of one isolated install from its own
 * package.json. The version in the manifest must equal the pinned version,
 * so an install directory cannot silently stand in for another release.
 * Returns the absolute `.d.ts` path the auditor must receive.
 */
export const resolveDeclarationEntry = (packageDir: string, expectedVersion: string): string => {
	const manifestPath = join(packageDir, 'package.json')
	if (!existsSync(manifestPath)) throw new Error(`isolated install has no package.json: ${manifestPath}`)
	const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as PackageManifest
	if (manifest.version !== expectedVersion) {
		throw new Error(`isolated install at ${packageDir} is baileys@${manifest.version}, expected ${expectedVersion}`)
	}
	const declaration = manifest.types ?? manifest.typings
	if (!declaration) throw new Error(`baileys@${expectedVersion} does not declare a types entry in package.json`)
	const entry = resolve(packageDir, declaration)
	if (!existsSync(entry)) throw new Error(`baileys@${expectedVersion} declaration entry does not exist: ${entry}`)
	return entry
}

const normalizeText = (value: string, replacements: ReadonlyArray<readonly [string, string]>): string => {
	let result = value
	for (const [from, to] of replacements) result = result.replaceAll(from, to)
	return result
}

export interface VersionMatrixEntry {
	version: string
	commit: string
	integrity: string
	shasum: string
	tarballVerified: boolean
	/**
	 * Whether this entry is complete evidence: tarball verified against the
	 * pinned hashes and install tree, nothing truncated, no compiler
	 * diagnostics, and non-zero event evidence. Version differences in the
	 * category counts do not affect this flag. A complete entry is still
	 * only declaration evidence, not runtime parity.
	 */
	evidenceComplete: boolean
	declarationEntry: string
	categories: CompatibilityReport['summary']['categories']
	truncated: boolean
	droppedItems: number
	diagnostics: number
	strictFailed: boolean
	items?: AuditItem[]
}

export interface VersionMatrixSnapshot {
	compiler: string
	localEntry: string
	/** Field recursion bound for every audit in this snapshot. Evidence past this depth is not collected. */
	maxDepth: number
	versions: VersionMatrixEntry[]
}

/**
 * Qualification gate for a matrix snapshot. Fails when any entry has
 * incomplete evidence: an unverified tarball, truncated items, compiler
 * diagnostics, or zero event evidence. Differences between versions are
 * inventory findings and never fail this gate by themselves.
 */
export const strictMatrixFailed = (snapshot: VersionMatrixSnapshot): boolean =>
	snapshot.versions.length === 0 || snapshot.versions.some(entry => !entry.evidenceComplete)

/**
 * Strip machine-specific paths so two runs of the same inputs produce byte
 * identical snapshots. Only path prefixes change. Item order, statuses,
 * expected/actual text, and counts pass through untouched.
 */
export const normalizeReport = (
	report: CompatibilityReport,
	pin: BaileysVersionPin,
	options: {
		installPackageDir: string
		declarationEntry: string
		includeItems: boolean
		rootDir?: string
		tarballVerified?: boolean
		localEntryDir?: string
	}
): VersionMatrixEntry => {
	const rootDir = resolve(options.rootDir ?? repoRoot)
	// `locationOf` in the auditor records paths relative to the working
	// directory, so both the absolute install path and the cwd-relative
	// prefix must be replaced or the snapshot depends on where the
	// installs directory lives. That includes installs outside the
	// repository tree, whose relative prefix starts with `..` segments.
	// Local locations get the repository root stripped so in-repo builds
	// keep their stable form, and an external build root maps to `lib`.
	const relativePackageDir = relative(process.cwd(), resolve(options.installPackageDir)).replaceAll(sep, '/')
	const relativeLocalDir = options.localEntryDir
		? relative(process.cwd(), resolve(options.localEntryDir)).replaceAll(sep, '/')
		: ''
	// Relative prefixes run first: an absolute install path is also a
	// substring of its cwd-relative form, and replacing it first would
	// leave the `../` climb behind in the output.
	const replacements: Array<readonly [string, string]> = [
		...(relativePackageDir ? ([[relativePackageDir, `baileys@${pin.version}`]] as const) : []),
		...(relativeLocalDir.startsWith('..') ? ([[relativeLocalDir, 'lib']] as const) : []),
		[options.installPackageDir, `baileys@${pin.version}`],
		[options.installPackageDir.replaceAll(sep, '/'), `baileys@${pin.version}`],
		[dirname(options.declarationEntry), `baileys@${pin.version}`],
		...(options.localEntryDir
			? ([
					[resolve(options.localEntryDir), 'lib'],
					[resolve(options.localEntryDir).replaceAll(sep, '/'), 'lib']
				] as const)
			: []),
		[`${rootDir}/`, ''],
		[`${rootDir.replaceAll(sep, '/')}/`, '']
	]
	// Type text can carry the same paths (`typeof import("/tmp/...")`), so
	// expected, actual, and detail get the same replacements as locations.
	const normalizeItem = (item: AuditItem): AuditItem => ({
		...item,
		...(item.upstreamLocation ? { upstreamLocation: normalizeText(item.upstreamLocation, replacements) } : {}),
		...(item.localLocation ? { localLocation: normalizeText(item.localLocation, replacements) } : {}),
		...(item.expected ? { expected: normalizeText(item.expected, replacements) } : {}),
		...(item.actual ? { actual: normalizeText(item.actual, replacements) } : {}),
		...(item.detail ? { detail: normalizeText(item.detail, replacements) } : {})
	})
	// The missing-map placeholder item makes `events.total` nonzero without
	// any real event evidence behind it, so it must not count here.
	const hasEventEvidence =
		report.summary.categories.events.total > 0 &&
		!report.items.some(
			item => item.category === 'events' && item.path === 'BaileysEventMap' && item.status === 'missing'
		)
	const entry: VersionMatrixEntry = {
		version: pin.version,
		commit: pin.commit,
		integrity: pin.integrity,
		shasum: pin.shasum,
		tarballVerified: options.tarballVerified ?? false,
		evidenceComplete:
			(options.tarballVerified ?? false) && !report.truncated && report.diagnostics.length === 0 && hasEventEvidence,
		declarationEntry: `baileys@${pin.version}/${options.declarationEntry.slice(options.installPackageDir.length + 1).replaceAll(sep, '/')}`,
		categories: report.summary.categories,
		truncated: report.truncated,
		droppedItems: report.droppedItems,
		diagnostics: report.diagnostics.length,
		strictFailed: strictAuditFailed(report)
	}
	if (options.includeItems) {
		entry.items = report.items.filter(item => item.status !== 'matched').map(normalizeItem)
	}
	return entry
}

export interface VersionMatrixOptions {
	localEntry: string
	installsDir: string
	tarballsDir?: string
	includeItems?: boolean
	maxDepth?: number
}

/**
 * Audit the local build against every pinned release. Each upstream entry is
 * passed to the auditor by absolute path, resolved from that install's own
 * manifest. The `baileys` package name is never used here, because that
 * resolves the locally installed rc14 reference instead of the version
 * under test.
 */
export const runVersionMatrix = (options: VersionMatrixOptions): VersionMatrixSnapshot => {
	const localEntry = resolve(options.localEntry)
	if (!existsSync(localEntry)) {
		throw new Error(`local declaration entry does not exist: ${localEntry}; run npm run build first`)
	}
	const installsRoot = resolve(options.installsDir)
	// Resolve the compiler from this module location, not from the local
	// entry path, so a custom build directory outside the repository works.
	let compilerVersion = 'unknown'
	try {
		const compilerManifest = JSON.parse(
			readFileSync(join(repoRoot, 'node_modules', 'typescript-compat-auditor', 'package.json'), 'utf8')
		) as { version?: string }
		compilerVersion = compilerManifest.version ?? 'unknown'
	} catch {
		compilerVersion = 'unknown'
	}
	const relativeLocal = relative(repoRoot, localEntry).replaceAll(sep, '/')
	const recordedLocalEntry = relativeLocal && !relativeLocal.startsWith('..') ? relativeLocal : basename(localEntry)
	const versions: VersionMatrixEntry[] = []
	for (const pin of BAILEYS_VERSION_PINS) {
		const packageDir = join(installsRoot, pin.version, 'package')
		const declarationEntry = resolveDeclarationEntry(packageDir, pin.version)
		let tarballVerified = false
		if (options.tarballsDir) {
			const tarballPath = join(resolve(options.tarballsDir), tarballFileName(pin.version))
			if (!existsSync(tarballPath)) throw new Error(`tarball does not exist: ${tarballPath}`)
			verifyTarballBytes(readFileSync(tarballPath), pin)
			verifyInstallMatchesTarball(tarballPath, packageDir)
			tarballVerified = true
		}
		const report = runCompatibilityAudit({
			localEntry,
			upstreamEntry: declarationEntry,
			maxDepth: options.maxDepth
		})
		const entry = normalizeReport(report, pin, {
			installPackageDir: packageDir,
			declarationEntry,
			includeItems: options.includeItems ?? false,
			rootDir: repoRoot,
			localEntryDir: dirname(localEntry),
			tarballVerified
		})
		versions.push(entry)
	}
	return {
		compiler: `typescript-compat-auditor@${compilerVersion}`,
		localEntry: recordedLocalEntry,
		maxDepth: options.maxDepth ?? 3,
		versions
	}
}
