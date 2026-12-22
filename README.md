# baileyrs

[![npm version](https://img.shields.io/npm/v/@oxidezap/baileyrs)](https://www.npmjs.com/package/@oxidezap/baileyrs)

A WhatsApp Web library for JavaScript with a Baileys-compatible API aligned to upstream [7.2.4](https://github.com/WhiskeySockets/Baileys/tree/v7.2.4) in the areas listed under [Compatibility notes](#compatibility-notes), backed by [whatsapp-rust](https://github.com/oxidezap/whatsapp-rust). The reference pin used by the compatibility audits stays at 7.0.0-rc14 until the proto facade moves to upstream's protococktail package. See the gaps listed there.

## Installation

The Node entrypoint requires Node.js 22.3 or later.

```sh
npm install @oxidezap/baileyrs
```

To keep imports from `@whiskeysockets/baileys`, install an npm alias.

```sh
npm install @whiskeysockets/baileys@npm:@oxidezap/baileyrs
```

## Quick start

Save this as `bot.mjs` and run `PHONE_NUMBER=1234567890 node bot.mjs` with your country code and digits only. Enter the pairing code in WhatsApp under **Linked devices**.

```js
import makeWASocket, { useMultiFileAuthState } from '@oxidezap/baileyrs'

const { state } = await useMultiFileAuthState('auth_info')
const phoneNumber = process.env.PHONE_NUMBER
if (!state.creds.registered && !phoneNumber) throw new Error('Set PHONE_NUMBER to pair')

const sock = makeWASocket({ auth: state })
let pairingRequested = false

sock.ev.on('connection.update', ({ connection, qr, lastDisconnect }) => {
	if (qr && phoneNumber && !state.creds.registered && !pairingRequested) {
		pairingRequested = true
		sock
			.requestPairingCode(phoneNumber)
			.then(code => console.log('Pairing code:', code))
			.catch(error => {
				pairingRequested = false
				console.error('Pairing failed:', error)
			})
	}

	if (connection === 'open') console.log('Connected')
	if (connection === 'close') console.error('Socket closed:', lastDisconnect?.error)
})

sock.ev.on('messages.upsert', ({ messages }) => {
	for (const message of messages) console.log('Received:', message.key.id)
})
```

Native auth saves automatically. Keep `auth_info` private and reuse it on restart. See [the full example](Example/example.ts) for QR pairing, sending and reconnecting.

### Host-neutral entrypoint

Initialize the bridge before creating a socket in Workers, Deno or browser-like hosts.

```ts
import makeWASocket, { createAuthenticationState, useMemoryStore } from '@oxidezap/baileyrs/host'
import wasm from '@oxidezap/baileyrs/wasm'
import { initSync } from '@oxidezap/whatsapp-rust-bridge/host'

initSync({ module: wasm })
const auth = await createAuthenticationState(useMemoryStore())
const sock = makeWASocket({ auth })
```

The memory store is temporary. For persistence, implement byte-preserving `JsStoreCallbacks`, including atomic `commitSnapshot`, and keep the same device record across restarts. Propagate a failed read so it cannot reset the record or registration ID. Bridge 0.27.0 made `commitSnapshot(name, state, entries, maintainIndex)` mandatory. Share the transaction or lock used by `commitPatch`. Replace the `mutation_mac` rows under the exact `name + ':'` prefix and write `state` to `sync_version[name]`. Empty entries clear those rows. If requested, replace the same prefix in `meta[mutation_mac_keys]` in that transaction. Resolve after persistence and propagate commit errors. See the [bridge storage contract](https://github.com/oxidezap/whatsapp-rust-bridge#persistent-storage).

Standalone AES-backed media retry helpers need `initWasmEngine()` if a socket has yet to initialize the engine. On hosts, call `initSync()` first. Pass `makeMediaCryptoRuntime(runtime)` as the final argument to `getMediaKeys`, `encryptMediaRetryRequest` and `decryptMediaRetryData` when using a custom runtime.

### Optional dependencies

Use `@hapi/boom` for shared error identity and `pino` for Pino transports. Optional media peers include `sharp`, `jimp`, `audio-decode`, `link-preview-js` and `music-metadata`. Audio can send without a computed duration when `music-metadata` is absent.

### Preview builds

[pkg.pr.new](https://pkg.pr.new/~/oxidezap/baileyrs) lists preview URLs for PRs and commits. Use a pinned preview to test a change and npm releases in production.

## Migrating from upstream Baileys

For an existing Baileys JSON directory, stop all writers and back up the whole directory, including hidden files and archives. Open it with the legacy loader.

```ts
import makeWASocket, { useLegacyMultiFileAuthState } from '@oxidezap/baileyrs'

const { state, saveCreds } = await useLegacyMultiFileAuthState('auth_info', { migrate: true })
const sock = makeWASocket({ auth: state })
sock.ev.on('creds.update', saveCreds)
```

The transactional snapshot becomes authoritative. Keep the old per-key files as backups. Existing native stores also need `{ migrate: true }` on their first transactional upgrade. Omit it on later opens. Use `useMultiFileAuthState` for native binary storage.

For a new single-file store, `useSqliteAuthState({ dbPath })` creates a Baileyrs-format SQLite database and returns `{ state, saveCreds, close }`. On POSIX, a missing `dbPath` is created exclusively with owner-only (`0600`) permissions before SQLite writes, and an existing database or pre-existing `-wal`/`-shm` sidecar must already be a regular, non-symlink, owner-only file; otherwise opening refuses without changing permissions, so stop all writers and confirm the path is your own database before running `chmod 0600` yourself. Windows mode bits carry no ACL evidence and are not enforced. Keep `dbPath` and its parent directories in trusted, private locations: SQLite opens the path by name, so owner-only creation cannot shield against a third party retargeting the database or sidecar names in a shared writable directory. The `dbPath` form always opens Node's built-in `node:sqlite`; this package adds no SQLite dependency. Normal package use needs only the Node 22.3+ entrypoint floor above. `{ dbPath }` additionally needs a runtime whose built-in `node:sqlite` loads without a flag (verified on Node 22.13 and 22.16), and dbPath opening refuses with upgrade guidance where it does not. If you install a SQLite library yourself, pass a pre-opened idle handle as `{ database }` instead, and file permissions for that handle are your responsibility. An injected handle must expose readable transaction state with no transaction active: `isTransaction` on `node:sqlite` (verified from Node 22.16; earlier runtimes refuse native injection) or `inTransaction` on better-sqlite3. The caller must not start a transaction on the handle at any point while the store is in use. Handles without readable transaction state are refused because idleness cannot be proven. It rejects an upstream Baileys SQLite database (`creds`/`signal_keys` tables) explicitly instead of migrating it in place; verified migration is a separate step, so stop writers and use a new `dbPath`.

Custom upstream `{ creds, keys }` stores need `keys.bridgeTransaction` with backend-wide isolation and durable commits, plus `listKeys(type, prefix)` on the transaction view. Enumeration must include historical `bridge-mutation-mac` rows missing from the index. Keep saving `creds.update`.

Before rollback, stop all writers and back up the directory. Run `prepareLegacyAuthRollback(folder, { offline: true })` for JSON or `prepareNativeAuthRollback(folder, { offline: true })` for native storage. Open the older adapter only after the export succeeds. If it fails, leave the old files closed until you can finish the export. Sessions imported with pending out-of-order gaps can need a fresh Signal handshake after rollback. Engines older than 0.2.8 cannot read seed-only skipped-key records. Preserve native-only rows during a downgrade.

### Bridge state in your key store

Full backups must retain every `bridge-` row, including `bridge-native-*` status sessions and identities. Use `isBridgeInternalKeyType` or `BRIDGE_INTERNAL_KEY_TYPES` to filter only upstream-shaped views. Use `creds.registered` and `creds.me?.id` to check pairing.

Custom native stores must advertise `capabilities.enumerate: true` and implement complete, account-scoped `listKeys` for ADV identity recovery. Include historical `session`, `identity` and `sender_key_devices` rows, observe other writers and propagate scan errors. The built-in native file and memory stores support recovery. Stores wrapped by `wrapLegacyStore`, including the legacy file loader, lack the required enumeration.

### Connection lifecycle

Rust retries transient drops and reports `connecting`, including during rate-limit backoff. Wait for the terminal `close`, emitted once after cleanup, before creating another socket. Register your handlers on the replacement. Alert on a liveness timeout during `connecting` and let the current process retry. Calls can wait through reconnects. A caller-side timeout cannot cancel a send, and retrying with a different `messageId` can duplicate it.

`autoConnect: false` makes the socket own its connection. It starts `idle` and nothing connects until `await sock.connect()`, which resolves on open. `await sock.disconnect()` ends the current connection with a locally initiated close and keeps the socket usable. `sock.getStatus()` and `sock.status` report `idle`, `connecting`, `open`, `closing`, `reconnecting`, `closed`, or `destroyed`. A server or transport close ends only that connection. The `reconnect` option then decides whether a fresh connection follows by itself. `true` or omitted uses the default backoff policy, `false` never reconnects, and a function returns the delay in milliseconds or `false` to stop. `sock.setAutoReconnect(true)` opts back into engine-internal retries, which bypass the policy for those drops. Each connection runs on a fresh bridge client under the same socket, listeners, and handlers. A managed socket passes its host-backed auth store to every generation, including with `useMemoryStore({ native: true })`, so reconnects resume the same session. With the default `autoConnect: true`, a native memory store instead lives inside one bridge client, so an explicit `disconnect()`/`connect()` cycle on the same socket does not preserve the paired session; choose a host-backed store (for example `useMemoryStore()` without `native`, or a file-backed auth state) when the socket must survive that cycle. `await sock.destroy()` ends the connection and releases the socket for good. `sock.logout()` stays terminal on managed sockets as well. Inside a legacy socket end handler, use `end()` for intent-only shutdown; inside a connection end handler, return `{ destroy: true }` or `{ disconnect: true }`. Neither handler kind should await `destroy()` or `disconnect()` from inside the handler, because those promises settle only after the teardown that is awaiting the handler returns. Callers outside handlers keep awaiting the real completion, including its flush and client release.

| Terminal status    | Action                                                      |
| ------------------ | ----------------------------------------------------------- |
| 401                | Pair again.                                                 |
| 405                | Update the rejected build.                                  |
| 403                | Respect `lastDisconnect.error.data.expire` in Unix seconds. |
| 500 during startup | Inspect `lastDisconnect.error.cause` before retrying.       |
| Other              | Reconnect after a delay.                                    |

A pending pair code can outlive the QR refs without a `connection.update` event. QR-only exhaustion closes with a 408 timeout. Bridges that omit the disconnection flag also close.

### Compatibility notes

- History contacts arrive in `messaging-history.set`. `shouldSyncHistoryMessage` receives `syncType`, `chunkOrder`, `progress`, `fileLength` as `Long`, and `peerDataRequestSessionId` before download. Returning `false` permanently acknowledges the chunk. Initial sync continues independently.
- `markOnlineOnConnect: false` disables automatic `available` announcements and sends `unavailable` on open. The phone stops receiving notifications while a companion is available.
- Business directory reads (`getAgents`, `getChatAssignment`, `getAssignedChats`) on a completeness-capable bridge sync the assignment directory on demand when it is incomplete, then recheck. A bridge exposing only part of the gated surface refuses with 501. If the directory is still incomplete after the attempt, the read refuses with 409, carrying a 408 timeout as its cause when the deadline cut the started sync. Expiry before any attempt, or while a read itself does not conclude, refuses with 408 instead, because no incomplete result was evaluated. One `defaultQueryTimeoutMs` deadline covers client acquisition, sync, and recheck for each call, and abandoning the wait never cancels the shared client or the coalesced core sync. Bridges without the gated reads keep the previous direct reads with no completeness claim. Complete-directory behavior is covered offline only as far as the adapter contract goes; it is not claimed as full parity against a synced account.
- Shared chat themes are a Baileyrs extension, not upstream 7.2.4 parity. `sock.setChatTheme(jid, theme)` and `sock.clearChatTheme(jid)` set or clear the theme for a DM or group, and a custom image wallpaper travels as `{ kind: 'custom', image }`. Inbound changes arrive on `chat-theme.update` without replacing normal message delivery. What receivers do with a partial theme is not verified against a live client, WA Web does not implement shared themes, and a successful send is not proof that any client rendered it.
- Socket construction warns about [ignored Baileys options](src/Socket/unsupported-config.ts), including `getMessage` and `cachedGroupMetadata`.
- The `proto` facade keeps Baileys field names and includes additive bridge fields. See the [compatibility guide](src/Compatibility/README.md).
- Built-in duplicate suppression is temporary and in memory. For durable deduplication, keep the full message key: `remoteJid`, `id`, `fromMe` and `participant`.
- Send audio stickers with `sock.sendMessage(jid, { sticker, audio })`. Each track uploads separately. `audio` also accepts `{ media, mimetype?, seconds?, ptt?, waveform?, backgroundArgb? }`.
- `additionalStaticMediaHosts` accepts exact HTTPS authorities such as `cdn.example:8443`. Omit schemes, paths and wildcards. This option adds neither upload hosts nor TLS trust. Host adapters must reject redirects or return the original visible 3xx response. Opaque and status-zero redirects fail.
- If community creation succeeds but configuration fails, retain `createdJid`, `step`, `kind` and `cause` and resume on that community.
- Since the 7.2 alignment, `sock.query()` and `sock.waitForMessage()` reject with a 408 Boom on timeout instead of resolving `undefined`, and reusing an in-flight tag rejects with a 409 Boom. Business agent and chat assignment sync actions emit `agent.update` and `chat-assignment.update`. Username sets and removals emit `contacts.update` with the username, or an explicit `undefined` on removal. `fetchBlocklist()` emits `blocklist.set`. Direct-chat receipts update the message status on `messages.update` without changing the stored message timestamp, and carry their own time on `message-receipt.update`.
- Send `interactive`, `replyButtons`, `template`, `list`, and `nativeFlowResponse` content. A raw `buttonsMessage` send is refused with a 400.
- Not yet aligned with 7.2.4. `getAgents`, `getChatAssignment`, `getAssignedChats`, `assignChat`, and `unassignChat` have no bridge operation to read or write the assignment directory. Sticker pack sends need a custom `options.stickerPackUpload`, because the bridge codec has no `sticker-pack` media type yet, and the pack preview thumbnail is not rendered. Scheduled sends validate `scheduledTimestamp` and then refuse with a 501, and `unscheduleMessage` refuses the same way, because the bridge does not expose the scheduled prepare, publish, or unschedule operations yet. The adapter does not build a second envelope protocol in TypeScript for them. The `proto` facade is still generated from the rc14 pin. Moving it to upstream's protococktail package needs facade work plus a bridge schema aligned to the newer WhatsApp Web revision. `setCallStanzaHandler` is not exposed, because the engine owns call acks and no bridge operation transfers ACK ownership to a handler decision. Voice and video calling stays with the separate `baileys-voip` package. None of the sticker pack or call paths above was verified against a real phone.

## Development

[Build and tests](AGENTS.md) · [Examples](Example) · [Benchmarks](benchmarks/README.md) · [Fuzzing](src/__fuzz__/README.md) · [Changelog](CHANGELOG.md)

## Disclaimer

Baileyrs is an unofficial library for education and interoperability, unaffiliated with WhatsApp or Meta. WhatsApp is a trademark of its owners. Use it at your own risk. The authors are not responsible for misuse, account bans or violations of WhatsApp's terms.

## License

[MIT](LICENSE). See [upstream attribution](ATTRIBUTION.md).
