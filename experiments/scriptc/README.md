# Scriptc ping-pong bot

Scriptc compiles the reply function. Baileyrs and its dependencies run in
embedded Node. The bot replies `pong` to `ping` and saves its session in `auth/`.

On Linux x86-64 glibc, install clang and [Scriptc 0.5.1](https://github.com/vercel-labs/scriptc/releases/tag/v0.5.1).

```sh
npm ci --ignore-scripts
npm run build
npm install --prefix .scriptc/toolchain-0.5.1 --ignore-scripts --save-exact @scriptc/libnode-linux-x64-gnu@0.5.1
bash experiments/scriptc/build.sh
PHONE_NUMBER=1234567890 .scriptc/bot
```

For the first pairing, use your phone number with country code and digits only.
Keep the libnode pack at its build path. On Node 24, the same bot runs with
`PHONE_NUMBER=1234567890 node experiments/scriptc/bot.ts` after `npm run build`.

Start the loopback Bartender service from the [CI workflow](../../.github/workflows/ci.yml)
to test session restoration and a round trip with a second client.

```sh
bash experiments/scriptc/build.sh --mock
SOCKET_URL=wss://127.0.0.1:8080/ws/chat NODE_TLS_REJECT_UNAUTHORIZED=0 \
  ADV_SECRET_KEY=AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA= \
  node --test experiments/scriptc/ping-pong.test-e2e.ts
```
