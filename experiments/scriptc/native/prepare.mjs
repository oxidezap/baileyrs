import { existsSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

function patch(path, before, after) {
	const source = readFileSync(path, 'utf8')
	if (source.split(before).length !== 2) throw new Error(`Unexpected source in ${path}`)
	writeFileSync(path, source.replace(before, after))
}

function prepareBot(entry) {
	writeFileSync(entry, `/// <reference path="./lock.d.ts" />\n${readFileSync(entry, 'utf8')}`)
	const fileLock = 'node_modules/@oxidezap/baileyrs/lib/Utils/process-file-lock.js'
	patch(
		fileLock,
		"import { join } from 'node:path';",
		`import { join } from 'node:path';
import { getSystemErrorName } from 'node:util';
function tryLock(fd) {
    const result = scriptcTryOfdLock(fd);
    if (result < 0) {
        const code = getSystemErrorName(result);
        throw Object.assign(new Error(code + ': tryLock'), { code, errno: result });
    }
    return result === 1;
}`
	)
	patch(fileLock, "    const { tryLock } = await import('fs-native-extensions');\n", '')
	patch(
		'node_modules/long/index.js',
		'@param {number} value The big integer value',
		'@param {bigint} value The big integer value'
	)

	const media = 'node_modules/@oxidezap/baileyrs/lib/Runtime/node-media.js'
	patch(media, 'const nodeProcess = globalThis.process;\nif (nodeProcess)', 'if (typeof process !== "undefined")')
	for (const [name, specifier] of Object.entries({
		bridge: '@oxidezap/whatsapp-rust-bridge',
		jimp: 'jimp',
		sharp: 'sharp',
		audio: 'audio-decode',
		metadata: 'music-metadata'
	})) {
		patch(media, `import(__rewriteRelativeImportExtension(${name}Package))`, `import(${JSON.stringify(specifier)})`)
	}
	patch(
		'node_modules/@oxidezap/baileyrs/lib/Utils/link-preview.js',
		"import(__rewriteRelativeImportExtension('link-preview-js'))",
		"import('link-preview-js')"
	)

	for (const [module, loader, peer] of [
		['logger', 'loadPinoPeer', 'pino'],
		['boom', 'loadBoomPeer', '@hapi/boom']
	]) {
		if (existsSync(`node_modules/${peer}`)) throw new Error(`Unexpected optional peer ${peer} in the native stage`)
		const path = `node_modules/@oxidezap/baileyrs/lib/Utils/${module}.js`
		patch(path, "import { loadOptionalPeer } from './optional-peer.js';\n", '')
		patch(path, `const ${loader} = () => loadOptionalPeer('${peer}');`, `const ${loader} = () => undefined;`)
	}

	const long = 'node_modules/@oxidezap/baileyrs/lib/Runtime/long.js'
	const source = readFileSync(long, 'utf8')
	if (!source.includes('cached = loadCjsLongConstructor() ?? LongESM;')) throw new Error(`Unexpected source in ${long}`)
	writeFileSync(long, "import Long from 'long';\nexport const getLongConstructor = () => Long;\nexport default Long;\n")

	const proto = 'node_modules/@oxidezap/baileyrs/lib/Compatibility/proto-runtime.js'
	const protoSource = readFileSync(proto, 'utf8')
	const base64Start = protoSource.indexOf('const nodeBytesFromBase64 = ')
	const base64End = protoSource.indexOf('\n};', base64Start)
	if (
		base64Start < 0 ||
		base64End < 0 ||
		!protoSource.slice(base64Start, base64End).includes("getBuiltinModule?.('buffer')")
	) {
		throw new Error(`Unexpected source in ${proto}`)
	}
	writeFileSync(
		proto,
		`import { Buffer } from 'node:buffer';\n${protoSource.slice(0, base64Start)}const nodeBytesFromBase64 = value => Buffer.from(value, 'base64');${protoSource.slice(base64End + 3)}`
	)
	patch(
		'node_modules/@oxidezap/baileyrs/lib/Utils/use-bridge-store.js',
		"const realOpenTmp = async (tmpPath) => open(tmpPath, 'wx', 0o600);",
		`const realOpenTmp = async (tmpPath) => {
    const h = await open(tmpPath, 'wx', 0o600);
    return {
        writeFile: value => h.writeFile(value),
        sync: () => h.sync(),
        close: () => h.close()
    };
};`
	)
}

function prepareHost(mode) {
	const path = mode === '--native-mock' ? 'socket-runtime.mjs' : 'socket.mjs'
	const source = readFileSync(path, 'utf8')
	const legacy = `\tconst { makeWASocket, useMultiFileAuthState } = await import('@oxidezap/baileyrs')\n\tconst { state } = await useMultiFileAuthState('auth')`
	if (source.split(legacy).length !== 2) throw new Error(`Unexpected source in ${path}`)
	writeFileSync(
		path,
		`import '@oxidezap/whatsapp-rust-bridge'
import { createAuthenticationState, makeWASocket } from './baileyrs/host-surface.js'
import { projectNativeStore } from './baileyrs/Compatibility/legacy-store/native-projection.js'
import { useBridgeStore } from './baileyrs/Utils/use-bridge-store.js'
${source.replace(
	legacy,
	`\tconst store = await useBridgeStore('auth')
	const state = await createAuthenticationState(store)
	const auth = { ...state, keys: projectNativeStore(store, state.creds) }`
)}`
	)

	const lib = 'node_modules/@oxidezap/baileyrs/lib'
	patch(
		path,
		'\tconst sock = makeWASocket({ ...config, auth: state })',
		`\tconst openSocket = /** @type {(options: unknown) => ReturnType<typeof makeWASocket>} */ (
		/** @type {unknown} */ (makeWASocket)
	)
	const sock = openSocket({ ...config, auth })`
	)
	patch(
		`${lib}/Runtime/stream.js`,
		"const builtinLoader = globalThis.process?.getBuiltinModule;\nconst nodeStream = builtinLoader?.('node:stream');\nconst NodeReadable = nodeStream?.Readable;",
		"import { Readable as NodeReadable } from 'node:stream';"
	)

	const browser = `${lib}/Utils/browser-utils.js`
	const browserSource = readFileSync(browser, 'utf8')
	writeFileSync(browser, `import * as nativeOs from 'node:os';\n${browserSource}`)
	patch(browser, "value?.getBuiltinModule?.('os')?.platform?.()", 'nativeOs.platform()')
	patch(browser, "globalThis.process?.getBuiltinModule?.('os')", 'nativeOs')
	patch(`${lib}/Socket/bridge-client-owner.js`, 'Promise.all(pendingReleases)', 'Promise.all([...pendingReleases])')
	const transport = `${lib}/Socket/transport.js`
	patch(transport, '    const abortControllers = new WeakMap();', '    let wsCtrl;\n    let disconnectCtrl;')
	patch(
		transport,
		"            disconnectTarget = ws;\n            const newWs = new WebSocket(url);\n            newWs.binaryType = 'arraybuffer';\n            ws = newWs;\n            const ctrl = new AbortController();\n            abortControllers.set(newWs, ctrl);",
		"            disconnectTarget = ws;\n            disconnectCtrl = wsCtrl;\n            const newWs = new WebSocket(url);\n            newWs.binaryType = 'arraybuffer';\n            ws = newWs;\n            const ctrl = new AbortController();\n            wsCtrl = ctrl;"
	)
	patch(
		transport,
		'            const toClose = disconnectTarget ?? ws;\n            if (toClose === ws)\n                ws = undefined;\n            disconnectTarget = undefined;',
		'            const toClose = disconnectTarget ?? ws;\n            const toAbort = toClose === disconnectTarget ? disconnectCtrl : wsCtrl;\n            if (toClose === ws) {\n                ws = undefined;\n                wsCtrl = undefined;\n            }\n            if (toClose === disconnectTarget) {\n                disconnectTarget = undefined;\n                disconnectCtrl = undefined;\n            }'
	)
	patch(`${lib}/Socket/transport.js`, 'abortControllers.get(toClose)?.abort();', 'toAbort?.abort();')
	patch(
		`${lib}/Runtime/bytes.js`,
		"    const hexSlice = globalThis.Buffer\n        ?.prototype?.hexSlice;\n    if (typeof hexSlice === 'function')\n        return hexSlice.call(bytes, 0, bytes.length);\n",
		''
	)
}

async function prepareEnums() {
	const ts = (await import('typescript-compat-auditor')).default
	for (const file of [
		'node_modules/@oxidezap/baileyrs/lib/Compatibility/public-api/enum-types.d.ts',
		'node_modules/@oxidezap/baileyrs/lib/WAProto/runtime.d.ts',
		'node_modules/@oxidezap/whatsapp-rust-bridge/dist/proto-types.d.ts'
	]) {
		const source = readFileSync(file, 'utf8')
		const ast = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true)
		const edits = []
		function visit(node) {
			if (ts.isEnumDeclaration(node)) {
				const name = node.name.text
				const values = node.members.map(member => {
					if (!ts.isIdentifier(member.name) || !member.initializer)
						throw new Error('Unexpected enum member in ' + file + ': ' + member.getText(ast))
					return [member.name.text, member.initializer.getText(ast)]
				})
				const type = values.map(([, value]) => value).join(' | ')
				const properties = values.map(([key, value]) => `readonly ${key}: ${value};`).join(' ')
				const members = values.map(([key, value]) => `type ${key} = ${value};`).join(' ')
				const exported = ts.getModifiers(node)?.some(modifier => modifier.kind === ts.SyntaxKind.ExportKeyword)
				const prefix = exported ? 'export ' : ''
				const declaration = exported ? 'export declare ' : ''
				const replacement = `${prefix}type ${name} = ${type}; ${declaration}const ${name}: { ${properties} }; ${declaration}namespace ${name} { ${members} }`
				edits.push([node.getStart(ast), node.end, replacement])
				return
			}
			ts.forEachChild(node, visit)
		}
		visit(ast)
		if (!edits.length) throw new Error('No enums in ' + file)
		let code = source
		for (const [start, end, replacement] of edits.toReversed())
			code = code.slice(0, start) + replacement + code.slice(end)
		writeFileSync(file, code)
	}
}

