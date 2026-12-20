/**
 * Opt-in comparison lane for the 7.2.4 WAProto facade.
 *
 * This does not generate the shipped facade and does not move the rc14 pin.
 * It parses the vendored v7.2.4 schema inputs (WAProto.proto plus
 * metadata.json, tied to the packaged protococktail bytes by the fixture
 * test) and compares a small representative set against a bridge
 * `proto-types.d.ts` on field presence, qualified declaration identity,
 * normalized types, oneof membership, and enum values. Organization
 * differences between the proto source and the bridge schema are reported,
 * never silently accepted through short-name matching. The bridge file
 * is the installed `@oxidezap/whatsapp-rust-bridge` dist types, at the
 * lockfile version in CI, never an arbitrary checkout copy. Run:
 *
 *   node scripts/compatibility/waproto-724-lane.ts --bridge-types <proto-types.d.ts>
 */

import { createHash } from 'node:crypto'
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
		const oneof = stack.toReversed().find(entry => entry.kind === 'oneof')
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
	// Qualified declaration path (root `proto` namespace stripped) to
	// fields. A declaration under the wrong parent is a different key,
	// so short-name collisions across namespaces cannot pass silently.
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
	const stack: string[] = []
	const qualified = (simple: string) =>
		[...stack.filter(name => name !== '' && name !== 'proto' && name !== '$protobuf'), simple].join('.')
	// Every brace counts: anonymous blocks (type literals, class bodies)
	// push a placeholder so their closing brace cannot pop a namespace.
	const token = /(?:(namespace|interface|enum|class)\s+([A-Za-z0-9_]+)\s*(?:(?:extends|implements)[^{]*)?\{)|(\{)|(\})/g
	let match: RegExpExecArray | null
	while ((match = token.exec(text)) !== null) {
		if (match[3] === '{') {
			stack.push('')
			continue
		}
		if (match[4] === '}') {
			stack.pop()
			continue
		}
		const kind = match[1]!
		if (kind === 'interface' && !/^I[A-Z]/.test(match[2]!)) {
			stack.push('')
			continue
		}
		const name = kind === 'interface' ? match[2]!.slice(1) : match[2]!
		const openIndex = match.index + match[0].length - 1
		if (kind === 'interface') {
			const body = balancedBody(text, openIndex)
			const fields = new Map<string, string>()
			for (const field of body.matchAll(/([A-Za-z0-9_]+)\??:\(([^()]*(?:\([^()]*\))?[^()]*)\)(\[\])?;/g)) {
				fields.set(field[1]!, `${field[2]!.trim()}${field[3] ?? ''}`)
			}
			for (const field of body.matchAll(/([A-Za-z0-9_]+)\??:([A-Za-z0-9_$.[\]|]+);/g)) {
				if (!fields.has(field[1]!)) fields.set(field[1]!, field[2]!.trim())
			}
			const key = qualified(name)
			if (!interfaces.has(key)) interfaces.set(key, fields)
		} else if (kind === 'enum') {
			const body = balancedBody(text, openIndex)
			const values = new Map<string, number>()
			for (const value of body.matchAll(/([A-Za-z0-9_]+)\s*=\s*(-?\d+)/g)) {
				values.set(value[1]!, Number(value[2]))
			}
			const key = qualified(name)
			if (!enums.has(key)) enums.set(key, values)
		}
		stack.push(kind === 'namespace' ? name : '')
	}
	return { interfaces, enums }
}

const stripInterfacePrefix = (path: string): string =>
	path
		.split('.')
		.map((segment, index, parts) =>
			index === parts.length - 1 && /^I[A-Z]/.test(segment) ? segment.slice(1) : segment
		)
		.join('.')

const normalizeBridgeType = (type: string): string => {
	let unwrapped = type.trim()
	const repeated = unwrapped.endsWith('[]')
	if (repeated) unwrapped = unwrapped.slice(0, -2)
	if (unwrapped.startsWith('(') && unwrapped.endsWith(')')) unwrapped = unwrapped.slice(1, -1)
	if (unwrapped.endsWith('|null')) unwrapped = unwrapped.slice(0, -5)
	const core = stripInterfacePrefix(unwrapped.replace(/^proto\./, ''))
	return repeated ? `${core}[]` : core
}

/** Resolve a proto field type through proto scoping: nested in the owner first, then top-level. */
const resolveProtoType = (proto: ProtoSchema, owner: string, type: string): string => {
	const nested = `${owner}.${type}`
	if (proto.messages.has(nested) || proto.enums.has(nested)) return nested
	const ownerParts = owner.split('.')
	for (let length = ownerParts.length - 1; length > 0; length--) {
		const candidate = `${ownerParts.slice(0, length).join('.')}.${type}`
		if (proto.messages.has(candidate) || proto.enums.has(candidate)) return candidate
	}
	return type
}

const expectedBridgeType = (proto: ProtoSchema, owner: string, field: ProtoField): string => {
	if (field.type === 'uint64' || field.type === 'int64' || field.type === 'fixed64' || field.type === 'sfixed64')
		return 'Long'
	if (
		field.type === 'uint32' ||
		field.type === 'int32' ||
		field.type === 'fixed32' ||
		field.type === 'sfixed32' ||
		field.type === 'float' ||
		field.type === 'double'
	) {
		return 'number'
	}
	if (field.type === 'bool') return 'boolean'
	if (field.type === 'bytes') return 'Uint8Array'
	if (field.type === 'string') return 'string'
	return resolveProtoType(proto, owner, field.type)
}

interface OneofGroupReport {
	oneof: string
	fields: string[]
	presentInBridge: string[]
	missingInBridge: string[]
}

interface MessageDelta {
	name: string
	declaration: 'exact' | 'organization-mismatch' | 'missing'
	bridgePath?: string
	missingInBridge: string[]
	extraInBridge: string[]
	typeMismatches: Array<{ field: string; proto: string; bridge: string }>
	oneofGroups: OneofGroupReport[]
}

const findBridgeDeclaration = (
	bridge: BridgeSchema,
	protoName: string
): { key: string; fields: Map<string, string>; exact: boolean } | undefined => {
	const exactFields = bridge.interfaces.get(protoName)
	if (exactFields) return { key: protoName, fields: exactFields, exact: true }
	const leaf = protoName.slice(protoName.lastIndexOf('.') + 1)
	for (const [key, fields] of bridge.interfaces) {
		if (key.slice(key.lastIndexOf('.') + 1) === leaf) return { key, fields, exact: false }
	}
	return undefined
}

const compareMessages = (proto: ProtoSchema, bridge: BridgeSchema, names: readonly string[]): MessageDelta[] =>
	names.map(name => {
		const protoFields = proto.messages.get(name) ?? []
		const groups = new Map<string, string[]>()
		for (const field of protoFields) {
			if (field.oneof) groups.set(field.oneof, [...(groups.get(field.oneof) ?? []), field.name])
		}
		const groupReports = (present: (field: string) => boolean): OneofGroupReport[] =>
			[...groups.entries()].map(([oneof, fields]) => ({
				oneof,
				fields,
				presentInBridge: fields.filter(present),
				missingInBridge: fields.filter(field => !present(field))
			}))

		const found = findBridgeDeclaration(bridge, name)
		if (!found) {
			return {
				name,
				declaration: 'missing',
				missingInBridge: protoFields.map(field => field.name),
				extraInBridge: [],
				typeMismatches: [],
				oneofGroups: groupReports(() => false)
			}
		}
		const bridgeFields = found.fields
		const missingInBridge: string[] = []
		const typeMismatches: MessageDelta['typeMismatches'] = []
		for (const field of protoFields) {
			const bridgeType = bridgeFields.get(field.name)
			if (bridgeType === undefined) {
				missingInBridge.push(field.name)
				continue
			}
			const normalized = normalizeBridgeType(bridgeType)
			const coreExpected = expectedBridgeType(proto, name, field)
			const expected = field.label === 'repeated' ? `${coreExpected}[]` : coreExpected
			if (normalized !== expected) {
				typeMismatches.push({ field: field.name, proto: expected, bridge: normalized })
			}
		}
		return {
			name,
			declaration: found.exact ? 'exact' : 'organization-mismatch',
			...(found.exact ? {} : { bridgePath: found.key }),
			missingInBridge,
			extraInBridge: [...bridgeFields.keys()].filter(fieldName => !protoFields.some(field => field.name === fieldName)),
			typeMismatches,
			oneofGroups: groupReports(fieldName => bridgeFields.has(fieldName))
		}
	})

const compareEnums = (proto: ProtoSchema, bridge: BridgeSchema, names: readonly string[]) =>
	names.map(name => {
		const protoValues = proto.enums.get(name) ?? new Map<string, number>()
		let bridgeValues = bridge.enums.get(name)
		let organizationMismatch = false
		if (!bridgeValues) {
			const leaf = name.slice(name.lastIndexOf('.') + 1)
			for (const [key, values] of bridge.enums) {
				if (key.slice(key.lastIndexOf('.') + 1) === leaf) {
					bridgeValues = values
					organizationMismatch = true
					break
				}
			}
		}
		bridgeValues ??= new Map<string, number>()
		return {
			name,
			organizationMismatch,
			missingInBridge: [...protoValues.keys()].filter(value => !bridgeValues!.has(value)),
			valueMismatches: [...protoValues.entries()]
				.filter(([value, number]) => bridgeValues!.has(value) && bridgeValues!.get(value) !== number)
				.map(([value, number]) => ({ value, proto: number, bridge: bridgeValues!.get(value)! }))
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

const bridgeSha256 = (bridgeText: string): string => createHash('sha256').update(bridgeText).digest('hex')

const runLane = (input: {
	protoText: string
	bridgeText: string
	metadata: WaprotoMetadata
	expectedRevision?: number
	expectedBridgeSha256?: string
}): unknown => {
	validateMetadata(input.metadata, input.expectedRevision ?? EXPECTED_REVISION)
	const digest = bridgeSha256(input.bridgeText)
	if (input.expectedBridgeSha256 !== undefined && digest !== input.expectedBridgeSha256) {
		throw new Error(
			`bridge types digest mismatch: expected ${input.expectedBridgeSha256} got ${digest}; refusing to treat an unpinned input as evidence`
		)
	}
	const proto = parseProto(input.protoText)
	const bridge = parseBridge(input.bridgeText)
	return {
		revision: input.metadata.revision,
		bridgeSource: { sha256: digest, pinned: input.expectedBridgeSha256 !== undefined },
		// Bridge declaration types flatten oneofs into optional fields,
		// so group membership is reported from the proto side and
		// presence on the bridge side. Grouping itself is not encoded
		// in the bridge types and cannot be verified from them.
		groupingVerified: false,
		messages: compareMessages(proto, bridge, REPRESENTATIVE_MESSAGES),
		enums: compareEnums(proto, bridge, REPRESENTATIVE_ENUMS)
	}
}

const parseLaneArgs = (args: string[]): { bridgeTypes: string; expectedBridgeSha256?: string } => {
	const usage = 'usage: waproto-724-lane.ts --bridge-types <proto-types.d.ts> [--expect-sha256 <hex digest>]'
	const bridgeIndex = args.indexOf('--bridge-types')
	const bridgeValue = bridgeIndex >= 0 ? args[bridgeIndex + 1] : undefined
	if (bridgeIndex < 0 || !bridgeValue || bridgeValue.startsWith('--')) {
		throw new Error(usage)
	}
	const shaIndex = args.indexOf('--expect-sha256')
	if (shaIndex < 0) return { bridgeTypes: bridgeValue }
	const expected = args[shaIndex + 1]
	if (!expected || expected.startsWith('--')) {
		throw new Error(`usage: --expect-sha256 requires a value (${usage})`)
	}
	return { bridgeTypes: bridgeValue, expectedBridgeSha256: expected }
}

const main = (): void => {
	const { bridgeTypes, expectedBridgeSha256 } = parseLaneArgs(process.argv.slice(2))
	const dir = fixtureDir()
	if (expectedBridgeSha256 === undefined) {
		process.stderr.write('exploratory: bridge types unpinned (no --expect-sha256); report pinned=false\n')
	}
	const report = runLane({
		protoText: readFileSync(join(dir, 'WAProto.proto'), 'utf8'),
		bridgeText: readFileSync(resolve(bridgeTypes), 'utf8'),
		metadata: JSON.parse(readFileSync(join(dir, 'metadata.json'), 'utf8')) as WaprotoMetadata,
		...(expectedBridgeSha256 !== undefined ? { expectedBridgeSha256 } : {})
	})
	process.stdout.write(`${JSON.stringify(report, null, '\t')}\n`)
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	main()
}

export {
	bridgeSha256,
	compareEnums,
	compareMessages,
	parseBridge,
	parseLaneArgs,
	parseProto,
	runLane,
	validateMetadata
}
export type { WaprotoMetadata }
