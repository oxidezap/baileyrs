#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")/../.."
mode=${1:---native}
case "$mode" in
	--native|--hybrid|--mock) ;;
	*) echo 'Usage: build.sh [--native|--hybrid|--mock]' >&2; exit 1 ;;
esac
version=0.5.1
if [[ $(scriptc --version) != "$version" ]]; then
	echo "Install Scriptc $version before building the bot." >&2
	exit 1
fi

out="$PWD/.scriptc"
libnode="$out/toolchain-$version/node_modules/@scriptc/libnode-linux-x64-gnu"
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
cp experiments/scriptc/{bot.ts,socket.mjs,socket.d.mts} "$stage/"

cd "$stage"
if [[ $mode == --native ]]; then
	scriptc build bot.ts --node-islands=off --tier=static-only --npm-static=@oxidezap/baileyrs... \
		--no-keep-llvm -o "$out/native-bot"
	exit
fi

islands=./socket.mjs
binary=hybrid-bot
if [[ $mode == --mock ]]; then
	binary=mock-bot
	islands+=,./socket-runtime.mjs
	mv socket.mjs socket-runtime.mjs
	cat > socket.mjs <<'EOF'
export async function startBot(replyTo) {
    const { startBot } = await import('./socket-runtime.mjs')
    const url = new URL('wss://127.0.0.1:8080/ws/chat')
    await startBot(replyTo, {
        waWebSocketUrl: url,
        additionalStaticMediaHosts: [url.host],
        dangerSkipCertChainVerify: true
    })
}
EOF
fi

scriptc build bot.ts --node-islands=auto \
	--node-island="$islands,@oxidezap/baileyrs,@oxidezap/whatsapp-rust-bridge,fs-native-extensions,long" \
	--libnode="$libnode" --no-keep-llvm -o "$out/$binary"
