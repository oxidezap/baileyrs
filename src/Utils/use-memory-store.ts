import { atomicCallbacks, rowKey, rowPrefix, type AtomicRowView } from './atomic-store.ts'
import type { AuthenticationState } from '../Types/index.ts'
import { markNativeMemoryStore } from '../Compatibility/internal/native-memory-store.ts'

type StoreBucket = Map<string, Uint8Array>

/**
 * Creates a purely in-memory authentication store.
 *
 * By default, a reusable host Map owns the bytes. `{ native: true }` instead
 * selects the socket-local in-memory backend already owned by the core, avoiding
 * host/WASM storage crossings. Native state is intentionally ephemeral and is
 * not reusable by a later socket instance.
 */
export function useMemoryStore(options: { native?: boolean } = {}): NonNullable<AuthenticationState['store']> {
	const stores = new Map<string, StoreBucket>()

	const bucketForWrite = (store: string): StoreBucket => {
		let bucket = stores.get(store)
		if (!bucket) {
			bucket = new Map()
			stores.set(store, bucket)
		}
		return bucket
	}

	const deleteEmptyBucket = (store: string, bucket: StoreBucket): void => {
		if (bucket.size === 0) stores.delete(store)
	}

	const memoryStore: NonNullable<AuthenticationState['store']> = {
		...atomicCallbacks(async change => {
			// Reads go through to the buckets and writes are staged, so a change
			// costs the rows it touches instead of a copy of every stored row (each
			// key re-parsed) per transaction. Nothing is applied when `change`
			// throws, and replaying the writes in order onto the buckets leaves the
			// same rows in the same order as rebuilding them from a full copy.
			const staged = new Map<string, Uint8Array | undefined>()
			const writes: [rawKey: string, value: Uint8Array | undefined][] = []
			const read = (rawKey: string): Uint8Array | undefined => {
				if (staged.has(rawKey)) return staged.get(rawKey)
				const [namespace, key]: [string, string] = JSON.parse(rawKey)
				return stores.get(namespace)?.get(key)
			}
			const rows: AtomicRowView = {
				get: read,
				has: rawKey => read(rawKey) !== undefined,
				set(rawKey, value) {
					staged.set(rawKey, value)
					writes.push([rawKey, value])
					return rows
				},
				delete(rawKey) {
					const existed = read(rawKey) !== undefined
					staged.set(rawKey, undefined)
					writes.push([rawKey, undefined])
					return existed
				},
				deletePrefix(store, prefix) {
					const encodedPrefix = rowPrefix(store, prefix)
					for (const key of staged.keys()) if (key.startsWith(encodedPrefix)) rows.delete(key)
					for (const key of stores.get(store)?.keys() ?? []) {
						if (key.startsWith(prefix) && !staged.has(rowKey(store, key))) rows.delete(rowKey(store, key))
					}
				}
			}
			change(rows)
			for (const [rawKey, value] of writes) {
				const [namespace, key]: [string, string] = JSON.parse(rawKey)
				if (value !== undefined) {
					bucketForWrite(namespace).set(key, value)
					continue
				}
				const bucket = stores.get(namespace)
				if (!bucket) continue
				bucket.delete(key)
				deleteEmptyBucket(namespace, bucket)
			}
		}),
		async get(store: string, key: string): Promise<Uint8Array | null> {
			return stores.get(store)?.get(key)?.slice() ?? null
		},

		async set(store: string, key: string, value: Uint8Array): Promise<void> {
			bucketForWrite(store).set(key, Uint8Array.from(value))
		},

		async delete(store: string, key: string): Promise<void> {
			const bucket = stores.get(store)
			if (!bucket) return
			bucket.delete(key)
			deleteEmptyBucket(store, bucket)
		},

		async setMany(store: string, entries: [key: string, value: Uint8Array][]): Promise<void> {
			if (entries.length === 0) return
			const bucket = bucketForWrite(store)
			for (const [key, value] of entries) bucket.set(key, Uint8Array.from(value))
		},

		async getMany(store: string, keys: string[]): Promise<[key: string, value: Uint8Array][]> {
			const bucket = stores.get(store)
			if (!bucket) return []
			const out: [string, Uint8Array][] = []
			for (const key of keys) {
				const value = bucket.get(key)
				if (value !== undefined) out.push([key, Uint8Array.from(value)])
			}

			return out
		},

		async deleteMany(store: string, keys: string[]): Promise<void> {
			const bucket = stores.get(store)
			if (!bucket) return
			for (const key of keys) bucket.delete(key)
			deleteEmptyBucket(store, bucket)
		},

		async listKeys(store: string, prefix?: string): Promise<string[]> {
			const bucket = stores.get(store)
			if (!bucket) return []
			const out: string[] = []
			for (const key of bucket.keys()) {
				if (prefix && !key.startsWith(prefix)) continue
				out.push(key)
			}

			return out
		},

		async deletePrefix(store: string, prefix: string): Promise<number> {
			const bucket = stores.get(store)
			if (!bucket) return 0
			let deleted = 0
			for (const key of bucket.keys()) {
				if (!key.startsWith(prefix)) continue
				bucket.delete(key)
				deleted += 1
			}
			deleteEmptyBucket(store, bucket)
			return deleted
		},

		// Declares the optional primitives the bridge may use. An in-memory Map
		// can do everything; enumeration lets the core drop its meta-indexes.
		capabilities: { batch: true, enumerate: true, prefixDelete: true },

		async flush() {}
	}

	if (options.native) markNativeMemoryStore(memoryStore)
	return memoryStore
}
