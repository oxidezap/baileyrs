#!/usr/bin/env node

import { isDeepStrictEqual } from 'node:util'
import { proto as upstreamProto } from 'baileys'
import {
	PROTO_ENUM_SCHEMAS,
	PROTO_FIELD_FLAG,
	PROTO_FIELD_KIND,
	PROTO_MESSAGE_SCHEMAS,
	PROTO_SCHEMA_SOURCE,
	type ProtoFieldSchema
} from '../../src/WAProto/compatibility-schema.ts'
import { UPSTREAM_PROTO_BOUNDS } from '../../src/__fuzz__/schema-wire-metadata.ts'
import { proto as localProto, unsupportedProtoCodecs } from '../../src/WAProto/runtime.ts'

interface RuntimeMessageType {
	name: string
	create(properties?: Record<string, unknown>): Record<string, unknown>
	decode(input: unknown): Record<string, unknown>
	encode(message: unknown): { finish(): Uint8Array }
	fromObject(message: unknown): Record<string, unknown>
	getTypeUrl(prefix?: string): string
	toObject(message: unknown, options?: Record<string, unknown>): Record<string, unknown>
}

interface Coverage {
	coverage: number
	matched: number
	total: number
}

export interface ProtoRuntimeCompatibilityReport {
	schemaSource: string
	objectContracts: Coverage & { gaps: string[] }
	enums: Coverage & { gaps: string[] }
	codecTypes: Coverage & { unsupported: readonly string[] }
	wireFields: Coverage & {
		gaps: string[]
		unexpectedGaps: string[]
		resolvedKnownGaps: string[]
	}
	bridgeAdditions: Coverage & { gaps: string[] }
}

const KNOWN_UNSUPPORTED_CODECS = ['BotAvatarMetadata'] as const

/**
 * The gaps this layer cannot close, and the reason they are not ours.
 *
 * Each one is a field the WhatsApp Web schema no longer declares while the pinned
 * baileys still does. Checked against the client rather than only against
 * baileys: whatspec's extraction of WhatsApp Web 2.3000.1047483476
 * (`generated/proto/WAProto.proto`) and the bridge's schema manifest agree —
 * `mediaKeyDomain` exists only on `MediaDomainInfo`, `SyncActionValue` numbers run
 * 60–64 then 66 with the `BusinessBroadcastAssociationAction` message left
 * declared and unreferenced, and no bot-avatar type is declared anywhere.
 *
 * So nothing in whatspec, `whatsapp-rust` or the bridge can add them back, and a
 * companion that put them on the wire would send a field the client does not read.
 * They close when upstream regenerates its proto.
 */
const KNOWN_WIRE_GAPS = [
	'BotAvatarMetadata.action',
	'BotAvatarMetadata.behaviorGraph',
	'BotAvatarMetadata.intensity',
	'BotAvatarMetadata.sentiment',
	'BotAvatarMetadata.wordCount',
	'BotMetadata.avatarMetadata',
	'Message.AudioMessage.mediaKeyDomain',
	'Message.DocumentMessage.mediaKeyDomain',
	'Message.ImageMessage.mediaKeyDomain',
	'Message.MMSThumbnailMetadata.mediaKeyDomain',
	'Message.StickerMessage.mediaKeyDomain',
	'Message.VideoMessage.mediaKeyDomain',
	// Renumbered, not absent: the bridge writes field 115 and the pinned baileys
	// declares 114. WhatsApp Web assigns 115 and leaves 114 unassigned, so the
	// bridge is the conforming side and the gap closes when upstream regenerates
	// its proto. `proto-field-number-mismatch` in src/__fuzz__/harness/divergence.ts
	// carries the client citation and a minimal reproducer.
	'Message.pollResultSnapshotMessageV3',
	'SyncActionValue.businessBroadcastAssociationAction'
	// Two entries left this list when the facade learned the bridge's renamed spellings
	// (faviconMMSMetadata, oldestMessageTimestamp). The raw bridge still renames them;
	// RENAMED_PROTO_FIELDS in divergence.ts records that for the neutral codec.
] as const

