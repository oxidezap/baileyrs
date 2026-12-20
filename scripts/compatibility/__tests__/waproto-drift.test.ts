import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'
import { runCompatibilityAudit, strictAuditFailed } from '../audit-core.ts'

const root = resolve(fileURLToPath(new URL('.', import.meta.url)), '..', '..', '..')
const localProtoDeclaration = resolve(root, 'src/WAProto/index.d.ts')
const upstreamProtoDeclaration = resolve(root, 'node_modules/baileys/WAProto/index.d.ts')

describe('WAProto drift against upstream Baileys', () => {
	it('keeps 100% of upstream WAProto declarations without missing or mismatched members', () => {
		// Proto declarations only. The events scope would look for a
		// `BaileysEventMap` export these entries do not declare.
		const report = runCompatibilityAudit({
			localEntry: localProtoDeclaration,
			upstreamEntry: upstreamProtoDeclaration,
			maxDepth: 4,
			scopes: ['exports', 'functions', 'fields']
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

	it('still rejects additive non-WAProto enums and required fields on WAProto interfaces', () => {
		const sandbox = mkdtempSync(join(tmpdir(), 'baileyrs-audit-'))
		try {
			const upProtoDir = join(sandbox, 'up', 'WAProto')
			const loProtoDir = join(sandbox, 'lo', 'WAProto')
			mkdirSync(upProtoDir, { recursive: true })
			mkdirSync(loProtoDir, { recursive: true })
			writeFileSync(join(upProtoDir, 'index.d.ts'), 'export namespace proto { interface IAccount { id?: string } }\n')
			writeFileSync(
				join(loProtoDir, 'index.d.ts'),
				'export namespace proto { interface IAccount { id?: string; requiredExtra: string } }\n'
			)
			const upEntry = join(sandbox, 'up', 'entry.ts')
			const loEntry = join(sandbox, 'lo', 'entry.ts')
			writeFileSync(
				upEntry,
				'import type { proto } from "./WAProto/index.js"\nexport enum Mode { A = 0, B = 1 }\nexport declare const takeMode: (mode: Mode) => void\nexport declare const takeAccount: (account: proto.IAccount) => void\n'
			)
			writeFileSync(
				loEntry,
				'import type { proto } from "./WAProto/index.js"\nexport enum Mode { A = 0, B = 1, C = 2 }\nexport declare const takeMode: (mode: Mode) => void\nexport declare const takeAccount: (account: proto.IAccount) => void\n'
			)
			const report = runCompatibilityAudit({
				localEntry: loEntry,
				upstreamEntry: upEntry,
				maxDepth: 4,
				scopes: ['exports', 'functions', 'fields']
			})
			assert.equal(report.diagnostics.length, 0, report.diagnostics.join('\n'))
			const mismatches = new Set(report.items.filter(item => item.status === 'mismatch').map(item => item.path))
			assert.equal(mismatches.has('takeMode'), true, [...mismatches].join(', '))
			assert.equal(mismatches.has('takeAccount'), true, [...mismatches].join(', '))
		} finally {
			rmSync(sandbox, { recursive: true, force: true })
		}
	})
})
