import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'
import { runLane, validateMetadata } from '../waproto-724-lane.ts'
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

		assert.equal((report as { groupingVerified: boolean }).groupingVerified, false)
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

	it('refuses misaligned metadata instead of comparing against the wrong schema', () => {
		assert.throws(() => validateMetadata({ revision: 999, waVersion: [2, 3000, 999] }, metadata.revision), /misaligned/)
		assert.throws(
			() => validateMetadata({ revision: metadata.revision, waVersion: [2, 3000, 1] }, metadata.revision),
			/misaligned/
		)
		assert.doesNotThrow(() => validateMetadata(metadata, metadata.revision))
	})
})
