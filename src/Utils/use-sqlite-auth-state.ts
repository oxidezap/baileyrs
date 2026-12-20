import { lstat, open } from 'node:fs/promises'
import type { JsStoreCallbacks } from '@oxidezap/whatsapp-rust-bridge'
import type { AuthenticationCreds, AuthenticationState } from '../Types/index.ts'
import { atomicCallbacks, type AtomicRowView } from './atomic-store.ts'
import { restrictCreatedFile } from './sqlite-created-file.ts'
import { createDeviceProjection, hasInlineDeviceAccount } from '../Compatibility/legacy-store/device.ts'
import { projectNativeStore } from '../Compatibility/legacy-store/native-projection.ts'
import { initAuthCreds } from './generics.ts'

/**
 * The parts of a `node:sqlite` `DatabaseSync` handle this adapter uses.
 * Declared structurally so older `@types/node` baselines and bundlers do
 * not need to resolve the built-in module at build time. A real
 * `DatabaseSync` fits this shape.
 */
export interface NodeSqliteDatabase {
	/** whether a transaction is open; present from Node 22.16 */
	readonly isTransaction?: boolean
	exec(sql: string): unknown
	prepare(sql: string): NodeSqliteStatement
	close(): void
}

interface NodeSqliteStatement {
	get(...params: unknown[]): unknown
	run(...params: unknown[]): unknown
	iterate(...params: unknown[]): Iterator<unknown>
}

/**
 * The parts of a caller-supplied better-sqlite3 `Database` handle this
 * adapter uses, declared structurally. The package is never imported,
 * loaded, or depended on by this project; a caller who installs it
 * themselves can pass an instance as `{ database }`. Its
 * `transaction()` helper takes the write lock with the `.immediate`
 * flavour used below.
 */
export interface BetterSqlite3Database {
	/** whether a transaction is open on this handle */
	readonly inTransaction?: boolean
	pragma?(source: string): unknown
	exec(sql: string): unknown
	prepare(sql: string): BetterSqlite3Statement
	transaction(fn: () => void): {
		(...args: unknown[]): unknown
		immediate(...args: unknown[]): unknown
	}
	close(): void
}

interface BetterSqlite3Statement {
	get(...params: unknown[]): unknown
	run(...params: unknown[]): unknown
	iterate(...params: unknown[]): IterableIterator<unknown>
}

export type SqliteAuthStateOptions = {
	/**
	 * Filesystem path to a new or previously created Baileyrs SQLite
	 * database file. On POSIX a missing file is created exclusively
	 * with owner-only permissions before SQLite writes anything; an
	 * existing file must already be a regular, non-symlink file with
	 * no group/other permission bits, and is refused unchanged
	 * otherwise (never chmodded here). `dbPath` and its parent
	 * directories must be trusted, private locations: SQLite opens the
	 * path by name, so this cannot shield against a third party
	 * retargeting the database or sidecar names in a shared writable
	 * directory. Use `':memory:'` for an in-process ephemeral store
	 * (useful in tests).
	 *
	 * A database in the upstream Baileys `useSqliteAuthState` format
	 * (tables `creds` and `signal_keys`) is rejected explicitly; this
	 * helper never adopts or migrates such a file in place.
	 */
	dbPath?: string
	/**
	 * A pre-opened, idle handle to use instead of opening `dbPath` with
	 * `node:sqlite`: either a `node:sqlite` `DatabaseSync` or a
	 * better-sqlite3 `Database` the caller installed and opened
	 * themselves. The project never imports that package; the handle is
	 * used structurally. The handle must not be in a transaction when
	 * passed, and the caller must not start one while the store is in
	 * use. File permissions for a caller-opened database are the
	 * caller's responsibility; this helper never chmods a supplied
	 * handle's file. `close()` still closes it, but a failed
	 * initialization never closes a caller-supplied handle.
	 */
	database?: BetterSqlite3Database | NodeSqliteDatabase
}

const DEVICE_STORE = 'device'
const DEVICE_RECORDS = ['device', 'account'] as const

const KV_TABLE = 'baileyrs_auth_kv'
const META_TABLE = 'baileyrs_auth_meta'
const FORMAT_KEY = 'format'
const FORMAT_VALUE = 'baileyrs-kv-v1'
const NODE_SQLITE_HINT =
	'use a Node.js runtime with the built-in `node:sqlite` (Node 22.13+ or 23.4+, no flag needed), or pass a pre-opened handle as `database`'

