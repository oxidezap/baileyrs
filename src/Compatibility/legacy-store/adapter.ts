import { settleBeforeFlushDeadline, flushDeadlineError, settledFlushError } from '../../Utils/flush-deadline.ts'
import { atomicCallbacks, AtomicMapView, rowKey, type AtomicRows } from '../../Utils/atomic-store.ts'
// Baileys legacy auth-state projection onto the bridge's neutral byte store.
import { Buffer } from 'node:buffer'
import type { AuthenticationState } from '../../Types/index.ts'
import {
	NativeStore,
	RouteKind,
	type DeviceRecordKeyName,
	type NativeStoreName,
	type ProjectedStoreName
} from './constants.ts'
import {
	decodeNativeEnvelope,
	encodeNativeEnvelope,
	encodeNativeOnlyEnvelope,
	envelopeMatchesLegacy,
	toBytes
} from './common.ts'
import { createLegacyCodecs } from './codecs/index.ts'
import { createDeviceProjection, parseDeviceRecordKey } from './device.ts'
import {
	isProjectedStoreName,
	isStatusSignalAddress,
	legacyKey,
	parseNativeStoreName,
	resolveRoute
} from './routing.ts'
import {
	NATIVE_ONLY_PROJECTION,
	type LegacyKeysStore,
	type LegacyStoreLogger,
	type Warn,
	type WrappedLegacyStore
} from './types.ts'

type ByteResult = [key: string, value: Uint8Array]
type ByteEntry = [key: string, value: Uint8Array]
type AtomicSelection = { store: string; keys: string[] } | { store: typeof NativeStore.MUTATION_MAC; prefix: string }

const emptyBucket = (): Record<string, unknown> => Object.create(null) as Record<string, unknown>
const ownValue = (bucket: Record<string, unknown>, key: string): unknown =>
	Object.prototype.hasOwnProperty.call(bucket, key) ? bucket[key] : null

// The pinned Baileys store has no key for the SDK's separate status Signal scope.
const projectionKey = (store: ProjectedStoreName, key: string): string | null =>
	(store === NativeStore.SESSION || store === NativeStore.IDENTITY) && isStatusSignalAddress(key)
		? null
		: legacyKey(store, key)

function uniqueKeys(keys: readonly string[], label: string): void {
	const seen = new Set<string>()
	for (const key of keys) {
		if (seen.has(key)) throw new TypeError(`${label} contains duplicate key: ${key}`)
		seen.add(key)
	}
}

function createWarn(logger?: LegacyStoreLogger): Warn {
	return logger ? (message, error) => logger.warn({ err: error }, message) : () => {}
}

// Track complete callbacks, including backend commit barriers. A socket flush
// must join work already admitted even when its caller has not awaited it yet.
function withPendingCallbacks(store: WrappedLegacyStore): WrappedLegacyStore {
	const pending = new Set<Promise<unknown>>()
	const track = <T>(operation: Promise<T>): Promise<T> => {
		const tracked: Promise<unknown> = operation
		pending.add(tracked)
		void operation.then(
			() => pending.delete(tracked),
			() => {} // Retain failure until a flush observes it.
		)
		return operation
	}
	return {
		...store,
		get: (namespace, key) => track(Promise.resolve(store.get(namespace, key))),
		getMany: (namespace, keys) => track(Promise.resolve(store.getMany!(namespace, keys))),
		set: (namespace, key, value) => track(Promise.resolve(store.set(namespace, key, value))),
		setMany: (namespace, entries) => track(Promise.resolve(store.setMany!(namespace, entries))),
		delete: (namespace, key) => track(Promise.resolve(store.delete(namespace, key))),
		deleteMany: (namespace, keys) => track(Promise.resolve(store.deleteMany!(namespace, keys))),
		commitPatch: (name, state, removed, added, maintainIndex) =>
			track(Promise.resolve(store.commitPatch(name, state, removed, added, maintainIndex))),
		commitSnapshot: (name, state, entries, maintainIndex) =>
			track(Promise.resolve(store.commitSnapshot(name, state, entries, maintainIndex))),
		storeReceivedTcToken: (jid, token, timestamp) =>
			track(Promise.resolve(store.storeReceivedTcToken(jid, token, timestamp))),
		touchTcTokenSenderTimestamp: (jid, timestamp) =>
			track(Promise.resolve(store.touchTcTokenSenderTimestamp(jid, timestamp))),
		async flush() {
			const deadline = Date.now() + 30_000
			const errors = new Map<Promise<unknown>, unknown>()
			for (;;) {
				const admitted = [...pending]
				await settleBeforeFlushDeadline(admitted, deadline, 'legacy store flush', errors)
				for (const operation of admitted) pending.delete(operation)
				await new Promise<void>(resolve => setImmediate(resolve))
				if (pending.size === 0) {
					if (errors.size) throw settledFlushError('legacy store flush failed', errors.values())
					return
				}
				if (Date.now() >= deadline) throw flushDeadlineError('legacy store flush', errors)
			}
		}
	}
}