function prepareEmitter() {
	const path = 'node_modules/@oxidezap/baileyrs/lib/Compatibility/websocket-client.js'
	patch(path, "import { EventEmitter } from 'events';", "import EventEmitter from 'events/events.js';")
	const source = readFileSync(path, 'utf8')
	writeFileSync(
		path,
		source
			.replaceAll(
				/\bsuper\.(\w+)\(([^\n]*?)\)/g,
				(_, method, args) => `EventEmitter.prototype.${method}.call(this${args ? `, ${args}` : ''})`
			)
			.replace(
				'EventEmitter.prototype.listenerCount.call(this, eventName, listener)',
				'listener === undefined ? EventEmitter.prototype.listenerCount.call(this, eventName) : this.listeners(eventName).filter(candidate => candidate === listener).length'
			)
	)
}

async function prepareBridge() {
	const dist = 'node_modules/@oxidezap/whatsapp-rust-bridge/dist'
	const bridge = `${dist}/bridge.js`
	patch(
		bridge,
		'return Function($(e,t))',
		'{if($(e,t)!=="return this")throw new Error("Unsupported Function body");return function(){return globalThis}}'
	)
	patch(
		bridge,
		'function(e){return(pe+=e.length)>=le&&((ue=new TextDecoder("utf-8",{ignoreBOM:!0})).decode(),pe=e.length),ue.decode(e)}',
		'function(e){pe+=e.length;if(pe>=le){ue=new TextDecoder("utf-8",{ignoreBOM:!0});ue.decode();pe=e.length}return ue.decode(e)}'
	)
	patch(
		bridge,
		'"encodeInto"in fe||(fe.encodeInto=function(e,t){let i=fe.encode(e);return t.set(i),{read:e.length,written:i.length}});',
		'if(!("encodeInto"in fe))throw Error("TextEncoder.encodeInto is required");'
	)
	patch(bridge, 'function(e,t,i,n){return Array.of(e,t,i,n)}', 'function(e,t,i,n){return [e,t,i,n]}')
	patch(
		bridge,
		'if(({lo:e,hi:t}=function(e,t){return{lo:e>>>0,hi:t>>>0}}(e,t)),t<=2097151)',
		'e=e>>>0;t=t>>>0;if(t<=2097151)'
	)
	patch(bridge, 'let t,i=new e.TextEncoder,n=new e.TextDecoder', 'let t,i=new TextEncoder,n=new TextDecoder')
	patch(bridge, 't=new e.TextDecoder("utf-8",{fatal:!0})', 't=new TextDecoder("utf-8",{fatal:!0})')
	patch(bridge, 'let a=String.prototype.isWellFormed;a&&(o.checkUtf8=e=>a.call(e)),function(e)', 'void function(e)')
	patch(bridge, 'null!==te&&0!==te.byteLength', 'null!==te&&te.buffer===ge.memory.buffer')
	patch(
		bridge,
		'null===Q||!0===Q.buffer.detached||void 0===Q.buffer.detached&&Q.buffer!==ge.memory.buffer',
		'null===Q||Q.buffer!==ge.memory.buffer'
	)
	patch(
		bridge,
		'i.encodeInto&&(o.encodeUtf8Into=i.encodeInto.bind(i))',
		'o.encodeUtf8Into=(text,dst)=>i.encodeInto(text,dst)'
	)
	// The native process can use the bridge's portable UTF-8 decoder.
	patch(bridge, 'pt=lt?globalThis.Buffer:void 0', 'pt=void 0')

	// The native profile uses the generated schema without synthetic future message types.
	const ts = (await import('typescript-compat-auditor')).default
	const source = readFileSync(bridge, 'utf8')
	const ast = ts.createSourceFile(bridge, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS)
	if (ast.parseDiagnostics.length) throw new Error(`Invalid staged bridge: ${ast.parseDiagnostics[0].messageText}`)
	const proxies = []
	function visit(node) {
		if (ts.isNewExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'Proxy')
			proxies.push(node)
		ts.forEachChild(node, visit)
	}
	visit(ast)
	const [proxy] = proxies
	if (
		proxies.length !== 1 ||
		!ts.isArrowFunction(proxy.parent) ||
		proxy.arguments?.[0].getText(ast) !== proxy.parent.parameters[0].name.getText(ast)
	)
		throw new Error('Unexpected bridge Proxy')
	patch(bridge, proxy.getText(ast), proxy.arguments[0].getText(ast))

	const wasm = readFileSync(`${dist}/whatsapp_rust_bridge_bg.wasm`).toString('base64')
	patch(
		`${dist}/index.js`,
		'import{readFileSync as j}from"node:fs";var rr=new URL("whatsapp_rust_bridge_bg.wasm",import.meta.url),mr=j(rr);',
		`var mr=Buffer.from(${JSON.stringify(wasm)},"base64");`
	)
}

