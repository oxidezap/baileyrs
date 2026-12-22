/**
 * The fuzz harness tests itself.
 *
 * A broken shrinker does not fail loudly — it reports a minimal case that is not
 * minimal, or worse, one that reproduces a different bug than the one found. A
 * non-deterministic PRNG makes every replay hint in a failure report a lie. Both
 * failure modes are silent in the fuzzers themselves, so they are pinned here.
 */

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { runOutcome, runOutcomeAsync, showOutcome } from '../compare.ts'
import {
	applyAllowlist,
	classifyDecodeParityDifference,
	classifyRoundTripDifference,
	staleEntries,
	type Divergence,
	type KnownDivergence
} from '../divergence.ts'
import { corpusSlug } from '../corpus.ts'
import { makeRandom } from '../random.ts'
import { shrink } from '../shrink.ts'
import {
	canonicalWire,
	differsOnlyByPacking,
	isWireSubset,
	sameWireContent,
	sameWireOrdering,
	type SchemaContext
} from '../wire.ts'

// Node's test runner isolates this file in its own process. Keep job settings
// out of these synthetic probes, including report and corpus writes. The runner
// must stay dynamically imported below so this runs before it reads configuration.
for (const name of Object.keys(process.env)) {
	if (name.startsWith('FUZZ_')) delete process.env[name]
}

describe('fuzz harness — deterministic randomness', () => {
	it('replays an identical stream for an identical seed', () => {
		const draw = () => {
			const random = makeRandom('seed-a')
			return [random.next(), random.int(0, 1000), random.pick([1, 2, 3, 4]), [...random.bytes(8)]]
		}
		assert.deepEqual(draw(), draw())
	})

	it('separates streams by seed and by fork label', () => {
		const a = makeRandom('seed-a')
		const b = makeRandom('seed-b')
		assert.notDeepEqual([a.next(), a.next(), a.next()], [b.next(), b.next(), b.next()])

		const parent = makeRandom('seed-a')
		const left = parent.fork('left')
		const right = parent.fork('right')
		assert.notEqual(left.seed, right.seed)
		assert.notDeepEqual([left.next(), left.next()], [right.next(), right.next()])
	})

	it('keeps every generator inside its declared bounds', () => {
		const random = makeRandom('bounds')
		for (let index = 0; index < 5_000; index++) {
			const value = random.int(-5, 5)
			assert.ok(value >= -5 && value <= 5 && Number.isInteger(value), `int out of range: ${value}`)
			assert.ok(random.below(3) < 3)
			assert.equal(random.below(0), 0)
		}
		assert.equal(random.int(7, 7), 7)
	})

	it('honours relative weights', () => {
		const random = makeRandom('weights')
		let rare = 0
		for (let index = 0; index < 4_000; index++) {
			if (
				random.weighted([
					[1, 'rare'],
					[99, 'common']
				]) === 'rare'
			)
				rare++
		}
		assert.ok(rare > 5 && rare < 200, `expected a roughly 1% tail, saw ${rare}/4000`)
	})

	it('never picks an entry whose weight is not positive', () => {
		const random = makeRandom('zero-weight')
		for (let index = 0; index < 500; index++) {
			assert.equal(
				random.weighted([
					[0, 'never'],
					[1, 'always']
				]),
				'always'
			)
		}
	})
})

describe('fuzz harness — shrinking', () => {
	it('reduces an object to the single field that reproduces', async () => {
		const input = { a: 1, b: 2, culprit: 99, d: 'noise', e: [1, 2, 3], f: { g: true } }
		const minimal = await shrink(input, candidate => (candidate as { culprit?: number }).culprit === 99)
		assert.deepEqual(minimal, { culprit: 99 })
	})

	it('reduces an array to the offending element', async () => {
		const input = [0, 0, 0, 7, 0, 0]
		const minimal = await shrink(input, candidate => candidate.includes(7))
		assert.deepEqual(minimal, [7])
	})

	it('reaches into nested structures', async () => {
		const input = { outer: { noise: 'x'.repeat(64), inner: { keep: 5, drop: 'y' } }, sibling: [1, 2, 3] }
		const minimal = await shrink(input, candidate => {
			const nested = candidate as { outer?: { inner?: { keep?: number } } }
			return nested.outer?.inner?.keep === 5
		})
		assert.deepEqual(minimal, { outer: { inner: { keep: 5 } } })
	})

	it('shrinks strings and byte arrays toward empty', async () => {
		const long = await shrink('abcdefghijklmnop', candidate => candidate.length > 0)
		assert.equal(long.length, 1)

		const bytes = await shrink(new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]), candidate => candidate.length > 2)
		assert.ok(bytes.length >= 3 && bytes.length < 8, `expected a shorter but still-failing slice, got ${bytes.length}`)
	})

	it('supports async predicates', async () => {
		const minimal = await shrink({ keep: 1, drop: 2 }, async candidate => {
			await Promise.resolve()
			return (candidate as { keep?: number }).keep === 1
		})
		assert.deepEqual(minimal, { keep: 1 })
	})

	it('returns the original when nothing simpler reproduces', async () => {
		const input = { only: 'value' }
		assert.deepEqual(await shrink(input, candidate => JSON.stringify(candidate) === JSON.stringify(input)), input)
	})

	it('treats a predicate that throws as "does not reproduce"', async () => {
		const minimal = await shrink({ a: 1, b: 2 }, candidate => {
			const record = candidate as Record<string, number>
			if (Object.keys(record).length === 0) throw new Error('predicate cannot handle empty')
			return record.a === 1
		})
		assert.deepEqual(minimal, { a: 1 })
	})

	it('stays inside its evaluation budget', async () => {
		let evaluations = 0
		await shrink(
			Array.from({ length: 50 }, (_value, index) => [`k${index}`, index]).reduce<Record<string, number>>(
				(accumulator, [key, value]) => ({ ...accumulator, [String(key)]: Number(value) }),
				{}
			),
			() => {
				evaluations++
				return true
			},
			{ maxEvaluations: 25 }
		)
		assert.ok(evaluations <= 25, `budget ignored: ${evaluations} evaluations`)
	})

	/**
	 * The evaluation count bounds checks, not time.
	 *
	 * A check that reproduces a slow input costs whatever that input costs, so the
	 * deep budget's 1200 evaluations against a one-second reproducer is twenty
	 * minutes of shrinking — past the target's own deadline and long enough to hit
	 * the parent test timeout, which loses the report entirely. That is strictly
	 * worse than reporting a large input, so the clock gets its own bound.
	 */
	it('stops shrinking at its deadline, keeping what it has found', async () => {
		const input: Record<string, unknown> = { culprit: 99 }
		for (let index = 0; index < 40; index++) input[`noise${index}`] = 'x'.repeat(32)
		const slow = async (candidate: unknown) => {
			const until = performance.now() + 20
			while (performance.now() < until) {
				// Busy, not idle: a real reproducer burns CPU inside the check, so a
				// timer-based stall would not exercise the same path.
			}
			return (candidate as { culprit?: number })?.culprit === 99
		}

		const started = performance.now()
		const minimised = (await shrink(input, slow, { maxEvaluations: 1_200, deadline: started + 200 })) as Record<
			string,
			unknown
		>
		const elapsed = performance.now() - started

		// Generous, so a slow machine cannot flake it: the point is that it is
		// bounded at all, against an unbounded run measured at ~900ms.
		assert.ok(elapsed < 2_000, `deadline ignored: shrinking ran for ${Math.round(elapsed)}ms`)
		// And what comes back is a real partial result, not a bail-out: it still
		// reproduces, which is what makes stopping early safe.
		assert.equal(minimised.culprit, 99, 'the partly-minimised input must still reproduce')
	})
})

