/**
 * Differential fuzzing of the protobuf codec: Rust/WASM against protobufjs.
 *
 * This is the largest behavioural surface baileyrs replaced. Every message the
 * library sends goes through `encodeProto` (`src/Socket/messages.ts:101,191,307`
 * and `src/Socket/index.ts:887,975`) instead of the protobufjs runtime upstream
 * uses, and the declaration audits cannot see inside it: a codec that silently
 * drops a field scores 100% compatible, because only the bytes differ.
 *
 * Four properties, each a separate target so a failure names the layer:
 *
 *   encode-bytes   the two encoders emit byte-identical output
 *   decode-parity  both decoders read the same bytes to the same object
 *   round-trip     encode with one, decode with the other, get the input back
 *   type-coverage  every message type upstream declares is known to the bridge
 *
 * Byte equality is checked as its own target rather than folded into the others
 * because it is the strictest claim and the one most likely to have a legitimate
 * exception (field ordering, packed repeated encoding). Keeping it separate means
 * excusing that exception never blinds the semantic checks.
 */

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { decodeProto, encodeProto } from '@oxidezap/whatsapp-rust-bridge'
import { equivalent, normalise } from './harness/compare.ts'
import {
	canonicalWire,
	differsOnlyByPacking,
	isWireSubset,
	orderedWire,
	sameWireContent,
	sameWireOrdering
} from './harness/wire.ts'
import { classifyDecodeParityDifference, classifyRoundTripDifference, type Divergence } from './harness/divergence.ts'
import { fuzz } from './harness/runner.ts'
import {
	firstFieldNumber,
	int64KindsOfPath,
	longToDecimal,
	sampleFor,
	schemaAt,
	upstreamType,
	type UpstreamType
} from './harness/schema-context.ts'

/** The kinds protobufjs routes through `Long.fromString`, which rejects `''`. */
const SIXTY_FOUR_BIT_KINDS: ReadonlySet<number> = new Set([PROTO_FIELD_KIND.signed64, PROTO_FIELD_KIND.unsigned64])
import type { Random } from './harness/random.ts'
import { PROTO_ENUM_SCHEMAS, PROTO_FIELD_FLAG, PROTO_FIELD_KIND } from '../WAProto/compatibility-schema.ts'
import {
	ALL_PROTO_PATHS,
	allFieldsOfPath,
	fieldsOfPath,
	generateProtoCase,
	generateProtoObject,
	oneofGroups,
	textFieldPredicate,
	pickProtoPath,
	messagePathOfField,
	proto3OptionalFields,
	PROTO_PATHS,
	type ProtoCase
} from './generators/proto.ts'
import { proto as localProto } from '../WAProto/runtime.ts'
import { UPSTREAM_PROTO_BOUNDS } from './schema-wire-metadata.ts'

/**
 * Rejects a candidate the shrinker invented that is not a valid case at all.
 *
 * Shrinking drops object keys, so it will happily propose `{}` — and a property
 * that then throws on `path.split` reports a crash in the fuzzer instead of a
 * finding in the codec. Every check below is total over the candidate space
 * because of this guard.
 */
const isUsableCase = (value: ProtoCase): boolean =>
	typeof value?.path === 'string' &&
	value.path.length > 0 &&
	typeof value.message === 'object' &&
	value.message !== null

/**
 * The one shape both decoders can be compared in.
 *
 * `defaults: false` matters: with defaults on, protobufjs invents `0`/`''` for
 * every unset field and the comparison stops being able to see a dropped one.
 */
const TO_OBJECT = { longs: String, enums: Number, defaults: false, arrays: false, objects: false, oneofs: false }

/**
 * Reads bytes back the way the round-trip target compares them, minus one
 * upstream artifact: protobufjs's `toObject` converter renders a `fixed64`
 * holding `2^64 - 1` as `-1`, while the decoded Long itself carries
 * `{ low: -1, high: -1, unsigned: true }` — the right triple, read right by
 * `longToDecimal`. So a 64-bit field is re-read from the raw decode with its
 * declared signedness, and only the remaining fields go through the converter.
 * Anything else the two readings disagree on is still a finding: only the
 * converter's sign artifact is repaired, field by field, and a real value
 * difference elsewhere still fails the comparison.
 */
const repairDecoded64 = (raw: unknown, converted: unknown, path: string, depth = 0): unknown => {
	if (depth > 12 || raw === null || converted === null || typeof raw !== 'object' || typeof converted !== 'object') {
		return converted
	}
	if (Array.isArray(raw) || Array.isArray(converted)) {
		if (!Array.isArray(raw) || !Array.isArray(converted)) return converted
		return converted.map((value, index) => repairDecoded64(raw[index], value, path, depth + 1))
	}
	const rawRecord = raw as Record<string, unknown>
	const fixed = { ...(converted as Record<string, unknown>) }
	for (const [name, kind] of int64KindsOfPath(path)) {
		if (!Object.hasOwn(rawRecord, name) || !Object.hasOwn(fixed, name)) continue
		const truth = longToDecimal(rawRecord[name], kind === PROTO_FIELD_KIND.unsigned64)
		if (truth !== undefined) fixed[name] = truth
	}
	for (const field of fieldsOfPath(path)) {
		const nestedPath = messagePathOfField(field)
		if (nestedPath === undefined || !Object.hasOwn(rawRecord, field[0]) || !Object.hasOwn(fixed, field[0])) continue
		fixed[field[0]] = repairDecoded64(rawRecord[field[0]], fixed[field[0]], nestedPath, depth + 1)
	}
	return fixed
}

const readBackUpstream = (type: UpstreamType, path: string, bytes: Uint8Array): Outcome => {
	const decoded = attempt(() => type.decode(bytes))
	if (!decoded.ok) return { ok: false, error: (decoded as unknown as { error: string }).error }
	const converted = attempt(() => type.toObject(decoded.value, TO_OBJECT))
	if (!converted.ok) return converted
	const repaired = repairDecoded64(decoded.value, converted.value, path)
	return { ok: true, value: repaired }
}

/** One entry in the two finite field sweeps: name and number, per declared field. */
interface FieldCase {
	readonly path: string
	readonly field: string
	readonly kind: number
	readonly repeated: boolean
}

type Outcome = { ok: true; value: unknown } | { ok: false; error: string }

const attempt = (call: () => unknown): Outcome => {
	try {
		return { ok: true, value: call() }
	} catch (error) {
		return { ok: false, error: `${(error as Error)?.name ?? 'Error'}: ${(error as Error)?.message ?? String(error)}` }
	}
}

const hex = (bytes: unknown): string =>
	bytes instanceof Uint8Array ? Buffer.from(bytes).toString('hex') : String(bytes)

const describeOutcome = (outcome: Outcome): unknown => (outcome.ok ? outcome.value : `<throw ${outcome.error}>`)

/** A total stringifier for the tag helpers, mirroring the registry's own. */
const text = (value: unknown): string => {
	try {
		return (
			JSON.stringify(value, (_key, nested: unknown) => (typeof nested === 'bigint' ? nested.toString() : nested)) ?? ''
		)
	} catch {
		return ''
	}
}

/**
 * The `path#number` of every top-level field upstream wrote and the bridge did
 * not, as a detail tag.
 *
 * `proto:field-omission` was target-wide: the structural classifier proved the
 * bridge's bytes were upstream's *minus whole fields*, which rules out a changed
 * value but not a newly dropped one — so a future regression that dropped a
 * field nothing else covers would have counted as another hit of the existing
 * entry and kept the nightly green.
 *
 * An earlier attempt to pin this by *message* path was reverted on measurement:
 * one smoke seed named 17 paths, four named 29, and the set kept growing.
 * Naming the omitted *field* instead is a different question with a different
 * answer — measured at 12 distinct `path#number` pairs, identical across nine
 * seeds and 21,000 generated cases.
 *
 * Only top-level fields: a nested omission renders as a differing length-
 * delimited value here, and the entry's structural bound still covers those.
 */