async function prepareStaticRuntime() {
	const core = 'node_modules/@oxidezap/baileyrs/lib/Socket/core.js'
	patch(core, '    function getClient() {', '    let liveClient;\n    function getClient() {')
	patch(
		core,
		'        if (initialized) {\n            const ready = owner.peek();\n            if (ready)\n                return Promise.resolve(wrapBridgeClient(ready));\n        }',
		'        if (initialized) {\n            const ready = liveClient;\n            if (ready)\n                return Promise.resolve(ready);\n        }'
	)
	patch(
		core,
		"            const built = owner.peek();\n            if (!built)\n                throw new Boom('Client not initialized', { statusCode: 500 });\n            return wrapBridgeClient(built);",
		"            const built = liveClient;\n            if (!built)\n                throw new Boom('Client not initialized', { statusCode: 500 });\n            return built;"
	)
	patch(
		core,
		'        if (!owner.adopt(created))\n            return owner.settled();',
		'        if (!owner.adopt(created))\n            return owner.settled();\n        liveClient = created;'
	)
	const boundary = 'node_modules/@oxidezap/baileyrs/lib/Socket/bridge-error-boundary.js'
	const source = readFileSync(boundary, 'utf8')
	const wrap = source.indexOf('export const wrapBridgeClient = ')
	if (wrap < 0 || !source.includes('const wrapped = new Proxy(client, {'))
		throw new Error(`Unexpected source in ${boundary}`)
	writeFileSync(boundary, `${source.slice(0, wrap)}export const wrapBridgeClient = client => client;\n`)

	const logger = 'node_modules/@oxidezap/baileyrs/lib/Utils/logger.js'
	const loggerSource = readFileSync(logger, 'utf8')
	const deferred = loggerSource.indexOf('const createDeferredLogger = ')
	if (deferred < 0 || !loggerSource.includes('export default createDeferredLogger();'))
		throw new Error(`Unexpected source in ${logger}`)
	writeFileSync(logger, `${loggerSource.slice(0, deferred)}export default resolveRootLogger();\n`)
}

