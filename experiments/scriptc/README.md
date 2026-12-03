# Scriptc 0.5.0 ping-pong bot

The bot replies `pong` to incoming `ping` messages and stores its session in
`auth/` under the working directory. The executable compiles the reply logic
with Scriptc and runs baileyrs, the Rust/WASM bridge, and file auth in embedded
Node 24.22.1.

## Run on Node

Use Node 24 for the checks below. Set `PHONE_NUMBER` to your own number with
country code and digits only for first-time pairing.

```sh
npm ci --ignore-scripts
npm run build
PHONE_NUMBER=1234567890 node experiments/scriptc/bot.ts
```

## Build on Linux x86-64 glibc

Install [Scriptc 0.5.0](https://github.com/vercel-labs/scriptc/releases/tag/v0.5.0)
and clang. After `npm ci --ignore-scripts` and `npm run build`, run:

```sh
npm install --prefix .scriptc/toolchain --ignore-scripts --save-exact \
  @scriptc/libnode-linux-x64-gnu@0.5.0
bash experiments/scriptc/build.sh
PHONE_NUMBER=1234567890 .scriptc/bot
```

The executable uses the libnode pack at its build path. The builder installs
production dependencies from the lockfile in a temporary directory on disk
and packs the current checkout's baileyrs build. The tested executable was 36 MiB.

## Verify against Bartender

Start the loopback Bartender service from the [CI workflow](../../.github/workflows/ci.yml).
The same test checks both bot variants. The Scriptc variant reopens the paired
bot's session from disk and waits for Bartender's startup history before sending
`ping` from a second client. It verifies `pong` and its sender. The mock build
targets `127.0.0.1:8080` and uses the test-only certificate configuration.

```sh
SOCKET_URL=wss://127.0.0.1:8080/ws/chat NODE_TLS_REJECT_UNAUTHORIZED=0 \
  ADV_SECRET_KEY=AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA= \
  node --test experiments/scriptc/ping-pong.test-e2e.ts

bash experiments/scriptc/build.sh --mock
SOCKET_URL=wss://127.0.0.1:8080/ws/chat NODE_TLS_REJECT_UNAUTHORIZED=0 \
  ADV_SECRET_KEY=AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA= \
  SCRIPTC_MOCK_BOT=.scriptc/mock-bot node --test experiments/scriptc/ping-pong.test-e2e.ts
```

## Compiler limits

Compiling the baileyrs source directly with Node islands disabled still fails.
Scriptc rejects `ExpiringLruMap` specializations, bridge event record shapes,
and the file-auth locking addon. Moving only the bridge and file-lock addon
into embedded Node leaves errors in the rest of the baileyrs graph.

This standalone probe checks a full SHA-256 digest through the bridge 0.27.1 WASM:

```sh
scriptc build experiments/scriptc/bridge.ts --node-islands=explicit \
  --node-island=@oxidezap/whatsapp-rust-bridge \
  --libnode=.scriptc/toolchain/node_modules/@scriptc/libnode-linux-x64-gnu \
  --no-keep-llvm -o .scriptc/bridge-smoke
.scriptc/bridge-smoke
```

The [earlier PR checkpoint](https://github.com/oxidezap/baileyrs/pull/176#issuecomment-6562285500)
records the Scriptc 0.4 experiments and compiler patches.