const errorMessage = (err: unknown): string => (err instanceof Error ? err.message : String(err))
const withCause = (message: string, cause: unknown): Error => Object.assign(new Error(message), { cause })

type PreparedStatement = {
	get(...params: unknown[]): unknown
	run(...params: unknown[]): { changes: number }
	iterate(...params: unknown[]): IterableIterator<unknown>
}

type SqliteHandle = {
	exec(sql: string): void
	prepare(sql: string): PreparedStatement
	/** Runs `fn` in a fresh immediate transaction owned by this store. */
	immediateTransaction(fn: () => void): () => void
	/**
	 * Live read of whether a transaction is open on the underlying
	 * handle. `undefined` means this handle exposes no readable
	 * transaction state (`node:sqlite` before 22.16 has no
	 * `isTransaction`); callers must not treat that as idle.
	 */
	inTransaction(): boolean | undefined
	close(): void
}

const externalTransactionError = (): Error =>
	new Error(
		'useSqliteAuthState: the SQLite handle has an externally started active transaction. ' +
			'Commit or roll back that transaction first; writes through this store must commit durably on their own and never join a caller transaction.'
	)

const runChanges = (result: unknown): number => {
	if (result && typeof result === 'object' && 'changes' in result) {
		const changes = (result as { changes: unknown }).changes
		if (typeof changes === 'number') return changes
		if (typeof changes === 'bigint') return Number(changes)
	}
	return 0
}

const wrapBetterSqlite = (db: BetterSqlite3Database): SqliteHandle => ({
	exec: sql => {
		db.exec(sql)
	},
	prepare: sql => {
		const stmt = db.prepare(sql)
		return {
			get: (...params: unknown[]) => stmt.get(...params),
			run: (...params: unknown[]) => ({ changes: runChanges(stmt.run(...params)) }),
			iterate: (...params: unknown[]) => stmt.iterate(...params) as IterableIterator<unknown>
		}
	},
	// better-sqlite3's `transaction()` defaults to DEFERRED: the write lock
	// is only taken on the first writing statement, which under concurrency
	// can produce `SQLITE_BUSY` when two callers race to upgrade. The
	// `.immediate` flavour takes the write lock up front.
	immediateTransaction: fn => {
		const tx = db.transaction(fn)
		return () => {
			tx.immediate()
		}
	},
	inTransaction: () => (typeof db.inTransaction === 'boolean' ? db.inTransaction : undefined),
	close: () => {
		db.close()
	}
})

const wrapNodeSqlite = (db: NodeSqliteDatabase): SqliteHandle => ({
	exec: sql => {
		db.exec(sql)
	},
	prepare: sql => {
		const stmt = db.prepare(sql)
		return {
			get: (...params: unknown[]) => stmt.get(...params),
			run: (...params: unknown[]) => ({ changes: runChanges(stmt.run(...params)) }),
			iterate: (...params: unknown[]) =>
				({ [Symbol.iterator]: () => stmt.iterate(...params) }) as IterableIterator<unknown>
		}
	},
	// `DatabaseSync` has no transaction helper. Take the write lock up
	// front and commit or roll back the whole call. The caller guards in
	// `useSqliteAuthState` reject externally started transactions before
	// this runs, so `BEGIN IMMEDIATE` here always opens a transaction
	// owned by this store; if it throws, nothing of ours is rolled back.
	immediateTransaction: fn => () => {
		try {
			db.exec('BEGIN IMMEDIATE')
		} catch (err) {
			// On runtimes without `isTransaction` this is the verifiable
			// signal that a transaction the caller started is already
			// open on this handle; refuse instead of joining it.
			if (/within a transaction/i.test(errorMessage(err))) throw externalTransactionError()
			throw err
		}
		try {
			fn()
			db.exec('COMMIT')
		} catch (err) {
			try {
				db.exec('ROLLBACK')
			} catch {
				// SQLite may already have rolled back; the original error wins.
			}
			throw err
		}
	},
	// Live read: a snapshot taken at wrap time would miss a transaction
	// the caller starts afterwards through their own handle reference.
	inTransaction: () => (typeof db.isTransaction === 'boolean' ? db.isTransaction : undefined),
	close: () => {
		db.close()
	}
})

