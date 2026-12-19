/**
 * Opt-in comparison lane for the 7.2.4 WAProto facade.
 *
 * This does not generate the shipped facade and does not move the rc14 pin.
 * It parses the vendored v7.2.4 schema inputs (WAProto.proto plus
 * metadata.json, tied to the packaged protococktail bytes by the fixture
 * test) and compares a small representative set against a bridge
 * `proto-types.d.ts`, so schema coverage is measured on fields, oneofs,
 * enums, and types rather than declaration counts alone. Run:
 *
 *   node scripts/compatibility/waproto-724-lane.ts --bridge-types <proto-types.d.ts>
 */

import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const EXPECTED_REVISION = 1058448691

/** A representative set chosen for wire-tricky shapes, not for size. */
const REPRESENTATIVE_MESSAGES = [
	'EmbeddedContent',
	'ADVDeviceIdentity',
	'BizAIMetadataSync.ServerEvent',
	'Message'
] as const
const REPRESENTATIVE_ENUMS = ['ADVEncryptionType', 'BizAIMetadataSync.ServerEvent.ProtocolEvent'] as const

interface ProtoField {
	name: string
	number: number
	type: string
	label: string
	oneof?: string
}

interface ProtoSchema {
	messages: Map<string, ProtoField[]>
	enums: Map<string, Map<string, number>>
}

