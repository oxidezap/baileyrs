# Fuzzing

These tests compare baileyrs with the pinned Baileys version and check invariants on generated inputs.

```sh
npm test            # includes deterministic fuzz smoke tests
npm run fuzz        # fuzz suite only
npm run fuzz:deep   # larger budgets and WASM leak probe
```

Divergence reports include the seed, both results and a replay command. A crash report can omit the results or input. [Corpus](corpus) cases run before generated inputs.

| Variable                | Use                                                                  |
| ----------------------- | -------------------------------------------------------------------- |
| `FUZZ_SEED`             | Seed string. Defaults to `baileyrs-fuzz-v1`.                         |
| `FUZZ_RUNS`             | Iterations per target. Exhaustive targets always sweep the full set. |
| `FUZZ_MODE`             | `smoke` or `deep`. Defaults to `smoke`.                              |
| `FUZZ_TIME_BUDGET_MS`   | Per-target wall-clock budget.                                        |
| `FUZZ_ONLY`             | Substring filter for target names.                                   |
| `FUZZ_RECORD`           | Set to `1` to write minimized failures to the corpus.                |
| `FUZZ_STRICT_ALLOWLIST` | Set to `1` to fail on overdue registry entries.                      |
| `FUZZ_REPORT_DIR`       | Directory for per-target JSON reports.                               |

[targets.ts](targets.ts) lists covered exports and reasons for exclusions. The coverage checks also require tests for `assertArgumentDomain` call sites. [The divergence registry](harness/divergence.ts) tracks open and intended differences with review dates. Keep entries specific to the observed difference.

## What this does not cover

- `createBufferedFunction` still needs cases for group updates without IDs and blank fields.
- `generateWAMessage` and `generateWAMessageContent` need paired media-upload fixtures. The synchronous envelope builder is covered.
- `decryptPollVote`, `decryptEventResponse` and `decryptMediaRetryData` need valid keys. Random invalid keys cover rejection.

## Adding a target

Follow an existing target and use the [runner](harness/runner.ts). Draw from its random generator so seeds replay. Return a divergence for each mismatch. An empty result counts as success. Minimize failures, keep them in the corpus and report exhausted time budgets.

The shrinker can propose invalid candidates such as `{}` or `undefined`. A throw while checking a shrink candidate counts as a non-match. For a finite set, mark the target `exhaustive: true` and enumerate the inputs.