const objectOptions = [
	{},
	{ defaults: true },
	{ arrays: true, objects: true },
	{ longs: String, enums: String, bytes: String, defaults: true, oneofs: true }
]
const wireOptions = { longs: String, enums: Number, bytes: String }

const percent = (matched: number, total: number): number =>
	total === 0 ? 100 : Number(((matched / total) * 100).toFixed(2))

const lookup = (root: unknown, path: string): unknown => {
	let value = root
	for (const segment of path.split('.')) value = (value as Record<string, unknown>)[segment]
	return value
}

const messageType = (root: unknown, path: string): RuntimeMessageType => lookup(root, path) as RuntimeMessageType

const fieldValue = (field: ProtoFieldSchema): unknown => {
	switch (field[1]) {
		case PROTO_FIELD_KIND.message:
			return {}
		case PROTO_FIELD_KIND.enum:
			return PROTO_ENUM_SCHEMAS[field[2]]?.[1][3] ?? PROTO_ENUM_SCHEMAS[field[2]]?.[1][1] ?? 0
		case PROTO_FIELD_KIND.string:
			return 'value'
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
		default:
			throw new Error(`unknown generated field kind: ${field[1]}`)
	}
}

const fixtureForField = (field: ProtoFieldSchema): Record<string, unknown> => {
	const value = fieldValue(field)
	if (field[3] & PROTO_FIELD_FLAG.map) return { [field[0]]: { '1': value } }
	return { [field[0]]: field[3] & PROTO_FIELD_FLAG.repeated ? [value] : value }
}

const coverage = (matched: number, total: number): Coverage => ({ matched, total, coverage: percent(matched, total) })