async function prepareBoom() {
	const ts = (await import('typescript-compat-auditor')).default
	const lib = 'node_modules/@oxidezap/baileyrs/lib'
	const path = `${lib}/Utils/boom.js`
	const source = readFileSync(path, 'utf8')
	const start = source.indexOf('class FallbackBoom extends Error {')
	const end = source.indexOf('/** Local `isBoom`', start)
	const exports = source.indexOf('const loadBoomPeer =', end)
	if (start < 0 || end < 0 || exports < 0) throw new Error(`Unexpected source in ${path}`)
	writeFileSync(
		path,
		`${source.slice(0, start)}export function createBoom(messageOrError, options = {}) {
    if (messageOrError !== undefined && typeof messageOrError !== 'string') {
        throw new TypeError('The staged Boom factory takes a message string');
    }
    const { statusCode = 500, data = null, ctor = createBoom } = options;
    const error = new Error(messageOrError ?? undefined);
    if (typeof Error.captureStackTrace === 'function') Error.captureStackTrace(error, ctor);
    error.data = data ?? null;
    const initialized = initializeBoom(error, statusCode);
    Object.defineProperty(initialized, 'typeof', { value: ctor });
    if (options.decorate) Object.assign(initialized, options.decorate);
    return initialized;
}
${source.slice(end, exports)}export { createBoom as Boom, isBoomFallback as isBoom, boomifyFallback as boomify };\n`
	)
	const declarations = `${lib}/Utils/boom.d.ts`
	writeFileSync(
		declarations,
		`${readFileSync(declarations, 'utf8')}\nexport declare function createBoom<Data = unknown>(message?: string, options?: BoomOptions<Data>): Boom<Data>;\n`
	)

	for (const entry of readdirSync(lib, { recursive: true, withFileTypes: true })) {
		if (!entry.isFile() || !entry.name.endsWith('.js')) continue
		const file = join(entry.parentPath, entry.name)
		let code = readFileSync(file, 'utf8')
		if (!/import \{ Boom \} from ['"].*boom\.js['"]/.test(code)) continue
		const ast = ts.createSourceFile(file, code, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS)
		const edits = []
		let needsPredicate = false
		function visit(node) {
			if (ts.isNewExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'Boom') {
				edits.push({ start: node.getStart(ast), end: node.expression.getStart(ast), value: '' })
			}
			if (
				ts.isBinaryExpression(node) &&
				node.operatorToken.kind === ts.SyntaxKind.InstanceOfKeyword &&
				ts.isIdentifier(node.right) &&
				node.right.text === 'Boom'
			) {
				needsPredicate = true
				edits.push({ start: node.getStart(ast), end: node.end, value: `isNativeBoom(${node.left.getText(ast)})` })
			}
			ts.forEachChild(node, visit)
		}
		visit(ast)
		for (const edit of edits.toSorted((a, b) => b.start - a.start)) {
			code = code.slice(0, edit.start) + edit.value + code.slice(edit.end)
		}
		writeFileSync(
			file,
			code.replace(
				'import { Boom }',
				`import { createBoom as Boom${needsPredicate ? ', isBoom as isNativeBoom' : ''} }`
			)
		)
	}
}

const [entry, mode] = process.argv.slice(2)
if (entry === '--bridge-probe') await prepareBridge()
else {
	prepareBot(entry)
	if (mode === '--native' || mode === '--native-mock') {
		prepareHost(mode)
		prepareEmitter()
		await prepareBridge()
		await prepareStaticRuntime()
	}
	if (mode !== '--native-lock') await prepareBoom()
	if (mode === '--native' || mode === '--native-mock') {
		await prepareEnums()
		renameSync('node_modules/@oxidezap/baileyrs/lib', 'baileyrs')
	}
}