const topLevelFieldNumbers = (bytes: Uint8Array): Set<number> => {
	const numbers = new Set<number>()
	let cursor = 0
	while (cursor < bytes.length) {
		let shift = 0
		let tag = 0
		while (cursor < bytes.length) {
			const byte = bytes[cursor++]!
			tag |= (byte & 0x7f) << shift
			if ((byte & 0x80) === 0) break
			shift += 7
		}
		const wireType = tag & 7
		const number = tag >>> 3
		if (number === 0) break
		numbers.add(number)
		if (wireType === 0) {
			while (cursor < bytes.length && (bytes[cursor++]! & 0x80) !== 0) {
				// Skipping a varint's continuation bytes.
			}
		} else if (wireType === 1) cursor += 8
		else if (wireType === 5) cursor += 4
		else if (wireType === 2) {
			let length = 0
			let lengthShift = 0
			while (cursor < bytes.length) {
				const byte = bytes[cursor++]!
				length |= (byte & 0x7f) << lengthShift
				if ((byte & 0x80) === 0) break
				lengthShift += 7
			}
			cursor += length
		} else break
	}
	return numbers
}

const omissionTag = (path: string, localBytes: Uint8Array, remoteBytes: Uint8Array): string | undefined => {
	const mine = topLevelFieldNumbers(localBytes)
	const missing = [...topLevelFieldNumbers(remoteBytes)].filter(number => !mine.has(number)).toSorted()
	return missing.length === 0 ? undefined : `omits ${missing.map(number => `${path}#${number}`).join(',')}`
}

/** Both message-level classifications, joined, so one detail can carry either. */
const combinedTag = (
	path: string,
	message: unknown,
	type: UpstreamType,
	bytes?: { local: Uint8Array; remote: Uint8Array }
): string | undefined => {
	const tags = [
		emptyStringCoercionTag(path, message),
		renumberingTag(path, message, type),
		bytes === undefined ? undefined : omissionTag(path, bytes.local, bytes.remote)
	].filter((tag): tag is string => tag !== undefined)
	return tags.length === 0 ? undefined : tags.join('; ')
}

/** Appends a classification the allowlist registry cannot compute for itself. */
const withTag = (detail: string, tag: string | undefined): string => (tag === undefined ? detail : `${detail} [${tag}]`)

/**
 * Message types upstream declares that the bridge codec has never heard of.
 *
 * Computed once by probing, not hard-coded: when the bridge gains a type this set
 * shrinks by itself, the allowlist entry that depended on it stops matching, and
 * the stale-entry check surfaces it for deletion. A hard-coded list would instead
 * keep excusing a gap that had already been closed.
 */
const BRIDGE_UNKNOWN_TYPES: ReadonlySet<string> = new Set(
	PROTO_PATHS.filter(path => {
		if (upstreamType(path) === undefined) return false
		const outcome = attempt(() => encodeProto(path, {}))
		// Only the bridge's own "I have never heard of this type" error counts. An
		// encode that fails for any other reason is a different defect, and folding
		// it in here would excuse it under the unknown-type entry.
		return !outcome.ok && /unknown proto type/iu.test(outcome.error)
	})
)

/**
 * Whether the *populated* fields of this message reach a type the bridge cannot
 * encode.
 *
 * Reachability from the schema alone is far too broad: `Message` can reach
 * `BotAvatarMetadata`, so classifying by schema would retarget every encoder or
 * decoder difference on the most important message type in the protocol to the
 * known-gap entry and excuse it. Only a message that actually carries the
 * unsupported field is explained by the unsupported field.
 */
const populatedTouchesUnknownType = (path: string, message: unknown, depth = 0): boolean => {
	if (depth > 12 || typeof message !== 'object' || message === null) return false
	if (BRIDGE_UNKNOWN_TYPES.has(path)) return true

	const fields = new Map(fieldsOfPath(path).map(field => [field[0], field] as const))
	for (const [name, value] of Object.entries(message as Record<string, unknown>)) {
		if (value === undefined || value === null) continue
		const field = fields.get(name)
		if (!field) continue
		const nestedPath = messagePathOfField(field)
		if (nestedPath === undefined) continue
		if (BRIDGE_UNKNOWN_TYPES.has(nestedPath)) return true
		const items = Array.isArray(value) ? value : [value]
		for (const item of items) {
			if (populatedTouchesUnknownType(nestedPath, item, depth + 1)) return true
		}
	}
	return false
}

/**
 * Routes a difference to the target that names its cause.
 *
 * A message whose schema reaches a type the bridge does not implement will
 * differ for that reason and no other, and reporting it as a generic encoder
 * mismatch would bury the actual defect (the missing type) under its symptom.
 */
const encodeTarget = (path: string, message: unknown, fallback: string): string =>
	populatedTouchesUnknownType(path, message) ? 'proto:unknown-type-dropped' : fallback

/**
 * As above, but for a difference where both sides produced bytes: when the
 * bridge's output is upstream's minus some fields, the defect is omission, and
 * saying so is more useful than "the bytes differ".
 */
/**
 * Whether removing `pollResultSnapshotMessageV3` makes the two encoders agree.
 *
 * The renumbering entry could only match this field by *name* on the byte-level
 * views, because the rendering cannot express it: the canonicaliser descends
 * into a nested message by field number, so upstream's 114 parses to a nested
 * form where the bridge's 115 stays raw hex — the same bytes spelled two ways,
 * as a direct consequence of the renumbering being excused. A comment here said
 * pinning it needed the target's own tooling; this is that.
 *
 * Deleting the field and re-encoding answers the claim directly: if the
 * renumbering is the whole difference, the two encodings agree without it. A
 * corrupted value or a second changed field survives the deletion and does not.
 */
const RENUMBERED_FIELD = 'pollResultSnapshotMessageV3'

/**
 * Both sides re-encoded with the renumbered field deleted, or undefined when
 * that question cannot be asked.
 *
 * Undefined has two causes and they are not the same: the message never carried
 * the field, or one of the encoders rejected the stripped message. Callers treat
 * both as "no answer", which is the safe direction — nothing gets excused on the
 * strength of a comparison that did not happen.
 *
 * Only plain objects are rebuilt. `Object.entries` on a `Uint8Array` yields its
 * indices, so rebuilding one put `{ '0': 12, '1': 7 }` where a bytes field
 * belonged and a `Long` lost the prototype its encoder reads. The stripped
 * message then failed to encode and the case was written off as "not isolated".
 * Measured on the fixed seed before this guard: *every* "not isolated" verdict
 * came from the re-encode throwing — `invalid uint32: undefined` on the bridge
 * side, `empty string` upstream — and not one from a difference that actually
 * survived the deletion. The renumbering entry was excusing almost nothing it
 * was written to excuse.
 */
