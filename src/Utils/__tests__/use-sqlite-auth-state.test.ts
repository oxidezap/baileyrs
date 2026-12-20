import assert from 'node:assert/strict'
import { existsSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { chmod, mkdtemp, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { assertStoreCallbacks } from '../atomic-store.ts'
import {
	useSqliteAuthState,
	type BetterSqlite3Database,
	type NodeSqliteDatabase,
	type SqliteAuthStateOptions
} from '../use-sqlite-auth-state.ts'

const enc = (value: unknown): Uint8Array => new TextEncoder().encode(JSON.stringify(value))
const parse = (value: Uint8Array | null): unknown => (value ? JSON.parse(new TextDecoder().decode(value)) : null)

const withDbPath = async (work: (dbPath: string) => Promise<void>): Promise<void> => {
	const folder = await mkdtemp(join(tmpdir(), 'baileyrs-sqlite-auth-'))
	try {
		await work(join(folder, 'auth.db'))
	} finally {
		await rm(folder, { recursive: true, force: true })
	}
}

const tablesOf = (dbPath: string): string[] => {
	const db = new DatabaseSync(dbPath, { readOnly: true })
	try {
		return db
			.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
			.all()
			.map(row => String((row as { name: unknown }).name))
	} finally {
		db.close()
	}
}

/** Fault-injecting node:sqlite-shaped handle backed by a real in-memory database. */
const faultyDatabase = (options: { hideTransactionState?: 'absent' | false } = {}) => {
	const real = new DatabaseSync(':memory:')
	const state = { armed: false, closeFailures: 0, closeCalls: 0 }
	const database: NodeSqliteDatabase = {
		get isTransaction() {
			// Simulates runtimes whose handles expose no readable
			// transaction state, and handles that under-report it.
			if (options.hideTransactionState === 'absent') return undefined
			if (options.hideTransactionState === false) return false
			return real.isTransaction
		},
		exec: (sql: string) => {
			real.exec(sql)
		},
		prepare: (sql: string) => {
			const stmt = real.prepare(sql)
			return {
				get: (...params: unknown[]) => (stmt.get as (...args: unknown[]) => unknown)(...params),
				run: (...params: unknown[]) => {
					if (state.armed && sql.includes('INSERT INTO baileyrs_auth_kv')) {
						state.armed = false
						throw new Error('forced write failure')
					}
					return (stmt.run as (...args: unknown[]) => unknown)(...params)
				},
				iterate: (...params: unknown[]) => (stmt.iterate as (...args: unknown[]) => Iterator<unknown>)(...params)
			}
		},
		close: () => {
			state.closeCalls++
			if (state.closeFailures > 0) {
				state.closeFailures--
				throw new Error('forced close failure')
			}
			real.close()
		}
	}
	return { database, state, real }
}

/**
 * A better-sqlite3-shaped handle backed by a real in-memory database. It
 * proves the structural injection path without the project depending on
 * that package; a real instance is exercised in a temporary consumer
 * outside this repo, never by adding a dependency here.
 */
type IntegerMode = 'number' | 'bigint' | 'unsafe-bigint'

const betterShapedDatabase = (real = new DatabaseSync(':memory:'), integerMode: IntegerMode = 'number') => {
	const mapRow = (row: unknown): unknown => {
		if (integerMode === 'number' || typeof row !== 'object' || row === null || Array.isArray(row)) return row
		const mapped: Record<string, unknown> = {}
		for (const [key, value] of Object.entries(row)) {
			mapped[key] =
				typeof value === 'number' && Number.isInteger(value)
					? integerMode === 'bigint'
						? BigInt(value)
						: 9007199254740993n
					: value
		}
		return mapped
	}
	const state = { closeCalls: 0 }
	const runTx = (fn: () => void): void => {
		real.exec('BEGIN IMMEDIATE')
		try {
			fn()
			real.exec('COMMIT')
		} catch (err) {
			try {
				real.exec('ROLLBACK')
			} catch {
				// original error wins
			}
			throw err
		}
	}
	const database: BetterSqlite3Database = {
		get inTransaction() {
			return real.isTransaction
		},
		pragma: () => [],
		exec: (sql: string) => {
			real.exec(sql)
		},
		prepare: (sql: string) => {
			const stmt = real.prepare(sql)
			return {
				get: (...params: unknown[]) => mapRow((stmt.get as (...args: unknown[]) => unknown)(...params)),
				run: (...params: unknown[]) => (stmt.run as (...args: unknown[]) => unknown)(...params),
				iterate: (...params: unknown[]) => {
					const rows = (stmt.iterate as (...args: unknown[]) => IterableIterator<unknown>)(...params)
					return (function* () {
						for (const row of rows) yield mapRow(row)
					})()
				}
			}
		},
		transaction: fn => {
			const call = () => runTx(fn)
			return Object.assign(call, { immediate: call })
		},
		close: () => {
			state.closeCalls++
			real.close()
		}
	}
	return { database, state, real }
}

test('creates a new store with the bridge callbacks, projection, and stats round-trip', () =>
	withDbPath(async dbPath => {
		const auth = await useSqliteAuthState({ dbPath })
		try {
			assertStoreCallbacks(auth.state.store)
			assert.equal(auth.state.creds.registered, false)
			assert.deepEqual(await auth.state.keys.get('session', ['15550000001.0']), {})
			await auth.state.store!.set('device', 'synthetic-device', enc({ synthetic: 1 }))
			await auth.state.store!.setMany!('session', [
				['synthetic-a', enc([1])],
				['synthetic-b', enc([2])]
			])
			assert.deepEqual(parse(await auth.state.store!.get('device', 'synthetic-device')), { synthetic: 1 })
			assert.equal((await auth.state.store!.getMany!('session', ['synthetic-a', 'missing'])).length, 1)
			assert.equal((await auth.state.store!.listKeys!('session')).length, 2)
			// saveCreds is a documented no-op for this backend; it must not
			// invent a device row in the byte store.
			await auth.saveCreds()
			assert.equal(await auth.state.store!.get('session', 'synthetic-missing'), null)
		} finally {
			auth.close()
		}
	}))

test('reopen after close resumes persisted rows', () =>
	withDbPath(async dbPath => {
		const first = await useSqliteAuthState({ dbPath })
		await first.state.store!.set('device', 'synthetic-device', enc({ synthetic: 1 }))
		await first.state.store!.commitPatch('regular', enc({ version: 1 }), [], [['regular:mac', enc([7])]], true)
		first.close()
		first.close()
		await assert.rejects(first.state.store!.get('device', 'synthetic-device'), /closed/)
		const second = await useSqliteAuthState({ dbPath })
		try {
			assert.deepEqual(parse(await second.state.store!.get('device', 'synthetic-device')), { synthetic: 1 })
			assert.deepEqual(parse(await second.state.store!.get('sync_version', 'regular')), { version: 1 })
			assert.equal((await second.state.store!.listKeys!('mutation_mac')).length, 1)
		} finally {
			second.close()
		}
	}))

test('a failure inside a patch rolls the whole patch back', async () => {
	const { database, state, real } = faultyDatabase()
	const auth = await useSqliteAuthState({ database })
	try {
		await auth.state.store!.commitPatch('regular', enc({ version: 1 }), [], [['regular:mac', enc([1])]], true)
		state.armed = true
		await assert.rejects(
			auth.state.store!.commitPatch('regular', enc({ version: 2 }), [], [['regular:bad', enc([2])]], true),
			/forced write failure/
		)
		assert.deepEqual(parse(await auth.state.store!.get('sync_version', 'regular')), { version: 1 })
		assert.equal(await auth.state.store!.get('mutation_mac', 'regular:bad'), null)
		assert.deepEqual(parse(await auth.state.store!.get('mutation_mac', 'regular:mac')), [1])
		// The store stays usable after the rollback.
		await auth.state.store!.commitPatch('regular', enc({ version: 3 }), [], [['regular:mac', enc([3])]], true)
		assert.deepEqual(parse(await auth.state.store!.get('sync_version', 'regular')), { version: 3 })
	} finally {
		assert.equal(real.isTransaction, false)
		auth.close()
	}
})

test('a failed close propagates, keeps the store usable, and can be retried', async () => {
	const { database, state, real } = faultyDatabase()
	const auth = await useSqliteAuthState({ database })
	await auth.state.store!.set('device', 'synthetic-device', enc({ synthetic: 1 }))
	const pragma = real.prepare('PRAGMA synchronous').get() as { synchronous: number }
	assert.equal(pragma.synchronous, 2)
	state.closeFailures = 1
	assert.throws(() => auth.close(), /forced close failure/)
	assert.deepEqual(parse(await auth.state.store!.get('device', 'synthetic-device')), { synthetic: 1 })
	const callsBeforeRetry = state.closeCalls
	auth.close()
	assert.equal(state.closeCalls, callsBeforeRetry + 1)
	auth.close()
	assert.equal(state.closeCalls, callsBeforeRetry + 1)
	await assert.rejects(auth.state.store!.get('device', 'synthetic-device'), /closed/)
})

test('rejects an upstream Baileys SQLite database without modifying it', () =>
	withDbPath(async dbPath => {
		const raw = new DatabaseSync(dbPath)
		raw.exec('CREATE TABLE creds (key TEXT PRIMARY KEY, value TEXT NOT NULL)')
		raw.exec(
			'CREATE TABLE signal_keys (type TEXT NOT NULL, id TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY (type, id))'
		)
		raw.prepare('INSERT INTO creds (key, value) VALUES (?, ?)').run('__creds__', 'synthetic')
		raw.close()
		await chmod(dbPath, 0o600)
		const before = tablesOf(dbPath)
		await assert.rejects(
			useSqliteAuthState({ dbPath }),
			/upstream Baileys SQLite format.*Stop all writers.*new `dbPath`/s
		)
		assert.deepEqual(tablesOf(dbPath), before)
	}))

test('rejects a caller-supplied upstream database without closing the caller handle', async () => {
	const raw = new DatabaseSync(':memory:')
	raw.exec(
		'CREATE TABLE signal_keys (type TEXT NOT NULL, id TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY (type, id))'
	)
	await assert.rejects(useSqliteAuthState({ database: raw as unknown as NodeSqliteDatabase }), /upstream Baileys/)
	const row = raw.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").get() as { name: string }
	assert.equal(row.name, 'signal_keys')
	raw.close()
})

test('rejects extra tables or views beside a valid Baileyrs marker', () =>
	withDbPath(async dbPath => {
		const first = await useSqliteAuthState({ dbPath })
		first.close()
		const raw = new DatabaseSync(dbPath)
		raw.exec('CREATE TABLE other_tool (id TEXT PRIMARY KEY)')
		raw.close()
		await assert.rejects(useSqliteAuthState({ dbPath }), /unrecognized SQLite database format/)
		assert.deepEqual(tablesOf(dbPath), ['baileyrs_auth_kv', 'baileyrs_auth_meta', 'other_tool'])
		const rawView = new DatabaseSync(dbPath)
		rawView.exec('DROP TABLE other_tool')
		rawView.exec('CREATE VIEW other_view AS SELECT key FROM baileyrs_auth_kv')
		rawView.close()
		await assert.rejects(useSqliteAuthState({ dbPath }), /unrecognized SQLite database format/)
	}))

test('rejects unknown foreign tables and the removed driver option before creating a file', () =>
	withDbPath(async dbPath => {
		const raw = new DatabaseSync(dbPath)
		raw.exec('CREATE TABLE other_tool (id TEXT PRIMARY KEY)')
		raw.close()
		await chmod(dbPath, 0o600)
		await assert.rejects(useSqliteAuthState({ dbPath }), /unrecognized SQLite database format/)
		const missingPath = `${dbPath}.missing`
		await assert.rejects(
			useSqliteAuthState({ dbPath: missingPath, driver: 'bogus' } as unknown as SqliteAuthStateOptions),
			/no `driver` option.*always opens the built-in `node:sqlite`/s
		)
		assert.equal(existsSync(missingPath), false)
	}))

test('prefix listing and deletion treat %, _, backslash, and quotes literally', () =>
	withDbPath(async dbPath => {
		const auth = await useSqliteAuthState({ dbPath })
		try {
			const store = auth.state.store!
			for (const key of ['a%b', 'a%_', 'a_b', 'a\\b', "a'b", 'abc']) {
				await store.set('synthetic', key, enc(key.length))
			}
			assert.deepEqual(await store.listKeys!('synthetic', 'a%'), ['a%_', 'a%b'])
			assert.deepEqual(await store.listKeys!('synthetic', 'a_'), ['a_b'])
			assert.deepEqual(await store.listKeys!('synthetic', "a'"), ["a'b"])
			assert.equal(await store.deletePrefix!('synthetic', 'a_'), 1)
			assert.equal(await store.get('synthetic', 'a_b'), null)
			assert.notEqual(await store.get('synthetic', 'abc'), null)
			assert.equal(await store.deletePrefix!('synthetic', 'a%'), 2)
			for (const key of ['\u{1f600}suffix', '\u{1f600}other', 'x\u{1f600}']) {
				await store.set('synthetic', key, enc(key.length))
			}
			assert.deepEqual(await store.listKeys!('synthetic', '\u{1f600}'), ['\u{1f600}other', '\u{1f600}suffix'])
			assert.equal(await store.deletePrefix!('synthetic', '\u{1f600}'), 2)
			assert.equal((await store.listKeys!('synthetic')).length, 4)
		} finally {
			auth.close()
		}
	}))

test('concurrent patches on two handles of the same file lose no collections', () =>
	withDbPath(async dbPath => {
		const first = await useSqliteAuthState({ dbPath })
		const second = await useSqliteAuthState({ dbPath })
		try {
			await Promise.all(
				Array.from({ length: 10 }, (_, index) => {
					const store = index % 2 === 0 ? first.state.store! : second.state.store!
					return store.commitPatch(
						`collection${index}`,
						enc({ index }),
						[],
						[[`collection${index}:mac`, enc([index])]],
						false
					)
				})
			)
			assert.equal((await first.state.store!.listKeys!('sync_version')).length, 10)
			assert.equal((await second.state.store!.listKeys!('mutation_mac')).length, 10)
		} finally {
			first.close()
			second.close()
		}
		const reopened = await useSqliteAuthState({ dbPath })
		try {
			assert.equal((await reopened.state.store!.listKeys!('sync_version')).length, 10)
		} finally {
			reopened.close()
		}
	}))

test('accepts a caller-supplied better-sqlite3-shaped handle structurally', async () => {
	const { database, state } = betterShapedDatabase()
	const auth = await useSqliteAuthState({ database })
	await auth.state.store!.set('device', 'synthetic-device', enc({ synthetic: 1 }))
	await auth.state.store!.commitPatch('regular', enc({ version: 1 }), [], [['regular:mac', enc([1])]], true)
	assert.deepEqual(parse(await auth.state.store!.get('device', 'synthetic-device')), { synthetic: 1 })
	assert.deepEqual(parse(await auth.state.store!.get('sync_version', 'regular')), { version: 1 })
	auth.close()
	assert.equal(state.closeCalls, 1)
})

test('rejects a handle in an active transaction at open and writes started afterwards', async () => {
	const { database, state, real } = faultyDatabase()
	real.exec('BEGIN IMMEDIATE')
	await assert.rejects(useSqliteAuthState({ database }), /externally started active transaction/)
	assert.equal(state.closeCalls, 0)
	real.exec('ROLLBACK')
	const auth = await useSqliteAuthState({ database })
	try {
		real.exec('BEGIN IMMEDIATE')
		await assert.rejects(
			auth.state.store!.set('device', 'synthetic-device', enc({ synthetic: 1 })),
			/externally started active transaction/
		)
		await assert.rejects(
			auth.state.store!.commitPatch('regular', enc({ version: 1 }), [], [], false),
			/externally started active transaction/
		)
		await assert.rejects(auth.state.store!.deletePrefix!('device', ''), /externally started active transaction/)
		real.exec('ROLLBACK')
		assert.equal(await auth.state.store!.get('device', 'synthetic-device'), null)
		await auth.state.store!.set('device', 'synthetic-device', enc({ synthetic: 1 }))
		assert.deepEqual(parse(await auth.state.store!.get('device', 'synthetic-device')), { synthetic: 1 })
	} finally {
		auth.close()
	}
})

test('failed initialization never closes a caller-supplied handle', async () => {
	const { database, state, real } = faultyDatabase()
	real.exec('CREATE TABLE creds (key TEXT PRIMARY KEY, value TEXT NOT NULL)')
	await assert.rejects(useSqliteAuthState({ database }), /upstream Baileys SQLite format/)
	assert.equal(state.closeCalls, 0)
	const row = real.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").get() as { name: string }
	assert.equal(row.name, 'creds')
	real.close()
})

test('rejects an injected handle without readable transaction state', async () => {
	const { database, state, real } = faultyDatabase({ hideTransactionState: 'absent' })
	await assert.rejects(useSqliteAuthState({ database }), /does not expose readable transaction state/)
	assert.equal(state.closeCalls, 0)
	real.close()
})

test('simple writes refuse a caller transaction hidden from isTransaction', async () => {
	const { database, real } = faultyDatabase({ hideTransactionState: false })
	const auth = await useSqliteAuthState({ database })
	try {
		real.exec('BEGIN IMMEDIATE')
		await assert.rejects(
			auth.state.store!.set('device', 'synthetic-device', enc({ synthetic: 1 })),
			/externally started active transaction/
		)
		await assert.rejects(auth.state.store!.deletePrefix!('device', ''), /externally started active transaction/)
		real.exec('ROLLBACK')
		assert.equal(await auth.state.store!.get('device', 'synthetic-device'), null)
		await auth.state.store!.set('device', 'synthetic-device', enc({ synthetic: 1 }))
		assert.deepEqual(parse(await auth.state.store!.get('device', 'synthetic-device')), { synthetic: 1 })
	} finally {
		auth.close()
	}
})

test('an invalid dbPath surfaces the open error, not module-unavailable advice', () =>
	withDbPath(async dbPath => {
		const badPath = join(dbPath, '..', 'missing-directory', 'auth.db')
		await assert.rejects(useSqliteAuthState({ dbPath: badPath }), (err: unknown) => {
			assert.ok(err instanceof Error)
			assert.ok(!err.message.includes('not available in this Node.js runtime'))
			assert.match(err.message, /unable to open|ENOENT|no such/i)
			return true
		})
	}))

test('close refuses while an externally started transaction is active', async () => {
	const { database, real } = faultyDatabase()
	const auth = await useSqliteAuthState({ database })
	real.exec('BEGIN IMMEDIATE')
	assert.throws(() => auth.close(), /externally started transaction is active/)
	real.exec('ROLLBACK')
	auth.close()
	await assert.rejects(auth.state.store!.get('device', 'synthetic-device'), /closed/)
})

test('re-entrant writes during a store transaction are refused, not joined', async () => {
	const inner = faultyDatabase()
	const holder: { auth?: Awaited<ReturnType<typeof useSqliteAuthState>> } = {}
	let armed = false
	let seen: unknown
	const database: NodeSqliteDatabase = {
		get isTransaction() {
			return inner.database.isTransaction
		},
		exec: (sql: string) => inner.database.exec(sql),
		prepare: (sql: string) => {
			const stmt = inner.database.prepare(sql)
			if (!sql.includes('INSERT INTO baileyrs_auth_kv')) return stmt
			return {
				...stmt,
				run: (...params: unknown[]) => {
					if (armed) {
						armed = false
						void holder.auth!.state.store!.set('device', 'reentrant', enc({ synthetic: 1 })).then(
							() => {
								seen = 'resolved'
							},
							(err: unknown) => {
								seen = err
							}
						)
					}
					return stmt.run(...params)
				}
			}
		},
		close: () => inner.database.close()
	}
	const auth = await useSqliteAuthState({ database })
	holder.auth = auth
	try {
		armed = true
		await auth.state.store!.commitPatch('regular', enc({ version: 1 }), [], [['regular:mac', enc([1])]], true)
		assert.ok(seen instanceof Error && /reentrant/.test(seen.message))
		assert.equal(await auth.state.store!.get('device', 'reentrant'), null)
		assert.deepEqual(parse(await auth.state.store!.get('mutation_mac', 'regular:mac')), [1])
	} finally {
		auth.close()
	}
})

test('a fresh dbPath file is created owner-only before SQLite writes', async () => {
	await withDbPath(async dbPath => {
		const auth = await useSqliteAuthState({ dbPath })
		try {
			await auth.state.store!.set('device', 'synthetic', enc({ synthetic: 1 }))
			if (process.platform !== 'win32') {
				assert.equal((await stat(dbPath)).mode & 0o777, 0o600)
				assert.equal((await stat(`${dbPath}-wal`)).mode & 0o777, 0o600)
				assert.equal((await stat(`${dbPath}-shm`)).mode & 0o777, 0o600)
			}
		} finally {
			auth.close()
		}
	})
})

test('existing loose, symlinked, and non-regular dbPaths refuse without changes', async () => {
	await withDbPath(async dbPath => {
		// Mode-bit enforcement is POSIX-only; Windows carries no ACL
		// evidence in `mode`, and symlink creation needs privilege there.
		if (process.platform !== 'win32') {
			writeFileSync(dbPath, new Uint8Array([1, 2, 3]), { mode: 0o644 })
			await chmod(dbPath, 0o644)
			await assert.rejects(useSqliteAuthState({ dbPath }), /permissive mode 644/)
			assert.deepEqual([...readFileSync(dbPath)], [1, 2, 3])

			await chmod(dbPath, 0o600)
			const linkPath = `${dbPath}.link`
			symlinkSync(dbPath, linkPath)
			await assert.rejects(useSqliteAuthState({ dbPath: linkPath }), /symlinked/)
			assert.deepEqual([...readFileSync(dbPath)], [1, 2, 3])

			writeFileSync(`${dbPath}-wal`, new Uint8Array([9, 9]), { mode: 0o644 })
			await chmod(`${dbPath}-wal`, 0o644)
			await assert.rejects(useSqliteAuthState({ dbPath }), /permissive sidecar mode 644/)
			assert.deepEqual([...readFileSync(`${dbPath}-wal`)], [9, 9])
			await rm(`${dbPath}-wal`, { force: true })

			const { mkdir } = await import('node:fs/promises')
			const dirPath = `${dbPath}-dir`
			await mkdir(dirPath)
			await assert.rejects(useSqliteAuthState({ dbPath: dirPath }), /non-regular/)
		}

		await assert.rejects(useSqliteAuthState({ dbPath: `${dbPath}-missing/auth.db` }), /ENOENT|no such/)
	})
})

test('an existing owner-only empty file opens as a fresh store', async () => {
	await withDbPath(async dbPath => {
		writeFileSync(dbPath, new Uint8Array(0), { mode: 0o600 })
		await chmod(dbPath, 0o600)
		const auth = await useSqliteAuthState({ dbPath })
		try {
			assert.equal(await auth.state.store!.get('device', 'synthetic'), null)
		} finally {
			auth.close()
		}
		if (process.platform !== 'win32') {
			assert.equal((await stat(dbPath)).mode & 0o777, 0o600)
		}
	})
})

test('look-alike Baileyrs objects with wrong schema or type refuse before any write', async () => {
	const buildRaw = async (dbPath: string, ddl: string[]): Promise<void> => {
		const raw = new DatabaseSync(dbPath)
		try {
			for (const sql of ddl) raw.exec(sql)
		} finally {
			raw.close()
		}
		await chmod(dbPath, 0o600)
	}
	const metaDdl =
		'CREATE TABLE baileyrs_auth_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL); ' +
		"INSERT INTO baileyrs_auth_meta (key, value) VALUES ('format', 'baileyrs-kv-v1')"
	const scenarios: string[][] = [
		// Right names and format marker, wrong kv schema.
		[metaDdl, 'CREATE TABLE baileyrs_auth_kv (id TEXT PRIMARY KEY)'],
		// Right kv columns, wrong primary key.
		[
			metaDdl,
			'CREATE TABLE baileyrs_auth_kv (store TEXT NOT NULL, key TEXT NOT NULL, value BLOB NOT NULL, PRIMARY KEY (value))'
		],
		// Meta is a view over the correct kv table, not a table.
		[
			'CREATE TABLE baileyrs_auth_kv (store TEXT NOT NULL, key TEXT NOT NULL, value BLOB NOT NULL, PRIMARY KEY (store, key))',
			"CREATE VIEW baileyrs_auth_meta AS SELECT 'format' AS key, 'baileyrs-kv-v1' AS value"
		]
	]
	for (const ddl of scenarios) {
		await withDbPath(async dbPath => {
			await buildRaw(dbPath, ddl)
			const before = tablesOf(dbPath)
			await assert.rejects(useSqliteAuthState({ dbPath }), /unrecognized SQLite database format/)
			assert.deepEqual(tablesOf(dbPath), before)
			// Refusal happens before PRAGMA journal_mode=WAL: no sidecars.
			assert.equal(existsSync(`${dbPath}-wal`), false)
			assert.equal(existsSync(`${dbPath}-shm`), false)
		})
	}
})

test('flush rejects after close while saveCreds stays a no-op', async () => {
	await withDbPath(async dbPath => {
		const auth = await useSqliteAuthState({ dbPath })
		const store = auth.state.store!
		await store.flush!()
		auth.close()
		await assert.rejects(store.flush!(), /sqlite auth store is closed/)
		await auth.saveCreds()
	})
})

test('reopens a synthetic store through a compatible handle returning bigint integers', async () => {
	await withDbPath(async dbPath => {
		const first = await useSqliteAuthState({ dbPath })
		await first.state.store!.set('device', 'synthetic', enc({ synthetic: 1 }))
		first.close()

		const raw = new DatabaseSync(dbPath)
		const { database } = betterShapedDatabase(raw, 'bigint')
		const auth = await useSqliteAuthState({ database })
		try {
			assert.deepEqual(parse(await auth.state.store!.get('device', 'synthetic')), { synthetic: 1 })
		} finally {
			auth.close()
		}
	})
})

test('unsafe bigint schema integers refuse without closing the caller handle', async () => {
	await withDbPath(async dbPath => {
		const first = await useSqliteAuthState({ dbPath })
		first.close()

		const raw = new DatabaseSync(dbPath)
		const { database, state } = betterShapedDatabase(raw, 'unsafe-bigint')
		await assert.rejects(useSqliteAuthState({ database }), /unrecognized SQLite database format/)
		assert.equal(state.closeCalls, 0)
		const row = raw.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name LIMIT 1").get() as {
			name: string
		}
		assert.equal(row.name, 'baileyrs_auth_kv')
		raw.close()
	})
})