type NodeSqliteConstructor = new (path: string) => NodeSqliteDatabase

const asRecord = (value: unknown): Record<string, unknown> | undefined =>
	typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : undefined

// A variable specifier keeps bundlers from resolving the optional or
// built-in module at build time, and keeps TypeScript baselines without
// `node:sqlite` types from failing the build.
const loadSqliteModule = async (specifier: string): Promise<Record<string, unknown> | undefined> =>
	asRecord(await import(specifier))

const loadNodeSqlite = async (): Promise<NodeSqliteConstructor> => {
	const mod = await loadSqliteModule('node:sqlite')
	const ctor = mod?.DatabaseSync ?? asRecord(mod?.default)?.DatabaseSync
	if (typeof ctor !== 'function') throw new Error('`node:sqlite` does not export `DatabaseSync`')
	return ctor as NodeSqliteConstructor
}

const isBetterSqliteDatabase = (db: BetterSqlite3Database | NodeSqliteDatabase): db is BetterSqlite3Database =>
	typeof (db as BetterSqlite3Database).pragma === 'function' &&
	typeof (db as BetterSqlite3Database).transaction === 'function'

const wrapDatabase = (db: BetterSqlite3Database | NodeSqliteDatabase): SqliteHandle => {
	if (typeof db.exec !== 'function' || typeof db.prepare !== 'function' || typeof db.close !== 'function') {
		throw new TypeError(
			'useSqliteAuthState database must be a better-sqlite3 Database or a node:sqlite DatabaseSync handle'
		)
	}
	return isBetterSqliteDatabase(db) ? wrapBetterSqlite(db) : wrapNodeSqlite(db as NodeSqliteDatabase)
}

/**
 * Open `dbPath` with Node's built-in `node:sqlite` only. This project
 * adds no SQLite dependency; callers needing a different SQLite
 * library pass a pre-opened handle as `{ database }` instead.
 */
const validateExistingDbFile = (stats: Awaited<ReturnType<typeof lstat>>, dbPath: string): void => {
	if (stats.isSymbolicLink()) {
		throw new Error(
			`refusing to open symlinked SQLite auth database path: ${dbPath}; pass the real file path (owner-only regular file)`
		)
	}
	if (!stats.isFile()) {
		throw new Error(`refusing to open non-regular SQLite auth database path: ${dbPath}`)
	}
	if ((Number(stats.mode) & 0o077) !== 0) {
		throw new Error(
			`refusing to open SQLite auth database with permissive mode ${(Number(stats.mode) & 0o777).toString(8)}: ${dbPath}; ` +
				'stop all writers and confirm this is your own file, then chmod 0600 it yourself (this helper never changes permissions on an existing file)'
		)
	}
}

/**
 * A pre-existing WAL sidecar must already be owner-only too: SQLite
 * mirrors the database file's permissions onto sidecars it creates,
 * but a leftover `-wal`/`-shm` from a crash under looser permissions
 * keeps its mode when reopened. Validated like the database file and
 * never chmodded here.
 */
const validateExistingSidecar = async (sidecarPath: string): Promise<void> => {
	let stats: Awaited<ReturnType<typeof lstat>>
	try {
		stats = await lstat(sidecarPath)
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code === 'ENOENT') return
		throw err
	}
	if (stats.isSymbolicLink()) {
		throw new Error(
			`refusing to open SQLite auth database with symlinked sidecar: ${sidecarPath}; remove the link and let SQLite recreate the sidecar`
		)
	}
	if (!stats.isFile()) {
		throw new Error(`refusing to open SQLite auth database with non-regular sidecar: ${sidecarPath}`)
	}
	if ((Number(stats.mode) & 0o077) !== 0) {
		throw new Error(
			`refusing to open SQLite auth database with permissive sidecar mode ${(Number(stats.mode) & 0o777).toString(8)}: ${sidecarPath}; ` +
				'stop all writers and confirm this is your own file, then chmod 0600 it yourself (this helper never changes permissions on an existing file)'
		)
	}
}