const withoutRenumberedField = (
	path: string,
	message: unknown,
	type: UpstreamType
): { readonly left: Uint8Array; readonly right: Uint8Array } | undefined => {
	if (!text(message).includes(RENUMBERED_FIELD)) return undefined
	const isPlainObject = (value: object): boolean => {
		const prototype = Object.getPrototypeOf(value) as unknown
		return prototype === Object.prototype || prototype === null
	}
	const without = (value: unknown, depth = 0): unknown => {
		if (depth > 12 || typeof value !== 'object' || value === null) return value
		if (Array.isArray(value)) return value.map(item => without(item, depth + 1))
		if (!isPlainObject(value)) return value
		const out: Record<string, unknown> = {}
		for (const [key, nested] of Object.entries(value as Record<string, unknown>)) {
			if (key === RENUMBERED_FIELD) continue
			out[key] = without(nested, depth + 1)
		}
		return out
	}
	const stripped = without(message)
	const mine = attempt(() => encodeProto(path, stripped))
	const theirs = attempt(() => type.encode(stripped).finish())
	if (!mine.ok || !theirs.ok) return undefined
	return { left: mine.value as Uint8Array, right: theirs.value as Uint8Array }
}

const renumberingTag = (path: string, message: unknown, type: UpstreamType): string | undefined => {
	if (!text(message).includes(RENUMBERED_FIELD)) return undefined
	const pair = withoutRenumberedField(path, message, type)
	if (pair === undefined) return 'renumbering not isolated'
	const { left, right } = pair
	// Compared with the same tolerances the target itself applies, not by raw
	// byte equality: field order and packed-vs-unpacked are legal protobuf and
	// have their own targets, so a message carrying the renumbering *and* one of
	// those would otherwise be tagged "not isolated" and excused by neither entry.
	if (hex(left) === hex(right)) return 'renumbering only'
	if (sameWireContent(left, right, schemaAt(path))) return 'renumbering only'
	if (differsOnlyByPacking(left, right, schemaAt(path))) return 'renumbering only'
	// Omission is a fourth such tolerance, and the one that actually co-occurs:
	// measured, the residue on these is upstream writing a nested field the bridge
	// does not. Named distinctly rather than folded into "renumbering only" —
	// there are two documented differences here, not one, and the detail should
	// say so. `byteTarget` reads the same question to route the finding to the
	// omission class, which is the specific one.
	if (isWireSubset(left, right, schemaAt(path))) return 'renumbering plus omission'
	return 'renumbering not isolated'
}

/**
 * Whether the bridge really coerced an empty string to zero, as a detail tag.
 *
 * `proto-empty-string-for-numeric-field` documents exactly that coercion, but
 * the registry could only check that the input held an empty string somewhere
 * and that the bridge produced *some* bytes — it has no schema, so it cannot
 * tell the coerced field from its neighbours, and a regression that wrote 5 or
 * dropped the field stayed covered.
 *
 * Substitution answers it without any path resolution: if the bridge coerces
 * `''` to zero, encoding the same message with every empty string replaced by
 * `'0'` has to produce identical bytes. Measured on
 * `Message.AudioMessage.fileLength`: `''` and `'0'` both encode to
 * `0a017520002803`, and `'5'` to `0a017520052803`.
 *
 * Returns undefined when there is no empty string to ask about, so the tag only
 * appears on the findings it is about.
 */
const emptyStringCoercionTag = (path: string, message: unknown): string | undefined => {
	// Schema-aware, and it has to be. Replacing *every* empty string substitutes
	// declared string fields too, which legitimately changes the bytes — measured
	// on `SyncActionValue { timestamp: '', labelEditAction: { name: '' } }`, where
	// substituting both gives different bytes and substituting only `timestamp`
	// gives identical ones. A blanket replacement therefore reported `not coerced`
	// for every message that happened to hold an empty string anywhere, which is
	// how the first version of this tag broke four targets at once.
	const replaceEmpty = (owner: string, value: unknown, depth = 0): unknown => {
		if (depth > 12 || typeof value !== 'object' || value === null) return value
		if (Array.isArray(value)) return value.map(item => replaceEmpty(owner, item, depth + 1))
		const fields = new Map(fieldsOfPath(owner).map(field => [field[0], field] as const))
		const out: Record<string, unknown> = {}
		for (const [key, nested] of Object.entries(value as Record<string, unknown>)) {
			const field = fields.get(key)
			if (field !== undefined && nested === '' && SIXTY_FOUR_BIT_KINDS.has(field[1])) {
				out[key] = '0'
				continue
			}
			const child = field === undefined ? undefined : messagePathOfField(field)
			out[key] = child === undefined ? nested : replaceEmpty(child, nested, depth + 1)
		}
		return out
	}
	const substituted = replaceEmpty(path, message)
	if (JSON.stringify(substituted) === JSON.stringify(message)) return undefined

	const asZero = attempt(() => encodeProto(path, substituted))
	const asEmpty = attempt(() => encodeProto(path, message))
	if (!asZero.ok || !asEmpty.ok) return 'empty string not coerced'
	return hex(asZero.value) === hex(asEmpty.value) ? 'empty string coerced to zero' : 'empty string not coerced'
}

/**
 * The oneof member each side's bytes resolve to, when the two disagree.
 *
 * protobufjs exposes a oneof's discriminator as a getter on the generated
 * prototype rather than in `type.oneofs`, which is empty for every type in this
 * schema. The getter returns the last member present, so which member a
 * conforming consumer observes depends on the order the encoder wrote them —
 * and that is exactly what the order-insensitive comparisons below discard.
 *
 * Returns undefined when the two agree, when the type declares no
 * multi-member group, or when either side fails to decode: a decode failure is
 * a different defect, reported by a different target.
 */
const oneofWinners = (
	path: string,
	type: UpstreamType,
	localBytes: Uint8Array,
	remoteBytes: Uint8Array
): { local: string; upstream: string } | undefined => {
	const groups = [...oneofGroups(path).entries()].filter(([, members]) => members.length > 1).map(([name]) => name)
	if (groups.length === 0) return undefined
	const prototype = (type as unknown as { prototype?: object }).prototype
	if (!prototype) return undefined
	const virtual = groups.filter(name => typeof Object.getOwnPropertyDescriptor(prototype, name)?.get === 'function')
	if (virtual.length === 0) return undefined

	const winners = (bytes: Uint8Array): Record<string, unknown> | undefined => {
		const decoded = attempt(() => type.decode(bytes))
		if (!decoded.ok) return undefined
		const out: Record<string, unknown> = {}
		for (const name of virtual) out[name] = (decoded.value as Record<string, unknown>)[name]
		return out
	}

	const mine = winners(localBytes)
	const theirs = winners(remoteBytes)
	if (mine === undefined || theirs === undefined) return undefined
	const left = JSON.stringify(mine)
	const right = JSON.stringify(theirs)
	return left === right ? undefined : { local: left, upstream: right }
}

const byteTarget = (
	path: string,
	message: unknown,
	local: Uint8Array,
	remote: Uint8Array,
	fallback: string,
	type?: UpstreamType
): string => {
	if (populatedTouchesUnknownType(path, message)) return 'proto:unknown-type-dropped'
	if (isWireSubset(local, remote, schemaAt(path))) return 'proto:field-omission'
	// Asked again with the documented renumbering taken out, when there is one.
	// A field the bridge writes at 115 and upstream at 114 is a field each side
	// has and the other does not, which breaks the subset test outright — so a
	// message carrying the renumbering *and* an omission matched neither entry
	// and landed on the generic target, which is the class it is least like.
	// Deleting the renumbered field and asking the same structural question is
	// the same answer the renumbering entry already relies on, so nothing weaker
	// is being accepted: the residue still has to be upstream's bytes minus whole
	// fields, and a changed value still fails.
	if (type !== undefined) {
		const pair = withoutRenumberedField(path, message, type)
		if (pair !== undefined && isWireSubset(pair.left, pair.right, schemaAt(path))) return 'proto:field-omission'
	}
	return fallback
}

