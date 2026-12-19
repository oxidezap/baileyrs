// Types private to the legacy-store compatibility adapter.
import type { JsStoreCallbacks } from '@oxidezap/whatsapp-rust-bridge'
import type { RouteKind } from './constants.ts'

export type LegacyStoreLogger = {
	warn(obj: unknown, msg?: string): void
}

export type Warn = (message: string, error?: unknown) => void

/** A canonical value whose state cannot be projected into the legacy model. */
export const NATIVE_ONLY_PROJECTION: unique symbol = Symbol('native-only-projection')

type Awaitable<T> = T | PromiseLike<T>

/** The deliberately widened shape behind Baileys' SignalKeyStore. */
export type LegacyKeysStore = {
	get(type: string, ids: string[]): Awaitable<Record<string, unknown>>
	set(data: Record<string, Record<string, unknown>>): Awaitable<void>
	/** Enumerate all matching IDs inside the current transaction for snapshot replacement. */
	listKeys?(type: string, prefix: string): Awaitable<string[]>
	/**
	 * Enumerate every ID stored under a type, decoding filename escapes
	 * back to the ID form callers pass to `get`. Unlike `listKeys`, no ID
	 * is skipped for containing an escaped separator.
	 */
	listKeysAll?(type: string): Awaitable<string[]>
	bridgeTransaction?<T>(work: (keys: LegacyKeysStore) => Promise<T>): Promise<T>
}

export interface WrappedLegacyStore extends JsStoreCallbacks {
	/** Drain admitted callbacks and their durable commit barriers. A 30s timeout
	 * leaves backend operations pending. Await a later successful flush before
	 * deleting auth state or starting an older writer. */
	flush(): Promise<void>
	/** Kept for socket lifecycle compatibility. The adapter owns no background resources. */
	dispose(): void
}

/** Converts between one Rust-native byte record and its Baileys projection. */
export interface LegacyCodec {
	fromLegacy(key: string, value: unknown): Uint8Array | null
	toLegacy(key: string, value: Uint8Array): unknown | typeof NATIVE_ONLY_PROJECTION
}

export type ProjectedRoute = {
	kind: typeof RouteKind.PROJECTED
	legacyType: string
	nativeType: string
}

export type RawRoute = {
	kind: typeof RouteKind.RAW
	nativeType: string
}

export type DeviceRoute = {
	kind: typeof RouteKind.DEVICE
	nativeType: string
}

export type StoreRoute = ProjectedRoute | RawRoute | DeviceRoute
