# Fully native Scriptc bot

The target is a ping-pong bot that compiles with `--node-islands=off` and
`--tier=static-only`. It must restore its on-disk session and pass a Bartender
ping/pong round trip without loading Node. The full native build is currently blocked.

On Linux x86-64 glibc, install clang and [Scriptc 0.5.1](https://github.com/vercel-labs/scriptc/releases/tag/v0.5.1).

```sh
npm ci --ignore-scripts
npm run build
bash experiments/scriptc/build.sh
```

The hybrid build is a comparison point. It compiles the reply function and
runs baileyrs, the bridge and file auth in embedded Node.

```sh
npm install --prefix .scriptc/toolchain-0.5.1 --ignore-scripts --save-exact @scriptc/libnode-linux-x64-gnu@0.5.1
bash experiments/scriptc/build.sh --hybrid
PHONE_NUMBER=1234567890 .scriptc/hybrid-bot
```

Use your phone number with country code and digits only on first pairing.
The bot saves its session in `auth/`. Keep the libnode pack at its build path.
For a hybrid round trip, start the loopback Bartender service from the
[CI workflow](../../.github/workflows/ci.yml) and run:

```sh
bash experiments/scriptc/build.sh --mock
SOCKET_URL=wss://127.0.0.1:8080/ws/chat NODE_TLS_REJECT_UNAUTHORIZED=0 \
  ADV_SECRET_KEY=AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA= \
  node --test experiments/scriptc/ping-pong.test-e2e.ts
```
