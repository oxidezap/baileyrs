import type { JsStoreCallbacks } from '@oxidezap/whatsapp-rust-bridge'
import type { AuthenticationCreds, AuthenticationState } from '../Types/index.ts'
import { atomicCallbacks, type AtomicRowView } from './atomic-store.ts'
import { createDeviceProjection, hasInlineDeviceAccount } from '../Compatibility/legacy-store/device.ts'
import { projectNativeStore } from '../Compatibility/legacy-store/native-projection.ts'
import { initAuthCreds } from './generics.ts'

/** The SQLite drivers `useSqliteAuthState` can run on. */
export type SqliteAuthStateDriver = 'better-sqlite3' | 'node:sqlite'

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
 * The parts of a better-sqlite3 `Database` handle this adapter uses,
 * declared structurally so the package stays optional. A real instance
 * fits this shape (its `transaction()` helper takes the write lock with
 * the `.immediate` flavour used below).
 */
export interface BetterSqlite3Database {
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
	 * database file. The file is created if it does not exist. Use
	 * `':memory:'` for an in-process ephemeral store (useful in tests).
	 *
	 * A database in the upstream Baileys `useSqliteAuthState` format
	 * (tables `creds` and `signal_keys`) is rejected explicitly; this
	 * helper never adopts or migrates such a file in place.
	 */
	dbPath?: string
	/**
	 * Which SQLite driver opens `dbPath`. When omitted, Node's built-in
	 * `node:sqlite` is used if it can be imported, otherwise
	 * `better-sqlite3` when the caller installed it. Both drivers read
	 * and write the same file format and schema.
	 */
	driver?: SqliteAuthStateDriver
	/**
	 * A pre-opened handle to use instead of opening `dbPath`: either a
	 * `better-sqlite3` `Database` or a `node:sqlite` `DatabaseSync`. The
	 * driver is detected from the handle. `close()` still closes it.
	 */
	database?: BetterSqlite3Database | NodeSqliteDatabase
}

const DEVICE_STORE = 'device'
const DEVICE_RECORDS = ['device', 'account'] as const

const KV_TABLE = 'baileyrs_auth_kv'
const META_TABLE = 'baileyrs_auth_meta'
const FORMAT_KEY = 'format'
const FORMAT_VALUE = 'baileyrs-kv-v1'
const SAVEPOINT = 'baileyrs_sqlite_auth_state'

const BETTER_SQLITE_HINT = 'install `better-sqlite3` (`npm install better-sqlite3`)'
const NODE_SQLITE_HINT = "use Node's built-in `node:sqlite` (Node 22.13+ or 23.4+, no flag needed)"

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
	immediateTransaction(fn: () => void): () => void
	close(): void
	readonly isTransaction?: boolean
}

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
	close: () => {
		db.close()
	}
})

/**
 * Starts a `BEGIN IMMEDIATE` transaction. Returns false when a transaction
 * is already open on the handle. `isTransaction` exists from Node 22.16;
 * older versions are detected by SQLite's nested-transaction error.
 */
const beginImmediate = (db: NodeSqliteDatabase): boolean => {
	if (db.isTransaction === true) return false
	try {
		db.exec('BEGIN IMMEDIATE')
		return true
	} catch (err) {
		if (db.isTransaction === undefined && /within a transaction/i.test(errorMessage(err))) {
			return false
		}
		throw err
	}
}

/** Runs `fn` in a savepoint of the caller's transaction; a throw undoes only this call. */
const runInSavepoint = (db: NodeSqliteDatabase, fn: () => void): void => {
	db.exec(`SAVEPOINT ${SAVEPOINT}`)
	try {
		fn()
		db.exec(`RELEASE ${SAVEPOINT}`)
	} catch (err) {
		try {
			db.exec(`ROLLBACK TO ${SAVEPOINT}`)
			db.exec(`RELEASE ${SAVEPOINT}`)
		} catch {
			// the caller's transaction may already be gone; the original error wins.
		}
		throw err
	}
}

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
	// `DatabaseSync` has no transaction helper, so do what better-sqlite3's
	// `.immediate` does: take the write lock up front and commit or roll
	// back the whole call. Inside a transaction the caller opened, nest
	// through a savepoint like better-sqlite3 does.
	immediateTransaction: fn => () => {
		if (!beginImmediate(db)) {
			runInSavepoint(db, fn)
			return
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
	close: () => {
		db.close()
	}
})