export const runProtoRuntimeCompatibilityAudit = (): ProtoRuntimeCompatibilityReport => {
	const objectGaps: string[] = []
	for (let msgIndex = 0; msgIndex < UPSTREAM_PROTO_BOUNDS.messageCount; msgIndex++) {
		const [path] = PROTO_MESSAGE_SCHEMAS[msgIndex]!
		try {
			const upstream = messageType(upstreamProto, path)
			const local = messageType(localProto, path)
			if (local.name !== upstream.name || local.getTypeUrl() !== upstream.getTypeUrl()) throw new Error('constructor')
			for (const make of [
				(type: RuntimeMessageType) => type.create(),
				(type: RuntimeMessageType) => type.fromObject({})
			]) {
				const expected = make(upstream)
				const actual = make(local)
				if (!isDeepStrictEqual(Object.keys(actual), Object.keys(expected))) throw new Error('object keys')
				for (const options of objectOptions) {
					if (!isDeepStrictEqual(local.toObject(actual, options), upstream.toObject(expected, options))) {
						throw new Error('conversion')
					}
				}
			}
		} catch {
			objectGaps.push(path)
		}
	}

	const enumGaps: string[] = []
	for (let enumIndex = 0; enumIndex < UPSTREAM_PROTO_BOUNDS.enumCount; enumIndex++) {
		const [path, entries] = PROTO_ENUM_SCHEMAS[enumIndex]!
		const upstreamMemberCount = UPSTREAM_PROTO_BOUNDS.enumMemberCounts[enumIndex] ?? entries.length / 2
		const upstreamObj = lookup(upstreamProto, path) as Record<string, unknown> | undefined
		const localObj = lookup(localProto, path) as Record<string, unknown> | undefined
		if (!upstreamObj || !localObj) {
			enumGaps.push(path)
			continue
		}
		let mismatch = false
		for (let i = 0; i < upstreamMemberCount * 2; i += 2) {
			const name = entries[i] as string
			const value = entries[i + 1] as number
			if (localObj[name] !== value || upstreamObj[name] !== value) {
				mismatch = true
				break
			}
		}
		if (mismatch) enumGaps.push(path)
	}

	const wireGaps: string[] = []
	let fieldCount = 0
	for (let msgIndex = 0; msgIndex < UPSTREAM_PROTO_BOUNDS.messageCount; msgIndex++) {
		const [path, fields] = PROTO_MESSAGE_SCHEMAS[msgIndex]!
		const upstreamFieldCount = UPSTREAM_PROTO_BOUNDS.messageFieldCounts[msgIndex] ?? fields.length
		const upstream = messageType(upstreamProto, path)
		const local = messageType(localProto, path)
		for (let fieldIndex = 0; fieldIndex < upstreamFieldCount; fieldIndex++) {
			const field = fields[fieldIndex]!
			fieldCount++
			const fixture = fixtureForField(field)
			try {
				const upstreamBytes = upstream.encode(upstream.fromObject(fixture)).finish()
				const localBytes = local.encode(local.fromObject(fixture)).finish()
				const expected = upstream.toObject(upstream.decode(upstreamBytes), wireOptions)
				const decodedLocalWire = upstream.toObject(upstream.decode(localBytes), wireOptions)
				const decodedUpstreamWire = local.toObject(local.decode(upstreamBytes), wireOptions)
				if (!isDeepStrictEqual(decodedLocalWire, expected) || !isDeepStrictEqual(decodedUpstreamWire, expected)) {
					wireGaps.push(`${path}.${field[0]}`)
				}
			} catch {
				wireGaps.push(`${path}.${field[0]}`)
			}
		}
	}

	// Verify all whatsapp-rust additions (bridge-only messages and added fields) round-trip through localProto.
	const bridgeAdditionGaps: string[] = []
	let bridgeAdditionCount = 0
	for (let msgIndex = 0; msgIndex < PROTO_MESSAGE_SCHEMAS.length; msgIndex++) {
		const [path, fields] = PROTO_MESSAGE_SCHEMAS[msgIndex]!
		const startField =
			msgIndex < UPSTREAM_PROTO_BOUNDS.messageCount
				? (UPSTREAM_PROTO_BOUNDS.messageFieldCounts[msgIndex] ?? fields.length)
				: 0
		if (startField >= fields.length) continue
		const local = messageType(localProto, path)
		for (let fieldIndex = startField; fieldIndex < fields.length; fieldIndex++) {
			const field = fields[fieldIndex]!
			bridgeAdditionCount++
			const fixture = fixtureForField(field)
			try {
				const encoded = local.encode(local.fromObject(fixture)).finish()
				const decoded = local.toObject(local.decode(encoded), wireOptions)
				const expected = local.toObject(local.fromObject(fixture), wireOptions)
				if (!isDeepStrictEqual(decoded, expected)) {
					bridgeAdditionGaps.push(`${path}.${field[0]}`)
				}
			} catch {
				bridgeAdditionGaps.push(`${path}.${field[0]}`)
			}
		}
	}

	const upstreamPaths = new Set(PROTO_MESSAGE_SCHEMAS.slice(0, UPSTREAM_PROTO_BOUNDS.messageCount).map(([p]) => p))
	const upstreamUnsupportedCodecs = unsupportedProtoCodecs.filter(path => upstreamPaths.has(path))
	const bridgeUnsupportedCodecs = unsupportedProtoCodecs.filter(path => !upstreamPaths.has(path))
	for (const path of bridgeUnsupportedCodecs) bridgeAdditionGaps.push(`${path}.<codec>`)

	const knownWireGaps = new Set(KNOWN_WIRE_GAPS)
	const actualWireGaps = new Set(wireGaps)
	return {
		schemaSource: PROTO_SCHEMA_SOURCE,
		objectContracts: {
			...coverage(UPSTREAM_PROTO_BOUNDS.messageCount - objectGaps.length, UPSTREAM_PROTO_BOUNDS.messageCount),
			gaps: objectGaps
		},
		enums: {
			...coverage(UPSTREAM_PROTO_BOUNDS.enumCount - enumGaps.length, UPSTREAM_PROTO_BOUNDS.enumCount),
			gaps: enumGaps
		},
		codecTypes: {
			...coverage(
				UPSTREAM_PROTO_BOUNDS.messageCount - upstreamUnsupportedCodecs.length,
				UPSTREAM_PROTO_BOUNDS.messageCount
			),
			unsupported: upstreamUnsupportedCodecs
		},
		wireFields: {
			...coverage(fieldCount - wireGaps.length, fieldCount),
			gaps: wireGaps,
			unexpectedGaps: wireGaps.filter(path => !knownWireGaps.has(path as (typeof KNOWN_WIRE_GAPS)[number])),
			resolvedKnownGaps: KNOWN_WIRE_GAPS.filter(path => !actualWireGaps.has(path))
		},
		bridgeAdditions: {
			...coverage(bridgeAdditionCount - bridgeAdditionGaps.length, bridgeAdditionCount),
			gaps: bridgeAdditionGaps
		}
	}
}