describe('fuzz harness — known-divergence allowlist', () => {
	const divergence = (target: string, detail?: string): Divergence => ({
		target,
		input: 'in',
		local: 'a',
		upstream: 'b',
		detail
	})

	const future = '2999-01-01'
	const past = '2000-01-01'

	it('excuses only what an entry actually covers', () => {
		const registry: KnownDivergence[] = [
			{ id: 'covered', target: 'jid:one', status: 'intended', reason: 'intended', review: future }
		]
		const outcome = applyAllowlist([divergence('jid:one'), divergence('jid:two')], new Date(), registry)
		assert.deepEqual(
			outcome.unexcused.map(item => item.target),
			['jid:two']
		)
		assert.deepEqual(outcome.used, ['covered'])
	})

	it('matches a family of targets by pattern and narrows with a predicate', () => {
		const registry: KnownDivergence[] = [
			{
				id: 'family',
				target: /^proto:/u,
				status: 'intended',
				reason: 'intended',
				review: future,
				when: item => item.detail === 'presence'
			}
		]
		const outcome = applyAllowlist(
			[divergence('proto:a', 'presence'), divergence('proto:b', 'ordering'), divergence('jid:x', 'presence')],
			new Date(),
			registry
		)
		assert.deepEqual(
			outcome.unexcused.map(item => item.target),
			['proto:b', 'jid:x']
		)
	})

	it('flags entries whose review date has passed', () => {
		const registry: KnownDivergence[] = [
			{ id: 'stale', target: 'jid:one', status: 'intended', reason: 'intended', review: past },
			{ id: 'fresh', target: 'jid:two', status: 'intended', reason: 'intended', review: future }
		]
		const outcome = applyAllowlist([], new Date(), registry)
		assert.deepEqual(
			outcome.expired.map(entry => entry.id),
			['stale']
		)
	})

	it('reports entries that excused nothing', () => {
		const registry: KnownDivergence[] = [
			{ id: 'used', target: 'jid:one', status: 'intended', reason: 'intended', review: future },
			{ id: 'unused', target: 'jid:nine', status: 'open', reason: 'intended', review: future }
		]
		const outcome = applyAllowlist([divergence('jid:one')], new Date(), registry)
		assert.deepEqual(
			staleEntries(outcome.used, registry).map(entry => entry.id),
			['unused']
		)
	})

	it('retains a Boom status in a throw outcome only when the error carries one', async () => {
		const refusal = () => {
			throw Object.assign(
				new Error('binary node codec is not available yet: the installed bridge does not expose it'),
				{
					output: { statusCode: 501 }
				}
			)
		}
		assert.equal(
			showOutcome(runOutcome(refusal)),
			'<throw Error (status 501): binary node codec is not available yet: the installed bridge does not expose it>'
		)
		assert.equal(
			showOutcome(
				await runOutcomeAsync(async () => {
					throw new Error('plain')
				})
			),
			'<throw Error: plain>'
		)
	})

	it('excuses only the exact 501 binary-codec refusal, not near misses', async () => {
		const { KNOWN_DIVERGENCES } = await import('../divergence.ts')
		const registry = KNOWN_DIVERGENCES.filter(entry => entry.id === 'binary-codec-bridge-unavailable')
		assert.equal(registry.length, 1, 'the entry under test is still in the registry')
		const exact =
			'<throw Error (status 501): binary node codec is not available yet: the installed bridge does not expose it>'
		const run = (target: string, local: unknown, upstream: unknown = 'value') =>
			applyAllowlist([{ target, input: [], local, upstream }], new Date('2026-01-01'), registry)

		assert.deepEqual(run('pure:encodeBinaryNode', exact).openHits, ['binary-codec-bridge-unavailable'])
		assert.equal(run('pure:decodeBinaryNode', exact).unexcused.length, 0)
		const nearMisses = [
			'<throw Error (status 500): binary node codec is not available yet: the installed bridge does not expose it>',
			'<throw Error (status 501): internal codec failure>',
			'<throw Error: binary node codec is not available yet: the installed bridge does not expose it>'
		]
		for (const local of nearMisses) {
			assert.equal(run('pure:encodeBinaryNode', local).unexcused.length, 1, local)
		}
		// Both sides throwing is a different difference, even with an exact refusal.
		assert.equal(run('pure:encodeBinaryNode', exact, exact).unexcused.length, 1)
	})

	it('separates entries that are still open from the ones that are intended', () => {
		const registry: KnownDivergence[] = [
			{ id: 'deliberate', target: 'jid:one', status: 'intended', reason: 'on purpose', review: future },
			{ id: 'untriaged', target: 'jid:two', status: 'open', reason: 'still a bug', review: future }
		]
		const outcome = applyAllowlist([divergence('jid:one'), divergence('jid:two')], new Date(), registry)
		assert.deepEqual(outcome.unexcused, [], 'both are excused so the run stays green')
		assert.deepEqual(outcome.openHits, ['untriaged'], 'but the open one is surfaced on every run')
	})

	// The cleanMessage entry is the one with the most reach: it matches a family
	// of targets and its predicate walks the whole argument tuple. It was widened
	// from `remoteJid` to `participant` after the fuzzer found the same rewrite on
	// the second field, and a widening is exactly the change that quietly starts
	// excusing things it should not — so the near-misses are pinned here.
	// The two int64 entries are the newest and the least settled, and one of them
	// masks values before deferring to a sibling entry — which is the construction
	// most likely to widen quietly. Pinned the same way as the cleanMessage one.
	it('excuses the int64 conversion only where a number an int64 cannot carry is involved', async () => {
		const { KNOWN_DIVERGENCES } = await import('../divergence.ts')
		const registry = KNOWN_DIVERGENCES.filter(entry => entry.id === 'forward-message-content-int64-truncation')
		assert.equal(registry.length, 1, 'the entry under test is still in the registry')

		const excused = (input: unknown, local: unknown, upstream: unknown): boolean =>
			applyAllowlist(
				[{ target: 'pure:generateForwardMessageContent', input, local, upstream }],
				new Date('2026-01-01'),
				registry
			).unexcused.length === 0

		const withTimestamp = (value: unknown) => [
			{ key: {}, message: { pollUpdateMessage: { senderTimestampMs: value } } }
		]

		// The measured shapes: a fraction truncated, and a null defaulted to zero.
		assert.ok(
			excused(
				withTimestamp(-1.5),
				{ pollUpdateMessage: { senderTimestampMs: -1.5 } },
				{
					pollUpdateMessage: { senderTimestampMs: '-1' }
				}
			),
			'the measured truncation is the entry’s subject'
		)
		// And the same message also dropping a key, which is what forced the mask to
		// compose with the key-presence entry rather than demand equal key sets.
		assert.ok(
			excused(
				withTimestamp(-1.5),
				{ pollUpdateMessage: { senderTimestampMs: -1.5, pollCreationMessageKey: { remoteJidAlt: '' } } },
				{ pollUpdateMessage: { senderTimestampMs: '-1', pollCreationMessageKey: {} } }
			),
			'a truncation alongside a dropped key is still the two documented differences'
		)

		// Near-misses.
		assert.ok(
			!excused(
				withTimestamp(7),
				{ pollUpdateMessage: { senderTimestampMs: 7 } },
				{
					pollUpdateMessage: { senderTimestampMs: '8' }
				}
			),
			'a changed integer is a value bug, not a conversion'
		)
		assert.ok(
			!excused(
				withTimestamp(-1.5),
				{ pollUpdateMessage: { senderTimestampMs: -1.5, text: 'hello' } },
				{ pollUpdateMessage: { senderTimestampMs: '-1', text: 'HELLO' } }
			),
			'a changed string must not ride along with the truncation'
		)
		assert.ok(
			!excused(
				withTimestamp(7),
				{ pollUpdateMessage: { senderTimestampMs: 7, extra: 1 } },
				{ pollUpdateMessage: { senderTimestampMs: 7 } }
			),
			'without an inexact number there is nothing for this entry to excuse'
		)
	})

	// The merge-precedence entry pairs observations by position and then checks
	// kind and identity. That is exactly the construction that can quietly start
	// excusing a lost or moved event, so the boundaries are pinned.
	it('excuses the buffer merge precedence only for the two kinds it names', async () => {
		const { KNOWN_DIVERGENCES } = await import('../divergence.ts')
		const registry = KNOWN_DIVERGENCES.filter(entry => entry.id === 'event-buffer-merge-precedence')
		assert.equal(registry.length, 1, 'the entry under test is still in the registry')

		const excused = (local: unknown, upstream: unknown): boolean =>
			applyAllowlist(
				[{ target: 'buffer:differential', input: 'in', local, upstream }],
				new Date('2026-01-01'),
				registry
			).unexcused.length === 0

		const upsert = (name: string) => ({ released: 'contacts.upsert', data: [{ id: 'a@s.whatsapp.net', name }] })
		const group = (subject: string) => ({ released: 'groups.update', data: [{ id: 'g@g.us', subject }] })
		const receipt = { released: 'message-receipt.update', data: [{ key: { id: 'B2' } }] }

		// `subject` on a group is the one field whose *value* the two may disagree
		// on, and only there. A contact's `name` was pinned the same way until the
		// upsert fold was corrected; a value difference on one is a regression of
		// that fix, so this entry must not absorb it.
		assert.ok(excused([group('second')], [group('first')]), 'the pinned field may differ in value')
		assert.ok(!excused([upsert('first')], [upsert('second')]), 'a contact name may not — the two agree on it now')
		// What the contact half of the entry does document: a field only this side kept.
		assert.ok(
			excused(
				[{ released: 'contacts.upsert', data: [{ id: 'a@s.whatsapp.net', name: 'x', notify: 'n' }] }],
				[{ released: 'contacts.upsert', data: [{ id: 'a@s.whatsapp.net', name: 'x' }] }]
			),
			'a field upstream dropped folding an earlier update is what this entry is for'
		)
		// The shape the entry actually documents: upstream lost a field this side kept.
		assert.ok(
			excused(
				[{ released: 'groups.update', data: [{ id: 'g@g.us', subject: 'first', announce: true }] }],
				[{ released: 'groups.update', data: [{ id: 'g@g.us', subject: 'first' }] }]
			),
			'a field upstream dropped on merge is what this entry is for'
		)
		// ...and never the reverse. This side losing a field is a defect, not this entry.
		assert.ok(
			!excused(
				[{ released: 'groups.update', data: [{ id: 'g@g.us', subject: 'first' }] }],
				[{ released: 'groups.update', data: [{ id: 'g@g.us', subject: 'first', announce: true }] }]
			),
			'a field lost on this side is not a merge-precedence difference'
		)
		// A field outside the pinned pair may not differ in value at all.
		assert.ok(
			!excused(
				[{ released: 'groups.update', data: [{ id: 'g@g.us', announce: true }] }],
				[{ released: 'groups.update', data: [{ id: 'g@g.us', announce: false }] }]
			),
			'a wrong value on an unpinned field is reported'
		)
		// This used to be excused, back when the two buffers released kinds in
		// different orders and a sibling entry documented it. `consolidateEvents`
		// now matches upstream's order, so a reordering is a finding again and may
		// not ride along with a field difference.
		assert.ok(
			!excused([upsert('first'), receipt], [receipt, upsert('second')]),
			'a reordering is no longer documented, with or without a field difference'
		)

		// Near-misses.
		assert.ok(!excused([upsert('first'), receipt], [upsert('second')]), 'a dropped event is not this')
		assert.ok(
			!excused(
				[{ released: 'chats.update', data: [{ id: 'a', name: 'first' }] }],
				[{ released: 'chats.update', data: [{ id: 'a', name: 'second' }] }]
			),
			'chats.update was measured to agree, so a difference there is unexplained'
		)
		assert.ok(
			!excused(
				[upsert('same'), group('x')],
				[upsert('same'), { released: 'groups.update', data: [{ id: 'OTHER@g.us', subject: 'x' }] }]
			),
			'a changed id is a different entity, not a merge precedence'
		)
		assert.ok(!excused([upsert('same'), receipt], [receipt, upsert('same')]), 'a pure reordering is a finding')
	})

	// Four separate rules under one id — the dropped high word, the non-Long
	// passthrough, and the two falsy numbers — so each one is held to its own
	// outcome rather than to "the argument had the right shape".
	it('excuses toNumber only where each side did what the entry says it does', async () => {
		const { KNOWN_DIVERGENCES } = await import('../divergence.ts')
		const registry = KNOWN_DIVERGENCES.filter(entry => entry.id === 'to-number-high-word')
		assert.equal(registry.length, 1, 'the entry under test is still in the registry')

		const excused = (input: unknown[], local: unknown, upstream: unknown): boolean =>
			applyAllowlist([{ target: 'pure:toNumber', input, local, upstream }], new Date('2026-01-01'), registry).unexcused
				.length === 0

		// The documented shapes.
		assert.ok(excused([{ low: 5, high: 1 }], 0x1_0000_0005, 5), 'upstream drops the high word')
		assert.ok(excused(['x'], 0, 'x'), 'upstream hands a non-Long straight back')
		assert.ok(excused([-0], -0, 0), 'upstream folds negative zero to +0')
		assert.ok(excused([Number.NaN], Number.NaN, 0), 'upstream folds NaN to +0')

		// ...and each side held to its own rule. A NaN that this side turned into a
		// number, or that upstream propagated, is not what the entry describes.
		assert.ok(!excused([Number.NaN], 0, 0), 'this side manufacturing a value is not this entry')
		assert.ok(!excused([Number.NaN], Number.NaN, Number.NaN), 'both reaching NaN is not a divergence to excuse')
		assert.ok(!excused([Number.NaN], Number.NaN, 1), 'upstream returning anything but +0 is unexplained')
		// A finite number is the case where the two agree, so any difference on one
		// is a regression rather than a documented rule.
		assert.ok(!excused([7], 8, 7), 'a finite number must not differ at all')
	})

	it('excuses an unimplemented codec on decode parity only when the bridge refused the bytes', async () => {
		const { KNOWN_DIVERGENCES } = await import('../divergence.ts')
		const registry = KNOWN_DIVERGENCES.filter(entry => entry.id === 'proto-unknown-type-dropped')
		assert.equal(registry.length, 1, 'the entry under test is still in the registry')

		const excused = (target: string, input: unknown, local: unknown, upstream: unknown): boolean =>
			applyAllowlist([{ target, input, local, upstream }], new Date('2026-01-01'), registry).unexcused.length === 0

		const parity = 'proto:decode-parity'
		const refusal = '<throw Error: unknown proto type: BotAvatarMetadata>'
		const bytes = { path: 'BotAvatarMetadata', origin: 'js-encoded', bytes: '' }

		assert.ok(excused(parity, bytes, refusal, {}), 'the bridge refusing a type it does not implement')
		// The type is named either way, so only the outcome tells these apart.
		assert.ok(!excused(parity, bytes, { wordCount: 3 }, {}), 'returning data for an unimplemented type is not this')
		assert.ok(!excused(parity, bytes, refusal, refusal), 'both refusing is not a divergence to explain')
		assert.ok(
			!excused(
				parity,
				{ path: 'Message', origin: 'js-encoded', bytes: '' },
				'<throw Error: unknown proto type: Message>',
				{}
			),
			'a refusal naming a type the bridge does implement is unexplained'
		)
		// The sweeps are unchanged: their classifier has already established the
		// shape, so naming the type is the whole test there.
		assert.ok(excused('proto:type-coverage', 'BotAvatarMetadata', 'a', 'b'), 'the sweeps still match by name alone')
	})

	// The one entry whose direction is settled by the client rather than by either
	// library, so what it must *not* excuse is the interesting half.
	it('excuses the field renumbering wherever it shows, and only when it is the whole difference', async () => {
		const { KNOWN_DIVERGENCES } = await import('../divergence.ts')
		const registry = KNOWN_DIVERGENCES.filter(entry => entry.id === 'proto-field-number-mismatch')
		assert.equal(registry.length, 1, 'the entry under test is still in the registry')

		const excused = (target: string, input: unknown, local: unknown, upstream: unknown): boolean =>
			applyAllowlist([{ target, input, local, upstream }], new Date('2026-01-01'), registry).unexcused.length === 0

		// `proto:mutation-agreement` hands both decoders raw bytes, so its input is
		// a hex string that can never name a field. Before this, no branch of the
		// entry could see the renumbering here at all, and every mutated payload
		// that happened to carry tag 115 was reported as an unexplained decode
		// difference.
		const mutation = 'proto:mutation-agreement'
		const bytes = { path: 'Message.ImageMessage', mutator: 'flip-bit', bytes: '9a07020a00' }
		const snapshot = { pollResultSnapshotMessageV3: { pollType: '0' } }

		assert.ok(
			excused(
				mutation,
				bytes,
				{ caption: 'a', contextInfo: { quotedMessage: snapshot } },
				{ caption: 'a', contextInfo: { quotedMessage: {} } }
			),
			'the bridge reading field 115 where upstream skips it'
		)
		// The client assigns 115, so the reverse — upstream reading its 114 where
		// the bridge does not — is the same renumbering seen from the other end.
		assert.ok(
			excused(mutation, bytes, { caption: 'a' }, { caption: 'a', ...snapshot }),
			'upstream reading field 114 where the bridge skips it'
		)
		// The half that matters: a mutated payload routinely carries more than one
		// difference, and the renumbering must not carry the rest in with it.
		assert.ok(
			!excused(mutation, bytes, { caption: 'a', ...snapshot }, { caption: 'b' }),
			'a changed value beside the renumbering is still unexplained'
		)
		assert.ok(
			!excused(mutation, bytes, { caption: 'a', ...snapshot }, { caption: 'a', mediaKeyDomain: '0' }),
			'a second missing field beside the renumbering is still unexplained'
		)
		// Naming the field is never enough on its own, on any target.
		assert.ok(
			!excused(mutation, bytes, { ...snapshot }, { ...snapshot }),
			'two sides that already agree are not a divergence to explain'
		)
		// A payload can carry tag 114 *and* tag 115, and then both decoders report
		// the field from their own number. Deleting it from both sides compares
		// equal however far apart the two values are, so the field has to be on one
		// side only for the renumbering to be the explanation.
		assert.ok(
			!excused(
				mutation,
				bytes,
				{ pollResultSnapshotMessageV3: { name: 'a' } },
				{ pollResultSnapshotMessageV3: { name: 'b' } }
			),
			'conflicting values under both tags are not explained by the renumbering'
		)
		// The same, one level down, where the shallow check would not see it.
		assert.ok(
			!excused(
				mutation,
				bytes,
				{ contextInfo: { quotedMessage: { pollResultSnapshotMessageV3: { name: 'a' } } } },
				{ contextInfo: { quotedMessage: { pollResultSnapshotMessageV3: { name: 'b' } } } }
			),
			'conflicting values nested under both tags are not explained either'
		)
		// The raw-output fallback is for the targets that put the two codecs on the
		// two sides. `proto:mutation-stability` takes raw bytes too and matches this
		// entry's target pattern, but both of its sides are the bridge — a fixed
		// point it fails to reach is the bridge disagreeing with itself.
		assert.ok(
			!excused('proto:mutation-stability', bytes, { caption: 'a' }, { caption: 'a', ...snapshot }),
			'a bridge self-inconsistency is never an upstream renumbering'
		)
		// And the branches that were already there still answer for themselves: the
		// number sweep is pinned to the two numbers, not to the name.
		assert.ok(
			excused('proto:field-numbers', 'Message.pollResultSnapshotMessageV3', 'field 115', 'field 114'),
			'the number sweep, with both numbers'
		)
		assert.ok(
			!excused('proto:field-numbers', 'Message.pollResultSnapshotMessageV3', 'field 116', 'field 114'),
			'a third number on the same field is a new defect'
		)
	})

	it('composes the field rename with a field the bridge never writes, and nothing else', async () => {
		const { KNOWN_DIVERGENCES } = await import('../divergence.ts')
		const registry = KNOWN_DIVERGENCES.filter(entry => entry.id === 'proto-field-renamed-and-dropped')
		assert.equal(registry.length, 1, 'the entry under test is still in the registry')

		// The input is passed whole rather than as a defaulted `path` string: an
		// `undefined` argument would take the default and quietly test the opposite
		// of the no-path case below.
		const excusedWith = (input: unknown, local: unknown, upstream: unknown): boolean =>
			applyAllowlist([{ target: 'proto:decode-parity', input, local, upstream }], new Date('2026-01-01'), registry)
				.unexcused.length === 0
		const excused = (local: unknown, upstream: unknown, path = 'SyncActionValue'): boolean =>
			excusedWith({ path }, local, upstream)

		const renamed = { agentAction: { deviceId: '0n' } }
		const declared = { agentAction: { deviceID: '0n' } }

		assert.ok(excused(renamed, declared), 'the rename alone')
		assert.ok(
			excused(renamed, { ...declared, businessBroadcastAssociationAction: {} }),
			'the rename beside a field the bridge never writes — the shape deep mode draws'
		)
		// Decoded keys use lower camel case, while the omission registry is
		// holder-scoped by generated type. Wrapped media and favicon paths must
		// still reach their exact holder entries rather than falling through to a
		// broad mediaKeyDomain suffix allowance.
		assert.ok(
			excusedWith(
				{ path: 'Message' },
				{ agentAction: { deviceId: '0n' }, videoMessage: {} },
				{ agentAction: { deviceID: '0n' }, videoMessage: { mediaKeyDomain: {} } }
			),
			'video mediaKeyDomain omission is holder-scoped through a decoded wrapper'
		)
		assert.ok(
			excusedWith(
				{ path: 'Message' },
				{ agentAction: { deviceId: '0n' }, extendedTextMessage: {} },
				{
					agentAction: { deviceID: '0n' },
					extendedTextMessage: { faviconMMSMetadata: { mediaKeyDomain: {} } }
				}
			),
			'favicon mediaKeyDomain omission reaches its nested holder'
		)
		assert.ok(
			!excusedWith(
				{ path: 'Message' },
				{ agentAction: { deviceId: '0n' }, reactionMessage: {} },
				{ agentAction: { deviceID: '0n' }, reactionMessage: { mediaKeyDomain: {} } }
			),
			'an unsupported media holder remains a finding'
		)
		// The documented absence is rooted at the decoded type, so a finding that
		// names no type cannot reach it. Pinned because the root lookup is the one
		// place a later change could widen every path at once.
		assert.ok(
			!excusedWith({}, renamed, { ...declared, businessBroadcastAssociationAction: {} }),
			'an input carrying no path cannot root a documented absence'
		)
		// A field that is not on the list is a new gap, not this one.
		assert.ok(!excused(renamed, { ...declared, chatLockSettings: {} }), 'an undocumented missing field still fails')
		// A value that differs where both sides have the key is a misread.
		assert.ok(!excused({ agentAction: { deviceId: '1n' } }, declared), 'a changed value is never this entry')
		// And the absence is directional: a key only this side has is invention.
		assert.ok(
			!excused({ ...renamed, businessBroadcastAssociationAction: {} }, declared),
			'a key upstream never produced is a different defect'
		)

		// A renamed field is decoded under another name, not dropped, so its leaf
		// must never license an absence. Here `deviceID` is the real rename and
		// `deviceAgentID` has genuinely gone missing beside it — taking the leaves
		// of the encoder-gap list let the first stand in for the second.
		assert.ok(
			!excused({ ...renamed, chatAssignment: {} }, { ...declared, chatAssignment: { deviceAgentID: '' } }),
			'a valid rename does not license a deviceAgentID that genuinely went missing'
		)
		// And the absence is pinned to where it was measured. `messageParamsJson`
		// is documented unwritten on PaymentExtendedMetadata; the schema declares
		// another on NativeFlowMessage, and a new drop of that one is a finding.
		assert.ok(
			!excused(
				{
					messageHistoryMetadata: { oldestMessageTimestampInWindow: '1n' },
					interactiveMessage: { nativeFlowMessage: {} }
				},
				{
					messageHistoryMetadata: { oldestMessageTimestamp: '1n' },
					interactiveMessage: { nativeFlowMessage: { messageParamsJson: '{}' } }
				},
				'Message'
			),
			'a documented leaf dropped at an undocumented path still fails'
		)
	})

	// The one entry where the reference implementation is the non-conforming side,
	// so its direction is the whole point and is pinned from both ends.
	it('excuses a concatenated merge only when the bridge kept what upstream dropped', async () => {
		const { KNOWN_DIVERGENCES } = await import('../divergence.ts')
		const registry = KNOWN_DIVERGENCES.filter(entry => entry.id === 'proto-concatenated-message-merge')
		assert.equal(registry.length, 1, 'the entry under test is still in the registry')

		const excusedWith = (mutator: string, local: unknown, upstream: unknown): boolean =>
			applyAllowlist(
				[{ target: 'proto:mutation-agreement', input: { mutator }, local, upstream }],
				new Date('2026-01-01'),
				registry
			).unexcused.length === 0
		const excused = (local: unknown, upstream: unknown): boolean => excusedWith('concatenate', local, upstream)

		// The documented shape: the merge kept a field the second copy did not carry.
		assert.ok(excused({ muteAction: { muted: true }, statusPrivacy: { mode: '2' } }, { statusPrivacy: { mode: '2' } }))
		// Nested, since a merge happens at whatever depth the field sits.
		assert.ok(excused({ a: { b: { kept: 1, shared: 2 } } }, { a: { b: { shared: 2 } } }), 'retention nested')

		// The bridge losing a field is the opposite defect and must still be reported.
		assert.ok(!excused({ shared: 2 }, { shared: 2, lost: 1 }), 'a field only upstream produced is not this')
		// A value both sides hold that differs is a misread, whatever else was kept.
		assert.ok(!excused({ kept: 1, shared: 2 }, { shared: 3 }), 'a changed value is never this entry')
		// Two identical decodes are not a finding to excuse.
		assert.ok(!excused({ shared: 2 }, { shared: 2 }), 'nothing kept is nothing to explain')
		// And retention in one branch does not license a loss in another.
		assert.ok(!excused({ a: { kept: 1 }, b: {} }, { a: {}, b: { lost: 1 } }), 'a loss beside a retention still fails')

		// The repeated field that diverges sits inside a singular submessage the
		// payload carries twice: merging concatenates every copy's elements, while
		// upstream replaces the submessage and keeps only the last copy's. So
		// upstream's array is our *tail*, and what precedes it is what merging kept.
		// Distinct values on purpose — equal ones pass under either reading and hid
		// this being backwards.
		assert.ok(excused({ ids: ['first', 'last'] }, { ids: ['last'] }), 'the earlier copy retained ahead of upstream')
		assert.ok(excused({ ids: ['a', 'b', 'c'] }, { ids: ['b', 'c'] }), 'two copies merged, upstream kept the last')
		assert.ok(!excused({ ids: ['first', 'last'] }, { ids: ['first'] }), 'upstream keeps the last copy, not the first')
		assert.ok(!excused({ ids: ['a', 'b'] }, { ids: ['c'] }), 'a changed element is not a retention')
		assert.ok(!excused({ ids: ['a'] }, { ids: ['a', 'a'] }), 'the bridge holding fewer elements is a loss')

		// Merge semantics is the justification, so the payload has to actually carry
		// the message twice. The same retention shape from any other mutator is a
		// field the bridge invented, which is a different thing entirely.
		const retained = [{ kept: 1, shared: 2 }, { shared: 2 }] as const
		assert.ok(!excusedWith('flip-bit', ...retained), 'a retention from another mutator is not merge')
		assert.ok(!excusedWith('lying-length', ...retained), 'nor from a lying length')
		// A chain counts wherever the concatenation sits: it is what put the message
		// in twice, and a byte corrupted afterwards does not undo that.
		assert.ok(excusedWith('flip-bit → concatenate', ...retained), 'concatenation last')
		assert.ok(excusedWith('concatenate → flip-bit', ...retained), 'concatenation first')
		assert.ok(excusedWith('concatenate → concatenate', ...retained), 'three copies')
	})

	// The two decoders resolve an undecodable region in opposite directions, and
	// that asymmetry is the only thing separating this entry's salvage from a
	// misread — so it is pinned from both ends, like the merge entry above.
	it('excuses a lying-length salvage only when it is the whole difference', async () => {
		const { KNOWN_DIVERGENCES } = await import('../divergence.ts')
		const registry = KNOWN_DIVERGENCES.filter(entry => entry.id === 'proto-lying-length-salvage')
		assert.equal(registry.length, 1, 'the entry under test is still in the registry')

		const excusedWith = (input: unknown, local: unknown, upstream: unknown): boolean =>
			applyAllowlist([{ target: 'proto:mutation-agreement', input, local, upstream }], new Date('2026-01-01'), registry)
				.unexcused.length === 0
		const salvage = { mutator: 'lying-length', path: 'Message.ImageMessage' }
		const excused = (local: unknown, upstream: unknown): boolean => excusedWith(salvage, local, upstream)

		// The shape measured on the one case in a 10001-run deep sweep: the bridge
		// kept two fields upstream stepped past, and the one shared string differs
		// only where each side rendered bytes it could not decode. protobufjs
		// swallows the ASCII bytes after a lead byte; the bridge substitutes per
		// byte and keeps them — so upstream's ASCII is a subsequence of ours.
		const url = { local: 'A�B�C', upstream: 'A\u{10FFFF}C' }
		assert.ok(excused({ kept: '1', url: url.local }, { url: url.upstream }), 'retention and substitution together')
		assert.ok(excused({ kept: '1', url: 'A�C' }, { url: 'A�C' }), 'retention alone')

		// The retention is what satisfies the entry; the substitution rides beside
		// it and can never carry it alone, or a Unicode decoding regression on this
		// route would excuse itself.
		assert.ok(!excused({ url: url.local }, { url: url.upstream }), 'a substitution with nothing retained')
		// And U+FFFD is the substitution. Without requiring it, "both sides hold
		// some non-ASCII with a matching ASCII skeleton" admits any two decodings.
		assert.ok(!excused({ kept: '1', url: 'a雪b' }, { url: 'aéb' }), 'two decodings, neither a substitution')

		// Each half of "the difference is the salvage" fails on its own terms.
		assert.ok(!excused({ kept: '1', url: url.local }, { url: url.upstream, lost: 1 }), 'a field only upstream produced')
		assert.ok(!excused({ kept: 1, mode: '2' }, { mode: '3' }), 'a changed scalar beside a retention')
		assert.ok(!excused({ kept: 1, name: 'goodbye' }, { name: 'hello' }), 'a changed ASCII string')
		assert.ok(!excused({ kept: '1', url: 'A�C' }, { url: 'AB\u{10FFFF}C' }), 'ASCII upstream produced that we lack')
		assert.ok(!excused({ kept: '1', url: 'AB�' }, { url: '\u{10FFFF}BA' }), 'the same ASCII in a different order')
		assert.ok(!excused({ kept: 1, s: 'ab' }, { s: 'ba' }), 'a reordered pure-ASCII string is not a substitution')
		assert.ok(!excused({ url: url.local }, { url: url.local }), 'nothing differs at all')

		// The mutator and the path are the premise: this salvage is what a rewritten
		// length prefix does, on the one type the sweep produced it for.
		assert.ok(!excusedWith({ ...salvage, mutator: 'flip-bit' }, { kept: 1, a: 1 }, { a: 1 }), 'another mutator')
		assert.ok(!excusedWith({ ...salvage, path: 'Message.AudioMessage' }, { kept: 1, a: 1 }, { a: 1 }), 'another type')
	})

	it('keeps every shipped registry entry well-formed', async () => {
		const { KNOWN_DIVERGENCES } = await import('../divergence.ts')
		const ids = new Set<string>()
		for (const entry of KNOWN_DIVERGENCES) {
			assert.ok(!ids.has(entry.id), `duplicate known-divergence id: ${entry.id}`)
			ids.add(entry.id)
			assert.ok(entry.reason.length > 20, `known-divergence ${entry.id} needs a reason a reviewer can audit`)
			assert.match(entry.review, /^\d{4}-\d{2}-\d{2}$/u, `known-divergence ${entry.id} needs an ISO review date`)
		}
	})
})

