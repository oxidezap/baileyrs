import assert from 'node:assert/strict'
import { resolve } from 'node:path'
import { describe, it, mock } from 'node:test'
import { fileURLToPath } from 'node:url'
import { renderCompatibilityReport, runCompatibilityAudit, strictAuditFailed } from '../audit-core.ts'
import { runCli } from '../audit.ts'

const fixtures = resolve(fileURLToPath(new URL('.', import.meta.url)), 'fixtures')
const localEntry = resolve(fixtures, 'local.d.ts')
const upstreamEntry = resolve(fixtures, 'upstream.d.ts')

describe('compatibility auditor', () => {
	const report = runCompatibilityAudit({ localEntry, upstreamEntry, maxDepth: 4 })
	const hasFinding = (category: string, path: string, status: string) =>
		report.items.some(item => item.category === category && item.path === path && item.status === status)

	it('finds export, field, function, constructor and event gaps', () => {
		assert.ok(hasFinding('exports', 'UpstreamOnly', 'missing'))
		assert.ok(hasFinding('fields', 'Model.optional', 'missing'))
		assert.ok(hasFinding('functions', 'createThing', 'mismatch'))
		assert.ok(hasFinding('functions', 'new Client', 'mismatch'))
		assert.ok(hasFinding('events', 'BaileysEventMap["thing.delete"]', 'missing'))
		assert.ok(hasFinding('events', 'BaileysEventMap["thing.update"].count', 'mismatch'))
		assert.ok(hasFinding('events', 'BaileysEventMap["same-name.update"]', 'mismatch'))
	})

	it('reports bounded percentages and fails strict mode', () => {
		for (const summary of Object.values(report.summary.categories)) {
			assert.ok(summary.coverage >= 0)
			assert.ok(summary.coverage <= 100)
		}
		assert.equal(strictAuditFailed(report), true)
	})

	it('audits only public structure and collapses identical duplicate overloads', () => {
		assert.ok(hasFinding('fields', 'StoreHolder.store.visible', 'matched'))
		assert.ok(hasFinding('functions', 'StoreHolder.store.chain', 'matched'))
		assert.ok(hasFinding('functions', 'DuplicateMethod.validate', 'matched'))
		assert.ok(hasFinding('fields', 'RuntimeMode.FAST', 'matched'))
		assert.ok(hasFinding('fields', 'RuntimeMode.SAFE', 'matched'))
		assert.equal(
			report.items.some(item => item.path.startsWith('RuntimeMode.') && item.status !== 'matched'),
			false
		)
		assert.equal(
			report.items.some(item => item.path.includes('upstreamState')),
			false
		)
		assert.equal(
			report.items.some(item => item.path.includes('upstreamHook')),
			false
		)
		assert.equal(
			report.items.some(item => item.path.includes('localState')),
			false
		)
		assert.equal(
			report.items.some(item => item.path.includes('localHook')),
			false
		)
	})

	it('renders deterministic table, markdown and JSON output', () => {
		for (const format of ['table', 'markdown', 'json'] as const) {
			const first = renderCompatibilityReport(report, { format, details: true, showExtra: true })
			const second = renderCompatibilityReport(report, { format, details: true, showExtra: true })
			assert.equal(second, first)
		}
	})

	it('only-missing excludes matched and extra findings', () => {
		const parsed = JSON.parse(renderCompatibilityReport(report, { format: 'json', onlyMissing: true })) as {
			items: Array<{ status: string }>
		}
		assert.ok(parsed.items.length > 0)
		assert.ok(parsed.items.every(item => item.status === 'missing' || item.status === 'mismatch'))
	})

	it('fails strict mode instead of dropping gaps past the item limit', () => {
		const azUpstream = resolve(fixtures, 'az-upstream.d.ts')
		const aLocal = resolve(fixtures, 'a-local.d.ts')
		const azLocal = resolve(fixtures, 'az-local.d.ts')

		const truncated = runCompatibilityAudit({
			localEntry: aLocal,
			upstreamEntry: azUpstream,
			scopes: ['exports'],
			maxItems: 1
		})
		assert.equal(truncated.truncated, true)
		assert.ok(truncated.droppedItems >= 1)
		assert.equal(strictAuditFailed(truncated), true)
		assert.match(renderCompatibilityReport(truncated), /incomplete:/)
		assert.match(renderCompatibilityReport(truncated, { format: 'markdown' }), /Max depth:/)

		const uncapped = runCompatibilityAudit({ localEntry: aLocal, upstreamEntry: azUpstream, scopes: ['exports'] })
		assert.equal(uncapped.truncated, false)
		assert.ok(uncapped.items.some(item => item.path === 'z' && item.status === 'missing'))
		assert.equal(strictAuditFailed(uncapped), true)

		const exactFit = runCompatibilityAudit({
			localEntry: azLocal,
			upstreamEntry: azUpstream,
			scopes: ['exports'],
			maxItems: 2
		})
		assert.equal(exactFit.truncated, false)
		assert.equal(exactFit.droppedItems, 0)
		assert.equal(strictAuditFailed(exactFit), false)
	})

	it('fails strict mode when the upstream entry has no BaileysEventMap', () => {
		const aOnly = resolve(fixtures, 'a-local.d.ts')
		const noEventMap = runCompatibilityAudit({ localEntry: aOnly, upstreamEntry: aOnly, scopes: ['events'] })
		assert.ok(noEventMap.items.some(item => item.path === 'BaileysEventMap' && item.status === 'missing'))
		assert.equal(strictAuditFailed(noEventMap), true)
		assert.ok(noEventMap.summary.categories.events.total >= 1)

		const compatible = runCompatibilityAudit({ localEntry: upstreamEntry, upstreamEntry, scopes: ['events'] })
		assert.equal(strictAuditFailed(compatible), false)
		assert.ok(compatible.summary.categories.events.matched > 0)
		assert.match(renderCompatibilityReport(compatible), /max depth:/)
	})

	it('returns strict CLI status for fixture gaps', () => {
		const stdout = mock.method(process.stdout, 'write', () => true)
		const stderr = mock.method(process.stderr, 'write', () => true)
		try {
			assert.equal(runCli(['--local', localEntry, '--upstream', upstreamEntry, '--strict']), 1)
			assert.equal(runCli(['--local', upstreamEntry, '--upstream', upstreamEntry, '--strict']), 0)
		} finally {
			stdout.mock.restore()
			stderr.mock.restore()
		}
	})
})
