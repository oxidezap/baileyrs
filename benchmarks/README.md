# Performance benchmarks

Use Node 24 to match CI. The benchmark toolchain supports Node `^22.12.0 || ^24.0.0 || >=26.0.0`. The published library requires Node 22.3 or later.

```sh
npm ci --ignore-scripts
npm run typecheck:bench
npm run bench
```

For instrumented runs, authenticate the [CodSpeed CLI](https://codspeed.io/docs/cli) first.

```sh
codspeed run -m simulation -- npm run bench
codspeed run -m memory -- npm run bench
```

CLI 5.6.3 accepts [`--skip-upload`](https://github.com/CodSpeedHQ/codspeed/blob/v5.6.3/src/cli/shared.rs) for local validation without an account. First use can download instruments or system tools even with `--skip-upload`. Run setup online so those dependencies are installed or cached before disconnecting. CI runs separate jobs for simulation and memory, with `main` as the comparison baseline.

## What each row measures

| Rows                    | Measured work                                                                                 |
| ----------------------- | --------------------------------------------------------------------------------------------- |
| Local outgoing          | Public message envelope and protobuf serialization                                            |
| Local incoming          | Protobuf decode and bridge metadata adaptation                                                |
| Local encode and decode | Protobuf facade                                                                               |
| Auth                    | Fresh credential mirror and host store hydration                                              |
| Host store              | Write and defensive-copy read, repeated 100 times for a single row or 10 for a 32-row batch   |
| First DM                | First send through delivery, including Signal session setup                                   |
| Steady DM               | Send through receiver event and sender receipt                                                |
| Burst                   | 16 sequential sends through delivery receipts                                                 |
| Group burst             | Warmed sender-key send to two members through delivery and receipts, 16 sequential roundtrips |

The [microbenchmarks](../bench) also cover JIDs, nodes, BufferJSON, message helpers, polls and batched bridge events. Local rows isolate JavaScript and store paths. Bartender rows include both client endpoints, ACKs and receipts in the same Node process. The mock server runs separately.

## Warmup and isolation

The runner uses one worker, exposed GC and fixed payload widths. [Local walltime settings](options.ts) request 32 warmup iterations and at least 100 ms. Bartender uses fixed counts. CodSpeed runs seven optimization warmups before one measured call, with setup and teardown outside that call. First-DM warmups use fresh clients.

Small rows batch operations so a cold page or GC does not dominate one sample. The reported value covers the batch. A Bartender roundtrip waits for every recipient event and delivery receipt. Before measuring, `settle()` waits up to 20 seconds for 750 ms without socket traffic and a mostly idle event loop.

The [benchmark worker](../vitest.config.ts) uses `--no-liftoff` and `--wasm-wrapper-tiering-budget=1` to move Wasm function and import-wrapper compilation into setup or warmup. Default background compilation had inflated memory results on identical builds. The suite measures warmed code, including the first DM on a fresh session.

Idle and pairing rows were dropped because timers and startup traffic dominated the results. Single-message Bartender memory readings were also noisy, so use burst rows for that comparison. The group row reported peaks of about 39 KB and about 102 KB for unchanged code, which is why it measures 16 roundtrips. Rows that mainly allocate on the JS heap, including protobuf decode and fresh auth state, skip memory mode and keep simulation.

## Running against Bartender

Use the private image and configuration pinned in [CI](../.github/workflows/ci.yml). Use a fresh mock per suite file to isolate accounts, devices and Signal state. The [CodSpeed workflow](../.github/workflows/codspeed.yml) runs the mock on `main` and same-repository PRs. Forks run the local suite without the private mock or its secrets. Never use `pull_request_target` to run benchmark code with secrets.

```sh
SOCKET_URL=wss://127.0.0.1:8080/ws/chat \
ADV_SECRET_KEY=AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA= \
NODE_TLS_REJECT_UNAUTHORIZED=0 LOG_LEVEL=silent \
codspeed run -m simulation -- npm run bench:e2e -- benchmarks/e2e/messaging.bench.ts
```

Use `-m memory` for memory measurements. Match the mock secret and use the TLS bypass only for the loopback test process, never in an application or with a real account.

## Reading memory results

The [memory instrument](https://codspeed.io/docs/instruments/memory) measures native allocations and process memory. Its allocation count excludes objects on the V8 heap and individual allocations inside Wasm linear memory. The measured operation excludes pre-existing session allocations. Process peaks include shared runtime and Wasm overhead, so compare matched workloads before drawing per-session conclusions.
