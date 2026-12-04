# Compatibility boundary

This directory translates bridge operations into Baileys types and events.

- `proto-runtime.ts` implements the pinned Baileys object contract, including `Long`, enums and constructors. `FIELD_ALIASES` translates names in both directions. The schema table describes object conversion. The bridge encodes and decodes wire bytes.
- `public-api/` holds helpers that work before a socket exists. `internal/` holds their shared implementation. Historical `src/Utils/` imports remain available.
- Rust owns protocol parsing, Signal state, operational retry state, media crypto and caching. Socket code calls the bridge and handles the result.

Use Baileys for public names, optionality and object shapes. Use the WhatsApp Web schema extracted by [whatspec](https://github.com/oxidezap/whatspec) for wire fields and numbers. Check gaps such as legacy `mediaKeyDomain`, `SyncActionValue.businessBroadcastAssociationAction` and `BotAvatarMetadata` in the [proto audit](../../scripts/compatibility/proto-runtime-audit.ts) before changing the facade.

## Event and query contracts

- Group and community listings fetch each entry's metadata before emitting `groups.update`. A failed fetch rejects the listing.
- Undecryptable stubs can carry `stanzaType` without `messageStubParameters`.
- `reachoutTimeLock` reports server state. Unknown enforcement names are preserved and a missing `isActive` means unknown.
- Newsletter `mute_state` controls channel notifications separately from follower activity. History may omit `messageId`. Server IDs and large counters are strings. Packed live events omit the top-level ID, while each emitted reaction update retains its message's server ID.
- Status privacy emits `settings.update`. Unarchive settings emit `creds.update`. Historical calls, favorites and sticker-list updates have no equivalent in the targeted Baileys event map.
