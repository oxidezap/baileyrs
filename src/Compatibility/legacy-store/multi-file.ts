import type { LegacyKeysStore } from './types.ts'
import type { StoreMigrationOptions } from '../../Utils/store-migration.ts'
import { legacySnapshotKeys } from './snapshot.ts'
import { randomUUID } from 'node:crypto'
import { mkdir, open, readFile, rename, stat } from 'node:fs/promises'
import { defaultSyncDir } from '../../Utils/durable-directory.ts'
import { join } from 'node:path'
import { proto } from '@oxidezap/whatsapp-rust-bridge/proto-types'
import type { AuthenticationCreds, AuthenticationState, SignalDataTypeMap } from '../../Types/index.ts'
import { BufferJSON } from '../../Utils/generics.ts'
import { JsonByteEncoding, LegacyMultiFile, LegacyStore } from './constants.ts'

/**
 * Thrown when a legacy auth file is present but cannot be parsed, usually
 * after a torn write. The offending path and the parse error are carried
 * so an operator can recover the file by hand.
 */
export class AuthFileCorruptError extends Error {
	readonly path: string
	declare cause: unknown
	constructor(path: string, cause: unknown) {
		super(`Auth file is corrupt or unreadable: ${path}`, { cause })
		this.name = 'AuthFileCorruptError'
		this.path = path
	}
}

const PATH_SEPARATOR = /[\\/]/g
const COLON = /:/g

function safeLegacyFileName(file: string): string {
	if (file.includes('\0')) throw new TypeError('legacy auth filename contains a null byte')
	return file
		.replace(PATH_SEPARATOR, LegacyMultiFile.PATH_SEPARATOR_REPLACEMENT)
		.replace(COLON, LegacyMultiFile.COLON_REPLACEMENT)
}

const keyFile = (type: string, id: string): string =>
	`${type}${LegacyMultiFile.TYPE_SEPARATOR}${id}${LegacyMultiFile.EXTENSION}`

const isMissingFile = (error: unknown): boolean =>
	error instanceof Error && 'code' in error && (error as NodeJS.ErrnoException).code === 'ENOENT'

/** Load an upstream JSON auth directory using durable backend-wide transactions.
 * Existing key records require an explicit offline migration:
 *
 *     await useLegacyMultiFileAuthState(folder, { migrate: true })
 *
 * Stop every old writer and back up the entire directory before opting in.
 * The new snapshot becomes authoritative; retained JSON files are backups.
 * To hand the directory back to upstream, stop all writers and first call
 * prepareLegacyAuthRollback(folder, { offline: true }).
 */