describe('fuzz harness — corpus', () => {
	it('derives a filesystem-safe slug from a target name', () => {
		assert.equal(corpusSlug('proto:Message.roundTrip'), 'proto-message-roundtrip')
		assert.equal(corpusSlug('jid:jidDecode'), 'jid-jiddecode')
		assert.equal(corpusSlug('!!!'), 'unnamed')
	})
})

describe('fuzz harness — protobuf wire canonicaliser', () => {
	/** field, wire type 2, explicit length, payload. */
	const lengthDelimited = (field: number, payload: readonly number[]): Uint8Array =>
		Uint8Array.from([...tag(field, 2), payload.length, ...payload])

	/** field, wire type 0, one varint value already encoded. */
	const varint = (field: number, encoded: readonly number[]): Uint8Array =>
		Uint8Array.from([...tag(field, 0), ...encoded])

	// BigInt, not `field << 3`: the shift overflows int32 near the maximum legal
	// field number, which would make the bounds test check the wrong bytes.
	function tag(field: number, wireType: number): number[] {
		let value = (BigInt(field) << 3n) | BigInt(wireType)
		const bytes: number[] = []
		while (value > 0x7fn) {
			bytes.push(Number((value & 0x7fn) | 0x80n))
			value >>= 7n
		}
		bytes.push(Number(value))
		return bytes
	}

	const concat = (...parts: Uint8Array[]) => Uint8Array.from(parts.flatMap(part => [...part]))

	it('reads a packed run and its unpacked spelling as the same content', () => {
		// field 22, packed [0, 1] against two separate varints.
		const packed = lengthDelimited(22, [0x00, 0x01])
		const loose = concat(varint(22, [0x00]), varint(22, [0x01]))
		assert.equal(differsOnlyByPacking(packed, loose, schemaFor([22])), true)
		assert.equal(differsOnlyByPacking(loose, packed, schemaFor([22])), true)

		// Only for a field the schema declares repeated. Two varint occurrences of a
		// *singular* field are a duplicate-field or wrong-wire-type regression, not
		// a spelling of one repeated field — and this used to be excused, because
		// the schema was consulted only when the loose side held a single value.
		assert.equal(differsOnlyByPacking(packed, loose, schemaFor([])), false)
		// With no schema the two readings are indistinguishable, so it is reported.
		assert.equal(differsOnlyByPacking(packed, loose), false)
	})

	/**
	 * The regression that motivated carrying raw bytes on every field.
	 *
	 * `80 80 40 00` is a packed [1048576, 0], and it is *also* valid as a nested
	 * message (field 131072, wire type 0, value 0). The canonicaliser renders it as
	 * the nested form, so a packing check that unpacked the rendering rather than
	 * the bytes simply failed — and an ordinary two-element repeated field was
	 * reported as a codec mismatch. Six of these surfaced at once in `proto:oneof`
	 * the moment a generator change shifted the random stream, so it stays pinned.
	 */
	it('detects packing even when the packed payload also parses as a nested message', () => {
		const packed = lengthDelimited(22, [0x80, 0x80, 0x40, 0x00])
		assert.match(canonicalWire(packed) ?? '', /\{131072:0:0\}/u, 'the payload should render as a nested message')

		const loose = concat(varint(22, [0x80, 0x80, 0x40]), varint(22, [0x00]))
		assert.equal(differsOnlyByPacking(packed, loose, schemaFor([22])), true)
	})

	/**
	 * Occurrence order is a value, not a spelling.
	 *
	 * The comparator used to build a sorted key per field to decide "these entries
	 * are identical, skip". That made `08 01 08 02` and `08 02 08 01` compare
	 * equal, so the whole message came back as a packing difference and the proto
	 * targets reported clean — even though the two decode to `[1, 2]` and `[2, 1]`
	 * and neither side is a packed run at all.
	 */
	it('does not call a reordered repeated field a packing difference', () => {
		const ascending = concat(varint(22, [0x01]), varint(22, [0x02]))
		const descending = concat(varint(22, [0x02]), varint(22, [0x01]))
		assert.equal(differsOnlyByPacking(ascending, descending, schemaFor([22])), false)
		// Nested one level down, where the recursion does its own comparison.
		assert.equal(differsOnlyByPacking(lengthDelimited(3, [...ascending]), lengthDelimited(3, [...descending])), false)
		// And the genuinely identical pair still short-circuits.
		assert.equal(differsOnlyByPacking(ascending, ascending), true)
	})

	/**
	 * The field-order class excuses a whole target, so it has to be asked the
	 * strict question.
	 *
	 * `sameWireContent` keeps only a varint's decoded value, so field 1 holding 1
	 * written `08 81 00` looks identical to `08 01` — nothing was reordered, yet the
	 * pair canonicalised the same and the encode-bytes target routed it to
	 * `proto:field-order`, whose intended divergence waves it through. A codec that
	 * began emitting non-minimal tag, length or value varints could stay green.
	 */
	it('does not call a re-spelled varint a field-order difference', () => {
		const minimal = concat(varint(1, [0x01]), varint(2, [0x02]))
		const swapped = concat(varint(2, [0x02]), varint(1, [0x01]))
		const respelledValue = concat(varint(1, [0x81, 0x00]), varint(2, [0x02]))
		const respelledTag = concat(Uint8Array.from([0x88, 0x00, 0x01]), varint(2, [0x02]))

		// Reordering is still reordering, on the old question and the new one.
		assert.equal(sameWireContent(minimal, swapped), true)
		assert.equal(sameWireOrdering(minimal, swapped), true)

		// Re-spelling is not, though the old question could not tell.
		assert.equal(sameWireContent(minimal, respelledValue), true)
		assert.equal(sameWireOrdering(minimal, respelledValue), false)
		assert.equal(sameWireContent(minimal, respelledTag), true)
		assert.equal(sameWireOrdering(minimal, respelledTag), false)

		// A submessage whose fields merely moved still reads as ordering: the
		// spelling recurses rather than comparing the parent's payload wholesale.
		const nested = (payload: Uint8Array) => lengthDelimited(3, [...payload])
		assert.equal(sameWireOrdering(nested(minimal), nested(swapped)), true)
		assert.equal(sameWireOrdering(nested(minimal), nested(respelledValue)), false)
	})

	it('reads fixed-width wire types off the generated metadata, not the schema kind', async () => {
		// The compact schema lumps fixed64 with uint64, so the kind alone says
		// wire type 0 — but the generated `wireType` metadata records 1, the
		// table protobufjs encodes with. Without it every valid fixed64 payload
		// reads as schema-invalid and a real disagreement there is reclassified
		// into the excused interpretation class.
		const { allowedWireTypes } = await import('../schema-context.ts')
		assert.deepEqual([...(allowedWireTypes('SignedPreKeyRecordStructure', 5) ?? [])], [1])
		// varint, fixed32, length-delimited and 64-bit fixed-width kinds:
		// MessageKey field 1 is a string, SyncActionValue field 1 an int64,
		// ClientPayload field 9 an sfixed32, Location field 1 a double.
		assert.deepEqual([...(allowedWireTypes('MessageKey', 1) ?? [])], [2])
		assert.deepEqual([...(allowedWireTypes('SyncActionValue', 1) ?? [])], [0])
		assert.deepEqual([...(allowedWireTypes('ClientPayload', 9) ?? [])], [5])
		assert.deepEqual([...(allowedWireTypes('Location', 1) ?? [])], [1])
	})

	it('validates recursive messages beyond the old depth budget', async () => {
		const { validateSchemaWire } = await import('../wire.ts')
		const { allowedWireTypes, isStringField, nestedMessageAt, packedWireType } = await import('../schema-context.ts')
		const facts = { allowedWireTypes, isStringField, nestedMessageAt, packedWireType }
		let payload = new Uint8Array()
		for (let depth = 0; depth < 20; depth++) {
			payload = Uint8Array.from([0x0a, payload.length, ...payload])
			payload = Uint8Array.from([0xc2, 0x02, payload.length, ...payload])
		}
		const result = validateSchemaWire(payload, 'Message', facts)
		assert.equal(result.valid, true)
	})

	it('rejects a map field arriving at a non-length-delimited wire type', async () => {
		// Maps encode as length-delimited entry messages on the wire, so a map
		// number arriving as a varint is schema-invalid rather than
		// agreement-worthy — even though the generated value metadata says
		// nothing about the outer record.
		const { validateSchemaWire } = await import('../wire.ts')
		const { allowedWireTypes, isStringField, mapEntrySchemas, mapFieldNumbers, nestedMessageAt, packedWireType } =
			await import('../schema-context.ts')
		const maps = mapFieldNumbers('Config')
		assert.ok(maps.has(1), 'expected Config field 1 to be a map number')
		const facts = {
			allowedWireTypes: (at: string, field: number) =>
				maps.has(field) && at === 'Config' ? new Set([2]) : allowedWireTypes(at, field),
			isStringField,
			nestedMessageAt,
			packedWireType,
			mapEntrySchema: (at: string, field: number) => mapEntrySchemas(at).get(field)
		}
		assert.deepEqual(validateSchemaWire(Uint8Array.from([0x08, 0x00]), 'Config', facts), {
			valid: false,
			reason: 'wire-type',
			path: 'Config',
			field: 1,
			actualWireType: 0
		})
		// Config.field has uint32 keys: a varint key is valid, while a
		// length-delimited key is not.
		assert.equal(validateSchemaWire(Uint8Array.from([0x0a, 0x04, 0x08, 0x01, 0x12, 0x00]), 'Config', facts).valid, true)
		assert.equal(
			validateSchemaWire(Uint8Array.from([0x0a, 0x05, 0x0a, 0x01, 0x78, 0x12, 0x00]), 'Config', facts).valid,
			false
		)
	})

	it('validates nested map fields and packed scalar payloads', async () => {
		const { validateSchemaWire } = await import('../wire.ts')
		const { allowedWireTypes, isStringField, mapEntrySchemas, mapFieldNumbers, nestedMessageAt, packedWireType } =
			await import('../schema-context.ts')
		const mapsByPath = new Map<string, ReadonlySet<number>>()
		const mapsAt = (path: string): ReadonlySet<number> => {
			const cached = mapsByPath.get(path)
			if (cached !== undefined) return cached
			const maps = mapFieldNumbers(path)
			mapsByPath.set(path, maps)
			return maps
		}
		const facts = {
			allowedWireTypes: (path: string, field: number) =>
				mapsAt(path).has(field) ? new Set([2]) : allowedWireTypes(path, field),
			isStringField,
			nestedMessageAt,
			packedWireType: (path: string, field: number) =>
				mapsAt(path).has(field) ? undefined : packedWireType(path, field),
			mapEntrySchema: (path: string, field: number) => mapEntrySchemas(path).get(field)
		}
		// MusicUserIdAction.musicUserIdMap is a nested map; field 2 as a
		// varint must not fall through as an unknown number.
		const nestedMap = validateSchemaWire(Uint8Array.from([0x10, 0x00]), 'SyncActionValue.MusicUserIdAction', facts)
		assert.deepEqual(nestedMap, {
			valid: false,
			reason: 'wire-type',
			path: 'SyncActionValue.MusicUserIdAction',
			field: 2,
			actualWireType: 0
		})
		// ImageMessage.scanLengths is repeated uint32 field 22. A packed
		// occurrence with an unterminated inner varint is not schema-valid.
		const packed = validateSchemaWire(Uint8Array.from([0xb2, 0x01, 0x01, 0x80]), 'Message.ImageMessage', facts)
		assert.equal(packed.valid, false)
		assert.equal(packed.reason, 'framing')
	})

	it('accepts balanced unknown groups and rejects mismatched group ends', async () => {
		const { validateSchemaWire } = await import('../wire.ts')
		const { allowedWireTypes, isStringField, nestedMessageAt, packedWireType } = await import('../schema-context.ts')
		const facts = { allowedWireTypes, isStringField, nestedMessageAt, packedWireType }
		// Unknown field 99: start-group, field 1 varint, matching end-group.
		assert.deepEqual(validateSchemaWire(Uint8Array.from([0x9b, 0x06, 0x08, 0x00, 0x9c, 0x06]), 'MessageKey', facts), {
			valid: true
		})
		assert.equal(
			validateSchemaWire(Uint8Array.from([0x9b, 0x06, 0x08, 0x00, 0xa4, 0x06]), 'MessageKey', facts).valid,
			false
		)
		// A tenth varint byte may carry only bit 63; an overflowing terminator
		// is malformed even when it appears as an unknown scalar value.
		assert.equal(
			validateSchemaWire(
				Uint8Array.from([0x08, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x02]),
				'MessageKey',
				facts
			).valid,
			false
		)
		// Unknown groups can nest deeply without consuming the JS call stack.
		const deepGroup: number[] = [0x9b, 0x06]
		for (let depth = 0; depth < 1024; depth++) deepGroup.push(0x9b, 0x06)
		deepGroup.push(0x08, 0x00)
		for (let depth = 0; depth <= 1024; depth++) deepGroup.push(0x9c, 0x06)
		assert.equal(validateSchemaWire(Uint8Array.from(deepGroup), 'MessageKey', facts).valid, true)
	})

	it('treats undecodable bytes in a declared string as schema-invalid', async () => {
		// A protobuf string is UTF-8: invalid bytes in one are not semantically
		// valid input even when they frame, so the validator fails them rather
		// than demanding the bridge reproduce protobufjs's salvage. `bytes`
		// fields carry arbitrary bytes and stay valid.
		const { validateSchemaWire } = await import('../wire.ts')
		const { allowedWireTypes, isStringField, nestedMessageAt } = await import('../schema-context.ts')
		const facts = { allowedWireTypes, isStringField, nestedMessageAt }
		// MessageKey field 1 is `string remoteJid`: tag 0x0a, length 1, 0xff.
		assert.deepEqual(validateSchemaWire(Uint8Array.from([0x0a, 0x01, 0xff]), 'MessageKey', facts), {
			valid: false,
			reason: 'invalid-utf8',
			path: 'MessageKey',
			field: 1
		})
		// Unknown field numbers stay skippable: field 99 varint is valid.
		assert.deepEqual(validateSchemaWire(Uint8Array.from([0xb8, 0x06, 0x01]), 'MessageKey', facts), {
			valid: true
		})
		// A nested mismatch is reported, not swallowed: Message field 49 is
		// `deviceSentMessage`, so a varint arriving where a message descends
		// fails the recursive check even though the top-level tag frames.
		// Tag 0xf2 0x03 is field 62 << 3 | 2; its two-byte payload 0x08 0x00 is
		// field 1 as a varint, which must not validate as a length-delimited
		// Message. Field 62 is unknown to Message, so the payload is opaque —
		// instead craft the failure one level down: MessageKey field 1 is a
		// string, and the same bytes as a varint fail there.
		assert.deepEqual(validateSchemaWire(Uint8Array.from([0x08, 0x00]), 'MessageKey', facts), {
			valid: false,
			reason: 'wire-type',
			path: 'MessageKey',
			field: 1,
			actualWireType: 0
		})
		// And a nested message that consumed fewer bytes than its length is
		// still framing: MessageKey field 3 is `string id`, so 0x0a 0x03 with
		// only 0x08 0x00 inside overruns the submessage boundary.
		const nested = validateSchemaWire(Uint8Array.from([0x1a, 0x03, 0x0a, 0x02, 0x08, 0x00]), 'Message', facts)
		assert.equal(nested.valid, false)
	})

	it('reads a packing difference alongside a dropped field as an omission', () => {
		// Same repeated field spelled both ways, and field 2 present on one side only.
		const packed = lengthDelimited(22, [0x80, 0x80, 0x40, 0x00])
		const loose = concat(varint(22, [0x80, 0x80, 0x40]), varint(22, [0x00]))
		assert.equal(isWireSubset(packed, concat(loose, varint(2, [0x09])), schemaFor([22])), true)
	})

	/**
	 * The single-value rule only takes effect with a schema, so without this the
	 * behaviour that decides between "excused packing" and "reported wrong wire
	 * type" — the distinction the schema context exists for — went untested.
	 */
	const schemaFor = (repeated: readonly number[]): SchemaContext => ({
		path: 'Test',
		isRepeated: (_path, field) => repeated.includes(field),
		messageAt: () => undefined
	})

	it('separates a one-element packed run from a wrong wire type using the schema', () => {
		const packed = lengthDelimited(22, [0x07])
		const loose = varint(22, [0x07])
		assert.equal(differsOnlyByPacking(packed, loose, schemaFor([22])), true, 'field 22 is repeated: packing')
		assert.equal(differsOnlyByPacking(packed, loose, schemaFor([])), false, 'field 22 is singular: wrong wire type')
		// Without a schema the pair is ambiguous, so it is reported rather than excused.
		assert.equal(differsOnlyByPacking(packed, loose), false)
	})

	it('parses a length-delimited field as a message only where the schema says so', () => {
		// The payload frames as protobuf but the schema calls field 1 bytes, so
		// reordering the bytes inside it is a changed value, not a field order.
		const a = Uint8Array.from([0x0a, 0x04, 0x08, 0x01, 0x10, 0x02])
		const b = Uint8Array.from([0x0a, 0x04, 0x10, 0x02, 0x08, 0x01])
		const asBytes: SchemaContext = { path: 'Test', isRepeated: () => false, messageAt: () => undefined }
		const asMessage: SchemaContext = { path: 'Test', isRepeated: () => false, messageAt: () => 'Nested' }
		assert.equal(sameWireContent(a, b, asBytes), false)
		assert.equal(sameWireContent(a, b, asMessage), true)
	})

	it('does not call a changed value a packing difference', () => {
		const packed = lengthDelimited(22, [0x00, 0x01])
		assert.equal(differsOnlyByPacking(packed, concat(varint(22, [0x00]), varint(22, [0x02]))), false)
		// A shorter run is data loss, not a spelling difference.
		assert.equal(differsOnlyByPacking(packed, varint(22, [0x00])), false)
	})

	it('rejects a field number past the protobuf maximum', () => {
		// 2^29 is one past the last legal field number, so the payload does not parse.
		assert.equal(canonicalWire(Uint8Array.from([...tag(536_870_912, 0), 0x00])), undefined)
		assert.notEqual(canonicalWire(Uint8Array.from([...tag(536_870_911, 0), 0x00])), undefined)
	})

	/**
	 * The scan reads a field number under either encoder's spelling, which is only
	 * safe while no number is claimed by two different fields.
	 *
	 * True across the schema today — 2422 claims, no collisions — and the thing
	 * that would break it is a schema regeneration, which is exactly the moment
	 * nobody re-reads the comment asserting it. So it is swept rather than
	 * assumed. `factsFor` already degrades a contested number to opaque bytes so a
	 * run cannot misframe silently; this is what says the degradation happened.
	 */
	it('finds no field number claimed by two different fields, anywhere in the schema', async () => {
		const { contestedFieldNumbers } = await import('../schema-context.ts')
		const { PROTO_MESSAGE_SCHEMAS } = await import('../../../WAProto/compatibility-schema.ts')

		const collisions = PROTO_MESSAGE_SCHEMAS.map(([path]) => [path, contestedFieldNumbers(path)] as const).filter(
			([, numbers]) => numbers.length > 0
		)
		assert.deepEqual(
			collisions,
			[],
			`a field number is claimed by two fields, so the scan degraded it to opaque bytes: ${collisions
				.map(([path, numbers]) => `${path} #${numbers.join(', #')}`)
				.join('; ')}`
		)
	})
})

describe('fuzz harness — round-trip omission classification', () => {
	it('only accepts documented bridge-side omissions', () => {
		const text = { isTextField: () => false }
		assert.equal(
			classifyRoundTripDifference(
				{ mediaKeyTimestamp: 1 },
				{ mediaKeyTimestamp: 1, mediaKeyDomain: 0 },
				'Message.ImageMessage',
				text
			),
			'proto:field-omission'
		)
		assert.equal(
			classifyRoundTripDifference({}, { deviceID: 0 }, 'SyncActionValue.AgentAction', text),
			'proto:field-omission'
		)
		assert.equal(
			classifyRoundTripDifference({ agentAction: {} }, { agentAction: { deviceID: 0 } }, 'SyncActionValue', text),
			'proto:field-omission'
		)
		assert.equal(
			classifyRoundTripDifference(
				{ value: { agentAction: {} } },
				{ value: { agentAction: { deviceID: 0 } } },
				'SyncActionData',
				text
			),
			'proto:field-omission'
		)
		assert.equal(
			classifyRoundTripDifference(
				{ value: { chatAssignment: {} } },
				{ value: { chatAssignment: { deviceAgentID: 0 } } },
				'SyncActionData',
				text
			),
			'proto:field-omission'
		)
		assert.equal(
			classifyRoundTripDifference(
				{ agentAction: { deviceId: 1 } },
				{ agentAction: { deviceID: 1 }, businessBroadcastAssociationAction: {} },
				'SyncActionValue',
				text
			),
			'proto:field-omission'
		)
		assert.equal(
			classifyRoundTripDifference(
				{ agentAction: { deviceID: 1, deviceId: 2 } },
				{ agentAction: { deviceID: 1 } },
				'SyncActionValue',
				text
			),
			'proto:round-trip'
		)
		assert.equal(
			classifyRoundTripDifference(
				{ agentAction: { deviceId: 2, deviceID: 1 } },
				{ agentAction: { deviceID: 1 } },
				'SyncActionValue',
				text
			),
			'proto:round-trip'
		)
		assert.equal(
			classifyRoundTripDifference(
				{ agentAction: { deviceId: 1 } },
				{ agentAction: { deviceID: 1 }, chatLockSettings: {} },
				'SyncActionValue',
				text
			),
			'proto:round-trip'
		)
		assert.equal(
			classifyRoundTripDifference({ timestamp: 1 }, { timestamp: 1, chatLockSettings: {} }, 'SyncActionValue', text),
			'proto:round-trip'
		)
		assert.equal(
			classifyRoundTripDifference({ timestamp: 1, extra: {} }, { timestamp: 1 }, 'SyncActionValue', text),
			'proto:round-trip'
		)
		assert.equal(
			classifyRoundTripDifference({ timestamp: 1 }, { timestamp: 2 }, 'SyncActionValue', text),
			'proto:round-trip'
		)
	})

	it('requires documented omissions for decode parity too', () => {
		const text = { isTextField: () => false }
		assert.equal(
			classifyDecodeParityDifference(
				{ mediaKeyTimestamp: 1 },
				{ mediaKeyTimestamp: 1, mediaKeyDomain: 0 },
				'Message.ImageMessage',
				text
			),
			'proto:field-omission'
		)
		assert.equal(
			classifyDecodeParityDifference(
				{ agentAction: { deviceId: 1 } },
				{ agentAction: { deviceID: 1 }, businessBroadcastAssociationAction: {} },
				'SyncActionValue',
				text
			),
			'proto:field-omission'
		)
		assert.equal(
			classifyDecodeParityDifference(
				{ agentAction: { deviceId: 1 } },
				{ agentAction: { deviceID: 1 }, chatLockSettings: {} },
				'SyncActionValue',
				text
			),
			'proto:decode-parity'
		)
		assert.equal(
			classifyDecodeParityDifference({ timestamp: 1 }, { timestamp: 1, chatLockSettings: {} }, 'SyncActionValue', text),
			'proto:decode-parity'
		)
		assert.equal(
			classifyDecodeParityDifference({ timestamp: 1, extra: {} }, { timestamp: 1 }, 'SyncActionValue', text),
			'proto:decode-parity'
		)
		assert.equal(
			classifyDecodeParityDifference({ timestamp: 1 }, { timestamp: 2 }, 'SyncActionValue', text),
			'proto:decode-parity'
		)
	})
})

describe('fuzz harness — the registry has no dangling references', () => {
	/**
	 * A divergence entry and the generator that reaches it are written together
	 * and live in different files, so nothing ties them. `proto-empty-string-for-
	 * numeric-field` was deleted while `generators/proto.ts` still seeded the
	 * empty string into the 64-bit pools *for it by name* — the reproducer kept
	 * firing with nothing left to excuse it, and 20 findings a night went
	 * unexcused until someone read the comment that named the missing entry.
	 *
	 * Any id spelled out in the fuzz sources is a claim that the entry exists.
	 * This checks the claim.
	 */
	it('every divergence id named in the fuzz sources is registered', async () => {
		const { readdirSync, readFileSync, statSync } = await import('node:fs')
		const { join } = await import('node:path')
		const { KNOWN_DIVERGENCES } = await import('../divergence.ts')

		const root = join(import.meta.dirname, '../..')
		const sources: string[] = []
		const walk = (dir: string) => {
			for (const name of readdirSync(dir)) {
				const full = join(dir, name)
				if (statSync(full).isDirectory()) walk(full)
				else if (full.endsWith('.ts')) sources.push(full)
			}
		}
		walk(root)

		const registered = new Set(KNOWN_DIVERGENCES.map(entry => entry.id))
		// Kebab-case, at least three segments, inside backticks — the shape every
		// entry id has and the way the comments spell them.
		const mention = /`([a-z0-9]+(?:-[a-z0-9]+){2,})`/gu
		/**
		 * Names in these sources that are spelled like an entry id and are not one.
		 *
		 * Listed, not pattern-matched. The first draft asked whether some *surviving*
		 * entry shared the mention's leading segment, which reads as a heuristic and
		 * behaves as a blind spot: four of the 26 ids are the only entry carrying
		 * their prefix, so deleting one of those took the check for its own
		 * references down with it. It also hid a live one — the comment in
		 * generators/bridge-event.ts still claimed the registry carried an entry for
		 * the adapter prototype-chain defect, which #47 removed along with the bug.
		 *
		 * An unregistered id is a question somebody answers; a heuristic answers it
		 * silently. Adding a name here is the answer, in writing.
		 *
		 * Backticks are the marker, so nothing here names an id in prose without
		 * them — a reference this cannot see is worse than one it reports. The other
		 * way an id is written is a comparison in code, and those carry their own
		 * check at the point of use: every `entry.id === '…'` in this file is
		 * followed by an assertion that the filter matched exactly one entry.
		 */
		const notAnEntryId = new Set([
			'baileyrs-fuzz-v1', // the default FUZZ_SEED, documented in runner.ts
			'check-layer-boundaries' // scripts/compatibility/check-layer-boundaries.ts
		])
		const dangling: string[] = []

		// A target rendered as a corpus filename is spelled the same way an entry
		// id is, and `corpus.ts` documents the transform by showing both. A slug
		// printed beside the target it came from is a slug, not a reference.
		const slugOfNeighbour = (line: string, id: string): boolean =>
			[...line.matchAll(/`([a-z]+:[\w.]+)`/giu)].some(([, target]) => target !== undefined && corpusSlug(target) === id)

		for (const file of sources) {
			const text = readFileSync(file, 'utf8')
			for (const line of text.split('\n')) {
				for (const [, id] of line.matchAll(mention)) {
					if (id === undefined || registered.has(id) || notAnEntryId.has(id)) continue
					if (slugOfNeighbour(line, id)) continue
					dangling.push(`${file.slice(root.length + 1)} names \`${id}\`, which no registry entry defines`)
				}
			}
		}

		assert.deepEqual(dangling, [])
	})
})