type BetterSqliteConstructor = new (path: string) => BetterSqlite3Database
type NodeSqliteConstructor = new (path: string) => NodeSqliteDatabase

const asRecord = (value: unknown): Record<string, unknown> | undefined =>
	typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : undefined

// A variable specifier keeps bundlers from resolving the optional or
// built-in module at build time, and keeps TypeScript baselines without
// `node:sqlite` types from failing the build.
const loadSqliteModule = async (specifier: string): Promise<Record<string, unknown> | undefined> =>
	asRecord(await import(specifier))

const loadBetterSqlite = async (): Promise<BetterSqliteConstructor> => {
	const mod = await loadSqliteModule('better-sqlite3')
	const ctor = mod?.default ?? mod
	if (typeof ctor !== 'function') throw new TypeError('`better-sqlite3` does not export a constructor')
	return ctor as BetterSqliteConstructor
}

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
 * Open `dbPath` with the requested driver, or pick one: `node:sqlite` if
 * it imports, else `better-sqlite3`, else throw an error naming both.
 */
const openSqlite = async (dbPath: string, driver?: SqliteAuthStateDriver): Promise<SqliteHandle> => {
	// `busy_timeout` is connection-local, so setting it cannot mutate a
	// foreign database file before the format guard below has run.
	const openNodeSqlite = (DatabaseSync: NodeSqliteConstructor): SqliteHandle => {
		const db = wrapNodeSqlite(new DatabaseSync(dbPath))
		try {
			db.exec('PRAGMA busy_timeout = 5000')
		} catch (err) {
			try {
				db.close()
			} catch {
				// best-effort — original error wins.
			}
			throw err
		}
		return db
	}
	const openBetterSqlite = (Database: BetterSqliteConstructor): SqliteHandle => {
		const db = wrapBetterSqlite(new Database(dbPath))
		try {
			db.exec('PRAGMA busy_timeout = 5000')
		} catch (err) {
			try {
				db.close()
			} catch {
				// best-effort — original error wins.
			}
			throw err
		}
		return db
	}
	if (driver === 'better-sqlite3') {
		let Database: BetterSqliteConstructor
		try {
			Database = await loadBetterSqlite()
		} catch (err) {
			throw withCause(
				`\`better-sqlite3\` could not be loaded for \`useSqliteAuthState\`. Either ${BETTER_SQLITE_HINT}, or ${NODE_SQLITE_HINT} by passing \`driver: 'node:sqlite'\`.`,
				err
			)
		}
		return openBetterSqlite(Database)
	}
	if (driver === 'node:sqlite') {
		let DatabaseSync: NodeSqliteConstructor
		try {
			DatabaseSync = await loadNodeSqlite()
		} catch (err) {
			throw withCause(
				`\`node:sqlite\` is not available in this Node.js runtime (${process.version}). Either ${NODE_SQLITE_HINT}, or ${BETTER_SQLITE_HINT} and pass \`driver: 'better-sqlite3'\`.`,
				err
			)
		}
		return openNodeSqlite(DatabaseSync)
	}
	if (driver !== undefined) {
		throw new Error(`Unknown \`useSqliteAuthState\` driver: ${String(driver)}. Use 'better-sqlite3' or 'node:sqlite'.`)
	}
	// The built-in driver needs no installed package and no native build,
	// so it wins when the runtime provides it. Constructing the handle is
	// inside the try because a missing or mismatched driver only fails
	// when its module loads or its constructor runs.
	let nodeSqliteError: unknown
	try {
		const DatabaseSync = await loadNodeSqlite()
		return openNodeSqlite(DatabaseSync)
	} catch (err) {
		nodeSqliteError = err
	}
	let betterSqliteError: unknown
	try {
		const Database = await loadBetterSqlite()
		return openBetterSqlite(Database)
	} catch (err) {
		betterSqliteError = err
	}
	throw withCause(
		`\`useSqliteAuthState\` needs a SQLite driver. Either ${BETTER_SQLITE_HINT}, or ${NODE_SQLITE_HINT}. ` +
			`(node:sqlite: ${errorMessage(nodeSqliteError)}; better-sqlite3: ${errorMessage(betterSqliteError)})`,
		[nodeSqliteError, betterSqliteError]
	)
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
	if (opts.driver !== undefined && opts.driver !== 'better-sqlite3' && opts.driver !== 'node:sqlite') {
		throw new Error(
			`Unknown \`useSqliteAuthState\` driver: ${String(opts.driver)}. Use 'better-sqlite3' or 'node:sqlite'.`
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
		handle = opts.database ? wrapDatabase(opts.database) : await openSqlite(opts.dbPath as string, opts.driver)
		const db = handle

		// Format guard runs before any write pragma or DDL, so refusing a
		// foreign database leaves its file untouched.
		const tableRows: string[] = []
		for (const row of db.prepare("SELECT name FROM sqlite_master WHERE type IN ('table', 'view')").iterate()) {
			const name = rowText(row, 'name')
			if (name !== undefined && !name.startsWith('sqlite_')) tableRows.push(name)
		}
		const tables = new Set(tableRows)
		if (tables.has('creds') || tables.has('signal_keys')) throw upstreamFormatError()
		if (tables.has(META_TABLE)) {
			const format = rowText(db.prepare(`SELECT value FROM ${META_TABLE} WHERE key = ?`).get(FORMAT_KEY), 'value')
			if (format !== FORMAT_VALUE || tables.size !== 2 || !tables.has(KV_TABLE)) {
				throw unknownFormatError(tableRows)
			}
		} else if (tables.size > 0) {
			throw unknownFormatError(tableRows)
		}

		db.exec('PRAGMA journal_mode = WAL')
		db.exec('PRAGMA synchronous = FULL')

		if (!tables.has(META_TABLE)) {
			db.immediateTransaction(() => {
				db.exec(`CREATE TABLE IF NOT EXISTS ${META_TABLE} (key TEXT PRIMARY KEY, value TEXT NOT NULL)`)
				db.exec(
					`CREATE TABLE IF NOT EXISTS ${KV_TABLE} (store TEXT NOT NULL, key TEXT NOT NULL, value BLOB NOT NULL, PRIMARY KEY (store, key))`
				)
				db.prepare(`INSERT OR IGNORE INTO ${META_TABLE} (key, value) VALUES (?, ?)`).run(FORMAT_KEY, FORMAT_VALUE)
			})()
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

		let closed = false
		const assertOpen = (): void => {
			if (closed) {
				throw new Error('sqlite auth store is closed; reopen it with useSqliteAuthState to resume')
			}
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
				assertOpen()
				// The callback is synchronous by contract and the whole
				// transaction runs without an await in between, so no
				// other call on this handle can interleave inside it.
				db.immediateTransaction(() => change(rows))()
			}),
			async get(storeName, key) {
				assertOpen()
				return getRaw(storeName, key)
			},
			async set(storeName, key, value) {
				assertOpen()
				stmts.upsert.run(storeName, key, Uint8Array.from(value))
			},
			async delete(storeName, key) {
				assertOpen()
				stmts.remove.run(storeName, key)
			},
			async setMany(storeName, entries) {
				assertOpen()
				const additions = entries.map(([key, value]) => [key, Uint8Array.from(value)] as const)
				if (additions.length === 0) return
				db.immediateTransaction(() => {
					for (const [key, value] of additions) stmts.upsert.run(storeName, key, value)
				})()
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
				assertOpen()
				const requested = [...keys]
				if (requested.length === 0) return
				db.immediateTransaction(() => {
					for (const key of requested) stmts.remove.run(storeName, key)
				})()
			},
			async listKeys(storeName, prefix = '') {
				assertOpen()
				const out: string[] = []
				for (const row of stmts.listKeys.iterate(storeName, prefix, prefix)) out.push(rowKeyString(row))
				return out
			},
			async deletePrefix(storeName, prefix) {
				assertOpen()
				return stmts.removePrefix.run(storeName, prefix, prefix).changes
			},
			capabilities: { batch: true, enumerate: true, prefixDelete: true },
			async flush() {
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