export async function useLegacyMultiFileAuthState(
	folder: string,
	options: StoreMigrationOptions = {}
): Promise<{ state: AuthenticationState; saveCreds: () => Promise<void> }> {
	const folderInfo = await stat(folder).catch(error => {
		if (isMissingFile(error)) return null
		throw error
	})
	if (folderInfo && !folderInfo.isDirectory()) {
		throw new TypeError(`legacy auth path is not a directory: ${folder}`)
	}
	if (!folderInfo) await mkdir(folder, { recursive: true })

	type ReadOutcome = { kind: 'ok'; value: unknown } | { kind: 'missing' } | { kind: 'corrupt'; cause: unknown }

	const tryReadData = async (filePath: string): Promise<ReadOutcome> => {
		let data: string
		try {
			data = await readFile(filePath, JsonByteEncoding.UTF8)
		} catch (error) {
			if (isMissingFile(error)) return { kind: 'missing' }
			throw error
		}
		try {
			return { kind: 'ok', value: JSON.parse(data, BufferJSON.reviver) as unknown }
		} catch (error) {
			return { kind: 'corrupt', cause: error }
		}
	}

	const credsPath = join(folder, safeLegacyFileName(LegacyMultiFile.CREDS_FILE))
	// Parsed creds are only usable as a non-null, non-array object. Any
	// other JSON value (`null`, `0`, an array) is as unusable as torn JSON:
	// accepting it would either report no creds while a good backup exists,
	// or let the first save rotate the invalid primary over that backup.
	const isUsableCreds = (value: unknown): value is Record<string, unknown> =>
		typeof value === 'object' && value !== null && !Array.isArray(value)
	const shapeCause = () => new Error('creds JSON is not an object')
	// Set when the loaded creds came from the backup. The first save after
	// recovery must not rotate the corrupt primary over that good backup.
	let recoveredFromBackup = false
	const readCreds = async (): Promise<unknown | null> => {
		const primary = await tryReadData(credsPath)
		const primaryCause =
			primary.kind === 'corrupt'
				? primary.cause
				: primary.kind === 'ok' && !isUsableCreds(primary.value)
					? shapeCause()
					: undefined
		if (primary.kind === 'ok' && primaryCause === undefined) return primary.value
		const backup = await tryReadData(`${credsPath}.bak`)
		const backupCause =
			backup.kind === 'corrupt'
				? backup.cause
				: backup.kind === 'ok' && !isUsableCreds(backup.value)
					? shapeCause()
					: undefined
		const backupUsable = backup.kind === 'ok' && backupCause === undefined
		if (primary.kind === 'missing') {
			if (backupUsable) {
				recoveredFromBackup = true
				return backup.value
			}
			if (backupCause !== undefined) throw new AuthFileCorruptError(`${credsPath}.bak`, backupCause)
			return null
		}
		// Primary is corrupt or unusable. The rotated backup from the last
		// good write is the recovery path, matching upstream `readData`
		// fallback.
		if (backupUsable) {
			recoveredFromBackup = true
			return backup.value
		}
		throw new AuthFileCorruptError(credsPath, primaryCause)
	}

	let writeQueue: Promise<void> = Promise.resolve()
	const writeData = async (data: unknown, file: string): Promise<void> => {
		const filePath = join(folder, safeLegacyFileName(file))
		const run = async (): Promise<void> => {
			// Unique per write, as in the snapshot store: two loaders on one
			// folder do not share a write queue, so a shared temp name lets
			// one save promote the other's temp file and strands its rename.
			const tmpPath = `${filePath}.${randomUUID()}.tmp`
			const handle = await open(tmpPath, 'w', 0o600)
			try {
				await handle.writeFile(JSON.stringify(data, BufferJSON.replacer))
				await handle.sync()
			} finally {
				await handle.close().catch(() => undefined)
			}
			if (recoveredFromBackup && filePath === credsPath) {
				// Clear the flag only after the promotion succeeds. If the
				// rename fails, the next save must still skip rotation, or
				// it would overwrite the sole good backup with the corrupt
				// primary.
				await rename(tmpPath, filePath)
				recoveredFromBackup = false
			} else {
				try {
					await rename(filePath, `${filePath}.bak`)
				} catch (error) {
					if (!isMissingFile(error)) throw error
				}
				await rename(tmpPath, filePath)
			}
			await defaultSyncDir(folder)
		}
		const queued = writeQueue.then(run, run)
		writeQueue = queued.catch(() => undefined)
		return queued
	}

	const creds = (await readCreds()) as AuthenticationCreds | null
	if (!creds) {
		throw new Error(`no ${LegacyMultiFile.CREDS_FILE} found in legacy auth directory: ${folder}`)
	}

	const rawSnapshot = await legacySnapshotKeys(folder, (type, id) => safeLegacyFileName(keyFile(type, id)), options)

	// The transaction view must use the same protobuf revival as ordinary
	// reads. Persisted protobuf toJSON bytes are base64 strings, not Buffers.
	const normalizeKeys = (backend: LegacyKeysStore): LegacyKeysStore => ({
		get: async (type, ids) => {
			const values = await backend.get(type, ids)
			if (type !== LegacyStore.SYNC_KEY) return values
			return Object.fromEntries(
				Object.entries(values).map(([id, value]) => [
					id,
					value ? proto.Message.AppStateSyncKeyData.fromObject(value as Record<string, unknown>) : value
				])
			)
		},
		set: data => backend.set(data),
		...(backend.listKeys ? { listKeys: (type, prefix) => backend.listKeys!(type, prefix) } : {}),
		...(backend.listKeysAll ? { listKeysAll: (type: string) => backend.listKeysAll!(type) } : {}),
		...(backend.bridgeTransaction
			? {
					bridgeTransaction: <T>(work: (keys: LegacyKeysStore) => Promise<T>) =>
						backend.bridgeTransaction!(keys => work(normalizeKeys(keys)))
				}
			: {})
	})
	const snapshot = normalizeKeys(rawSnapshot)

	// One transaction for the whole enumeration. Reading each record
	// through the outer store would reload the full snapshot per ID.
	const enumerate = async <T extends keyof SignalDataTypeMap>(
		type: T
	): Promise<Array<readonly [string, SignalDataTypeMap[T]]>> => {
		if (!snapshot.bridgeTransaction) throw new Error('legacy key store does not support enumeration')
		return snapshot.bridgeTransaction(async keys => {
			const ids = keys.listKeysAll ? await keys.listKeysAll(type) : await keys.listKeys?.(type, '')
			if (!ids) throw new Error('legacy key store does not support enumeration')
			const values = await keys.get(type, [...ids])
			const entries: Array<readonly [string, SignalDataTypeMap[T]]> = []
			for (const id of ids) {
				const value = values[id]
				if (value != null) entries.push([id, value as SignalDataTypeMap[T]] as const)
			}
			return entries
		})
	}
	const listIds = async function* (type: string): AsyncIterable<string> {
		if (!snapshot.bridgeTransaction) throw new Error('legacy key store does not support enumeration')
		const ids = await snapshot.bridgeTransaction(async keys => {
			if (keys.listKeysAll) return keys.listKeysAll(type)
			if (!keys.listKeys) throw new Error('legacy key store does not support enumeration')
			return keys.listKeys(type, '')
		})
		for (const id of ids) yield id
	}
	const list = async function* <T extends keyof SignalDataTypeMap>(
		type: T
	): AsyncIterable<readonly [string, SignalDataTypeMap[T]]> {
		for (const entry of await enumerate(type)) yield entry
	}

	return {
		state: {
			creds,
			keys: {
				get: async (type, ids) => {
					const entries = await Promise.all(
						ids.map(async id => {
							const value = (await snapshot.get(type, [id]))[id]
							return [id, value] as const
						})
					)
					return Object.fromEntries(entries) as { [id: string]: SignalDataTypeMap[typeof type] }
				},
				set: async data => await snapshot.set(data as Record<string, Record<string, unknown>>),
				bridgeTransaction: snapshot.bridgeTransaction,
				listIds,
				list
			}
		},
		saveCreds: () => writeData(creds, LegacyMultiFile.CREDS_FILE)
	}
}