describe('fuzz harness — minimising is for findings that will be reported', () => {
	/**
	 * Shrinking an already-excused finding cannot change the run's conclusion:
	 * `preservesClass` carries the excused verdict, so every candidate it would
	 * accept is excused too. It is not free, though. On `wire:upstream-readable`
	 * 398 of 474 inputs produced an excused finding and each paid the shrink
	 * floor, which is how that target reached 708 of the 6250 inputs it claims
	 * and reported the prefix as a pass.
	 *
	 * `proto:mutation-interpretation` is excused outright by
	 * `proto-malformed-interpretation` — status `intended`, no `when` — so a
	 * finding on it is the cheapest way to ask whether the runner minimised
	 * something it was never going to report.
	 */
	const alwaysFinds = (target: string, detail = 'always') => {
		let checks = 0
		return {
			count: () => checks,
			check: () => {
				checks += 1
				return {
					target,
					input: { padding: 'x'.repeat(64) },
					local: 'a',
					upstream: 'b',
					detail
				}
			}
		}
	}

	it('does not minimise a finding the registry already excuses', async () => {
		const { fuzz } = await import('../runner.ts')
		const probe = alwaysFinds(
			'proto:mutation-interpretation',
			'both decoders accepted bytes that are not well-formed protobuf, and read them differently'
		)
		const report = await fuzz<{ padding: string }>({
			target: 'proto:mutation-interpretation',
			runs: 5,
			generate: () => ({ padding: 'x'.repeat(64) }),
			check: probe.check
		})

		assert.equal(report.excused, 5)
		assert.deepEqual(report.findings, [])
		// One evaluation per generated input and nothing else. A shrink pass
		// would add its candidates plus a re-check of the minimised input.
		assert.equal(probe.count(), 5)
	})

	it('still minimises a finding that would be reported', async () => {
		const { fuzz } = await import('../runner.ts')
		const probe = alwaysFinds('probe:not-in-the-registry')
		await assert.rejects(() =>
			fuzz<{ padding: string }>({
				target: 'probe:not-in-the-registry',
				runs: 5,
				generate: () => ({ padding: 'x'.repeat(64) }),
				check: probe.check
			})
		)

		// The shrinker explores candidates and the runner re-checks the minimised
		// input, so an unexcused finding costs strictly more than one call per run.
		assert.ok(probe.count() > 5, `expected shrinking to add evaluations, saw ${probe.count()}`)
	})
})
