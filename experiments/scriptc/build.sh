#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")/../.."
if [[ $(scriptc --version) != 0.5.0 ]]; then
	echo 'Install Scriptc 0.5.0 before building the bot.' >&2
	exit 1
fi

out="$PWD/.scriptc"
libnode="$out/toolchain/node_modules/@scriptc/libnode-linux-x64-gnu"
cache="${XDG_CACHE_HOME:-$HOME/.cache}"
mkdir -p "$cache" "$out"
stage=$(mktemp -d "$cache/baileyrs-scriptc.XXXXXX")
trap 'rm -rf -- "$stage"' EXIT

cp package.json package-lock.json "$stage/"
npm ci --prefix "$stage" --omit=dev --ignore-scripts
archive=$(npm pack --ignore-scripts --pack-destination "$stage" --silent)
package_dir="$stage/node_modules/@oxidezap/baileyrs"
mkdir -p "$package_dir"
tar -xf "$stage/$archive" -C "$package_dir" --strip-components=1
printf '{"name":"baileyrs-scriptc-bot","private":true,"type":"module"}\n' > "$stage/package.json"
cp experiments/scriptc/{bot.ts,reply.ts,socket.mjs} "$stage/"
sed "s|'../../src/index.ts'|'@oxidezap/baileyrs'|" experiments/scriptc/socket.d.mts > "$stage/socket.d.mts"

cd "$stage"
islands=./socket.mjs
binary=bot
if [[ ${1:-} == --mock ]]; then
	binary=mock-bot
	islands+=,./socket-runtime.mjs
	mv socket.mjs socket-runtime.mjs
	cat > socket.mjs <<'EOF'
export async function startBot(replyTo) {
    const { startBot } = await import('./socket-runtime.mjs')
    await startBot(replyTo, {
        waWebSocketUrl: 'wss://127.0.0.1:8080/ws/chat',
        dangerSkipCertChainVerify: true
    })
}
EOF
fi

scriptc build bot.ts --node-islands=auto \
	--node-island="$islands,@oxidezap/baileyrs,@oxidezap/whatsapp-rust-bridge,fs-native-extensions,long" \
	--libnode="$libnode" --no-keep-llvm -o "$out/$binary"