export async function wrapLegacyStore(
	state: AuthenticationState,
	saveCreds: () => Promise<void>,
	logger?: LegacyStoreLogger
): Promise<WrappedLegacyStore> {
	if (!state.creds || !state.keys) {
		throw new TypeError('wrapLegacyStore requires legacy creds and keys')
	}

	const warn = createWarn(logger)
	const keys = state.keys as unknown as LegacyKeysStore
	const codecs = createLegacyCodecs({
		localIdentityPublic: state.creds.signedIdentityKey.public,
		localRegistrationId: state.creds.registrationId
	})
	const device = createDeviceProjection(state.creds)

	const readBucket = async (type: string, ids: string[]): Promise<Record<string, unknown>> => {
		if (ids.length === 0) return emptyBucket()
		return await keys.get(type, ids)
	}

	const persist = async (updates: Record<string, Record<string, unknown>>): Promise<void> => {
		if (Object.values(updates).every(bucket => Object.keys(bucket).length === 0)) return
		await keys.set(updates)
	}

	async function readRaw(store: NativeStoreName, keysToRead: string[]): Promise<ByteResult[]> {
		const route = resolveRoute(store)
		if (route.kind !== RouteKind.RAW) throw new TypeError(`${store} is not a raw store`)
		const bucket = await readBucket(route.nativeType, keysToRead)
		const output: ByteResult[] = []
		for (const key of keysToRead) {
			const value = ownValue(bucket, key)
			if (value == null) continue
			const bytes = toBytes(value)
			if (!bytes) throw new TypeError(`${store}/${key} is not stored as binary data`)
			output.push([key, bytes])
		}
		return output
	}

	async function readProjected(store: ProjectedStoreName, requested: string[]): Promise<ByteResult[]> {
		const route = resolveRoute(store)
		if (route.kind !== RouteKind.PROJECTED) throw new TypeError(`${store} is not a projected store`)

		const translated = requested.map(key => [key, projectionKey(store, key)] as const)
		const legacyIds = translated.map(([, key]) => key).filter(key => key !== null)
		uniqueKeys(legacyIds, `${store} legacy-key projection`)
		const [nativeBucket, legacyBucket] = await Promise.all([
			readBucket(route.nativeType, requested),
			readBucket(route.legacyType, legacyIds)
		])
		const mirrorUpdates = emptyBucket()
		const imported = new Map<string, Uint8Array | null>()

		for (const [nativeKey, translatedKey] of translated) {
			const envelope = decodeNativeEnvelope(ownValue(nativeBucket, nativeKey))
			if (translatedKey === null) {
				imported.set(nativeKey, envelope?.payload ?? null)
				continue
			}
			const legacyValue = ownValue(legacyBucket, translatedKey)
			if (envelope && envelopeMatchesLegacy(envelope, legacyValue)) {
				imported.set(nativeKey, envelope.payload)
				continue
			}

			const nativeValue = legacyValue == null ? null : codecs[store].fromLegacy(nativeKey, legacyValue)
			imported.set(nativeKey, nativeValue)
			// A negative lookup has nothing to persist when neither side exists.
			// Retain deletion when a stale native mirror actually needs removing.
			if (nativeValue != null || ownValue(nativeBucket, nativeKey) != null) {
				mirrorUpdates[nativeKey] = nativeValue == null ? null : encodeNativeEnvelope(nativeValue, legacyValue)
			}
		}

		if (Object.keys(mirrorUpdates).length > 0) await persist({ [route.nativeType]: mirrorUpdates })
		return requested.flatMap(key => {
			const value = imported.get(key)
			return value ? [[key, value] as ByteResult] : []
		})
	}

	async function readDevice(requested: string[]): Promise<ByteResult[]> {
		const store = NativeStore.DEVICE
		const route = resolveRoute(store)
		if (route.kind !== RouteKind.DEVICE) throw new TypeError('device route catalog is invalid')
		const parsed = requested.map(key => [key, parseDeviceRecordKey(key)] as const)
		const nativeBucket = await readBucket(route.nativeType, requested)
		const mirrorUpdates = emptyBucket()
		const imported = new Map<string, Uint8Array | null>()

		for (const [rawKey, deviceKey] of parsed) {
			const legacyValue = device.read(deviceKey)
			const envelope = decodeNativeEnvelope(ownValue(nativeBucket, rawKey))
			if (envelope && envelopeMatchesLegacy(envelope, legacyValue)) {
				imported.set(rawKey, envelope.payload)
				continue
			}
			imported.set(rawKey, legacyValue)
			if (legacyValue != null || ownValue(nativeBucket, rawKey) != null) {
				mirrorUpdates[rawKey] = legacyValue ? encodeNativeEnvelope(legacyValue, legacyValue) : null
			}
		}

		if (Object.keys(mirrorUpdates).length > 0) await persist({ [route.nativeType]: mirrorUpdates })
		return requested.flatMap(key => {
			const value = imported.get(key)
			return value ? [[key, value] as ByteResult] : []
		})
	}

	async function readMany(storeValue: string, requested: string[]): Promise<ByteResult[]> {
		if (requested.length === 0) return []
		uniqueKeys(requested, `${storeValue} getMany`)
		const store = parseNativeStoreName(storeValue)
		const route = resolveRoute(store)
		if (route.kind === RouteKind.RAW) return readRaw(store, requested)
		if (route.kind === RouteKind.DEVICE) return readDevice(requested)
		if (!isProjectedStoreName(store)) throw new TypeError(`${store} has no projected codec`)
		return readProjected(store, requested)
	}

	async function writeRaw(store: NativeStoreName, entries: ByteEntry[]): Promise<void> {
		const route = resolveRoute(store)
		if (route.kind !== RouteKind.RAW) throw new TypeError(`${store} is not a raw store`)
		const bucket = emptyBucket()
		for (const [key, value] of entries) bucket[key] = Buffer.from(value)
		await persist({ [route.nativeType]: bucket })
	}

	async function writeProjected(store: ProjectedStoreName, entries: ByteEntry[]): Promise<void> {
		const route = resolveRoute(store)
		if (route.kind !== RouteKind.PROJECTED) throw new TypeError(`${store} is not a projected store`)
		const nativeBucket = emptyBucket()
		const legacyBucket = emptyBucket()
		const projected = entries.map(([key, value]) => {
			const translatedKey = projectionKey(store, key)
			const legacyValue = translatedKey === null ? NATIVE_ONLY_PROJECTION : codecs[store].toLegacy(key, value)
			return { key, value, translatedKey, legacyValue }
		})
		const legacyIds = projected.map(({ translatedKey }) => translatedKey).filter(key => key !== null)
		uniqueKeys(legacyIds, `${store} legacy-key projection`)
		const nativeOnly = projected.flatMap(({ legacyValue, translatedKey }) =>
			legacyValue === NATIVE_ONLY_PROJECTION && translatedKey !== null ? [translatedKey] : []
		)
		const existingLegacy = await readBucket(route.legacyType, nativeOnly)

		for (const { key, value, translatedKey, legacyValue } of projected) {
			if (translatedKey === null) {
				nativeBucket[key] = encodeNativeOnlyEnvelope(value, null)
				continue
			}
			if (legacyValue === NATIVE_ONLY_PROJECTION) {
				nativeBucket[key] = encodeNativeOnlyEnvelope(value, ownValue(existingLegacy, translatedKey))
				continue
			}
			legacyBucket[translatedKey] = legacyValue
			nativeBucket[key] = encodeNativeEnvelope(value, legacyValue)
		}
		const updates = { [route.nativeType]: nativeBucket } as Record<string, Record<string, unknown>>
		if (Object.keys(legacyBucket).length > 0) updates[route.legacyType] = legacyBucket
		await persist(updates)
	}

	async function writeDevice(entries: ByteEntry[]): Promise<void> {
		const route = resolveRoute(NativeStore.DEVICE)
		if (route.kind !== RouteKind.DEVICE) throw new TypeError('device route catalog is invalid')
		const prepared: Array<[rawKey: string, key: DeviceRecordKeyName, value: Uint8Array, apply: () => void]> = []
		for (const [rawKey, value] of entries) {
			const key = parseDeviceRecordKey(rawKey)
			prepared.push([rawKey, key, value, device.prepare(key, value)])
		}
		for (const [, , , apply] of prepared) apply()

		const nativeBucket = emptyBucket()
		for (const [rawKey, key, value] of prepared) {
			const projection = device.read(key)
			nativeBucket[rawKey] = encodeNativeEnvelope(value, projection)
		}

		const writes = await Promise.allSettled([saveCreds(), persist({ [route.nativeType]: nativeBucket })])
		const failures = writes.filter((result): result is PromiseRejectedResult => result.status === 'rejected')
		if (failures.length > 0)
			throw new AggregateError(
				failures.map(result => result.reason),
				'device persistence failed'
			)
	}

	async function writeMany(storeValue: string, entries: ByteEntry[]): Promise<void> {
		if (entries.length === 0) return
		uniqueKeys(
			entries.map(([key]) => key),
			`${storeValue} setMany`
		)
		const store = parseNativeStoreName(storeValue)
		const route = resolveRoute(store)
		if (route.kind === RouteKind.RAW) return writeRaw(store, entries)
		if (route.kind === RouteKind.DEVICE) return writeDevice(entries)
		if (!isProjectedStoreName(store)) throw new TypeError(`${store} has no projected codec`)
		return writeProjected(store, entries)
	}

	async function deleteRaw(store: NativeStoreName, requested: string[]): Promise<void> {
		const route = resolveRoute(store)
		if (route.kind !== RouteKind.RAW) throw new TypeError(`${store} is not a raw store`)
		const bucket = emptyBucket()
		for (const key of requested) bucket[key] = null
		await persist({ [route.nativeType]: bucket })
	}

	async function deleteProjected(store: ProjectedStoreName, requested: string[]): Promise<void> {
		const route = resolveRoute(store)
		if (route.kind !== RouteKind.PROJECTED) throw new TypeError(`${store} is not a projected store`)
		const nativeBucket = emptyBucket()
		const legacyBucket = emptyBucket()
		const translated = requested.map(key => projectionKey(store, key)).filter(key => key !== null)
		uniqueKeys(translated, `${store} legacy-key projection`)
		for (const key of requested) nativeBucket[key] = null
		for (const key of translated) legacyBucket[key] = null
		const updates = { [route.nativeType]: nativeBucket }
		if (translated.length > 0) updates[route.legacyType] = legacyBucket
		await persist(updates)
	}

	async function removeMany(storeValue: string, requested: string[]): Promise<void> {
		if (requested.length === 0) return
		uniqueKeys(requested, `${storeValue} deleteMany`)
		const store = parseNativeStoreName(storeValue)
		const route = resolveRoute(store)
		if (route.kind === RouteKind.DEVICE) return
		if (route.kind === RouteKind.RAW) return deleteRaw(store, requested)
		if (!isProjectedStoreName(store)) throw new TypeError(`${store} has no projected codec`)
		return deleteProjected(store, requested)
	}

	const atomic = async (stores: AtomicSelection[], change: (rows: AtomicRows) => void) => {
		if (!keys.bridgeTransaction)
			throw new TypeError(
				'legacy storage requires bridgeTransaction with backend-wide isolation and atomic durable commit'
			)
		await keys
			.bridgeTransaction(async transactionalKeys => {
				const adapter = await wrapLegacyStore(
					{
						...state,
						keys: {
							get: (type, ids) => transactionalKeys.get(type, ids),
							set: data => transactionalKeys.set(data)
						} as AuthenticationState['keys']
					},
					saveCreds,
					logger
				)
				const rows: AtomicRows = new Map()
				for (const selection of stores) {
					const { store } = selection
					if ('prefix' in selection) {
						if (typeof transactionalKeys.listKeys !== 'function')
							throw new TypeError(
								'legacy app-state snapshots require listKeys(type, prefix) inside keys.bridgeTransaction'
							)
						const { prefix } = selection
						const requested = await transactionalKeys.listKeys(resolveRoute(selection.store).nativeType, prefix)
						if (!Array.isArray(requested)) throw new TypeError('legacy listKeys must return a key array')
						for (const key of requested)
							if (typeof key !== 'string' || !key.startsWith(prefix))
								throw new TypeError('legacy listKeys returned a MAC key outside the snapshot collection')
						await adapter.deleteMany!(store, requested)
						continue
					}
					for (const [key, value] of await adapter.getMany!(store, selection.keys)) rows.set(rowKey(store, key), value)
				}
				const before = new Map(rows)
				change(rows)
				for (const key of before.keys())
					if (!rows.has(key)) {
						const [store, id]: [string, string] = JSON.parse(key)
						await adapter.delete(store, id)
					}
				for (const [key, value] of rows)
					if (before.get(key) !== value) {
						const [store, id]: [string, string] = JSON.parse(key)
						await adapter.set(store, id, value)
					}
			})
			.catch(error => {
				warn('atomic legacy transaction failed', error)
				throw error
			})
	}
	const atomicMethods = (stores: AtomicSelection[]) =>
		atomicCallbacks(change => atomic(stores, rows => change(new AtomicMapView(rows))))

	const result: WrappedLegacyStore = {
		commitPatch(name, stateBytes, removed, added, maintainIndex) {
			return atomicMethods([
				{ store: 'sync_version', keys: [name] },
				{ store: 'mutation_mac', keys: [...new Set([...removed, ...added.map(([key]) => key)])] },
				{ store: 'meta', keys: maintainIndex ? ['mutation_mac_keys'] : [] }
			]).commitPatch(name, stateBytes, removed, added, maintainIndex)
		},
		commitSnapshot(name, stateBytes, entries, maintainIndex) {
			return atomicMethods([
				{ store: 'sync_version', keys: [name] },
				{ store: 'mutation_mac', prefix: `${name}:` },
				{ store: 'meta', keys: maintainIndex ? ['mutation_mac_keys'] : [] }
			]).commitSnapshot(name, stateBytes, entries, maintainIndex)
		},
		touchTcTokenSenderTimestamp(jid, timestamp) {
			return atomicMethods([
				{ store: 'tc_token', keys: [jid] },
				{ store: 'meta', keys: ['tc_token_jids'] }
			]).touchTcTokenSenderTimestamp(jid, timestamp)
		},
		storeReceivedTcToken(jid, token, timestamp) {
			return atomicMethods([
				{ store: 'tc_token', keys: [jid] },
				{ store: 'meta', keys: ['tc_token_jids'] }
			]).storeReceivedTcToken(jid, token, timestamp)
		},
		async get(store, key) {
			try {
				return (await readMany(store, [key]))[0]?.[1] ?? null
			} catch (error) {
				warn(`GET ${store}/${key} failed`, error)
				throw error
			}
		},
		async getMany(store, requested) {
			try {
				return await readMany(store, requested)
			} catch (error) {
				warn(`GET-MANY ${store} failed`, error)
				throw error
			}
		},
		async set(store, key, value) {
			try {
				await writeMany(store, [[key, value]])
			} catch (error) {
				warn(`SET ${store}/${key} failed`, error)
				throw error
			}
		},
		async setMany(store, entries) {
			try {
				await writeMany(store, entries)
			} catch (error) {
				warn(`SET-MANY ${store} failed`, error)
				throw error
			}
		},
		async delete(store, key) {
			try {
				await removeMany(store, [key])
			} catch (error) {
				warn(`DELETE ${store}/${key} failed`, error)
				throw error
			}
		},
		async deleteMany(store, requested) {
			try {
				await removeMany(store, requested)
			} catch (error) {
				warn(`DELETE-MANY ${store} failed`, error)
				throw error
			}
		},
		capabilities: { batch: true },
		async flush() {},
		dispose() {}
	}
	if (!keys.bridgeTransaction) return withPendingCallbacks(result)
	const transaction = <T>(work: (adapter: WrappedLegacyStore) => Promise<T>) =>
		keys.bridgeTransaction!(async transactionalKeys =>
			work(
				await wrapLegacyStore(
					{
						...state,
						keys: {
							get: (type, ids) => transactionalKeys.get(type, ids),
							set: data => transactionalKeys.set(data)
						} as AuthenticationState['keys']
					},
					saveCreds,
					logger
				)
			)
		)
	return withPendingCallbacks({
		...result,
		get: (store, key) => transaction(adapter => adapter.get(store, key)),
		getMany: (store, requested) => {
			const snapshot = [...requested]
			return transaction(adapter => adapter.getMany!(store, snapshot))
		},
		set: (store, key, value) => {
			const snapshot = Uint8Array.from(value)
			return transaction(adapter => adapter.set(store, key, snapshot))
		},
		setMany: (store, entries) => {
			const snapshot = entries.map(([key, value]) => [key, Uint8Array.from(value)] as [string, Uint8Array])
			return transaction(adapter => adapter.setMany!(store, snapshot))
		},
		delete: (store, key) => transaction(adapter => adapter.delete(store, key)),
		deleteMany: (store, requested) => {
			const snapshot = [...requested]
			return transaction(adapter => adapter.deleteMany!(store, snapshot))
		}
	})
}
