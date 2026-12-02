import assert from 'node:assert/strict'
import { resolve } from 'node:path'
import { describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'
import { runCompatibilityAudit, strictAuditFailed } from '../audit-core.ts'

const root = resolve(fileURLToPath(new URL('.', import.meta.url)), '..', '..', '..')
const localProtoDeclaration = resolve(root, 'src/WAProto/index.d.ts')
const upstreamProtoDeclaration = resolve(root, 'node_modules/baileys/WAProto/index.d.ts')

describe('WAProto drift against upstream Baileys', () => {
	it('keeps 100% of upstream WAProto declarations without missing or mismatched members', () => {
		const report = runCompatibilityAudit({
			localEntry: localProtoDeclaration,
			upstreamEntry: upstreamProtoDeclaration,
			maxDepth: 4
		})
		const unexpected = report.items.filter(item => item.status === 'missing' || item.status === 'mismatch')
		assert.equal(report.diagnostics.length, 0, report.diagnostics.join('\n'))
		assert.equal(
			strictAuditFailed(report),
			false,
			unexpected
				.slice(0, 10)
				.map(item => `${item.status} ${item.path}: ${item.detail ?? ''} (${item.expected} != ${item.actual})`)
				.join('\n')
		)
	})
})