/**
 * Establish owner-only permissions before SQLite can write a byte.
 * POSIX only: Windows files always report broad POSIX-mode bits, so
 * enforcement there would refuse every real database while proving
 * nothing about ACLs. Missing files are created exclusively at
 * `0600` (a racing creator that wins gets the existing-file
 * validation instead); existing files are validated, never chmodded.
 * A file this call just created is only ever inspected or tightened
 * through its own open `FileHandle` while it is still open, never by
 * pathname after closing; if the filesystem cannot sustain `0600`
 * even then, opening fails and the caller removes the empty file
 * this call created. Nothing is deleted here.
 *
 * Residual limit: `DatabaseSync(dbPath)` below reopens by pathname,
 * so the path and its parent directories must be trusted, private
 * locations. This hardening governs permissions at creation and
 * validation of pre-existing files; it does not promise protection
 * against concurrent pathname tampering by third parties in a
 * shared writable directory.
 */
const ensureRestrictedDbFile = async (dbPath: string): Promise<void> => {
	if (dbPath === ':memory:' || process.platform === 'win32') return
	await validateExistingSidecar(`${dbPath}-wal`)
	await validateExistingSidecar(`${dbPath}-shm`)
	let stats: Awaited<ReturnType<typeof lstat>> | undefined
	try {
		stats = await lstat(dbPath)
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
	}
	if (stats) {
		validateExistingDbFile(stats, dbPath)
		return
	}
	let handle: Awaited<ReturnType<typeof open>> | undefined
	try {
		handle = await open(dbPath, 'wx', 0o600)
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err
		validateExistingDbFile(await lstat(dbPath), dbPath)
		return
	}
	// Only the open handle this call created is inspected or tightened,
	// never by pathname after closing, and nothing is deleted here.
	await restrictCreatedFile(handle, dbPath)
}

const openSqlite = async (dbPath: string): Promise<SqliteHandle> => {
	const unavailable = (cause: unknown): Error =>
		withCause(
			`\`node:sqlite\` is not available in this Node.js runtime (${process.version}). Either ${NODE_SQLITE_HINT}.`,
			cause
		)
	let DatabaseSync: NodeSqliteConstructor
	try {
		DatabaseSync = await loadNodeSqlite()
	} catch (err) {
		throw unavailable(err)
	}
	// Opening and configuring are separate from importing: a bad path or
	// a failed pragma is an open failure, not a missing module, so the
	// original error propagates unchanged instead of runtime advice.
	// Permissions are established before SQLite writes anything.
	await ensureRestrictedDbFile(dbPath)
	let db: SqliteHandle | undefined
	try {
		db = wrapNodeSqlite(new DatabaseSync(dbPath))
		// Connection-local setting; doing it here cannot write to a
		// foreign database beyond opening it.
		db.exec('PRAGMA busy_timeout = 5000')
	} catch (err) {
		if (db) {
			try {
				db.close()
			} catch {
				// best-effort — original error wins.
			}
		}
		throw err
	}
	return db
}

const upstreamFormatError = (): Error =>
	new Error(
		'useSqliteAuthState: this database uses the upstream Baileys SQLite format (tables `creds` and `signal_keys`), ' +
			'which is different from the Baileyrs SQLite store format. Stop all writers and point useSqliteAuthState at a new ' +
			'`dbPath`; an upstream database is never adopted or migrated in place.'
	)

const unknownFormatError = (tables: readonly string[]): Error =>
	new Error(
		`useSqliteAuthState: unrecognized SQLite database format (tables: ${tables.join(', ') || 'none'}). ` +
			'Point useSqliteAuthState at a new empty `dbPath`; existing databases from other tools are never adopted silently.'
	)

/**
 * Rebuild the credential mirror from the device record the engine
 * persisted, mirroring `useMultiFileAuthState`: a record that fails to
 * decode leaves that part of the mirror at its default instead of
 * preventing the socket from starting.
 */
const hydrateFromStore = async (store: JsStoreCallbacks, creds: AuthenticationCreds): Promise<void> => {
	const projection = createDeviceProjection(creds)
	let inlineAccount = false
	for (const record of DEVICE_RECORDS) {
		if (record === 'account' && inlineAccount) continue
		const payload = await store.get(DEVICE_STORE, record)
		if (!payload) continue
		try {
			if (record === 'device') inlineAccount = hasInlineDeviceAccount(payload)
			projection.prepare(record, payload)()
		} catch {
			/* a record we cannot read leaves that part of the mirror at its default */
		}
	}
}

