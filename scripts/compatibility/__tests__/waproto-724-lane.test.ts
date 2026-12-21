import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import {
	bridgeSha256,
	compareMessages,
	parseBridge,
	parseLaneArgs,
	parseProto,
	runLane,
	validateMetadata
} from '../waproto-724-lane.ts'

const execFileAsync = promisify(execFile)
import type { WaprotoMetadata } from '../waproto-724-lane.ts'

const fixtureDir = resolve(fileURLToPath(new URL('.', import.meta.url)), '../fixtures/waproto-7.2.4')
const protoText = readFileSync(join(fixtureDir, 'WAProto.proto'), 'utf8')
const metadata = JSON.parse(readFileSync(join(fixtureDir, 'metadata.json'), 'utf8')) as WaprotoMetadata

// Independent bridge-shaped fixture, written by hand for the
// representative set. One field is deliberately absent so the lane has
// to report it instead of passing silently.
const bridgeFixture = `
interface IEmbeddedContent{
embeddedMessage?:(proto.IEmbeddedMessage|null);}
interface IADVDeviceIdentity{
rawId?:(number|null);timestamp?:(Long|null);keyIndex?:(number|null);accountType?:(proto.ADVEncryptionType|null);deviceType?:(proto.ADVEncryptionType|null);}
namespace BizAIMetadataSync{
interface IServerEvent{
protocolEvent?:(proto.BizAIMetadataSync.ServerEvent.ProtocolEvent|null);agentOnboardingStarted?:(proto.BizAIMetadataSync.ServerEvent.IAgentOnboardingStarted|null);}
enum ProtocolEvent{
UNSPECIFIED=0,
AGENT_CHAT_READY=1,
}}
enum ADVEncryptionType{
E2EE=0,
HOSTED=1,
NON_E2EE=2,
}
`

