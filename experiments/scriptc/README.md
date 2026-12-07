# Fully native Scriptc bot

The target is a ping-pong bot that compiles with `--node-islands=off` and
`--tier=static-only`. It must restore its on-disk session and pass a Bartender
round trip without loading Node. The full native build is currently blocked.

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
JavaScript glue that the compiler rejects. It uses the known protobuf schema
without the namespace's synthetic unknown-child `Proxy` behavior. The bot
stage also generates direct wrappers for the declared bridge methods and
resolves the fallback logger at startup. The bridge itself can be tested
separately with a SHA-256 check:

```sh
bash experiments/scriptc/build.sh --bridge-probe && .scriptc/native-bridge-probe
```

## Bartender

Start the loopback Bartender service from the [CI workflow](../../.github/workflows/ci.yml).
The native test checks the process's mapped libraries after startup.

```sh
bash experiments/scriptc/build.sh --native-mock && \
  SOCKET_URL=wss://127.0.0.1:8080/ws/chat NODE_TLS_REJECT_UNAUTHORIZED=0 \
  ADV_SECRET_KEY=AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA= \
  SCRIPTC_NATIVE_MOCK=1 node --test experiments/scriptc/ping-pong.test-e2e.ts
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