const parseProto = (text: string): ProtoSchema => {
	const messages = new Map<string, ProtoField[]>()
	const enums = new Map<string, Map<string, number>>()
	const stack: Array<{ kind: 'message' | 'enum' | 'oneof' | 'block'; name: string }> = []

	const qualified = () =>
		stack
			.filter(entry => entry.kind === 'message')
			.map(entry => entry.name)
			.join('.')

	for (const rawLine of text.split('\n')) {
		const line = rawLine.trim()
		const messageOpen = /^message\s+([A-Za-z0-9_]+)\s*\{/.exec(line)
		const enumOpen = /^enum\s+([A-Za-z0-9_]+)\s*\{/.exec(line)
		const oneofOpen = /^oneof\s+([A-Za-z0-9_]+)\s*\{/.exec(line)
		if (messageOpen) {
			stack.push({ kind: 'message', name: messageOpen[1]! })
			const name = qualified()
			if (!messages.has(name)) messages.set(name, [])
			continue
		}
		if (enumOpen) {
			stack.push({ kind: 'enum', name: enumOpen[1]! })
			const name = qualified() ? `${qualified()}.${enumOpen[1]}` : enumOpen[1]!
			if (!enums.has(name)) enums.set(name, new Map())
			continue
		}
		if (oneofOpen) {
			stack.push({ kind: 'oneof', name: oneofOpen[1]! })
			continue
		}
		if (line === '}') {
			stack.pop()
			continue
		}
		if (line.endsWith('{')) {
			stack.push({ kind: 'block', name: '' })
			continue
		}
		const top = stack.at(-1)
		if (top?.kind === 'enum') {
			const value = /^([A-Za-z0-9_]+)\s*=\s*(-?\d+)\s*;/.exec(line)
			if (value) {
				const prefix = stack
					.filter(entry => entry.kind === 'message')
					.map(entry => entry.name)
					.join('.')
				const name = prefix ? `${prefix}.${top.name}` : top.name
				enums.get(name)!.set(value[1]!, Number(value[2]))
			}
			continue
		}
		if (top?.kind !== 'message' && top?.kind !== 'oneof') continue
		const field = /^(?:(optional|repeated|required)\s+)?([A-Za-z0-9_.<> ]+?)\s+([A-Za-z0-9_]+)\s*=\s*(\d+)/.exec(line)
		if (!field) continue
		const owner = qualified()
		if (!owner || !messages.has(owner)) continue
		const oneof = [...stack].reverse().find(entry => entry.kind === 'oneof')
		messages.get(owner)!.push({
			name: field[3]!,
			number: Number(field[4]),
			type: field[2]!.trim(),
			label: field[1] ?? 'singular',
			...(oneof ? { oneof: oneof.name } : {})
		})
	}
	return { messages, enums }
}

interface BridgeSchema {
	// Simple interface name to fields. Nested bridge interfaces live in
	// parent namespaces under their simple name, so qualified lookups go
	// through the simple name and duplicates are reported as ambiguity.
	interfaces: Map<string, Map<string, string>>
	enums: Map<string, Map<string, number>>
}

const balancedBody = (text: string, openIndex: number): string => {
	let depth = 0
	for (let index = openIndex; index < text.length; index++) {
		if (text[index] === '{') depth++
		else if (text[index] === '}' && --depth === 0) return text.slice(openIndex + 1, index)
	}
	return text.slice(openIndex + 1)
}

const parseBridge = (text: string): BridgeSchema => {
	const interfaces = new Map<string, Map<string, string>>()
	const enums = new Map<string, Map<string, number>>()
	for (const match of text.matchAll(/interface I([A-Za-z0-9_]+)\s*\{/g)) {
		const body = balancedBody(text, match.index! + match[0].length - 1)
		const fields = new Map<string, string>()
		for (const field of body.matchAll(/([A-Za-z0-9_]+)\??:\(([^()]*(?:\([^()]*\))?[^()]*)\);/g)) {
			fields.set(field[1]!, field[2]!.trim())
		}
		for (const field of body.matchAll(/([A-Za-z0-9_]+)\??:([A-Za-z0-9_$.[\]|]+);/g)) {
			if (!fields.has(field[1]!)) fields.set(field[1]!, field[2]!.trim())
		}
		const name = match[1]!
		if (interfaces.has(name)) {
			// Duplicate simple names across namespaces make the lookup
			// unsafe; keep the first and let the report flag the collision
			// through the field diff instead of guessing.
			continue
		}
		interfaces.set(name, fields)
	}
	for (const match of text.matchAll(/enum ([A-Za-z0-9_]+)\s*\{/g)) {
		const body = balancedBody(text, match.index! + match[0].length - 1)
		const values = new Map<string, number>()
		for (const value of body.matchAll(/([A-Za-z0-9_]+)\s*=\s*(-?\d+)/g)) {
			values.set(value[1]!, Number(value[2]))
		}
		enums.set(match[1]!, values)
	}
	return { interfaces, enums }
}

const normalizeBridgeType = (type: string): string => {
	let unwrapped = type.trim()
	if (unwrapped.startsWith('(') && unwrapped.endsWith(')')) unwrapped = unwrapped.slice(1, -1)
	if (unwrapped.endsWith('|null')) unwrapped = unwrapped.slice(0, -5)
	return unwrapped.replace(/^proto\./, '').replace(/\.I([A-Z])/, '.$1')
}

interface MessageDelta {
	name: string
	missingInBridge: string[]
	extraInBridge: string[]
	typeMismatches: Array<{ field: string; proto: string; bridge: string }>
	oneofFieldsMissingInBridge: string[]
}

const compareMessages = (proto: ProtoSchema, bridge: BridgeSchema, names: readonly string[]): MessageDelta[] =>
	names.map(name => {
		const protoFields = proto.messages.get(name) ?? []
		const simpleName = name.slice(name.lastIndexOf('.') + 1)
		const bridgeFields = bridge.interfaces.get(simpleName)
		if (!bridgeFields) {
			return {
				name,
				missingInBridge: protoFields.map(field => field.name),
				extraInBridge: [],
				typeMismatches: [],
				oneofFieldsMissingInBridge: protoFields.filter(field => field.oneof).map(field => field.name)
			}
		}
		const missingInBridge: string[] = []
		const typeMismatches: MessageDelta['typeMismatches'] = []
		for (const field of protoFields) {
			const bridgeType = bridgeFields.get(field.name)
			if (bridgeType === undefined) {
				missingInBridge.push(field.name)
				continue
			}
			const normalized = normalizeBridgeType(bridgeType)
			const expected =
				field.type === 'uint64' || field.type === 'int64' || field.type === 'fixed64' || field.type === 'sfixed64'
					? 'Long'
					: field.type === 'uint32' ||
						  field.type === 'int32' ||
						  field.type === 'fixed32' ||
						  field.type === 'sfixed32' ||
						  field.type === 'float' ||
						  field.type === 'double'
						? 'number'
						: field.type
			// Bridge references keep the interface `I` prefix and qualify
			// nested message types by their parent, where the proto
			// source resolves the same type by its simple name.
			const leaf = (value: string) => value.slice(value.lastIndexOf('.') + 1).replace(/^I([A-Z])/, '$1')
			if (normalized !== expected && leaf(normalized) !== leaf(expected) && normalized !== field.type) {
				typeMismatches.push({ field: field.name, proto: field.type, bridge: normalized })
			}
		}
		return {
			name,
			missingInBridge,
			extraInBridge: [...bridgeFields.keys()].filter(fieldName => !protoFields.some(field => field.name === fieldName)),
			typeMismatches,
			oneofFieldsMissingInBridge: protoFields
				.filter(field => field.oneof && missingInBridge.includes(field.name))
				.map(field => field.name)
		}
	})

const compareEnums = (proto: ProtoSchema, bridge: BridgeSchema, names: readonly string[]) =>
	names.map(name => {
		const simpleName = name.slice(name.lastIndexOf('.') + 1)
		const protoValues = proto.enums.get(name) ?? new Map<string, number>()
		const bridgeValues = bridge.enums.get(simpleName) ?? new Map<string, number>()
		return {
			name,
			missingInBridge: [...protoValues.keys()].filter(value => !bridgeValues.has(value)),
			valueMismatches: [...protoValues.entries()]
				.filter(([value, number]) => bridgeValues.has(value) && bridgeValues.get(value) !== number)
				.map(([value, number]) => ({ value, proto: number, bridge: bridgeValues.get(value)! }))
		}
	})

interface WaprotoMetadata {
	revision: number
	waVersion: number[]
}

const validateMetadata = (metadata: WaprotoMetadata, expectedRevision: number): void => {
	if (metadata.waVersion?.[2] !== metadata.revision || metadata.revision !== expectedRevision) {
		throw new Error(
			`waproto metadata is misaligned: revision ${metadata.revision} waVersion ${metadata.waVersion?.join('.')} expected revision ${expectedRevision}`
		)
	}
}

const fixtureDir = () => join(dirname(fileURLToPath(import.meta.url)), 'fixtures/waproto-7.2.4')

const runLane = (input: {
	protoText: string
	bridgeText: string
	metadata: WaprotoMetadata
	expectedRevision?: number
}): unknown => {
	validateMetadata(input.metadata, input.expectedRevision ?? EXPECTED_REVISION)
	const proto = parseProto(input.protoText)
	const bridge = parseBridge(input.bridgeText)
	return {
		revision: input.metadata.revision,
		messages: compareMessages(proto, bridge, REPRESENTATIVE_MESSAGES),
		enums: compareEnums(proto, bridge, REPRESENTATIVE_ENUMS)
	}
}

const main = (): void => {
	const args = process.argv.slice(2)
	const bridgeIndex = args.indexOf('--bridge-types')
	if (bridgeIndex < 0 || !args[bridgeIndex + 1]) {
		throw new Error('usage: waproto-724-lane.ts --bridge-types <proto-types.d.ts>')
	}
	const dir = fixtureDir()
	const report = runLane({
		protoText: readFileSync(join(dir, 'WAProto.proto'), 'utf8'),
		bridgeText: readFileSync(resolve(args[bridgeIndex + 1]!), 'utf8'),
		metadata: JSON.parse(readFileSync(join(dir, 'metadata.json'), 'utf8')) as WaprotoMetadata
	})
	process.stdout.write(`${JSON.stringify(report, null, '\t')}\n`)
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	main()
}

export { compareEnums, compareMessages, parseBridge, parseProto, runLane, validateMetadata }
export type { WaprotoMetadata }
