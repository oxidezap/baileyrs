# Fully native Scriptc bot

The target is a ping-pong bot that compiles with `--node-islands=off` and
`--tier=static-only`, restores its on-disk session and passes a Bartender
round trip without loading Node. Scriptc can emit a binary with deferred
errors. Run the Bartender test to check the paths used by the bot.

On Linux x86-64 glibc, install clang and [Scriptc 0.5.1](https://github.com/vercel-labs/scriptc/releases/tag/v0.5.1).

```sh
npm ci --ignore-scripts
npm run build
bash experiments/scriptc/build.sh
```

Native builds stage the npm tarball with locked production dependencies and
omit optional media packages. The staged code uses the Linux OFD lock via
FFI, corrects the `long` BigInt parameter's JSDoc, and gives optional imports
literal specifiers. The published package keeps its regular loaders.

Run the lock on both runtimes and check that the kernel releases it after the
compiled holder is killed:

```sh
bash experiments/scriptc/build.sh --native-lock
node experiments/scriptc/native/check-lock.mjs
```

The native bridge stage embeds the original Rust WASM bytes and rewrites
JavaScript glue that the compiler rejects. It refreshes byte views when WASM
memory grows. It uses the known protobuf schema
without the namespace's synthetic unknown-child `Proxy` behavior. The bot
stage passes the bridge client through `wrapBridgeClient`, keeps a direct
`liveClient` reference in `core.js`, and resolves the fallback logger at
startup. It uses the host socket factory with the existing file-backed auth
store (wrapping `realOpenTmp` to call `FileHandle` methods directly and using
the portable `hexEncode` fallback in `bytes.js`). In `transport.js`, it replaces
the `WeakMap<WebSocket, AbortController>` with closure variables. The builder
presents baileyrs as local modules so Scriptc reports per-file errors. The
staged socket facade uses the locked `events` package. The copied enum and
protobuf declarations describe enums as runtime objects with literal values. The
staged Boom factory handles the string and empty constructors used by the bot.
The bridge probe checks SHA-256, signature verification, and protobuf reading.
Run it and the Boom probe separately:

```sh
bash experiments/scriptc/build.sh --bridge-probe && .scriptc/native-bridge-probe
bash experiments/scriptc/build.sh --native-boom && .scriptc/native-boom-smoke
```

## Bartender

Start the loopback Bartender service from the [CI workflow](../../.github/workflows/ci.yml).
Trust the mock service's self-signed certificate for the test processes. The
native test checks the process's mapped libraries after startup.

```sh
mkdir -p .scriptc
openssl s_client -connect 127.0.0.1:8080 -showcerts </dev/null 2>/dev/null | \
  openssl x509 -out .scriptc/bartender.pem
scriptc build experiments/scriptc/native/wss-smoke.ts --node-islands=off \
  --tier=static-only --no-keep-llvm -o .scriptc/native-wss-smoke
NODE_EXTRA_CA_CERTS="$PWD/.scriptc/bartender.pem" .scriptc/native-wss-smoke

bash experiments/scriptc/build.sh --native-mock && \
  SOCKET_URL=wss://127.0.0.1:8080/ws/chat NODE_EXTRA_CA_CERTS="$PWD/.scriptc/bartender.pem" \
  ADV_SECRET_KEY=AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA= \
  SCRIPTC_NATIVE_MOCK=1 SCRIPTC_DEFERRED_REPORT=all \
  node --test experiments/scriptc/ping-pong.test-e2e.ts
```

The hybrid comparison compiles the reply function and runs baileyrs, the
bridge and file auth in embedded Node:

```sh
npm install --prefix .scriptc/toolchain-0.5.1 --ignore-scripts --save-exact @scriptc/libnode-linux-x64-gnu@0.5.1
bash experiments/scriptc/build.sh --mock && \
  SOCKET_URL=wss://127.0.0.1:8080/ws/chat NODE_TLS_REJECT_UNAUTHORIZED=0 \
  ADV_SECRET_KEY=AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA= \
  node --test experiments/scriptc/ping-pong.test-e2e.ts
```

`bash experiments/scriptc/build.sh --hybrid` builds the hybrid bot for regular
use as `.scriptc/hybrid-bot`. On first pairing, set `PHONE_NUMBER` to your
number with country code and digits only. The bot saves its session in `auth/`.
Keep the libnode pack at its build path.
