# Performance benchmarks

The suite uses Vitest 5 and `@codspeed/vitest-plugin` 6.1.0. The `test`/`bench` fixture API is supported by this pair. These development dependencies do not
change the published API or runtime dependencies.

Benchmark development requires Node.js `^22.12.0 || ^24.0.0 || >=26.0.0`, the
range supported by the pinned Vitest version and compatible with Vite. Use Node 24
to match CI. This applies to `npm ci --ignore-scripts`, `npm run bench` and
`npm run bench:e2e`; Node 23 and 25 are unsupported by this toolchain. The
published library's runtime requirement remains Node.js >=22.3.0.

Run through the [CodSpeed CLI](https://codspeed.io/docs/cli) after authentication:

```sh
npm ci --ignore-scripts
npm run typecheck:bench
codspeed run -m simulation -- npm run bench
codspeed run -m memory -- npm run bench
```

For local validation without a CodSpeed account or API/upload access, CLI 5.6.3
also has a hidden debug option:

```sh
codspeed run --skip-upload -m simulation -- npm run bench
codspeed run --skip-upload -m memory -- npm run bench
```

`--skip-upload` bypasses remote repository/token validation and result upload.
It is not a complete offline installer: the runner may download instruments or
system packages on first use. Install/cache the instruments before disconnecting.
The debug flag is verified in the pinned
[CLI source](https://github.com/CodSpeedHQ/codspeed/blob/v5.6.3/src/cli/shared.rs).
Local profiles remain on disk; no dashboard comparison is produced.

CI runs an independent matrix job for each instrument through the pinned CodSpeed action, with OIDC
and Node 24. Pushes to `main` establish the baseline; PR runs compare against it.
Enable the repository in CodSpeed before relying on its performance checks. The
workflow also supports manual dispatch for backtesting. A new suite has no
historical baseline until CodSpeed has collected one.

The microbenchmark suite and workflow start from CodSpeed bot commit
`554b4ee63e1e6b1e70c834311a1b8141a0e8edb7` in PR #185, which is included in
this branch's ancestry. Its `bench/` fixtures cover JIDs, binary nodes, BufferJSON,
message helpers, polls, protobuf and batched bridge events. They use the current
Vitest 5 fixture API so lifecycle hooks work consistently in native and
instrumented execution. Fixed warmup options also apply to these rows.

## What each row measures

| Rows                         | Measured operation                                                  | Setup outside measurement                                  |
| ---------------------------- | ------------------------------------------------------------------- | ---------------------------------------------------------- |
| Local outgoing, 64 B / 4 KiB | Public message envelope generation and protobuf serialization       | Fixed IDs, timestamps and payloads                         |
| Local incoming, 64 B / 4 KiB | Protobuf decode and bridge metadata adaptation                      | Encoded bytes and metadata                                 |
| Local encode / decode        | Protobuf facade alone                                               | Payload or encoded bytes                                   |
| Auth                         | Fresh credential mirror and host store hydration                    | Module/WASM import                                         |
| Host store, 256 B / 4 KiB    | One row ×100 or 32-row batch ×10, write then defensive-copy read    | Store and fixed keys/bytes                                 |
| First DM                     | First send through delivery, including Signal session establishment | Two newly paired clients, no DM warmup                     |
| Steady DM, 64 B              | Send through receiver event and sender's delivery receipt           | Two connected clients, eight roundtrips in both directions |
| Burst                        | 16 sequential sends through delivery receipt                        | Same warmup as steady DM                                   |

Local adapter/serialization rows do not measure Signal, Noise, transport or a full
`sendMessage`. Bartender rows exercise those real library paths through the mock.
A roundtrip includes sender and receiver work in the same Node process, along
with ACK/receipt background work. It does not isolate receive-only CPU. The mock
server is a separate process and is outside client instrumentation.

Each E2E file runs in its own CI job with a fresh Bartender instance. Server-side
accounts, devices and Signal state cannot carry over from another file or worker.
For local E2E validation, select one file and start a fresh mock before the next file.

## Keeping results stable

CodSpeed simulation and memory measure a single call, so anything that happens
once inside that call, rather than per operation, moves the result.

- **Micro rows.** A single protobuf decode, store write or credential parse is
  sub-millisecond; one scavenge, page commit or cold cache line inside it moved
  these rows by 40-150% between runs of unchanged code. Those rows now repeat
  the operation (`opsPerSample` in `options.ts`, 100 by default; 10 for the
  32-row store batch). The row names carry the count (`(100 ops)`, `x100`), and
  the value is the cost of the whole batch.
  The poll aggregation row runs 10 aggregations (`x10`): one aggregation is
  about 1 ms, but its cold first pass moved the row by ~18% on CI between
  runs of unchanged code.
- **Complete exchanges.** `roundtrip` returns only after every receiver has
  published the message and the sender has processed a delivery receipt from
  each of them. Group rows wait for both members. The receipt work is always
  inside the call instead of sometimes spilling into the next one.
- **Quiet start.** `settle()` waits, outside measurement, until no socket has
  sent or received a frame for 750 ms and the event loop is mostly idle (at most
  20 s). It runs before every Bartender measurement, after warmup and after
  pairing, so late receipts, pre-key uploads and server notifications from
  setup do not land in the measured call.
- **No background WebAssembly compilation.** By default V8 first compiles each
  bridge function with its baseline compiler (Liftoff) and later recompiles hot
  ones with the optimizing compiler (TurboFan) on a background thread. Each
  recompilation allocates 0.1-1.3 MB of compiler memory, and it happens when
  the function crosses a call-count budget, which can be long after warmup: in
  a local loop of `createAuthenticationState`, recompilations still happened
  in rounds 23, 30 and 34 of 60. When one landed inside a measured call, the
  memory instrument counted it with no JS stack. This matches the DM 64B and
  pairing peaks that moved 2-3x between runs of the same commit while the
  code-attributed allocations stayed the same. A diagnostic CI run showed the
  same socket frame count in every call of a row and no GC inside the measured
  DM calls, which rules out traffic and GC timing as the source.
  The benchmark worker runs with `--no-liftoff` (set in `vitest.config.ts`
  and checked by `bench/setup.ts`), so each function is compiled once with
  TurboFan on its first call, during setup or warmup, and never again.
  Production code also ends up on TurboFan for hot functions, so steady-state
  results stay representative.
  WASM-to-JS import wrappers have a separate tiering budget. `--no-liftoff`
  does not prevent `Runtime_TierUpWasmToJSWrapper` from compiling one later.
  The worker also uses `--wasm-wrapper-tiering-budget=1` so a used wrapper
  reaches its optimized form on its first call. The setup guard requires both
  flags. On Node 24.22.0, an unchanged group callback with the original seven
  provider warmups allocated 254,076 bytes in the native wrapper compiler
  during its first measurement and none during its second. With the wrapper
  budget set to one, neither measurement allocated in that compiler. The
  callback, receipt assertions and quiet-start requirements were unchanged.
  These rows measure warmed code, including the first DM on a fresh session.
  They do not include cold process startup or its compiler cost.
- **Rows removed for noise.** Some rows still moved far more than any code
  change on identical commits, and were removed rather than left to raise
  false regressions:
  - _Idle after activity_ and _single idle session_ measured a one-second
    `setTimeout` window. Whether a server notification, timer or allocator
    trim landed inside it decided the result: simulation moved 1.2-1.9x and
    peak memory 9-46x (3 KB vs 148 KB) between runs of the same code.
  - _Resume session_ simulation alternated between ~60 ms and ~293 ms, and
    _fresh session_ pairing between 1.1 s and 1.4 s (memory 1.5-1.9 MB). Both
    include server-driven startup work (offline sync, pre-key and app-state
    traffic) that the client cannot hold constant from one run to the next.
  - The single 4 KiB DM peak memory moved between ~96 KB and ~167 KB. The
    16-message 4 KiB row covers the same path and stays within a few percent.
  - _First DM_ and the single 64 B DM keep only their simulation rows. The
    first DM's peak memory was bimodal across main runs of unchanged code
    (~164 KB or ~230-244 KB, with the same ~4,200 allocations), and the
    single 64 B DM moved between ~42 KB and ~48 KB. Total allocations barely
    changed, so the peak reflects how many socket write and persistence
    buffers happened to be live at the same moment, which the client does not
    control. Their simulation rows moved by at most 2.5% and 8%, and the
    16-message 64 B memory row stays within 3%.
- **No memory row for JS-heap-only work.** The memory instrument sees native
  allocations, not objects on the V8 heap. Rows that only build JS objects
  report a fixed 0.6-4 KB of V8 runtime bookkeeping: `protobuf decode` and
  `incoming decode and adapt` report the same ~12 allocations for 64 B and
  4 KiB payloads. One 128-656 B allocation came and went between runs of
  identical code, which CodSpeed reported as 10-100% changes (for example
  `protobuf decode` 1.9 KB → 1.5 KB on PR #189, which does not touch it).
  These rows skip memory mode with `test.skipIf(memoryMode)` and keep their
  simulation row: local `protobuf decode` and `incoming decode and adapt`,
  `Message.decode` (both), `WebMessageInfo.decode + toJSON`,
  `generateWAMessageFromContent`, `reduceBinaryNodeToDictionary`,
  `parse auth creds` and `event buffer`. Memory rows that allocate natively
  (encode buffers, store rows, Bartender rows) are unchanged.
  `auth/create fresh host state` also skips memory mode. One call allocates
  about 1 KB natively, the same size as the module-runner and V8 bookkeeping
  that lands in some calls: on one machine, unchanged `main` measured 1.1 KB
  and 1.6 KB, and PR #219 was flagged at 882 B -> 2,066 B without touching the
  auth code. Repeating the call 100 times still left an occasional 145 KB
  peak with no JS stack.

## Warmup and isolation

Local walltime rows request 32 warmup iterations and at least 100 ms. Bartender
walltime rows use fixed counts, with no duration-driven growth of message queues.
The CodSpeed simulation/memory runner independently executes seven optimization
warmups, then one measured invocation. Per-benchmark `beforeEach`/`afterEach` hooks run around every warmup and measured
invocation in both modes, keeping lifecycle setup and teardown outside measurement. Every first-DM
warmup has fresh clients; it warms code, not the session under test.

The runner uses one fork at a time, no file parallelism, and exposed GC. Fixed
payload widths avoid payload-size drift. Every E2E message body has a monotonically
increasing sequence to avoid mock deduplication. Delivery checks content, direction
and message ID. Receivers drain events immediately and do not retain a backlog.
Stores overwrite a bounded set of keys. Socket teardown precedes removal of auth
files. Each message and connection wait has a deadline; failures fail the run.

Warming reduces JIT and first-use effects; it cannot eliminate scheduling, GC,
network or randomized crypto variation. Read small async memory changes cautiously,
particularly when only one sample differs. The Rust reference suite also documents
async memory noise. No production allocator, cache policy or protocol behavior is
changed to improve benchmark stability.

## Running against Bartender

Use the same pinned private image and configuration as `.github/workflows/ci.yml`.
The CodSpeed workflow starts it automatically for same-repository PRs and `main`.
Fork PRs run the local suite but skip the private mock job. Never use
`pull_request_target` to execute benchmark code with secrets.

```sh
SOCKET_URL=wss://127.0.0.1:8080/ws/chat \
ADV_SECRET_KEY=AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA= \
NODE_TLS_REJECT_UNAUTHORIZED=0 LOG_LEVEL=silent \
codspeed run -m simulation -- npm run bench:e2e -- benchmarks/e2e/messaging.bench.ts
```

Repeat with `-m memory` for memory profiling. `SOCKET_URL` must point at a loopback
host, and the mock secret must match. The test-only TLS bypass is scoped to this
mock process. Never set it in an application or against a real account. No live
WhatsApp version fetch or production credentials are required.

## Reading memory results

CodSpeed reports CPU simulation and allocator memory as separate instruments.

The memory instrument tracks the Node allocator and process physical memory. V8
and WASM manage their own arenas, so malloc allocation counts are not JavaScript
object counts or Rust allocations within WASM linear memory. Pre-existing session
memory lies outside the operation's allocation window. Peak process memory includes
runtime and shared WASM overhead; it is not a per-session byte count.

References: [Vitest integration](https://codspeed.io/docs/benchmarks/nodejs/vitest),
[memory instrument](https://codspeed.io/docs/instruments/memory), and
[whatsapp-rust benchmarks](https://github.com/oxidezap/whatsapp-rust/blob/main/.github/workflows/codspeed.yml).