const rowBytes = (row: unknown): Uint8Array | null => {
	if (row === null || row === undefined) return null
	if (typeof row !== 'object' || !('value' in row)) throw new TypeError('sqlite auth store returned a malformed row')
	const value = (row as { value: unknown }).value
	if (value instanceof Uint8Array) return Uint8Array.from(value)
	if (value instanceof ArrayBuffer) return Uint8Array.from(new Uint8Array(value))
	throw new TypeError('sqlite auth store returned a non-binary value')
}

const rowKeyString = (row: unknown): string => {
	if (typeof row !== 'object' || row === null || !('key' in row)) {
		throw new TypeError('sqlite auth store returned a malformed key row')
	}
	const key = (row as { key: unknown }).key
	if (typeof key !== 'string') throw new TypeError('sqlite auth store returned a non-text key')
	return key
}

const rowFieldNumber = (row: unknown, field: string): number => {
	if (typeof row !== 'object' || row === null || !(field in row))
		throw new TypeError('sqlite auth store returned a malformed row')
	const value = (row as Record<string, unknown>)[field]
	if (typeof value === 'number' && Number.isInteger(value)) return value
	// Drivers may surface integer columns as bigint (for example with
	// read-bigints enabled). Accept only values exactly representable
	// as a safe integer; strings and booleans are never coerced.
	if (
		typeof value === 'bigint' &&
		value >= BigInt(-Number.MAX_SAFE_INTEGER) &&
		value <= BigInt(Number.MAX_SAFE_INTEGER)
	) {
		return Number(value)
	}
	throw new TypeError('sqlite auth store returned a non-integer field')
}

const rowText = (row: unknown, field: string): string | undefined => {
	if (row === null || row === undefined) return undefined
	if (typeof row !== 'object' || !(field in row)) throw new TypeError('sqlite auth store returned a malformed row')
	const value = (row as Record<string, unknown>)[field]
	if (value === null || value === undefined) return undefined
	if (typeof value !== 'string') throw new TypeError('sqlite auth store returned a non-text field')
	return value
}

/**
 * SQLite-backed authentication state for Baileyrs.
 *
 * Default path: `{ dbPath }` always opens Node's built-in
 * `node:sqlite`; this project adds no SQLite dependency and there is
 * no driver option. Injection path: `{ database }` accepts a
 * pre-opened idle `node:sqlite` or caller-installed better-sqlite3
 * handle, used structurally without importing that package. This is
 * not a drop-in replacement for upstream `useSqliteAuthState` options
 * or its on-disk format.
 *
 * This helper creates a new Baileyrs-format database holding the bridge
 * byte store in a single table. It reuses the existing native-store
 * projection, atomic callbacks, and device hydration; it does not
 * reimplement Signal key storage and it never logs stored values.
 *
 * Why SQLite here: one file with transactional writes. WAL runs with
 * `synchronous = FULL`, so a write that resolves has been synced to
 * disk. Every store operation either commits fully before resolving or
 * leaves the previous state untouched, including multi-row patches.
 *
 * Runtime floor, verified against the built package entrypoint:
 * Node 22.3 imports this package without loading SQLite and `{ dbPath }`
 * fails with the opt-in error below; Node 22.13 runs the default path
 * without a flag (including `Statement.iterate` and the `Uint8Array`
 * blob binding used here) but refuses injected `node:sqlite` handles
 * because they expose no `isTransaction`; Node 22.16 accepts native
 * injection. The package `engines` range is unchanged by this helper.
 *
 * Transaction ownership: the handle must be idle when passed in, and
 * the caller must not start a transaction on it while the store is in
 * use. Writes refuse while an externally started transaction is active
 * instead of joining it, so a resolved write always commits durably on
 * its own. An injected handle must expose readable transaction state
 * (`isTransaction` / `inTransaction`); one that does not is refused,
 * because idle could not be proven. Handles this helper opens itself
 * via `{ dbPath }` have no caller reference, and on runtimes without
 * `isTransaction` their writes still refuse through the store-owned
 * `BEGIN IMMEDIATE` failing as nested. A failed initialization never
 * closes a caller-supplied handle. Handles opened by `{ dbPath }` are
 * closed on init failure so their descriptor does not leak.
 *
 * Lifecycle:
 *   - `close()` closes the underlying handle. A second `close()` after a
 *     successful one is a no-op. If closing fails, the error propagates,
 *     the store stays usable, and `close()` can be retried.
 *   - After a successful `close()`, reopening the same `dbPath` resumes
 *     from the persisted rows. Store operations reject as closed.
 *   - `saveCreds` stays a no-op for upstream call-site compatibility:
 *     the bridge owns effective credentials and persists them through
 *     the store, and every SQLite write here is durable before it
 *     resolves, so there is nothing to flush. It stays a no-op after
 *     `close()` for the same reason.
 *
 * Format guard: a database carrying the upstream Baileys tables
 * (`creds`, `signal_keys`) or any other unrecognized tables is rejected
 * before anything is written, with instructions to use a new `dbPath`.
 * Verified migration from an upstream store is a separate step and is
 * not performed in place.
 */