const reportIsStable = (report: ProtoRuntimeCompatibilityReport): boolean =>
	report.objectContracts.gaps.length === 0 &&
	report.enums.gaps.length === 0 &&
	isDeepStrictEqual([...report.codecTypes.unsupported].toSorted(), KNOWN_UNSUPPORTED_CODECS.toSorted()) &&
	report.wireFields.unexpectedGaps.length === 0 &&
	report.wireFields.resolvedKnownGaps.length === 0 &&
	report.bridgeAdditions.gaps.length === 0

const render = (report: ProtoRuntimeCompatibilityReport, details: boolean, onlyMissing: boolean): string => {
	const lines = [
		'WAProto runtime compatibility',
		`schema: ${report.schemaSource}`,
		`object contracts: ${report.objectContracts.matched}/${report.objectContracts.total} (${report.objectContracts.coverage.toFixed(2)}%)`,
		`enum values: ${report.enums.matched}/${report.enums.total} (${report.enums.coverage.toFixed(2)}%)`,
		`codec types: ${report.codecTypes.matched}/${report.codecTypes.total} (${report.codecTypes.coverage.toFixed(2)}%)`,
		`wire fields: ${report.wireFields.matched}/${report.wireFields.total} (${report.wireFields.coverage.toFixed(2)}%)`,
		`bridge additions: ${report.bridgeAdditions.matched}/${report.bridgeAdditions.total} (${report.bridgeAdditions.coverage.toFixed(2)}%)`
	]
	if (details || onlyMissing) {
		if (report.codecTypes.unsupported.length)
			lines.push(`unsupported codecs: ${report.codecTypes.unsupported.join(', ')}`)
		if (report.objectContracts.gaps.length) lines.push(`object gaps: ${report.objectContracts.gaps.join(', ')}`)
		if (report.enums.gaps.length) lines.push(`enum gaps: ${report.enums.gaps.join(', ')}`)
		if (report.wireFields.gaps.length) lines.push(`wire gaps:\n  ${report.wireFields.gaps.join('\n  ')}`)
		if (report.wireFields.unexpectedGaps.length) {
			lines.push(`unexpected wire gaps: ${report.wireFields.unexpectedGaps.join(', ')}`)
		}
		if (report.wireFields.resolvedKnownGaps.length) {
			lines.push(`resolved baseline gaps: ${report.wireFields.resolvedKnownGaps.join(', ')}`)
		}
		if (report.bridgeAdditions.gaps.length) {
			lines.push(`bridge addition gaps:\n  ${report.bridgeAdditions.gaps.join('\n  ')}`)
		}
	}
	return `${lines.join('\n')}\n`
}

if (process.argv[1]?.endsWith('proto-runtime-audit.ts')) {
	const arguments_ = new Set(process.argv.slice(2))
	const report = runProtoRuntimeCompatibilityAudit()
	process.stdout.write(
		arguments_.has('--format=json')
			? `${JSON.stringify(report, null, 2)}\n`
			: render(report, arguments_.has('--details'), arguments_.has('--only-missing'))
	)
	if (arguments_.has('--strict') && !reportIsStable(report)) process.exitCode = 1
}
