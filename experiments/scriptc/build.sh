#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")/../.."
mode=${1:---native}
case "$mode" in
	--native|--native-mock|--native-lock|--native-boom|--bridge-probe|--hybrid|--mock) ;;
	*) echo 'Usage: build.sh [--native|--native-mock|--native-lock|--native-boom|--bridge-probe|--hybrid|--mock]' >&2; exit 1 ;;
esac
version=0.5.1
if [[ $(scriptc --version) != "$version" ]]; then
	echo "Install Scriptc $version before building the bot." >&2
	exit 1
fi

out="$PWD/.scriptc"
native_sources="$PWD/experiments/scriptc/native"
libnode="$out/toolchain-$version/node_modules/@scriptc/libnode-linux-x64-gnu"
cache="${XDG_CACHE_HOME:-$HOME/.cache}"
mkdir -p "$cache" "$out"
stage=$(mktemp -d "$cache/baileyrs-scriptc.XXXXXX")
trap 'rm -rf -- "$stage"' EXIT

cp package.json package-lock.json "$stage/"
install_args=(--omit=dev --ignore-scripts)
if [[ $mode == --native* || $mode == --bridge-probe ]]; then
	install_args+=(--omit=optional)
fi
npm ci --prefix "$stage" "${install_args[@]}"
archive=$(npm pack --ignore-scripts --pack-destination "$stage" --silent)
package_dir="$stage/node_modules/@oxidezap/baileyrs"
mkdir -p "$package_dir"
tar -xf "$stage/$archive" -C "$package_dir" --strip-components=1
printf '{"name":"baileyrs-scriptc-bot","private":true,"type":"module"}\n' > "$stage/package.json"
cp experiments/scriptc/{bot.ts,socket.mjs,socket.d.mts} "$stage/"

cd "$stage"
if [[ $mode == --bridge-probe ]]; then
	cp "$native_sources/bridge-probe.ts" .
	node "$native_sources/prepare.mjs" --bridge-probe
	scriptc build bridge-probe.ts --node-islands=off --tier=static-only --npm-static=@oxidezap/whatsapp-rust-bridge... \
		--no-keep-llvm -o "$out/native-bridge-probe"
	exit
fi

islands=./socket.mjs
binary=hybrid-bot
if [[ $mode == --mock || $mode == --native-mock ]]; then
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

if [[ $mode == --native* ]]; then
	cp "$native_sources"/{lock.d.ts,ffi.json} .
	clang -O2 -c "$native_sources/lock.c" -o lock.o
	ar rcs lock.a lock.o
	entry=bot.ts
	binary=native-bot
	if [[ $mode == --native-mock ]]; then
		binary=native-mock-bot
	elif [[ $mode == --native-lock ]]; then
		entry=lock-smoke.ts
		binary=native-lock-smoke
		cp "$native_sources/$entry" .
	elif [[ $mode == --native-boom ]]; then
		entry=boom-smoke.mjs
		binary=native-boom-smoke
		cp "$native_sources/$entry" .
	fi
	node "$native_sources/prepare.mjs" "$entry" "$mode"
	if [[ $mode == --native-boom ]]; then
		cp "$package_dir/lib/Utils/boom.js" boom-native.mjs
	fi
	scriptc build "$entry" --node-islands=off --tier=static-only \
		--npm-static=@oxidezap/whatsapp-rust-bridge...,long,events \
		--ffi ffi.json --no-keep-llvm -o "$out/$binary"
	exit
fi

scriptc build bot.ts --node-islands=auto \
	--node-island="$islands,@oxidezap/baileyrs,@oxidezap/whatsapp-rust-bridge,fs-native-extensions,long" \
	--libnode="$libnode" --no-keep-llvm -o "$out/$binary"