export const useSqliteAuthState = async (
	opts: SqliteAuthStateOptions
): Promise<{ state: AuthenticationState; saveCreds: () => Promise<void>; close: () => void }> => {
	if (!opts || typeof opts !== 'object') throw new TypeError('useSqliteAuthState requires an options object')
	if ('driver' in opts && (opts as { driver?: unknown }).driver !== undefined) {
		throw new TypeError(
			'useSqliteAuthState has no `driver` option: `{ dbPath }` always opens the built-in `node:sqlite`. ' +
				'To use another SQLite library, install it yourself and pass a pre-opened handle as `{ database }`.'
		)
	}
	if (!opts.database && (typeof opts.dbPath !== 'string' || opts.dbPath.length === 0)) {
		throw new TypeError('useSqliteAuthState requires a non-empty `dbPath` or a pre-opened `database` handle')
	}

	// Track whether this call created the handle. If init fails after we
	// opened it, close it ourselves — otherwise the caller never sees a
	// `close()` to call and the file descriptor / WAL lock leaks. A
	// caller-supplied handle stays theirs, including on format refusal.
	let handle: SqliteHandle | undefined
	const ownsHandle = !opts.database
	try {
		handle = opts.database ? wrapDatabase(opts.database) : await openSqlite(opts.dbPath as string)
		const db = handle
		const transactionState = db.inTransaction()
		if (transactionState === true) throw externalTransactionError()
		if (transactionState === undefined && opts.database) {
			throw new Error(
				'useSqliteAuthState: the supplied handle does not expose readable transaction state ' +
					'(`isTransaction` on node:sqlite or `inTransaction` on better-sqlite3), so this store cannot prove ' +
					'writes would commit independently. Pass a handle from a runtime that exposes it, or use `{ dbPath }`.'
			)
		}

		// Format guard runs before any write pragma or DDL, so refusing a
		// foreign database leaves its file untouched.
		const tableRows: string[] = []
		for (const row of db.prepare("SELECT name FROM sqlite_master WHERE type IN ('table', 'view')").iterate()) {
			const name = rowText(row, 'name')
			if (name !== undefined && !name.startsWith('sqlite_')) tableRows.push(name)
		}
		const tables = new Set(tableRows)
		if (tables.has('creds') || tables.has('signal_keys')) throw upstreamFormatError()
		// The Baileyrs objects must be real tables carrying exactly the
		// minimal schema this store creates, primary keys included. A
		// view or a look-alike table with the right names is another
		// tool's object and is never adopted. Reads only: refusing
		// here leaves the file untouched, before `PRAGMA journal_mode`.
		const ownSchemaValid = (): boolean => {
			try {
				const types = new Map<string, string>()
				for (const row of db
					.prepare('SELECT name, type FROM sqlite_master WHERE name IN (?, ?)')
					.iterate(META_TABLE, KV_TABLE)) {
					const name = rowText(row, 'name')
					const type = rowText(row, 'type')
					if (name !== undefined && type !== undefined) types.set(name, type)
				}
				if (types.get(META_TABLE) !== 'table' || types.get(KV_TABLE) !== 'table') return false
				const expected = new Map<string, ReadonlyArray<readonly [string, string, number | null, number]>>([
					[
						META_TABLE,
						[
							['key', 'TEXT', null, 1],
							['value', 'TEXT', 1, 0]
						]
					],
					[
						KV_TABLE,
						[
							['store', 'TEXT', 1, 1],
							['key', 'TEXT', 1, 2],
							['value', 'BLOB', 1, 0]
						]
					]
				])
				for (const [table, columns] of expected) {
					const rows = [...db.prepare(`PRAGMA table_info(${table})`).iterate()]
					if (rows.length !== columns.length) return false
					for (let i = 0; i < rows.length; i++) {
						const column = columns[i]
						if (!column) return false
						const [name, type, notnull, pk] = column
						if (rowText(rows[i], 'name') !== name || rowText(rows[i], 'type') !== type) return false
						if (rowFieldNumber(rows[i], 'pk') !== pk) return false
						if (notnull !== null && rowFieldNumber(rows[i], 'notnull') !== notnull) return false
					}
				}
				return true
			} catch {
				return false
			}
		}
		if (tables.has(META_TABLE)) {
			if (tables.size !== 2 || !tables.has(KV_TABLE) || !ownSchemaValid()) {
				throw unknownFormatError(tableRows)
			}
			const format = rowText(db.prepare(`SELECT value FROM ${META_TABLE} WHERE key = ?`).get(FORMAT_KEY), 'value')
			if (format !== FORMAT_VALUE) {
				throw unknownFormatError(tableRows)
			}
		} else if (tables.size > 0) {
			throw unknownFormatError(tableRows)
		}

		db.exec('PRAGMA journal_mode = WAL')
		db.exec('PRAGMA synchronous = FULL')

		let closed = false
		let ownedDepth = 0
		const assertOpen = (): void => {
			if (closed) {
				throw new Error('sqlite auth store is closed; reopen it with useSqliteAuthState to resume')
			}
		}
		const reentrantError = (): Error =>
			new Error(
				'reentrant sqlite auth store write during an active store transaction; ' +
					'inside atomic callbacks use the transaction rows view instead of store methods'
			)
		const assertWritable = (): void => {
			assertOpen()
			if (ownedDepth > 0) throw reentrantError()
			if (db.inTransaction() === true) throw externalTransactionError()
		}
		// Runs `fn` in a transaction owned by this store. No legitimate
		// caller re-enters during one: atomic callbacks receive a rows
		// view, and every transaction here runs synchronously from
		// `BEGIN` to `COMMIT`, so re-entry is refused rather than joined
		// (a joined write could resolve before the outer commit is
		// durable). An externally started transaction is likewise
		// refused before anything is written, so no write can resolve
		// inside a caller transaction that a later caller rollback
		// would silently undo.
		const runImmediate = (fn: () => void): void => {
			if (ownedDepth > 0) throw reentrantError()
			assertWritable()
			ownedDepth++
			try {
				db.immediateTransaction(fn)()
			} finally {
				ownedDepth--
			}
		}

		if (!tables.has(META_TABLE)) {
			runImmediate(() => {
				db.exec(`CREATE TABLE IF NOT EXISTS ${META_TABLE} (key TEXT PRIMARY KEY, value TEXT NOT NULL)`)
				db.exec(
					`CREATE TABLE IF NOT EXISTS ${KV_TABLE} (store TEXT NOT NULL, key TEXT NOT NULL, value BLOB NOT NULL, PRIMARY KEY (store, key))`
				)
				db.prepare(`INSERT OR IGNORE INTO ${META_TABLE} (key, value) VALUES (?, ?)`).run(FORMAT_KEY, FORMAT_VALUE)
			})
		}

		const stmts = {
			select: db.prepare(`SELECT value FROM ${KV_TABLE} WHERE store = ? AND key = ?`),
			upsert: db.prepare(
				`INSERT INTO ${KV_TABLE} (store, key, value) VALUES (?, ?, ?) ON CONFLICT(store, key) DO UPDATE SET value = excluded.value`
			),
			remove: db.prepare(`DELETE FROM ${KV_TABLE} WHERE store = ? AND key = ?`),
			// `substr` comparison keeps `%`, `_`, and quotes in a prefix
			// literal; a LIKE pattern would treat them as wildcards. The
			// length comes from SQLite itself, whose character count
			// differs from JavaScript string length for astral symbols.
			listKeys: db.prepare(
				`SELECT key FROM ${KV_TABLE} WHERE store = ? AND substr(key, 1, length(?)) = ? ORDER BY key`
			),
			removePrefix: db.prepare(`DELETE FROM ${KV_TABLE} WHERE store = ? AND substr(key, 1, length(?)) = ?`)
		}

		const getRaw = (store: string, key: string): Uint8Array | null => rowBytes(stmts.select.get(store, key))

		const rows: AtomicRowView = {
			get: rawKey => {
				const [storeName, key]: [string, string] = JSON.parse(rawKey) as [string, string]
				return getRaw(storeName, key) ?? undefined
			},
			has: rawKey => rows.get(rawKey) !== undefined,
			set: (rawKey, value) => {
				const [storeName, key]: [string, string] = JSON.parse(rawKey) as [string, string]
				stmts.upsert.run(storeName, key, Uint8Array.from(value))
				return rows
			},
			delete: rawKey => {
				const [storeName, key]: [string, string] = JSON.parse(rawKey) as [string, string]
				return stmts.remove.run(storeName, key).changes > 0
			},
			deletePrefix: (storeName, prefix) => {
				stmts.removePrefix.run(storeName, prefix, prefix)
			}
		}

		const store: NonNullable<AuthenticationState['store']> = {
			...atomicCallbacks(async change => {
				// The callback is synchronous by contract and the whole
				// transaction runs without an await in between, so no
				// other call on this handle can interleave inside it.
				runImmediate(() => change(rows))
			}),
			async get(storeName, key) {
				assertOpen()
				return getRaw(storeName, key)
			},
			async set(storeName, key, value) {
				assertWritable()
				const copy = Uint8Array.from(value)
				runImmediate(() => {
					stmts.upsert.run(storeName, key, copy)
				})
			},
			async delete(storeName, key) {
				assertWritable()
				runImmediate(() => {
					stmts.remove.run(storeName, key)
				})
			},
			async setMany(storeName, entries) {
				assertWritable()
				const additions = entries.map(([key, value]) => [key, Uint8Array.from(value)] as const)
				if (additions.length === 0) return
				runImmediate(() => {
					for (const [key, value] of additions) stmts.upsert.run(storeName, key, value)
				})
			},
			async getMany(storeName, keys) {
				assertOpen()
				const out: [string, Uint8Array][] = []
				for (const key of keys) {
					const value = getRaw(storeName, key)
					if (value !== null) out.push([key, value])
				}
				return out
			},
			async deleteMany(storeName, keys) {
				assertWritable()
				const requested = [...keys]
				if (requested.length === 0) return
				runImmediate(() => {
					for (const key of requested) stmts.remove.run(storeName, key)
				})
			},
			async listKeys(storeName, prefix = '') {
				assertOpen()
				const out: string[] = []
				for (const row of stmts.listKeys.iterate(storeName, prefix, prefix)) out.push(rowKeyString(row))
				return out
			},
			async deletePrefix(storeName, prefix) {
				assertWritable()
				let changes = 0
				runImmediate(() => {
					changes = stmts.removePrefix.run(storeName, prefix, prefix).changes
				})
				return changes
			},
			capabilities: { batch: true, enumerate: true, prefixDelete: true },
			async flush() {
				assertOpen()
				// Every write commits before it resolves; nothing is pending.
			}
		}

		const creds = initAuthCreds()
		// Hydrate before projecting, so the codecs capture the persisted
		// identity rather than the throwaway `initAuthCreds()` values.
		await hydrateFromStore(store, creds)
		const keys: AuthenticationState['keys'] = projectNativeStore(store, creds)

		return {
			state: { creds, keys, store },
			saveCreds: async () => {
				// No-op: the bridge persists effective credentials through
				// `store.set('device', …)` and each write is durable
				// before it resolves. Kept so upstream call sites wiring
				// `ev.on('creds.update', saveCreds)` keep working.
			},
			close: () => {
				if (closed) return
				if (ownedDepth > 0) throw new Error('sqlite auth store cannot be closed during an active store transaction')
				if (db.inTransaction() === true) {
					throw new Error(
						'sqlite auth store cannot be closed while an externally started transaction is active on the handle; ' +
							'commit or roll back that transaction first'
					)
				}
				// Only a successful underlying close marks the store
				// closed. A failed close propagates, leaves the handle
				// usable, and can be retried; committed rows are already
				// durable either way.
				db.close()
				closed = true
			}
		}
	} catch (err) {
		if (ownsHandle && handle) {
			try {
				handle.close()
			} catch {
				// best-effort — original error wins.
			}
		}
		throw err
	}
}