describe('waproto 7.2.4 opt-in lane', () => {
	it('reports the deliberately missing oneof field and nothing else on the covered set', () => {
		const report = runLane({ protoText, bridgeText: bridgeFixture, metadata }) as {
			groupingVerified: boolean
			messages: Array<{
				name: string
				declaration: string
				bridgePath?: string
				missingInBridge: string[]
				extraInBridge: string[]
				typeMismatches: unknown[]
				oneofGroups: Array<{ oneof: string; fields: string[]; presentInBridge: string[]; missingInBridge: string[] }>
			}>
			enums: Array<{ name: string; missingInBridge: string[]; valueMismatches: unknown[] }>
		}

		assert.equal(report.groupingVerified, false)
		const [embedded, identity, serverEvent, message] = report.messages
		assert.equal(embedded?.declaration, 'exact')
		assert.deepEqual(embedded?.missingInBridge, ['embeddedMusic'])
		assert.deepEqual(embedded?.oneofGroups, [
			{
				oneof: 'content',
				fields: ['embeddedMessage', 'embeddedMusic'],
				presentInBridge: ['embeddedMessage'],
				missingInBridge: ['embeddedMusic']
			}
		])
		assert.deepEqual(embedded?.extraInBridge, [])
		assert.deepEqual(identity?.missingInBridge, [])
		assert.deepEqual(identity?.typeMismatches, [])
		assert.deepEqual(serverEvent?.missingInBridge, [])
		assert.equal(serverEvent?.declaration, 'exact')

		// The same declarations under a wrong parent namespace must not
		// satisfy the qualified names, however similar their fields look.
		const wrongNamespace = bridgeFixture.replace('namespace BizAIMetadataSync', 'namespace Wrong')
		const wrongReport = runLane({ protoText, bridgeText: wrongNamespace, metadata }) as typeof report
		const wrongServerEvent = wrongReport.messages[2]
		assert.equal(wrongServerEvent?.declaration, 'organization-mismatch')
		assert.equal(wrongServerEvent?.bridgePath, 'Wrong.ServerEvent')
		// Message is part of the representative set but absent from the
		// miniature fixture, so the lane must say so in full.
		assert.ok((message?.missingInBridge.length ?? 0) > 0)
		for (const entry of report.enums) {
			assert.deepEqual(entry.missingInBridge, [])
			assert.deepEqual(entry.valueMismatches, [])
		}
	})

	it('never upgrades groupingVerified on mere field presence in flattened bridge types', () => {
		// Bridge declarations flatten oneofs into optional fields, so a
		// field being present says nothing about its group membership.
		// Even with every oneof field present, the lane must keep
		// reporting grouping as unverified instead of passing it.
		const flattened = bridgeFixture.replace(
			'embeddedMessage?:(proto.IEmbeddedMessage|null);',
			'embeddedMessage?:(proto.IEmbeddedMessage|null);embeddedMusic?:(proto.IEmbeddedMusic|null);'
		)
		const report = runLane({ protoText, bridgeText: flattened, metadata }) as {
			groupingVerified: boolean
			messages: Array<{
				name: string
				missingInBridge: string[]
				oneofGroups: Array<{ oneof: string; fields: string[]; presentInBridge: string[]; missingInBridge: string[] }>
			}>
		}
		assert.equal(report.groupingVerified, false)
		assert.deepEqual(report.messages[0]?.missingInBridge, [])
		assert.deepEqual(report.messages[0]?.oneofGroups, [
			{
				oneof: 'content',
				fields: ['embeddedMessage', 'embeddedMusic'],
				presentInBridge: ['embeddedMessage', 'embeddedMusic'],
				missingInBridge: []
			}
		])
	})

	it('keeps parent namespaces across anonymous braces and implements clauses', () => {
		const schema = parseBridge(`
declare namespace proto {
namespace BizAIMetadataSync {
type Longish = { low: number; high: number };
class ServerEvent implements IServerEvent { }
interface IServerEvent {
protocolEvent?:(number|null);}
}
}
`)
		assert.ok(schema.interfaces.has('BizAIMetadataSync.ServerEvent'))
	})

	it('normalizes boolean and repeated labels predictably', () => {
		const miniProto = `
message Probe {
    optional bool enabled = 1;
    repeated string tags = 2;
    repeated ProbeChild children = 3;
}
message ProbeChild {
    optional bool flag = 1;
}
`
		const matchingBridge = `
interface IProbe{
enabled?:(boolean|null);tags?:string[];children?:(proto.IProbeChild|null)[];}
interface IProbeChild{
flag?:(boolean|null);}
`
		const proto = parseProto(miniProto)
		const matching = compareMessages(proto, parseBridge(matchingBridge), ['Probe'])
		assert.deepEqual(matching[0]?.typeMismatches, [])

		const singularBridge = matchingBridge.replace('tags?:string[]', 'tags?:(string|null)')
		const mismatched = compareMessages(proto, parseBridge(singularBridge), ['Probe'])
		assert.deepEqual(
			mismatched[0]?.typeMismatches.map(entry => entry.field),
			['tags']
		)
	})

	it('refuses a bridge input whose digest does not match the pin', () => {
		const digest = bridgeSha256(bridgeFixture)
		assert.throws(
			() => runLane({ protoText, bridgeText: bridgeFixture, metadata, expectedBridgeSha256: '0'.repeat(64) }),
			/digest mismatch/
		)
		const report = runLane({ protoText, bridgeText: bridgeFixture, metadata, expectedBridgeSha256: digest }) as {
			bridgeSource: { sha256: string; pinned: boolean }
		}
		assert.deepEqual(report.bridgeSource, { sha256: digest, pinned: true })
	})

	it('pins field 142 in the vendored source as the known bridge delta', () => {
		// The SDK pin (WhatsApp 2.3000.1054751086) ends Message at 141 in
		// this range. Field 142 arriving here is the exact delta the lane
		// reports against the bridge codec, owned by the SDK schema pin.
		const fields = parseProto(protoText).messages.get('Message') ?? []
		const field = fields.find(entry => entry.number === 142)
		assert.equal(field?.name, 'audioStickerPackMessage')
		assert.equal(field?.type, 'FutureProofMessage')
	})

	it('parses lane CLI args exactly', () => {
		assert.deepEqual(parseLaneArgs(['--bridge-types', 'b.d.ts']), { bridgeTypes: 'b.d.ts' })
		assert.deepEqual(parseLaneArgs(['--bridge-types', 'b.d.ts', '--expect-sha256', 'abc123']), {
			bridgeTypes: 'b.d.ts',
			expectedBridgeSha256: 'abc123'
		})
		assert.throws(
			() => parseLaneArgs(['--expect-sha256', '--bridge-types', 'b.d.ts']),
			/--expect-sha256 requires a value/
		)
	})

	it('rejects --expect-sha256 present without a value as a usage error, never as unpinned', () => {
		for (const args of [
			['--bridge-types', 'b.d.ts', '--expect-sha256'],
			['--bridge-types', 'b.d.ts', '--expect-sha256', ''],
			['--bridge-types', 'b.d.ts', '--expect-sha256', '--other']
		]) {
			assert.throws(() => parseLaneArgs(args), /--expect-sha256 requires a value/, args.join(' '))
		}
	})

	it('CLI exits nonzero on a valueless --expect-sha256 and passes on the correct digest', async () => {
		const dir = mkdtempSync(join(tmpdir(), 'waproto-lane-'))
		const fixturePath = join(dir, 'bridge.d.ts')
		writeFileSync(fixturePath, bridgeFixture)
		const script = resolve(fileURLToPath(new URL('.', import.meta.url)), '../waproto-724-lane.ts')
		const runCli = async (args: string[]) => {
			try {
				const { stdout, stderr } = await execFileAsync(process.execPath, [script, ...args])
				return { code: 0, stdout, stderr }
			} catch (err) {
				const failure = err as { code?: number; stdout?: string; stderr?: string }
				return { code: failure.code ?? 1, stdout: failure.stdout ?? '', stderr: failure.stderr ?? '' }
			}
		}
		try {
			const missing = await runCli(['--bridge-types', fixturePath, '--expect-sha256'])
			assert.notEqual(missing.code, 0)
			assert.match(missing.stderr, /--expect-sha256 requires a value/)

			const followed = await runCli(['--expect-sha256', '--bridge-types', fixturePath])
			assert.notEqual(followed.code, 0)
			assert.match(followed.stderr, /--expect-sha256 requires a value/)

			const unpinned = await runCli(['--bridge-types', fixturePath])
			assert.equal(unpinned.code, 0)
			assert.match(unpinned.stderr, /exploratory/)
			assert.equal((JSON.parse(unpinned.stdout) as { bridgeSource: { pinned: boolean } }).bridgeSource.pinned, false)

			const digest = bridgeSha256(bridgeFixture)
			const pinned = await runCli(['--bridge-types', fixturePath, '--expect-sha256', digest])
			assert.equal(pinned.code, 0)
			assert.equal((JSON.parse(pinned.stdout) as { bridgeSource: { pinned: boolean } }).bridgeSource.pinned, true)

			const wrong = await runCli(['--bridge-types', fixturePath, '--expect-sha256', '0'.repeat(64)])
			assert.notEqual(wrong.code, 0)
			assert.match(wrong.stderr, /digest mismatch/)
		} finally {
			rmSync(dir, { recursive: true, force: true })
		}
	})

	it('refuses misaligned metadata instead of comparing against the wrong schema', () => {
		assert.throws(() => validateMetadata({ revision: 999, waVersion: [2, 3000, 999] }, metadata.revision), /misaligned/)
		assert.throws(
			() => validateMetadata({ revision: metadata.revision, waVersion: [2, 3000, 1] }, metadata.revision),
			/misaligned/
		)
		assert.doesNotThrow(() => validateMetadata(metadata, metadata.revision))
	})
})