describe('protobuf codec differential — Rust/WASM vs protobufjs', () => {
	it('resolves nested message types, not only top-level ones', () => {
		// A guard on the fuzzers themselves. Nested types are the majority of the
		// schema and all of the interesting traffic; if the lookup stops resolving
		// them, every target below keeps passing while testing half of what it says.
		//
		// The bar is *every* path, not most of them. A percentage floor cannot see a
		// small namespace drop out: stubbing `ContextInfo.*` to unresolvable still
		// leaves 299/309 nested paths resolving, which passed the old 90% floor while
		// ten types went unprobed. Every target below skips what it cannot resolve, so
		// a silent loss reads as coverage rather than as a gap. All 498 declared paths
		// resolve today, so there is nothing to carve out.
		const nested = PROTO_PATHS.filter(path => path.includes('.'))
		assert.ok(nested.length > 200, `expected the schema to be mostly nested types, found ${nested.length}`)
		const unresolved = PROTO_PATHS.filter(path => upstreamType(path) === undefined)
		assert.deepEqual(
			unresolved,
			[],
			`${unresolved.length}/${PROTO_PATHS.length} declared types do not resolve upstream — every target skips these`
		)
		assert.ok(upstreamType('Message.ExtendedTextMessage') !== undefined)
	})

	it('knows every message type upstream declares', async () => {
		await fuzz<string>({
			target: 'proto:type-coverage',
			runs: PROTO_PATHS.length,
			shrinkFailures: false,
			exhaustive: true,
			// Walk the type list rather than sampling it: coverage is a finite
			// question and there is no reason to answer it probabilistically.
			generate: (() => {
				let cursor = 0
				return () => PROTO_PATHS[cursor++ % PROTO_PATHS.length]!
			})(),
			check: path => {
				// An unresolved path is a finding, not a path to skip. Every other
				// target in this file walks past the paths `upstreamType` cannot
				// resolve, so if a namespace stopped resolving they would all keep
				// passing while probing less of the schema — and this sweep, the one
				// target whose whole job is coverage, would have been the loudest place
				// for that to go unnoticed.
				if (!upstreamType(path)) {
					return {
						target: 'proto:type-coverage',
						input: path,
						local: '<declared in PROTO_PATHS>',
						upstream: '<no encodable type at this path>',
						detail: 'a declared schema path does not resolve to an upstream type — every target skips it'
					}
				}
				// Both directions. "Known" used to mean only that `encodeProto`
				// accepted an empty message, so a type registered in the bridge's
				// encoder but missing from its decoder passed here — and nothing else
				// was guaranteed to catch it: the decode targets sample paths rather
				// than sweeping them, and a type with no non-map fields never reaches
				// the field-name sweep either. An empty message encodes to zero bytes,
				// so the decode probe is the exact inverse of the encode one.
				const encoded = attempt(() => encodeProto(path, {}))
				if (!encoded.ok) {
					return {
						target: 'proto:type-coverage',
						input: path,
						local: describeOutcome(encoded),
						upstream: '<encodes an empty message>',
						detail: 'the bridge codec cannot encode a message type upstream declares'
					}
				}
				const decoded = attempt(() => decodeProto(path, new Uint8Array(0)))
				if (decoded.ok) return []
				return {
					target: 'proto:type-coverage',
					input: path,
					local: describeOutcome(decoded),
					upstream: '<decodes an empty message>',
					detail: 'the bridge codec cannot decode a message type it can encode'
				}
			}
		})
	})

	it('names every decoded field the way upstream names it', async () => {
		// A sweep rather than a sample: this is a finite question over the schema,
		// and the answer for one field says nothing about the next.
		//
		// It matters more than it looks. The property name is the public API — a
		// caller writes `chatAssignment.deviceAgentID` because that is what the
		// upstream types declare. If the bridge calls it `deviceAgentId`, reads
		// return undefined and, worse, writes are dropped on the way out with no
		// error at all.
		// Repeated fields are wrapped in a one-element array and message-valued
		// fields carry `{}`; neither is excluded. A renamed repeated or message
		// field is exactly as breaking as a renamed scalar, and the nested type
		// having its own entry proves nothing about the *containing* field's name —
		// that was the gap. Only maps stay out: the compact schema carries no key
		// type, so a faithful map value cannot be built from it.
		const pairs: FieldCase[] = []
		for (const path of PROTO_PATHS) {
			if (!upstreamType(path)) continue
			for (const field of fieldsOfPath(path)) {
				if ((field[3] & PROTO_FIELD_FLAG.map) !== 0) continue
				pairs.push({ path, field: field[0], kind: field[1], repeated: (field[3] & PROTO_FIELD_FLAG.repeated) !== 0 })
			}
		}

		let cursor = 0
		await fuzz<FieldCase>({
			target: 'proto:field-names',
			runs: pairs.length,
			shrinkFailures: false,
			exhaustive: true,
			generate: () => pairs[cursor++ % pairs.length]!,
			check: ({ path, field, kind, repeated }) => {
				const type = upstreamType(path)
				if (!type) return []

				const one = kind === PROTO_FIELD_KIND.message ? {} : sampleFor(kind)
				const sample = repeated ? [one] : one
				const encoded = attempt(() => type.encode({ [field]: sample }).finish())
				if (!encoded.ok) return []

				const decoded = attempt(() => decodeProto(path, encoded.value as Uint8Array))
				// Upstream encoded a field its own schema declares and the bridge cannot
				// read the result. Skipping that let the sweep claim exhaustive coverage
				// of a field whose decode path it never checked.
				if (!decoded.ok) {
					return {
						target: encodeTarget(path, { [field]: sample }, 'proto:field-names'),
						input: `${path}.${field}`,
						local: describeOutcome(decoded),
						upstream: field,
						detail: 'the bridge cannot decode a field upstream encoded from its own schema'
					}
				}

				const keys = Object.keys(decoded.value as Record<string, unknown>)
				// No keys at all is the field vanishing on decode, not a rename — same
				// severity, and previously indistinguishable from a clean pass.
				if (keys.length === 0) {
					return {
						target: encodeTarget(path, { [field]: sample }, 'proto:field-names'),
						input: `${path}.${field}`,
						local: '<no keys decoded>',
						upstream: field,
						detail: 'the bridge decodes nothing at all from a field upstream encoded'
					}
				}
				// Exactly the requested field, not merely including it. These are
				// singletons — one declared field, one sample value — so a second key is
				// a field the decoder materialised from nothing. The encoder-side sweep
				// next door cannot see it (it compares bytes, not decoded objects) and
				// decode-parity samples paths rather than sweeping them, so this is the
				// only place guaranteed to visit every field's decode result.
				if (keys.length === 1 && keys[0] === field) return []
				if (keys.includes(field)) {
					return {
						target: encodeTarget(path, { [field]: sample }, 'proto:field-names'),
						input: `${path}.${field}`,
						local: keys.join(', '),
						upstream: field,
						detail: 'the bridge decodes the requested field plus keys upstream never encoded'
					}
				}

				// The bridge round-trips the field under another name. Confirm the
				// consequence rather than just the symptom: the upstream spelling is
				// dropped on encode.
				const upstreamSpelling = attempt(() => encodeProto(path, { [field]: sample }))
				const dropped = upstreamSpelling.ok && (upstreamSpelling.value as Uint8Array).length === 0

				return {
					target: 'proto:field-names',
					input: `${path}.${field}`,
					local: keys.join(', '),
					upstream: field,
					detail: dropped
						? 'the bridge renames the field, and silently drops the upstream spelling on encode'
						: 'the bridge decodes the field under a different name'
				}
			}
		})
	})

	it('writes every field at the number upstream writes it at', async () => {
		// The sibling of the field-name sweep, and a finite question for the same
		// reason. Field *numbers* are the entire contract between two protobuf
		// implementations: a field written at the wrong number is not a rename the
		// peer can recover from, it is a different field. Nothing in the shape-level
		// audits can see it, and byte comparison alone reports it mixed in with
		// ordering and packing noise.
		const pairs: FieldCase[] = []
		for (const path of PROTO_PATHS) {
			if (!upstreamType(path)) continue
			for (const field of fieldsOfPath(path)) {
				if ((field[3] & PROTO_FIELD_FLAG.map) !== 0) continue
				pairs.push({ path, field: field[0], kind: field[1], repeated: (field[3] & PROTO_FIELD_FLAG.repeated) !== 0 })
			}
		}

		let cursor = 0
		await fuzz<FieldCase>({
			target: 'proto:field-numbers',
			runs: pairs.length,
			shrinkFailures: false,
			exhaustive: true,
			generate: () => pairs[cursor++ % pairs.length]!,
			check: ({ path, field, kind, repeated }) => {
				const type = upstreamType(path)
				if (!type) return []

				const one = kind === PROTO_FIELD_KIND.message ? {} : sampleFor(kind)
				const sample = repeated ? [one] : one
				const local = attempt(() => encodeProto(path, { [field]: sample }))
				const remote = attempt(() => type.encode({ [field]: sample }).finish())
				// One side rejecting a field the schema declares is a finding of its
				// own, not a reason to drop the case.
				if (remote.ok !== local.ok) {
					return {
						target: encodeTarget(path, { [field]: sample }, 'proto:field-numbers'),
						input: `${path}.${field}`,
						local: describeOutcome(local),
						upstream: describeOutcome(remote),
						detail: 'one encoder accepted a schema-declared field and the other rejected it'
					}
				}
				if (!local.ok || !remote.ok) return []

				const localBytes = local.value as Uint8Array
				const remoteBytes = remote.value as Uint8Array

				// Upstream encoding a field its own schema declares while the bridge
				// rejects it or writes nothing is how a missing or unsupported field
				// shows up. Skipping it let this sweep report exhaustive coverage of a
				// field it never actually checked.
				if (remoteBytes.length > 0 && localBytes.length === 0) {
					return {
						target: encodeTarget(path, { [field]: sample }, 'proto:field-numbers'),
						input: `${path}.${field}`,
						local: '<nothing encoded>',
						upstream: `field ${firstFieldNumber(remoteBytes) ?? '?'}`,
						detail: 'upstream encodes this field and the bridge writes nothing for it'
					}
				}
				if (localBytes.length === 0 || remoteBytes.length === 0) return []

				const localNumber = firstFieldNumber(localBytes)
				const remoteNumber = firstFieldNumber(remoteBytes)
				// Nonempty bytes whose first tag will not parse — a malformed varint, or
				// an illegal field number like zero — are a broken encoder, not a case to
				// skip. Skipping it meant the only sweep guaranteed to visit every field
				// reported a pass for the one field it could not read, and the randomised
				// byte differential may never draw that field in a smoke run.
				if (localNumber === undefined || remoteNumber === undefined) {
					return {
						target: 'proto:field-numbers',
						input: `${path}.${field}`,
						local:
							localNumber === undefined
								? `<unreadable first tag: ${hex(localBytes).slice(0, 32)}>`
								: `field ${localNumber}`,
						upstream:
							remoteNumber === undefined
								? `<unreadable first tag: ${hex(remoteBytes).slice(0, 32)}>`
								: `field ${remoteNumber}`,
						detail: 'an encoder produced bytes whose first tag does not parse'
					}
				}
				if (localNumber !== remoteNumber) {
					return {
						target: 'proto:field-numbers',
						input: `${path}.${field}`,
						local: `field ${localNumber}`,
						upstream: `field ${remoteNumber}`,
						detail: 'the bridge writes this field at a different number than upstream'
					}
				}

				// The whole encoding, not just the first tag. These are singletons — one
				// declared field, one sample value — so anything beyond that field is
				// output nobody asked for: a duplicate, or a second field written
				// alongside. Matching first tags said nothing about it, and neither
				// sweep next door covers the gap: the field-*name* sweep passes as long
				// as the requested key is among the decoded ones, and the randomised
				// byte target may never draw this particular field in a smoke run.
				//
				// Field order and packed-vs-unpacked are legal protobuf and have their
				// own targets, so they are allowed here rather than re-reported.
				if (sameWireContent(localBytes, remoteBytes, schemaAt(path))) return []
				if (differsOnlyByPacking(localBytes, remoteBytes, schemaAt(path))) return []

				return {
					target: byteTarget(path, { [field]: sample }, localBytes, remoteBytes, 'proto:field-numbers'),
					input: `${path}.${field}`,
					local: canonicalWire(localBytes, schemaAt(path)) ?? hex(localBytes),
					upstream: canonicalWire(remoteBytes, schemaAt(path)) ?? hex(remoteBytes),
					detail: 'the bridge writes this field at the right number but the encodings differ'
				}
			}
		})
	})

	it('encodes to identical bytes', async () => {
		await fuzz<ProtoCase>({
			target: 'proto:encode-bytes',
			runs: 400,
			generate: random => generateProtoCase(random, { outOfRangeEnums: true }),
			check: value => {
				if (!isUsableCase(value)) return []
				const { path, message } = value
				const type = upstreamType(path)
				if (!type) return []

				const local = attempt(() => encodeProto(path, message))
				const remote = attempt(() => type.encode(message).finish())

				if (local.ok !== remote.ok) {
					return {
						target: encodeTarget(path, message, 'proto:encode-bytes'),
						input: { path, message },
						local: describeOutcome(local),
						upstream: describeOutcome(remote),
						detail: withTag(
							'one encoder accepted the message and the other rejected it',
							emptyStringCoercionTag(path, message)
						)
					}
				}
				if (!local.ok || !remote.ok) return []

				const localBytes = local.value as Uint8Array
				const remoteBytes = remote.value as Uint8Array
				if (hex(localBytes) === hex(remoteBytes)) return []

				// Same fields, different order: valid protobuf either way, so it is its
				// own target rather than a failure of this one.
				//
				// `sameWireOrdering`, not `sameWireContent`: the latter compares decoded
				// values, so an encoder that merely re-spelled a varint — field 1's value
				// 1 as `08 81 00` instead of `08 01` — reorders nothing yet canonicalises
				// the same, and this branch would hand it the ordering entry's
				// target-wide excuse. The stricter question is the one the class claims
				// to be asking anyway: are these the same field records, moved.
				if (sameWireOrdering(localBytes, remoteBytes, schemaAt(path))) {
					return {
						target: 'proto:field-order',
						input: { path, message },
						local: orderedWire(localBytes, schemaAt(path)) ?? hex(localBytes),
						upstream: orderedWire(remoteBytes, schemaAt(path)) ?? hex(remoteBytes),
						detail: 'same fields and values, emitted in a different order'
					}
				}

				// Packed vs unpacked repeated scalars: also legal either way, also its
				// own target, for the same reason.
				if (differsOnlyByPacking(localBytes, remoteBytes, schemaAt(path))) {
					return {
						target: 'proto:field-packing',
						input: { path, message },
						local: canonicalWire(localBytes, schemaAt(path)) ?? hex(localBytes),
						upstream: canonicalWire(remoteBytes, schemaAt(path)) ?? hex(remoteBytes),
						detail: 'repeated scalars encoded unpacked on one side and packed on the other'
					}
				}

				return {
					target: byteTarget(path, message, localBytes, remoteBytes, 'proto:encode-bytes', type),
					input: { path, message },
					local: canonicalWire(localBytes, schemaAt(path)) ?? hex(localBytes),
					upstream: canonicalWire(remoteBytes, schemaAt(path)) ?? hex(remoteBytes),
					detail: withTag(
						'encoders put different fields or values on the wire',
						combinedTag(path, message, type, { local: localBytes, remote: remoteBytes })
					)
				}
			}
		})
	})

	it('decodes the same bytes to the same object', async () => {
		await fuzz<ProtoCase>({
			target: 'proto:decode-parity',
			runs: 400,
			generate: random => generateProtoCase(random, { outOfRangeEnums: true }),
			check: value => {
				if (!isUsableCase(value)) return []
				const { path, message } = value
				const type = upstreamType(path)
				if (!type) return []

				// Both decoders are shown bytes produced by *each* encoder: a decoder
				// bug can hide behind its own encoder's output.
				const sources: [string, Outcome][] = [
					['rust-encoded', attempt(() => encodeProto(path, message))],
					['js-encoded', attempt(() => type.encode(message).finish())]
				]

				const findings: Divergence[] = []
				for (const [origin, source] of sources) {
					if (!source.ok) continue
					const bytes = source.value as Uint8Array
					const local = attempt(() => decodeProto(path, bytes))
					const remote = readBackUpstream(type, path, bytes)

					if (local.ok !== remote.ok) {
						findings.push({
							target: 'proto:decode-parity',
							input: { path, origin, bytes: hex(bytes) },
							local: describeOutcome(local),
							upstream: describeOutcome(remote),
							detail: withTag(
								'one decoder accepted the bytes and the other rejected them',
								emptyStringCoercionTag(path, message)
							)
						})
						continue
					}
					if (!local.ok || !remote.ok) continue
					// The schema, so the scalar coercion knows which decimal strings are
					// actually 64-bit integers. Without it `{ text: "0" }` and
					// `{ text: 0 }` compare equal, and a decoder that turned a
					// numeric-looking *string* field into a number is invisible here.
					//
					// The gate only. The reported values stay coerced the ordinary way,
					// because the allowlist reads them: the rename entry undoes
					// `deviceAgentId` to `deviceAgentID` and then demands equality, and
					// it can only do that if both sides were normalised alike.
					if (!equivalent(local.value, remote.value, { isTextField: textFieldPredicate(path) })) {
						findings.push({
							// Same classification as the encode side: a decoder that drops
							// a field and a decoder that reads a different value are two
							// different defects and must not share one allowlist entry.
							// The omission predicate runs on the renames-undone views,
							// exactly what the allowlist's rename entry decides on: a
							// renamed field still present under the bridge spelling is
							// not a dropped field, and without the undo a rename plus
							// a documented omission fell through to the generic
							// decode-parity target, which no entry may excuse.
							target: populatedTouchesUnknownType(path, message)
								? 'proto:unknown-type-dropped'
								: classifyDecodeParityDifference(local.value, remote.value, path, {
										isTextField: textFieldPredicate(path)
									}),
							input: { path, origin, message, bytes: hex(bytes) },
							local: normalise(local.value),
							upstream: normalise(remote.value),
							detail: 'decoders read the same bytes differently'
						})
					}
				}
				return findings
			}
		})
	})

	it('round-trips a message through the other implementation', async () => {
		await fuzz<ProtoCase>({
			target: 'proto:round-trip',
			runs: 400,
			generate: random => generateProtoCase(random, { outOfRangeEnums: true }),
			check: value => {
				if (!isUsableCase(value)) return []
				const { path, message } = value
				const type = upstreamType(path)
				if (!type) return []

				const findings: Divergence[] = []

				// Both directions compare the *foreign* decode against the
				// same-implementation decode of the identical bytes. Checking only that
				// the foreign decode does not throw would miss the failure this target
				// exists for: a field written at the wrong number, or with a wire type
				// the other side still parses, produces bytes that decode cleanly into a
				// different message.
				// The known renames are undone before the shape test. A message that
				// carries both a renamed field and a dropped one is not a subset either
				// way round while the rename is still in place, so it fell through to the
				// generic target and lost the more specific, more actionable answer:
				// something was omitted.
				const classify = (localView: unknown, upstreamView: unknown): string => {
					if (populatedTouchesUnknownType(path, message)) return 'proto:unknown-type-dropped'
					return classifyRoundTripDifference(localView, upstreamView, path, {
						isTextField: textFieldPredicate(path)
					})
				}

				// The same schema-aware comparison decode-parity uses. Without it, a
				// declared string field holding `'0'` and a decoder that returned the
				// number `0` both normalise to `0n` and the round trip reads as
				// agreement — the exact type regression this target should catch.
				// Measured on `Message.ExtendedTextMessage.text`: `'0'` vs `0` is
				// `equivalent` without the predicate and not equivalent with it.
				const compare = (left: unknown, right: unknown): boolean =>
					equivalent(left, right, { isTextField: textFieldPredicate(path) })

				// A decoder that throws is classified too. "The bridge cannot decode
				// this" reads as a round-trip failure, but when the throw is the
				// bridge's own "unknown proto type" on a type it is already known not to
				// implement, the cause is the missing type and the target that names it
				// is more useful than the symptom. Narrow on purpose: any other throw,
				// or that message on a type the bridge does implement, stays a
				// round-trip failure.
				const throwTarget = (outcome: Outcome): string =>
					!outcome.ok && /unknown proto type/iu.test(outcome.error) && populatedTouchesUnknownType(path, message)
						? 'proto:unknown-type-dropped'
						: 'proto:round-trip'

				// Rust encodes → protobufjs reads it back.
				const encodedLocally = attempt(() => encodeProto(path, message))
				if (encodedLocally.ok) {
					const bytes = encodedLocally.value as Uint8Array
					const readBack = readBackUpstream(type, path, bytes)
					if (readBack.ok) {
						const own = attempt(() => decodeProto(path, bytes))
						if (own.ok && !compare(own.value, readBack.value)) {
							findings.push({
								target: classify(own.value, readBack.value),
								input: { path, message, direction: 'rust-encode → js-decode' },
								local: normalise(own.value),
								upstream: normalise(readBack.value),
								detail: 'upstream read the bridge bytes as a different message'
							})
						} else if (!own.ok) {
							// The reference decode failing is not a reason to skip: upstream
							// just read these bytes, so the bridge cannot read back what it
							// itself wrote. Skipping it here would hide a self-consistency
							// defect that the mirrored branch reports when the roles swap.
							findings.push({
								target: 'proto:round-trip',
								input: { path, message, direction: 'rust-encode → rust-decode' },
								local: describeOutcome(own),
								upstream: normalise(readBack.value),
								detail: 'the bridge cannot decode its own bytes, which upstream reads fine'
							})
						}
					} else {
						findings.push({
							target: throwTarget(readBack),
							input: { path, message, direction: 'rust-encode → js-decode' },
							local: hex(bytes),
							upstream: describeOutcome(readBack),
							detail: 'upstream cannot decode what the bridge encoded'
						})
					}
				}

				// protobufjs encodes → Rust reads it back.
				const encodedUpstream = attempt(() => type.encode(message).finish())
				if (encodedUpstream.ok) {
					const bytes = encodedUpstream.value as Uint8Array
					const readBack = attempt(() => decodeProto(path, bytes))
					if (readBack.ok) {
						const own = readBackUpstream(type, path, bytes)
						if (own.ok && !compare(readBack.value, own.value)) {
							findings.push({
								target: classify(readBack.value, own.value),
								input: { path, message, direction: 'js-encode → rust-decode' },
								local: normalise(readBack.value),
								upstream: normalise(own.value),
								detail: 'the bridge read the upstream bytes as a different message'
							})
						} else if (!own.ok) {
							// Mirrors the branch above: upstream cannot read back its own
							// bytes, which the bridge just read.
							findings.push({
								target: 'proto:round-trip',
								input: { path, message, direction: 'js-encode → js-decode' },
								local: normalise(readBack.value),
								upstream: describeOutcome(own),
								detail: 'upstream cannot decode its own bytes, which the bridge reads fine'
							})
						}
					} else {
						findings.push({
							target: throwTarget(readBack),
							input: { path, message, direction: 'js-encode → rust-decode' },
							local: describeOutcome(readBack),
							upstream: hex(bytes),
							detail: 'the bridge cannot decode what upstream encoded'
						})
					}
				}

				// The two directions above cannot see an encoder that drops a field.
				// Each of them shows both decoders the *same* bytes, so when the bridge
				// encoder omits something, neither decoder sees it and the direction
				// agrees; the mirrored direction agrees too, because there the field is
				// present for both. The loss only becomes visible by comparing the two
				// encoders' output — through one decoder, so that a decoder difference
				// cannot be mistaken for an encoder one.
				if (encodedLocally.ok && encodedUpstream.ok) {
					const viaLocal = readBackUpstream(type, path, encodedLocally.value as Uint8Array)
					const viaUpstream = readBackUpstream(type, path, encodedUpstream.value as Uint8Array)
					if (viaLocal.ok && viaUpstream.ok && !compare(viaLocal.value, viaUpstream.value)) {
						findings.push({
							target: classify(viaLocal.value, viaUpstream.value),
							input: { path, message, direction: 'both encoders → js-decode' },
							local: normalise(viaLocal.value),
							upstream: normalise(viaUpstream.value),
							detail: 'the two encoders wrote different messages, read back by the same decoder'
						})
					}
				}

				return findings
			}
		})
	})

	it('agrees on explicit presence for proto3 optional fields', async () => {
		// The highest-value check in this file, and a finite one — so it sweeps every
		// explicit-presence scalar in the schema rather than sampling.
		//
		// A `proto3Optional` field set to its zero value must still reach the wire:
		// that is the entire meaning of explicit presence. An encoder that treats it
		// as unset drops it silently, and nothing in the declaration audits can see
		// that happen because the signature is identical either way.
		const pairs: { path: string; field: string; kind: number }[] = []
		for (const path of PROTO_PATHS) {
			if (!upstreamType(path)) continue
			for (const field of proto3OptionalFields(path)) {
				if (field[1] === PROTO_FIELD_KIND.message) continue // no zero value to speak of
				pairs.push({ path, field: field[0], kind: field[1] })
			}
		}

		let cursor = 0
		await fuzz<{ path: string; field: string; kind: number }>({
			target: 'proto:presence',
			runs: pairs.length,
			shrinkFailures: false,
			exhaustive: true,
			generate: () => pairs[cursor++ % pairs.length]!,
			check: ({ path, field, kind }) => {
				const type = upstreamType(path)
				if (!type) return []

				const zero = defaultFor(kind)
				const remote = attempt(() => type.encode({ [field]: zero }).finish())
				const local = attempt(() => encodeProto(path, { [field]: zero }))

				// One side rejecting is a finding, not an unusable sample. These inputs
				// come from the upstream schema itself — a field it declares, set to the
				// zero value the type defines — so a rejection here is an acceptance
				// asymmetry a caller would hit, and skipping it would let the sweep
				// report full coverage of a field it never actually checked.
				if (remote.ok !== local.ok) {
					return {
						target: encodeTarget(path, { [field]: zero }, 'proto:presence'),
						input: `${path}.${field} = ${JSON.stringify(zero instanceof Uint8Array ? '<empty bytes>' : zero)}`,
						local: describeOutcome(local),
						upstream: describeOutcome(remote),
						detail: withTag(
							'one encoder accepted an explicit-presence field at its zero value and the other rejected it',
							emptyStringCoercionTag(path, { [field]: zero })
						)
					}
				}
				if (!remote.ok || !local.ok) return []

				const localBytes = local.value as Uint8Array
				const remoteBytes = remote.value as Uint8Array
				if (sameWireContent(localBytes, remoteBytes, schemaAt(path))) return []

				return {
					// Not routed through byteTarget: this sweep already knows precisely
					// what it is testing, and "an explicit-presence field was dropped" is
					// a sharper diagnosis than the generic field-omission one it would
					// otherwise be folded into.
					target: encodeTarget(path, { [field]: zero }, 'proto:presence'),
					input: `${path}.${field} = ${JSON.stringify(zero instanceof Uint8Array ? '<empty bytes>' : zero)}`,
					local: hex(localBytes) || '<nothing encoded>',
					upstream: hex(remoteBytes) || '<nothing encoded>',
					detail:
						localBytes.length === 0
							? 'an explicit-presence field set to its zero value is dropped by the bridge encoder'
							: 'an explicit-presence field set to its zero value encodes differently'
				}
			}
		})
	})

	it('agrees on which member of a oneof wins', async () => {
		const paths = PROTO_PATHS.filter(path => {
			for (const members of oneofGroups(path).values()) if (members.length > 1) return true
			return false
		})

		await fuzz<ProtoCase>({
			target: 'proto:oneof',
			runs: 300,
			generate: (random: Random) => {
				const path = paths.length > 0 ? random.pick(paths) : pickProtoPath(random)
				// multiOneof puts several members of the same oneof on the object at
				// once. Which one survives is unspecified by protobuf itself, which is
				// exactly why the two implementations can disagree.
				return { path, message: generateProtoObject(random, path, 2, { multiOneof: true, fieldProbability: 0.8 }) }
			},
			check: value => {
				if (!isUsableCase(value)) return []
				const { path, message } = value
				const type = upstreamType(path)
				if (!type) return []

				const local = attempt(() => encodeProto(path, message))
				const remote = attempt(() => type.encode(message).finish())
				// One encoder accepting what the other rejects is the sharpest form of
				// oneof disagreement, so it is reported rather than skipped — the
				// integers target already treats the asymmetry this way.
				if (local.ok !== remote.ok) {
					return {
						target: encodeTarget(path, message, 'proto:oneof'),
						input: { path, message },
						local: describeOutcome(local),
						upstream: describeOutcome(remote),
						detail: withTag(
							'one encoder accepted a multi-member oneof the other rejected',
							emptyStringCoercionTag(path, message)
						)
					}
				}
				if (!local.ok || !remote.ok) return []

				// The winner, before anything that ignores field order.
				//
				// This target used to skip the ordering comparison, on the reasoning
				// that protobufjs declares no runtime oneof for any of these paths —
				// `type.oneofs` is indeed empty for all 14. That was the wrong place to
				// look: the generated static code puts a *virtual* discriminator on the
				// prototype as a getter, and all 14 have one. It resolves to the last
				// member on the wire, so byte order is semantic after all. Measured on
				// `Message.ButtonsMessage`, whose `header` group holds several members:
				// `0a 01 78 22 00` decodes to `header = videoMessage` and the same two
				// fields in the other order to `header = text`.
				//
				// So the winners are compared first. `sameWireContent` below ignores
				// field order by design — which is right for ordinary fields and wrong
				// for these — and would otherwise dismiss the difference as harmless.
				const winners = oneofWinners(path, type, local.value as Uint8Array, remote.value as Uint8Array)
				if (winners) {
					return {
						target: 'proto:oneof',
						input: { path, message },
						local: winners.local,
						upstream: winners.upstream,
						detail: 'the two encoders put a different oneof member last, so a consumer sees a different one'
					}
				}

				if (sameWireContent(local.value as Uint8Array, remote.value as Uint8Array, schemaAt(path))) return []
				if (differsOnlyByPacking(local.value as Uint8Array, remote.value as Uint8Array, schemaAt(path))) return []
				return {
					target: byteTarget(path, message, local.value as Uint8Array, remote.value as Uint8Array, 'proto:oneof', type),
					input: { path, message },
					local: canonicalWire(local.value as Uint8Array, schemaAt(path)) ?? hex(local.value),
					upstream: canonicalWire(remote.value as Uint8Array, schemaAt(path)) ?? hex(remote.value),
					detail: withTag(
						'a oneof with several members set resolves differently',
						emptyStringCoercionTag(path, message)
					)
				}
			}
		})
	})

	it('reads a full-range fixed64 without flipping its sign', () => {
		// The deep run on seed 35323852812 reported two `proto:round-trip` findings
		// that were both this: `SignedPreKeyRecordStructure.timestamp` is
		// `optional fixed64` — unsigned — holding `2^64 - 1`, which the bridge
		// decodes as `18446744073709551615` while protobufjs's `toObject`
		// converter renders `-1` (its fixed64 path always negates the high word).
		// The decoded Long itself carries the right `{ low, high, unsigned }`
		// triple, so the oracle now re-reads 64-bit fields from it; this pins the
		// case that motivated it, in both directions.
		const type = upstreamType('SignedPreKeyRecordStructure')
		assert.ok(type, 'expected the upstream SignedPreKeyRecordStructure type to resolve')
		const message = { timestamp: '18446744073709551615' }
		const fromBridge = encodeProto('SignedPreKeyRecordStructure', message)
		const readBridge = readBackUpstream(type, 'SignedPreKeyRecordStructure', fromBridge as Uint8Array)
		assert.equal(readBridge.ok, true)
		assert.deepEqual(readBridge.ok ? readBridge.value : undefined, { timestamp: '18446744073709551615' })
		const fromUpstream = type.encode(message).finish()
		assert.equal(hex(fromBridge), hex(fromUpstream))
		const readUpstream = readBackUpstream(type, 'SignedPreKeyRecordStructure', fromUpstream)
		assert.equal(readUpstream.ok, true)
		assert.deepEqual(readUpstream.ok ? readUpstream.value : undefined, { timestamp: '18446744073709551615' })
	})

	it('agrees on 64-bit integer boundaries', async () => {
		await fuzz<ProtoCase>({
			target: 'proto:integers',
			runs: 400,
			generate: random =>
				generateProtoCase(random, { extremeIntegers: true, fieldProbability: 0.7, defaultBias: 0.05, maxDepth: 2 }),
			check: value => {
				if (!isUsableCase(value)) return []
				const { path, message } = value
				const type = upstreamType(path)
				if (!type) return []

				const local = attempt(() => encodeProto(path, message))
				const remote = attempt(() => type.encode(message).finish())
				if (local.ok !== remote.ok) {
					return {
						target: encodeTarget(path, message, 'proto:integers'),
						input: { path, message },
						local: describeOutcome(local),
						upstream: describeOutcome(remote),
						detail: withTag('one encoder accepted an integer the other rejected', combinedTag(path, message, type))
					}
				}
				if (!local.ok || !remote.ok) return []
				if (sameWireContent(local.value as Uint8Array, remote.value as Uint8Array, schemaAt(path))) return []
				if (differsOnlyByPacking(local.value as Uint8Array, remote.value as Uint8Array, schemaAt(path))) return []
				return {
					target: byteTarget(
						path,
						message,
						local.value as Uint8Array,
						remote.value as Uint8Array,
						'proto:integers',
						type
					),
					input: { path, message },
					local: canonicalWire(local.value as Uint8Array, schemaAt(path)) ?? hex(local.value),
					upstream: canonicalWire(remote.value as Uint8Array, schemaAt(path)) ?? hex(remote.value),
					detail: withTag('integer fields encode differently', combinedTag(path, message, type))
				}
			}
		})
	})

	it('resolves and round-trips whatsapp-rust additions through the local WAProto facade', () => {
		const addedPaths = ALL_PROTO_PATHS.slice(UPSTREAM_PROTO_BOUNDS.messageCount)
		assert.ok(addedPaths.length > 0, 'expected whatsapp-rust-only proto types to be present')
		const sampleValue = (field: (typeof PROTO_FIELD_KIND)[keyof typeof PROTO_FIELD_KIND], ref: number): unknown => {
			switch (field) {
				case PROTO_FIELD_KIND.message:
					return {}
				case PROTO_FIELD_KIND.enum:
					return PROTO_ENUM_SCHEMAS[ref]?.[1][3] ?? PROTO_ENUM_SCHEMAS[ref]?.[1][1] ?? 0
				case PROTO_FIELD_KIND.string:
					return 'v'
				case PROTO_FIELD_KIND.bool:
					return true
				case PROTO_FIELD_KIND.bytes:
					return Uint8Array.of(1, 2)
				case PROTO_FIELD_KIND.float:
					return 1.5
				case PROTO_FIELD_KIND.signed32:
					return -7
				case PROTO_FIELD_KIND.unsigned32:
					return 7
				case PROTO_FIELD_KIND.signed64:
					return '-7'
				case PROTO_FIELD_KIND.unsigned64:
					return '7'
			}
		}
		for (const path of addedPaths) {
			let cursor: unknown = localProto
			for (const segment of path.split('.')) {
				cursor = (cursor as Record<string, unknown>)[segment]
			}
			const codec = cursor as {
				fromObject(m: unknown): unknown
				encode(m: unknown): { finish(): Uint8Array }
				decode(b: Uint8Array): unknown
				toObject(m: unknown, o?: Record<string, unknown>): Record<string, unknown>
			}
			assert.equal(typeof codec?.encode, 'function', `${path} missing localProto codec`)
			assert.equal(typeof codec?.decode, 'function', `${path} missing localProto decode`)

			const sample: Record<string, unknown> = {}
			const seenOneofs = new Set<string>()
			for (const [name, kind, ref, flags, oneof] of allFieldsOfPath(path)) {
				if (oneof) {
					if (seenOneofs.has(oneof)) continue
					seenOneofs.add(oneof)
				}
				const value = sampleValue(kind as (typeof PROTO_FIELD_KIND)[keyof typeof PROTO_FIELD_KIND], ref)
				sample[name] =
					flags & PROTO_FIELD_FLAG.map ? { '1': value } : flags & PROTO_FIELD_FLAG.repeated ? [value] : value
			}
			const bytes = codec.encode(codec.fromObject(sample)).finish()
			const roundTripped = codec.toObject(codec.decode(bytes), { longs: String, enums: Number, bytes: String })
			const expected = codec.toObject(codec.fromObject(sample), { longs: String, enums: Number, bytes: String })
			assert.deepEqual(roundTripped, expected, `${path} failed local facade round-trip`)
		}
	})
})

/**
 * The proto3 default for a field kind, used to force explicit-presence cases.
 *
 * Written against the schema enums rather than their current numeric values: if
 * the schema generator renumbers a kind, a literal here would silently plant a
 * sample of the wrong type, the encode would throw, and the sweep would pass
 * while checking nothing.
 */
function defaultFor(kind: number): unknown {
	switch (kind) {
		case PROTO_FIELD_KIND.string:
			return ''
		case PROTO_FIELD_KIND.bool:
			return false
		case PROTO_FIELD_KIND.bytes:
			return new Uint8Array(0)
		default:
			return 0
	}
}
