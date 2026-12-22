# Changelog

## [0.4.5](https://github.com/oxidezap/baileyrs/compare/v0.4.4...v0.4.5) (2026-12-22)


### Features

* **auth:** add useSqliteAuthState over a new Baileyrs SQLite format ([#252](https://github.com/oxidezap/baileyrs/issues/252)) ([327d989](https://github.com/oxidezap/baileyrs/commit/327d989bbd1f84b6694d223b546c3873a7ce2ee9))
* **compat:** add business directory reads to the socket ([#241](https://github.com/oxidezap/baileyrs/issues/241)) ([058f5c7](https://github.com/oxidezap/baileyrs/commit/058f5c7f133e39fd969d47d9cc2bb3e32c8aa483))
* **compat:** add interactive, template, list, sticker pack and scheduled sends ([#237](https://github.com/oxidezap/baileyrs/issues/237)) ([5933d36](https://github.com/oxidezap/baileyrs/commit/5933d36e8c5f13f1fe652ea6c9b70163eeba82bb))
* **compat:** add shared chat theme extension ([#250](https://github.com/oxidezap/baileyrs/issues/250)) ([aaf4d48](https://github.com/oxidezap/baileyrs/commit/aaf4d48a0edf0fd652da4f6c5c9bd3505576fb80))
* **compat:** align query timeouts, key enumeration and legacy creds durability with 7.1 ([#235](https://github.com/oxidezap/baileyrs/issues/235)) ([83e0c15](https://github.com/oxidezap/baileyrs/commit/83e0c150fd172b5d45535073d1999b47cebac681))
* **compat:** assign and unassign chats to business agents ([#242](https://github.com/oxidezap/baileyrs/issues/242)) ([e87b6bc](https://github.com/oxidezap/baileyrs/commit/e87b6bc0d1b04dfc6421e27324dfeabb1e68afd1))
* **compat:** gate directory reads on synced completeness ([#249](https://github.com/oxidezap/baileyrs/issues/249)) ([3036d2f](https://github.com/oxidezap/baileyrs/commit/3036d2fd47956ef3ed974a89ea830ba04bce16ba))
* **compat:** surface business agent, assignment and username events ([#236](https://github.com/oxidezap/baileyrs/issues/236)) ([f77808f](https://github.com/oxidezap/baileyrs/commit/f77808f8303a810566ea919a6d8da4d4923afd8c))

## [0.4.4](https://github.com/oxidezap/baileyrs/compare/v0.4.3...v0.4.4) (2026-12-19)


### Bug Fixes

* **deps:** bump whatsapp-rust-bridge to 0.28.3 ([#232](https://github.com/oxidezap/baileyrs/issues/232)) ([99657b9](https://github.com/oxidezap/baileyrs/commit/99657b940d36100fcd8d97846408e46388debcc0))

## [0.4.3](https://github.com/oxidezap/baileyrs/compare/v0.4.2...v0.4.3) (2026-12-08)


### Bug Fixes

* **deps:** bump whatsapp-rust-bridge to 0.28.2 ([#228](https://github.com/oxidezap/baileyrs/issues/228)) ([b4dbd11](https://github.com/oxidezap/baileyrs/commit/b4dbd11e74c54c47ac80e49342c2e9449dcbb384))

## [0.4.2](https://github.com/oxidezap/baileyrs/compare/v0.4.1...v0.4.2) (2026-12-08)


### Bug Fixes

* **deps:** bump whatsapp-rust-bridge to 0.28.1 ([#225](https://github.com/oxidezap/baileyrs/issues/225)) ([be2a649](https://github.com/oxidezap/baileyrs/commit/be2a64998e482119b253b078ba8de967225f62dc))

## [0.4.1](https://github.com/oxidezap/baileyrs/compare/v0.4.0...v0.4.1) (2026-12-04)


### Features

* honour markOnlineOnConnect through the bridge's presence policy ([#221](https://github.com/oxidezap/baileyrs/issues/221)) ([85e80f7](https://github.com/oxidezap/baileyrs/commit/85e80f7269827617a9fa573a95d8de9444f368cd))
* support audio stickers and merge additive whatsapp-rust WAProto schema ([#219](https://github.com/oxidezap/baileyrs/issues/219)) ([e555ddb](https://github.com/oxidezap/baileyrs/commit/e555ddb77b7e0ab4ed5466dd42f7b51a2b97c23c))


### Bug Fixes

* **deps:** bump whatsapp-rust-bridge to 0.28.0 ([#222](https://github.com/oxidezap/baileyrs/issues/222)) ([02c62a0](https://github.com/oxidezap/baileyrs/commit/02c62a09184bd2d95dc4b8cb365fe7ae8500eabb))

## [0.4.0](https://github.com/oxidezap/baileyrs/compare/v0.3.18...v0.4.0) (2026-11-30)


### ⚠ BREAKING CHANGES

* **deps:** adopt bridge 0.27 for atomic auth snapshots ([#214](https://github.com/oxidezap/baileyrs/issues/214))

### Bug Fixes

* **deps:** adopt bridge 0.27 for atomic auth snapshots ([#214](https://github.com/oxidezap/baileyrs/issues/214)) ([4ccb549](https://github.com/oxidezap/baileyrs/commit/4ccb549263076d2a856fbf9fa059901ad29165fe))

## [0.3.18](https://github.com/oxidezap/baileyrs/compare/v0.3.17...v0.3.18) (2026-11-26)


### Bug Fixes

* handle missing module URL in bundled hosts ([#212](https://github.com/oxidezap/baileyrs/issues/212)) ([9357b07](https://github.com/oxidezap/baileyrs/commit/9357b07949cf83a71e91c4ccc96e4bc9926723bd))

## [0.3.17](https://github.com/oxidezap/baileyrs/compare/v0.3.16...v0.3.17) (2026-11-20)


### Bug Fixes

* **ci:** restore Node 24 compatibility in handoff tests ([#204](https://github.com/oxidezap/baileyrs/issues/204)) ([ed80e97](https://github.com/oxidezap/baileyrs/commit/ed80e97a4b946ebd0452e5458619022794b294c2))

## [0.3.16](https://github.com/oxidezap/baileyrs/compare/v0.3.15...v0.3.16) (2026-11-18)


### Bug Fixes

* reject HTTP redirects on Cloudflare Workers ([#201](https://github.com/oxidezap/baileyrs/issues/201)) ([34a8db1](https://github.com/oxidezap/baileyrs/commit/34a8db1257ef9ba27d6a3b1a648134b451c3f40d))

## [0.3.15](https://github.com/oxidezap/baileyrs/compare/v0.3.14...v0.3.15) (2026-11-14)


### Bug Fixes

* **deps:** adopt bridge 0.26.8 for companion sender-key fixes ([#190](https://github.com/oxidezap/baileyrs/issues/190)) ([26c81a6](https://github.com/oxidezap/baileyrs/commit/26c81a6331e06c1180fe5e1a30c1f8d18ca79c31))

## [0.3.14](https://github.com/oxidezap/baileyrs/compare/v0.3.13...v0.3.14) (2026-11-12)


### Bug Fixes

* **deps:** bump the npm group with 7 updates ([#183](https://github.com/oxidezap/baileyrs/issues/183)) ([534b081](https://github.com/oxidezap/baileyrs/commit/534b0810be01a702286be72334eabe1412bdcd05))
* preserve outstanding pair codes when QR refs expire ([#193](https://github.com/oxidezap/baileyrs/issues/193)) ([8df8635](https://github.com/oxidezap/baileyrs/commit/8df86354fc3c11e4b6b8ab7e79d82a5ea7ee55b6))


### Performance

* faster proto conversion, memory-store transactions and send-path helpers ([#188](https://github.com/oxidezap/baileyrs/issues/188)) ([78404f2](https://github.com/oxidezap/baileyrs/commit/78404f26531cb0f21e91d0eff68e284d94e37f17))
* remove hot-path overhead in event buffer, JID, hex, stanza and proto helpers ([#187](https://github.com/oxidezap/baileyrs/issues/187)) ([c7bdaa5](https://github.com/oxidezap/baileyrs/commit/c7bdaa5375f8676804f8f175c107b6aaece5baa0))

## [0.3.13](https://github.com/oxidezap/baileyrs/compare/v0.3.12...v0.3.13) (2026-11-01)


### Bug Fixes

* **deps:** update published bridge to 0.26.4 ([#180](https://github.com/oxidezap/baileyrs/issues/180)) ([5539172](https://github.com/oxidezap/baileyrs/commit/5539172598c8ec16f66150fbbcbb4739dc2b973b))

## [0.3.12](https://github.com/oxidezap/baileyrs/compare/v0.3.11...v0.3.12) (2026-10-31)


### Bug Fixes

* **deps:** bump the npm group with 5 updates ([#177](https://github.com/oxidezap/baileyrs/issues/177)) ([c2084ab](https://github.com/oxidezap/baileyrs/commit/c2084aba27f498eb3bea0e551fcf76bfecff6e61))
* **deps:** update whatsapp-rust-bridge to 0.26.3 ([#179](https://github.com/oxidezap/baileyrs/issues/179)) ([5536326](https://github.com/oxidezap/baileyrs/commit/5536326d6bd70719f7cfada3bd5c34aa50a03f3c))

## [0.3.11](https://github.com/oxidezap/baileyrs/compare/v0.3.10...v0.3.11) (2026-10-15)


### Bug Fixes

* **deps:** integrate whatsapp-rust-bridge 0.26.0 ([#171](https://github.com/oxidezap/baileyrs/issues/171)) ([2a89b4a](https://github.com/oxidezap/baileyrs/commit/2a89b4a69cd82b77649ee8566f672630b1701260))

## [0.3.10](https://github.com/oxidezap/baileyrs/compare/v0.3.9...v0.3.10) (2026-10-04)


### Bug Fixes

* **deps:** upgrade whatsapp-rust-bridge to 0.25.0 ([#166](https://github.com/oxidezap/baileyrs/issues/166)) ([78a86df](https://github.com/oxidezap/baileyrs/commit/78a86df1ea4df030b1e4b4737b8820e1f6b4e40f))

## [0.3.9](https://github.com/oxidezap/baileyrs/compare/v0.3.8...v0.3.9) (2026-09-23)


### Bug Fixes

* **socket:** report startup initialization failures ([#162](https://github.com/oxidezap/baileyrs/issues/162)) ([93bfbaa](https://github.com/oxidezap/baileyrs/commit/93bfbaaa132986cf7e9292804ef9dcb2f68f1f47))

## [0.3.8](https://github.com/oxidezap/baileyrs/compare/v0.3.7...v0.3.8) (2026-09-23)


### Features

* make baileyrs host-runtime agnostic ([#155](https://github.com/oxidezap/baileyrs/issues/155)) ([32d62a0](https://github.com/oxidezap/baileyrs/commit/32d62a019627a143f01dd4a6b1db6fdd6f4d9f67))


### Bug Fixes

* classify seed 35323852812 fuzz findings at the oracle layer ([#153](https://github.com/oxidezap/baileyrs/issues/153)) ([af4e671](https://github.com/oxidezap/baileyrs/commit/af4e6715246b16085b0523b20eae7c82e0b24810))
* **host:** hydrate Rust-persisted registration IDs ([#159](https://github.com/oxidezap/baileyrs/issues/159)) ([ad2e498](https://github.com/oxidezap/baileyrs/commit/ad2e498e4f8577f69538408d4ede6718a91c4723))
* **runtime:** preserve deep-import and host API compatibility ([#161](https://github.com/oxidezap/baileyrs/issues/161)) ([c523e1d](https://github.com/oxidezap/baileyrs/commit/c523e1db82b26b9a3d13c56b17f2b6f27a145aa3))

## [0.3.7](https://github.com/oxidezap/baileyrs/compare/v0.3.6...v0.3.7) (2026-09-17)


### Bug Fixes

* **compat:** return Long from 64-bit partials and repair the event-map assertions ([#152](https://github.com/oxidezap/baileyrs/issues/152)) ([df79b5c](https://github.com/oxidezap/baileyrs/commit/df79b5cf1784e9be189231f6acdbd524105e9f9d))
* **proto:** translate deviceID and deviceAgentID aliases in the facade ([#147](https://github.com/oxidezap/baileyrs/issues/147)) ([18a7580](https://github.com/oxidezap/baileyrs/commit/18a7580249d395eb9c9938e88609eb6d158578ea))
* **proto:** translate the bridge's renamed wire fields in the facade and send path ([#149](https://github.com/oxidezap/baileyrs/issues/149)) ([abee690](https://github.com/oxidezap/baileyrs/commit/abee690dcc283412aa0eb8278979c5633e2f0730))

## [0.3.6](https://github.com/oxidezap/baileyrs/compare/v0.3.5...v0.3.6) (2026-09-14)


### Features

* **history:** wire history sync admission policy ([#143](https://github.com/oxidezap/baileyrs/issues/143)) ([f25e677](https://github.com/oxidezap/baileyrs/commit/f25e677a439e327b9570c50475263bdbb645ea05))


### Bug Fixes

* **ci:** pin Bartender image after E2E regression ([#141](https://github.com/oxidezap/baileyrs/issues/141)) ([0b08709](https://github.com/oxidezap/baileyrs/commit/0b0870983cf17194d6334cd18b8c0ff3a2ab4b44))

## [0.3.5](https://github.com/oxidezap/baileyrs/compare/v0.3.4...v0.3.5) (2026-09-13)


### Bug Fixes

* **events:** keep history contacts out of contacts.upsert ([#139](https://github.com/oxidezap/baileyrs/issues/139)) ([7a92205](https://github.com/oxidezap/baileyrs/commit/7a92205f36e50f5f59f83da2ef4abdbe543d58a0))

## [0.3.4](https://github.com/oxidezap/baileyrs/compare/v0.3.3...v0.3.4) (2026-09-10)


### Bug Fixes

* **deps:** make boom and pino optional peers ([#135](https://github.com/oxidezap/baileyrs/issues/135)) ([cdf5be8](https://github.com/oxidezap/baileyrs/commit/cdf5be80aa1877e6a1e75e5ce151fbe6525af891))

## [0.3.3](https://github.com/oxidezap/baileyrs/compare/v0.3.2...v0.3.3) (2026-09-09)


### Features

* **events:** carry the envelope's type on an undecryptable stub ([#131](https://github.com/oxidezap/baileyrs/issues/131)) ([15b4a5f](https://github.com/oxidezap/baileyrs/commit/15b4a5f3418f30fbf950315510ff40f591b014d6))


### Bug Fixes

* **deps:** bump @oxidezap/whatsapp-rust-bridge to 0.21.4 ([#132](https://github.com/oxidezap/baileyrs/issues/132)) ([c917578](https://github.com/oxidezap/baileyrs/commit/c917578a40a9f7fc12603f32d959edb2193f42ba))
* use one music-metadata type import in the optional audio-duration path ([#130](https://github.com/oxidezap/baileyrs/issues/130)) ([0a73430](https://github.com/oxidezap/baileyrs/commit/0a73430a3462a7189801c1d867b5d164ea649ce6))


### Performance

* drop protobufjs runtime dependency with structural facade shim ([#127](https://github.com/oxidezap/baileyrs/issues/127)) ([4d0038f](https://github.com/oxidezap/baileyrs/commit/4d0038f45745e679122f9152e9aaedcef879bc0d))

## [0.3.2](https://github.com/oxidezap/baileyrs/compare/v0.3.1...v0.3.2) (2026-09-09)


### Bug Fixes

* **deps:** bump @oxidezap/whatsapp-rust-bridge to 0.21.3 ([#125](https://github.com/oxidezap/baileyrs/issues/125)) ([de60b7d](https://github.com/oxidezap/baileyrs/commit/de60b7d8302a42629b708e2e6063ab51f186c442))

## [0.3.1](https://github.com/oxidezap/baileyrs/compare/v0.3.0...v0.3.1) (2026-09-08)


### Bug Fixes

* **deps:** bump @oxidezap/whatsapp-rust-bridge to 0.21.2 ([#123](https://github.com/oxidezap/baileyrs/issues/123)) ([34fdf4a](https://github.com/oxidezap/baileyrs/commit/34fdf4ab4775f1aa543ba943f71b460a3cf16006))

## [0.3.0](https://github.com/oxidezap/baileyrs/compare/v0.2.13...v0.3.0) (2026-09-07)


### ⚠ BREAKING CHANGES

* **socket:** execute bridge operations through withClient ([#119](https://github.com/oxidezap/baileyrs/issues/119))

### Bug Fixes

* **deps:** upgrade protobufjs to 8.8.0 ([#120](https://github.com/oxidezap/baileyrs/issues/120)) ([499b36a](https://github.com/oxidezap/baileyrs/commit/499b36a8f33ae1dcd8721325118aa695606b0865))
* **socket:** drop bare-join shim on bridge 0.21.1 ([#117](https://github.com/oxidezap/baileyrs/issues/117)) ([c5d042e](https://github.com/oxidezap/baileyrs/commit/c5d042e69ac5f63c501689d3c588804b0d5f09d5))


### Refactors

* **socket:** execute bridge operations through withClient ([#119](https://github.com/oxidezap/baileyrs/issues/119)) ([86dccc9](https://github.com/oxidezap/baileyrs/commit/86dccc968e48c0c253f48c4c94ebaf68ce928721))

## [0.2.13](https://github.com/oxidezap/baileyrs/compare/v0.2.12...v0.2.13) (2026-09-06)


### Features

* **socket:** observe bridge run completion ([#111](https://github.com/oxidezap/baileyrs/issues/111)) ([b0500e3](https://github.com/oxidezap/baileyrs/commit/b0500e3c4b287aa20554f1d3b9cd19485148a987))


### Bug Fixes

* **proto:** resolve enum names the bridge codec refuses ([#116](https://github.com/oxidezap/baileyrs/issues/116)) ([1c7e522](https://github.com/oxidezap/baileyrs/commit/1c7e5224f70980b37167390af3f3db3880faf1c0))
* **socket:** accept bare join success in groupAcceptInviteV4 ([#115](https://github.com/oxidezap/baileyrs/issues/115)) ([0dbb0f4](https://github.com/oxidezap/baileyrs/commit/0dbb0f4941d39b3c919ba3017ee412d0f38986ec))

## [0.2.12](https://github.com/oxidezap/baileyrs/compare/v0.2.11...v0.2.12) (2026-09-05)


### Bug Fixes

* **bridge:** receipt and timestamp fidelity on both wire routes ([#104](https://github.com/oxidezap/baileyrs/issues/104)) ([956fc4d](https://github.com/oxidezap/baileyrs/commit/956fc4de1d33966b18cc8223f57a399b7dc206ea))
* **socket:** terminal close publishes exactly once per socket ([#106](https://github.com/oxidezap/baileyrs/issues/106)) ([cda60f6](https://github.com/oxidezap/baileyrs/commit/cda60f6bfaed50d591db43c4766742cb29fa8c64))
* **store:** durable, serialized and error-honest bridge file store ([#107](https://github.com/oxidezap/baileyrs/issues/107)) ([90160b6](https://github.com/oxidezap/baileyrs/commit/90160b6f741c29e33567a1caa52512194c23e4a5))

## [0.2.11](https://github.com/oxidezap/baileyrs/compare/v0.2.10...v0.2.11) (2026-09-04)


### Dependencies

* move to bridge 0.20.0 ([#102](https://github.com/oxidezap/baileyrs/issues/102)) ([46e8851](https://github.com/oxidezap/baileyrs/commit/46e88514e2daadf24c3dee75c15f6d8d72a19746))

## [0.2.10](https://github.com/oxidezap/baileyrs/compare/v0.2.9...v0.2.10) (2026-08-27)


### Dependencies

* move to bridge 0.19.0 ([#93](https://github.com/oxidezap/baileyrs/issues/93)) ([f59ae6f](https://github.com/oxidezap/baileyrs/commit/f59ae6f8abc755cbaf582f5019c32cf0143b4c0d))

## [0.2.9](https://github.com/oxidezap/baileyrs/compare/v0.2.8...v0.2.9) (2026-08-24)


### Bug Fixes

* **legacy-store:** keep the native mirror valid across a store round trip ([#86](https://github.com/oxidezap/baileyrs/issues/86)) ([e966155](https://github.com/oxidezap/baileyrs/commit/e966155afd2a8d94a9ef246506cfe79844fa934b))
* **messages:** give a poll and an event the message secret their sender needs ([#92](https://github.com/oxidezap/baileyrs/issues/92)) ([503c49b](https://github.com/oxidezap/baileyrs/commit/503c49bde342d0919d8a834380201429cec934be))
* **messages:** re-encode a hosted jid the way upstream does, and keep the key shape WhatsApp Web uses ([#89](https://github.com/oxidezap/baileyrs/issues/89)) ([30e0a90](https://github.com/oxidezap/baileyrs/commit/30e0a90d7a4ece8aaa7b84b6cc077704e8a68991))

## [0.2.8](https://github.com/oxidezap/baileyrs/compare/v0.2.7...v0.2.8) (2026-08-22)


### Performance

* **core:** optimize jid normalization, content type detection and the CB attr walk ([#82](https://github.com/oxidezap/baileyrs/issues/82)) ([3571cc1](https://github.com/oxidezap/baileyrs/commit/3571cc175fa5362ae6932a3928fee3d045601edb))


### Dependencies

* move to bridge 0.18.0 ([#84](https://github.com/oxidezap/baileyrs/issues/84)) ([b93d254](https://github.com/oxidezap/baileyrs/commit/b93d254c80686565fbe3f6f11545bd43a21476d3))

## [0.2.7](https://github.com/oxidezap/baileyrs/compare/v0.2.6...v0.2.7) (2026-08-21)


### Dependencies

* move to bridge 0.17.0 ([#80](https://github.com/oxidezap/baileyrs/issues/80)) ([fafc395](https://github.com/oxidezap/baileyrs/commit/fafc395a8a38350cc0572577fd9b1d5bb370761b))

## [0.2.6](https://github.com/oxidezap/baileyrs/compare/v0.2.5...v0.2.6) (2026-08-19)


### Features

* **socket:** warn once about config options nothing here reads ([#78](https://github.com/oxidezap/baileyrs/issues/78)) ([6101010](https://github.com/oxidezap/baileyrs/commit/6101010260806b47d9c4dea57e7c669e2d08572a))


### Bug Fixes

* **events:** a 429 stream error is a rejected session, not a preserved connection ([#77](https://github.com/oxidezap/baileyrs/issues/77)) ([742edf4](https://github.com/oxidezap/baileyrs/commit/742edf46a760ca187cc875ab50298457cf7d0a68))

## [0.2.5](https://github.com/oxidezap/baileyrs/compare/v0.2.4...v0.2.5) (2026-08-19)


### Dependencies

* move to bridge 0.16.0 ([#75](https://github.com/oxidezap/baileyrs/issues/75)) ([7e4bf8f](https://github.com/oxidezap/baileyrs/commit/7e4bf8fa745a295c77862e599d7e0a90a6bcd061))

## [0.2.4](https://github.com/oxidezap/baileyrs/compare/v0.2.3...v0.2.4) (2026-08-18)


### Bug Fixes

* **messages:** honour the caller's messageId on an edit ([#71](https://github.com/oxidezap/baileyrs/issues/71)) ([230a4bd](https://github.com/oxidezap/baileyrs/commit/230a4bdde700277c996e393b6416df72adceb05c))
* **messages:** honour the caller's messageId on sendMessage ([#72](https://github.com/oxidezap/baileyrs/issues/72)) ([3d61fa0](https://github.com/oxidezap/baileyrs/commit/3d61fa09ea5fb32e3a6bda8749088782dcfc23f0))


### Dependencies

* move to bridge 0.15.0 ([#74](https://github.com/oxidezap/baileyrs/issues/74)) ([b38f2b6](https://github.com/oxidezap/baileyrs/commit/b38f2b63b8ae5ad78b4ae47cf7034422b6db57b8))

## [0.2.3](https://github.com/oxidezap/baileyrs/compare/v0.2.2...v0.2.3) (2026-08-17)


### Bug Fixes

* **errors:** give a bridge rejection a stack that names the caller ([#70](https://github.com/oxidezap/baileyrs/issues/70)) ([61e7b26](https://github.com/oxidezap/baileyrs/commit/61e7b26d71a717b5df7ef2ae13f5ab982aab74fa))


### Dependencies

* move to bridge 0.14.0 ([#68](https://github.com/oxidezap/baileyrs/issues/68)) ([1d4ae34](https://github.com/oxidezap/baileyrs/commit/1d4ae3485f7642f5125124dc6dc268eb697c754d))

## [0.2.2](https://github.com/oxidezap/baileyrs/compare/v0.2.1...v0.2.2) (2026-08-14)


### Dependencies

* move to bridge 0.13.0 ([#66](https://github.com/oxidezap/baileyrs/issues/66)) ([14ba3b6](https://github.com/oxidezap/baileyrs/commit/14ba3b6ef02251a26a58eeb7fbaa8e5758f6f1e1))

## [0.2.1](https://github.com/oxidezap/baileyrs/compare/v0.2.0...v0.2.1) (2026-08-13)


### Bug Fixes

* **release:** recognise deps commits so a dependency bump reaches the changelog ([#65](https://github.com/oxidezap/baileyrs/issues/65)) ([0ebe705](https://github.com/oxidezap/baileyrs/commit/0ebe705c3fa4b81d35b344e1dbb3fb061b7b1c57))


### Performance

* **transport:** forward ArrayBuffer-backed frames instead of rebuilding them ([#62](https://github.com/oxidezap/baileyrs/issues/62)) ([c879042](https://github.com/oxidezap/baileyrs/commit/c879042b6305ab0ba85c4d2376352703b75d5135))


### Dependencies

* move to bridge 0.12.0 ([#64](https://github.com/oxidezap/baileyrs/issues/64)) ([0c049f8](https://github.com/oxidezap/baileyrs/commit/0c049f870be869edb3b70d52151899df87e60c99))

## [0.2.0](https://github.com/oxidezap/baileyrs/compare/v0.1.3...v0.2.0) (2026-08-12)


### ⚠ BREAKING CHANGES

* **events:** move to bridge 0.10.0 and deliver the events it added ([#55](https://github.com/oxidezap/baileyrs/issues/55))

### Features

* **events:** move to bridge 0.10.0 and deliver the events it added ([#55](https://github.com/oxidezap/baileyrs/issues/55)) ([a687c45](https://github.com/oxidezap/baileyrs/commit/a687c45bf641fabb5061700772d3738d69e9bbed))


### Bug Fixes

* **auth:** rebuild the credential mirror from the persisted device ([#57](https://github.com/oxidezap/baileyrs/issues/57)) ([efb1e14](https://github.com/oxidezap/baileyrs/commit/efb1e141e4f27c35e61817e6e7b1e47e0c8404e8))
* **bridge:** read the payload shapes the bridge actually sends ([#59](https://github.com/oxidezap/baileyrs/issues/59)) ([c62b568](https://github.com/oxidezap/baileyrs/commit/c62b56844af28c0a75d6f5791e34a5fb4f917842))
* **deps:** bump @oxidezap/whatsapp-rust-bridge to 0.7.2 ([#45](https://github.com/oxidezap/baileyrs/issues/45)) ([d43dcea](https://github.com/oxidezap/baileyrs/commit/d43dceaded0736080aeecb2b34395cdce5b9f1eb))
* **event-buffer:** let a contacts.upsert win over an update buffered before it ([#52](https://github.com/oxidezap/baileyrs/issues/52)) ([8615dd6](https://github.com/oxidezap/baileyrs/commit/8615dd62abc0165b217a5fa22fcf8ca079969f50))
* **event-buffer:** release consolidated events in upstream's order ([#51](https://github.com/oxidezap/baileyrs/issues/51)) ([31c8576](https://github.com/oxidezap/baileyrs/commit/31c8576400657fd8d55d90762abe18deb52fbf90))
* **history:** return undefined when there is no history sync notification ([#48](https://github.com/oxidezap/baileyrs/issues/48)) ([bddb2bf](https://github.com/oxidezap/baileyrs/commit/bddb2bf69fc274bab346235c6429c35d9a9ec76e))
* **send:** keep a caller's &lt;biz&gt; working, on bridge 0.11.0 ([#61](https://github.com/oxidezap/baileyrs/issues/61)) ([46bdb82](https://github.com/oxidezap/baileyrs/commit/46bdb82ed795bb4c683e8483c3570b9837160537))
* three parity defects the differential fuzzers found ([#47](https://github.com/oxidezap/baileyrs/issues/47)) ([a7ffb68](https://github.com/oxidezap/baileyrs/commit/a7ffb68f40149da8e891c5550911c66952c72e3f))

## [0.1.3](https://github.com/oxidezap/baileyrs/compare/v0.1.2...v0.1.3) (2026-08-09)


### Bug Fixes

* **deps:** bump @oxidezap/whatsapp-rust-bridge to 0.7.1 ([#42](https://github.com/oxidezap/baileyrs/issues/42)) ([cf023a0](https://github.com/oxidezap/baileyrs/commit/cf023a033e3aba27a1ba9324d3c21af6afb7ff3c))
* **socket:** reject an invalid enum argument before it reaches the bridge ([#40](https://github.com/oxidezap/baileyrs/issues/40)) ([20c6ee0](https://github.com/oxidezap/baileyrs/commit/20c6ee04b34956d7d6bd9ce2117509f334063609))

## [0.1.2](https://github.com/oxidezap/baileyrs/compare/v0.1.1...v0.1.2) (2026-08-09)


### Bug Fixes

* **legacy-store:** accept status/broadcast sender-key addresses ([#38](https://github.com/oxidezap/baileyrs/issues/38)) ([51b6919](https://github.com/oxidezap/baileyrs/commit/51b6919781f0d60b0747434456e6c8c25c271ac4))

## [0.1.1](https://github.com/oxidezap/baileyrs/compare/v0.1.0...v0.1.1) (2026-08-09)


### Features

* **business:** add catalog and business profile surface ([#31](https://github.com/oxidezap/baileyrs/issues/31)) ([bbb37cd](https://github.com/oxidezap/baileyrs/commit/bbb37cd7c32d5a6273f319043856548e65b6a7fc))
* **exports:** add the public root exports that belong in this layer ([#36](https://github.com/oxidezap/baileyrs/issues/36)) ([7edf6c5](https://github.com/oxidezap/baileyrs/commit/7edf6c511f913824e373e731953b146d1cfe1443))
* **newsletter:** complete the upstream newsletter surface ([#30](https://github.com/oxidezap/baileyrs/issues/30)) ([f9abe6f](https://github.com/oxidezap/baileyrs/commit/f9abe6f1c4b61410ff4dfa4c5e09c941ea904f4b))
* **privacy:** add call and message privacy controls ([#28](https://github.com/oxidezap/baileyrs/issues/28)) ([ec23236](https://github.com/oxidezap/baileyrs/commit/ec2323622e97143753f13607821e5d648ad58ee4))
* **socket:** add the remaining server-side query wrappers ([#32](https://github.com/oxidezap/baileyrs/issues/32)) ([0a3d39b](https://github.com/oxidezap/baileyrs/commit/0a3d39b24ea68c76d4d16a12156bab8ea8ee981e))
* **socket:** decide and implement the internal-surface compatibility items ([#33](https://github.com/oxidezap/baileyrs/issues/33)) ([2a34474](https://github.com/oxidezap/baileyrs/commit/2a34474fe7f1796829fe960e13c930151fa7a3a2))
* **store:** make the bridge keystore namespaces a documented contract ([#37](https://github.com/oxidezap/baileyrs/issues/37)) ([5abf2d2](https://github.com/oxidezap/baileyrs/commit/5abf2d2dec3fca5d069ba6bb6026ab9b0b561337))


### Bug Fixes

* **chats:** stop silently dropping unsupported chatModify variants ([#29](https://github.com/oxidezap/baileyrs/issues/29)) ([c95a6a0](https://github.com/oxidezap/baileyrs/commit/c95a6a0afe00aac123f4bf7ae66a7b65770f422e))
* **deps:** update whatsapp-rust-bridge to 0.7.0 ([#26](https://github.com/oxidezap/baileyrs/issues/26)) ([10471a4](https://github.com/oxidezap/baileyrs/commit/10471a4add83616d170cc599748513da23a07da9))
* **messages:** stop dropping messageContextInfo on relay ([#34](https://github.com/oxidezap/baileyrs/issues/34)) ([96750da](https://github.com/oxidezap/baileyrs/commit/96750da51e2d1e480844b22bb2e681b62d9ae4c4))
* **types:** align the diverging public signatures with upstream ([#35](https://github.com/oxidezap/baileyrs/issues/35)) ([a546f95](https://github.com/oxidezap/baileyrs/commit/a546f95194965805eff28b9669fef04ab3f11cfa))

## [0.1.0](https://github.com/oxidezap/baileyrs/compare/v0.0.35...v0.1.0) (2026-08-08)


### ⚠ BREAKING CHANGES

* **connection:** make close mean the socket is finished, as upstream does ([#20](https://github.com/oxidezap/baileyrs/issues/20))

### Bug Fixes

* **connection:** make close mean the socket is finished, as upstream does ([#20](https://github.com/oxidezap/baileyrs/issues/20)) ([46a3d0e](https://github.com/oxidezap/baileyrs/commit/46a3d0ecc1efe4e0f7572af6498c9811875ff11f))


### Performance

* **events:** opt the packed receipt and ack paths into borrowed batches ([#25](https://github.com/oxidezap/baileyrs/issues/25)) ([29dc629](https://github.com/oxidezap/baileyrs/commit/29dc629a33820416a8ad15319f1953a543d74473))
* **messages:** resolve the content type once per send ([#22](https://github.com/oxidezap/baileyrs/issues/22)) ([4bd50ab](https://github.com/oxidezap/baileyrs/commit/4bd50ab6115a74f7883efc138a2bacacf5c50514))
* **proto:** give decoded messages a stable shape instead of re-parenting them ([#21](https://github.com/oxidezap/baileyrs/issues/21)) ([ff675ee](https://github.com/oxidezap/baileyrs/commit/ff675ee08a6fc769399425edad0dc7360fa3ce21))

## [0.0.35](https://github.com/oxidezap/baileyrs/compare/v0.0.34...v0.0.35) (2026-08-07)


### Features

* inflate history sync through the bridge ([#15](https://github.com/oxidezap/baileyrs/issues/15)) ([b27bb69](https://github.com/oxidezap/baileyrs/commit/b27bb69d552640bcff59f59f3caf98e616e196da))


### Bug Fixes

* **deps:** bump @oxidezap/whatsapp-rust-bridge to 0.6.4 ([#19](https://github.com/oxidezap/baileyrs/issues/19)) ([3927bfb](https://github.com/oxidezap/baileyrs/commit/3927bfbe8cd9de768a213702fd965530fb38c843))
* **legacy-store:** keep DM and group sessions usable across the upgrade ([#16](https://github.com/oxidezap/baileyrs/issues/16)) ([427347a](https://github.com/oxidezap/baileyrs/commit/427347a67696c655a2b2a48419d70830d99547bc))
