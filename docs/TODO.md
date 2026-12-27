# HexField — Implementation TODO

> Detailed specs for each area live in [`docs/specs/`](specs/).
> Architecture overview and key decisions: [`docs/architecture-plan.md`](architecture-plan.md).
> Extended feature specs (post-Phase 5): [`docs/superpowers/specs/`](superpowers/specs/) — see index below.

---

## Phase 1 — Foundation

**Goal**: Runnable skeleton with identity, layout shell, and SQLite wired up.

- [x] Copy `tauri-app-skeleton` → `HexField/`, rename all references
- [x] Install new npm dependencies (`@tanstack/virtual-core`, `libsodium-wrappers`, `date-fns`, `uuid`, `qrcode`)
- [x] Add new Cargo dependencies (`rusqlite`, `rusqlite_migration`, `tokio`, `tokio-tungstenite`, `negentropy`, `blake3`, `mdns-sd`, `tauri-plugin-deep-link`, etc.)
- [x] Update CSP in `tauri.conf.json` (add `wss:`, `wasm-unsafe-eval`, `media-src blob:`)
- [x] Add `vue-router` + `src/router/index.ts`
- [x] Build 4-column layout shell (`ServerRail`, `ChannelSidebar`, `MainPane`, `MemberList` CSS grid)
- [x] `identityStore` — generate Ed25519/X25519 keypair on first launch, persist to SQLite
- [x] `cryptoService.init()` — WASM init, load or generate keys
- [x] SQLite init: `rusqlite_migration` setup, embed `001_initial.sql`
- [x] Run migration on startup; verify tables exist
- [x] Extend Settings modal: Profile, Voice, Privacy, Notifications tabs
- [x] Privacy tab: deletion behaviour explanation text

---

## Phase 2 — Servers & Channels

**Goal**: Create/join servers, manage channels, member list, messages in SQLite.

- [x] `serversStore` — create, join (via invite code), leave, list
- [x] `channelsStore` — create, reorder, delete, set active
- [x] Server creation UI flow (name, icon upload)
- [x] Invite link generation (`InviteModal.vue`) + join flow
- [x] Channel management UI (create, rename, delete)
- [x] `messagesStore` — SQLite-backed, windowed 100-message cache, cursor pagination
- [x] `MemberList.vue` — right panel, collapsible, online status
- [x] Server manifest generation + signing on server create
- [x] QR code generation for invites (`qrcode` npm package → SVG display)
- [x] `tauri-plugin-deep-link` — register `hexfield://` handler, route to join flow

---

## Phase 3 — Text Chat & Encryption

**Goal**: Live P2P text chat with E2E encryption over WebRTC data channels.

- [x] WS signaling connection lifecycle (`signalingService.ts` + Rust WS actor)
  - [x] `signal_connect` / `signal_disconnect` / `signal_send` Tauri commands
  - [x] Frontend `listen('signal_message', ...)` wired to `networkStore`
- [x] WebRTC peer connection setup (`webrtcService.ts`)
  - [x] `createOffer`, `handleOffer`, `handleAnswer`, `handleIceCandidate`
  - [x] Data channel open → wired to `networkStore` dispatch → `messagesStore`
- [x] Message encryption/decryption via `cryptoService`
  - [x] `encryptMessage` (X25519 ECDH + XSalsa20-Poly1305 + Ed25519 sig)
  - [x] `decryptMessage` (verify sig → decrypt → store plaintext)
- [x] `sendMessage` flow: UUID v7 → optimistic display → encrypt → broadcast → db save
- [x] Receive message flow: decrypt → verify → db save → reactive display
- [x] Typing indicators (`typing_start` / `typing_stop` events over data channels)
- [x] File attachments Phase 1: inline base64 ≤100KB, external URL display
- [x] Image auto-downscale via Canvas API before embedding

---

## Phase 3b — Message Sync

**Goal**: Automatic history reconciliation when peers connect/reconnect.

- [x] Evaluate `negentropy` Rust crate API fit against SQLite schema
  - [x] Suitable: integrated into Rust backend; UUID v7 zero-padded to 32-byte `Id`, timestamp from first 6 bytes
  - [x] `sync_initiate` / `sync_respond` / `sync_process_response` Tauri commands
  - [x] `sync_get_messages` / `sync_get_mutations` / `sync_save_messages` / `sync_save_mutations` / `sync_list_channels`
- [x] Per-channel sync session protocol over WebRTC data channel (`syncService.ts`)
  - [x] Pass 1: reconcile `messages` table per channel
  - [x] Pass 2: reconcile `mutations` table per channel
  - [x] Pass 3 (per-server, on connect): reconcile `mutations` where `channel_id = '__server__'`
- [x] `src/utils/hlc.ts` utility — `generateHLC`, `advanceHLC`, `compareHLC`; `advanceHLC` called on message receive
- [x] Offline message queue: messages written to SQLite while offline → included in next negentropy sync automatically
- [x] Test: two clients diverge offline, exchange messages, reconnect → verify full consistent history
  - [x] `syncService` unit tests: `startSync` sends correct `sync_neg_init` set (channels × tables + server pass)
  - [x] `handleSyncMessage('sync_neg_init')` — responder calls `sync_respond`, sends `sync_neg_reply`
  - [x] `handleSyncMessage('sync_neg_reply')` — initiator pushes `have_ids`, requests `need_ids`
  - [x] `handleSyncMessage('sync_push', messages)` — saves via `sync_save_messages`, triggers `loadMessages`
  - [x] `handleSyncMessage('sync_push', mutations)` — saves via `sync_save_mutations`, triggers `loadMutationsForChannel`; server-level mutations do NOT trigger channel refresh
  - [x] `handleSyncMessage('sync_want')` — fetches and sends `sync_push` back
  - [x] E2E "two-client offline diverge + reconnect" test deferred to QA/integration phase (requires real Tauri process pair)

---

## Phase 4 — Reactions & Emoji

**Goal**: Emoji reactions on messages, custom server emoji.

- [x] Reaction UI — pill display on `MessageBubble.vue`, optimistic add/remove
- [x] `db_save_mutation` for `reaction_add` / `reaction_remove`
- [x] Reactions materialized in `messagesStore` from mutations log
- [x] Built-in Unicode emoji picker (`emoji-data.json` ~80KB, 1000 common emoji)
- [x] `EmojiPicker.vue` — Teleport to body, tabs (Recent | Server emoji | Unicode categories)
- [x] Custom emoji upload flow (validate → Canvas resize to 128×128 → disk write via Rust)
- [x] `emojiStore` — lazy-load metadata, `get_emoji_image` on demand
- [x] P2P emoji gossip: `emoji_sync` metadata broadcast on reconnect, `emoji_image_request` lazy fetch
- [x] Max 20 distinct reactions per message
- [x] Quick-react bar: track per-user reaction usage counts in `emojiStore`; show top 3 most-used emoji as instant-access buttons in the hover action bar alongside the full-picker button

---

## Phase 4b — Device Linking

**Goal**: Link additional devices under the same identity without a central authority.

- [x] Device keypair generation at first launch (separate from identity keypair)
- [x] `devices` SQLite table + `db_save_device` / `db_load_devices` Tauri commands
- [x] "Link new device" UI: generate QR code with `linkToken` (5-minute expiry)
- [x] `device_link_request` / `device_link_confirm` P2P protocol
- [x] Attestation signing: Device A signs Device B's public keys
- [x] Attest gossip: broadcast `device_attest` mutation to all known servers/contacts
- [x] Multi-device encryption: encrypt messages to ALL attested devices of each recipient
- [x] Device revocation flow: signed `device_revoke` mutation → peers stop encrypting to it

---

## Phase 5 — Voice & Screen Share

**Goal**: Real-time voice chat and screen sharing over WebRTC.

- [x] `voiceStore` — join/leave voice channel, local stream, session state
- [x] `audioService.ts` — attach/detach remote streams, VAD (AnalyserNode RMS polling), mute/deafen
- [x] `webrtcService` — add audio track to existing peer connections on join
- [x] `VoiceBar.vue` — bottom strip in channel sidebar (not fixed overlay), shown while in voice session
- [x] `VoicePeerTile.vue` — speaking ring animation, video/screen share frame
- [x] Mute / deafen controls with keyboard shortcut support (Ctrl+Shift+M / Ctrl+Shift+D)
- [x] Screen share — Windows path:
  - [x] `get_screen_sources` Rust command stub (returns empty; Win32 enumeration deferred to Phase 6)
  - [x] **Investigated `chromeMediaSourceId` in WebView2** — Win32 enumeration (EnumWindows + PrintWindow + BitBlt) is complex for marginal UX gain; decided to use `getDisplayMedia()` everywhere; `startScreenShare` simplified, dead `showScreenSourcePicker` helper removed
  - [x] `ScreenSharePicker.vue` modal — **not needed**; system-native `getDisplayMedia()` picker is adequate on Windows 10/11
- [x] Screen share — macOS path:
  - [x] `getDisplayMedia()` via WKWebView (macOS 12.3+)
  - [x] Add `NSScreenCaptureUsageDescription` to Info.plist
  - [ ] Plan Rust `CGDisplayStream` fallback (Phase 6) for macOS < 12.3
- [x] `addScreenShareTrack` — `replaceTrack()` on existing peer connections
- [x] Mesh voice limit: warn UI at >8 participants; note SFU as future work
- [x] Apply browser-native noise suppression / echo cancellation constraints on `getUserMedia` (spec §12)
- [x] Voice loopback (hear own voice) toggle in VoiceBar and Settings > Voice (spec §10)
- [x] Voice participants shown in ChannelSidebar under their channel with speaking ring (spec §11)
- [x] `VoiceContentPane.vue` — screen share live video in content pane, per-sharer show/hide (spec §13)
- [x] `voiceStore.screenStreams` map — store remote video tracks keyed by userId (spec §13)
- [x] `UserProfileModal.vue` — click avatar to open profile; own profile editable; per-peer volume slider (spec §15)
- [x] Video quality + bitrate settings in Settings > Voice & Video (spec §14)
- [x] Custom user avatar upload (static + animated GIF) in own-profile view in `UserProfileModal` (spec §16a)
- [x] `<AvatarImage>` component — replaces initials circles everywhere; GIF frozen by default, animates on hover (spec §16a)
- [x] Broadcast avatar + profile changes to peers via `profile_update` P2P mutation (spec §16a)
- [x] Server avatar upload (admin only) in server settings; shown in `ServerRail` replacing initials circle (spec §16b)
- [x] Broadcast server avatar via `server_avatar_update` P2P message to connected peers (spec §16b)
- [x] User presence status broadcast (`presence_update` P2P message) on status change and peer join (spec §17)
- [x] `ServerMember.status` field + `MemberRow` status dot wired to live presence data (spec §17)
- [x] `<StatusBadge>` component — per-status SVG shape (circle/crescent/minus/hollow) + color for colorblind accessibility; replaces plain CSS dot everywhere (spec §17)
- [x] Profile bio text (≤200 chars) and auto-derived gradient banner in `UserProfileModal`; banner color/image picker deferred to Phase 6 polish (spec §18)
- [x] P2P `profile_request` / `profile_update` protocol to fetch remote user's full profile on demand (spec §18)

---

## Test Coverage — Retroactive (Phases 1–5)

> No tests were written during implementation. The items below represent the full test debt for shipped code.
> Convention: `src/<path>/__tests__/<file>.test.ts` for frontend; `#[cfg(test)]` blocks in the same Rust file.

### `cryptoService.ts`
- [x] `encryptMessage` → `decryptMessage` round-trip (X25519 ECDH + XSalsa20-Poly1305)
- [x] Ed25519 `signMessage` → `verifyMessage` round-trip
- [x] `decryptMessage` rejects tampered ciphertext (returns null / throws)
- [x] `decryptMessage` rejects mismatched signature
- [x] Key derivation is deterministic for the same seed

### `identityStore`
- [x] First launch: generates Ed25519/X25519 keypair and persists to DB
- [x] Subsequent launch: loads existing keys without generating new ones
- [x] `setAvatar` stores data URL and exposes it via `avatarDataUrl`

### `serversStore`
- [x] `createServer` writes to DB and populates `servers` reactive map
- [x] `upsertMember` preserves existing `avatarDataUrl` when caller omits it
- [x] `upsertMember` silently rejects unknown `serverId`
- [x] `upsertMember` applies incoming `avatarDataUrl` when provided

### `channelsStore`
- [x] `createChannel` appears in `channels[serverId]` sorted by position
- [x] `renameChannel` updates DB and reactive state atomically
- [x] `deleteChannel` removes entry from map and DB

### `messagesStore`
- [x] `sendMessage` adds optimistic entry then DB-persisted entry with same `id`
- [x] `getMessagesWithMutations`: `edit` mutation applies last-write-wins (HLC order)
- [x] `getMessagesWithMutations`: `delete` mutation nulls `content`
- [x] `getMessagesWithMutations`: `reaction_add` / `reaction_remove` fold correctly
- [x] Cursor pagination: `loadMessages` returns correct window and advances cursor
- [x] `loadMessages` on empty channel returns empty array without error

### `hlc.ts`
- [x] `generateHLC` produces monotonically increasing values within the same millisecond
- [x] `compareHLC` orders by wall time first, then by sequence counter
- [x] `advanceHLC` advances past a remote HLC that is strictly ahead of local clock

### `devicesStore`
- [x] `receiveAttestedDevice` persists device with `revoked: false` (not integer `0`)
- [x] `revokeDevice` marks device `revoked: true` in DB and reactive state

### Rust — `db_save_message` / `db_load_messages`
- [x] Save a message then load it back: returned row is field-for-field identical
- [x] Cursor pagination: `before_ts` excludes messages at or after the cursor
- [x] Loading an empty channel returns an empty vec without error

### Rust — `db_save_mutation` side effects
- [x] `delete` mutation causes subsequent `db_load_messages` to return `content = NULL` for target
- [x] `edit` mutation: later HLC timestamp wins over an earlier one for the same `message_id`
- [x] `reaction_add` mutation is idempotent (same user + emoji stored once)
- [x] `reaction_remove` after `reaction_add` cancels it in the materialized view

### Rust — `db_upsert_member`
- [x] Insert new member then upsert with different `display_name` — row is updated, not duplicated
- [x] Upsert preserves all fields when updating only `display_name`

### Rust — `db_save_device` / `db_load_devices`
- [x] Save `revoked: false`, load back → `revoked` is `false` (bool, not `0`)
- [x] Save `revoked: true`, load back → `revoked` is `true`
- [x] Saving two devices for the same user; load returns both

---

## Phase 5b — P2P File Attachments

**Goal**: Large file transfers without a server, using content-addressed gossip.

- [x] BLAKE3 content-addressed storage: `$APPDATA/hexfield/attachments/{hash[0:2]}/{hash}.bin`
- [x] Chunked download over WebRTC data channels (chunk size 256KB)
- [x] `attachment_want` / `attachment_have` gossip protocol
- [x] Partial download tracking (`.part` bitfield file + `.bits` sidecar)
- [x] Chunk integrity verification against content hash
- [x] Seeding: serve chunks from local cache to requesting peers
- [x] Retention setting (default 30 days) — wired to auto-pruning
- [x] Phase 1 inline base64 path remains active for ≤100KB
- [x] `AttachmentPreview.vue`: image/video/audio/file + lightbox + progress bar + download button
- [x] **Tests**
  - [x] BLAKE3 hash is deterministic for same content
  - [x] Chunk reassembly produces byte-identical file to original
  - [x] Partial download resumes from correct chunk offset
  - [x] Chunk integrity: corrupted chunk is rejected and re-requested
  - [x] Retention pruning removes files older than configured threshold

### 5b-ii — Content-Addressed Image Storage & Negentropy Sync Expansion
- [x] BLAKE3 image save/load Tauri commands (`db_save_image`, `db_load_image`)
- [x] Migration 011: `avatar_hash` / `banner_hash` columns on `members` table
- [x] `imageCache` utility (LRU, data URL → blob URL management)
- [x] `AvatarImage` component updated to resolve hash-based images from CAS
- [x] All upload flows (identity, server icon, emoji) save via CAS + store hashes
- [x] Gossip layer hash+fetch protocol for avatar/banner images
- [x] Data URL → CAS migration for pre-existing avatars/banners
- [x] New mutation types: `channel_create/update/delete`, `member_join`, `member_profile_update`, `emoji_add/remove`
- [x] Rust `apply_mutation_side_effects` handles all 15 mutation types (36 tests)
- [x] `syncService._onPush` hydrates server-level mutations (channels, members, emoji)
- [x] `networkStore.handleMutationMessage` applies channel/member/emoji mutations
- [x] Gossip removed for `member_announce`, `channel_gossip`, `emoji_sync` (replaced by negentropy mutations)
- [x] One-time mutation backfill for pre-existing members, channels, and profiles
- [x] Sync reordering: `__server__` mutations sync first for fast hydration
- [x] Join flow creates `member_join` mutations for negentropy sync
- [x] Integration tests for mutation-based channel/member/emoji sync
- [x] **Follow-up**: Optimize `AvatarImage` to use `convertFileSrc` + asset protocol (avoid base64 round-trip) — `imageCache.ts` uses `convertFileSrc()`; migration `012_drop_data_url_cols.sql` confirms transition complete
- [x] **Follow-up**: Remove deprecated `avatar_data_url` / `banner_data_url` columns after migration period — done in `012_drop_data_url_cols.sql`
- [ ] **Follow-up**: Add retention policy differentiation (avatars exempt from pruning)
- [ ] **Follow-up**: Add negentropy sync for `devices` table

---

## Phase 5c — NAT Relay

**Goal**: Connect peers behind symmetric NAT without requiring a central server.

- [x] NAT type detection at startup (dual-STUN comparison → `detectNATType()`)
- [x] Relay capability advertisement in gossip/presence messages
- [x] `buildICEConfig(userId)` — dynamic ICE config using known relay peers
- [x] Evaluate `turn` crate (webrtc-rs) for client-side TURN listener — **deferred**: crate is large/complex; browser-native WebRTC already handles TURN client-side when ICE servers are configured; Rust-side relay listener can be added later if peer demand warrants it; for now users configure external TURN in Settings > Voice
- [x] Rendezvous server (`server/`) — Axum 0.8 + Diesel 2 (SQLite) optional relay
  - [x] Ed25519 challenge-response auth (`/auth/challenge` → `/auth/verify`)
  - [x] User registry + discoverability (`GET /users?q=`, `PUT /users/me`)
  - [x] Server registry + visibility levels (public/unlisted/secret)
  - [x] Invite code hosting (`POST /invites`, `GET /invites/:code`)
  - [x] TURN credential generation (coturn HMAC-SHA1 shared-secret)
  - [x] WebSocket signal relay (offer/answer/ICE forwarding, presence broadcast)
  - [x] Per-IP rate limiting (tower-governor) + per-client WS rate limiting
  - [x] Dockerfile + README with full API reference
  - [x] Client auto-connect + auth flow in `networkStore.connectToRendezvous()`
  - [x] Client invite registration to rendezvous server in `InviteModal`
  - [x] Settings > Privacy: rendezvous URL input + discoverability toggle
- [x] Settings > Voice: manual TURN server entry
- [x] UPnP/NAT-PMP port forwarding via `igd-next` (auto-forward LAN signal port)
- [x] Public IP discovery via STUN, stored in Rust AppState for endpoint generation
- [x] WAN `"direct"` endpoint embedded in invite links when UPnP + STUN succeed
- [x] UPnP mapping cleanup on app disconnect
- [ ] Test: symmetric NAT simulation (two clients behind carrier-grade NAT), verify relay fallback — requires real NAT environment; cannot be unit-tested; defer to QA/integration testing phase
  - [x] NAT lab: `scripts/netlab/netlab.sh` (netns + iptables NAT + tc netem + coturn) and `.github/workflows/netlab.yml` matrix
  - [x] Headless probe `hexfield-netprobe` (`--features netprobe`) driving the real `lan` + `webrtc_manager` code via `EventSink`
  - [x] `WebRTCManager::set_ice_servers()` — ICE servers configurable in Rust (app default unchanged: Google STUN)
  - [x] `WebRTCManager::set_relay_only()` + netprobe `--relay-only`
- [ ] **Network compatibility** — see [`network-compatibility-plan.md`](network-compatibility-plan.md); order 2 → 3a → 3c → 1b → 1 → 6a → 4 → 5 → 6b → 7 → 8; each step flips lab rows
  - [x] Decision: default infra = GCP e2-micro rendezvous + Cloudflare TURN (user-configurable)
  - [x] Decision: relay policy — text/presence/sync/image previews only over our relays; no voice/video; full-res images over direct connections
  - [x] Decision: manual-exchange UX placement — first-class "Direct Connect (no server)" entry in the server rail "+" menu
  - [x] 1.0 — **Blocker for public deploy:** real session tokens verified by `/ws` (today `token` = userId, unverified) **and required by `/turn/credentials`** (unauthenticated today — with Cloudflare configured, anyone could mint credentials on our bill); remove server presence/typing broadcasts; WS keepalive ping; `peer_unavailable` reply to sender. Done: HMAC-SHA256 session tokens (`HEXFIELD_SESSION_SECRET`), user ID pinned to its first sign key, Bearer auth on all authenticated routes, reconnect re-authenticates. Follow-ups done: server-signed single-use login challenges (no per-user challenge to overwrite), token sent as `Authorization: Bearer` on the `/ws` upgrade (not the query string), `session_expired` + close 4001 at expiry with in-band `auth` refresh at 80% TTL; `?token=` and challenge-less `/auth/verify` removed (deploy server before clients)
  - [ ] 1 — Rendezvous signaling fallback for joins (invite `rendezvous` field, WS actor → `EventSink` module, probe `--rendezvous`, server in lab) — rows `cone-nofwd-rdv`
    - [x] App side: invite carries `rendezvous`; Join view/modal fall back to it after direct/LAN endpoints fail; early `peer_unavailable` rejection; distinct errors (no server / inviter offline / timeout)
    - [x] Connect to the invite's rendezvous when the joiner is already on a different one: an extra connection (`signal_connect_extra`, own session token, `signal_extra_state` events) carries the inviter's signals; the primary connection is left alone; same server (normalized URL) reuses the connection
    - [x] WS actor → `src-tauri/src/rendezvous.rs` (emits through `EventSink`), probe `--rendezvous` (Ed25519 challenge/verify, direct dial first then fallback), `hexfield-server` in the lab (`signal` column `rdv`), rows `cone-nofwd-rdv` + `symA-symB-nofwd-rdv-turn` (pass)
    - [ ] Two-instance manual test: join through an invite whose rendezvous differs from the joiner's configured server
    - [ ] Extra (join-time) rendezvous connections are not reconnected or token-refreshed when they drop (signals to that peer then fall back to the primary server); other members of the joined server are only reached through the inviter's server if they signal first
  - [ ] 1b — Manual offer/answer code exchange (non-trickle SDP, signed compact codes, Invite/Join modal UI, probe file exchange) — row `cone-nofwd-manual`
    - [x] App side: `create_offer_code`/`accept_offer_code`/`apply_answer_code` (non-trickle), Ed25519-signed gzip+base64url codes with 10 min expiry and known-key check, `DirectConnectModal.vue`
    - [x] Probe file exchange (`--offer-out/--answer-in`, `--offer-in/--answer-out`; raw non-trickle SDP as JSON files) + rows `cone-nofwd-manual` (pass) and `symA-symB-nofwd-manual` (fail, needs TURN)
    - [ ] Two-instance manual test of the Direct Connect modal
  - [x] 2 — `webrtc_set_ice_servers` command fed by `buildICEServers()` (TURN creds refresh at 80% TTL, custom-TURN settings watch, 2nd STUN); `setICEConfigBuilder()` stub removed; Cloudflare TURN credential backend in `server/src/routes/turn.rs` (coturn kept); server now compiles again (hmac 0.13) and is built/tested in CI
  - [x] 3a — Relay-only retry: offerer re-offers with relay-only ICE if the data channel isn't open after 15 s and TURN is configured (`relayOnly` in `signal_offer`, `webrtc_relay_retry` event) — `sym*-turn` rows pass at ~17 s; `cone-fwd-turn` guard stays direct
  - [x] 3c — Enforce relay policy: per-peer `connectionType` (`lan`/`direct`/`relay`) on `webrtc_connected`; Rust skips audio/video tracks for relayed peers; relayed badge in voice sidebar + peer tiles; no `attachment_have`/seeding/chunk serving over relay; heartbeat 30 s / timeout 75 s for relayed peers; relay-only ICE keepalive 10 s (disconnect 25 s, fail 45 s); lab asserts connection type (`--expect-type`)
  - [x] 3d — Inline image previews (option A): ≤24 KB WebP/JPEG (640→480→320 px) in `Attachment.previewDataUrl`, ≤36 K chars per message, validated on receive/render; receivers show the preview and auto-fetch the original (re-asking when connected peers change); fixed pre-existing receiver bugs (received attachments rendered nothing; downloads never requested chunks; progress used 256 KB chunks)
  - [x] Multi-image messages: per-image preview target shrinks with the image count (`computePreviewTargetBytes`), previews regenerate when images are added/removed
  - [x] **Privacy gap (pre-existing):** attachment metadata (name, hash, now preview) is sent in plaintext alongside the per-recipient encrypted envelopes, and `broadcast()` reaches every connected peer — including peers not in that server; anyone with the hash can fetch the file. Encrypt attachment metadata inside the envelope and scope chat broadcasts to server members. Done: metadata in an encrypted blob with a per-recipient `attachmentKey` (spec 08 §4.1, old peers still read/ignore), chat/reactions/edits/deletes sent only to server members, receive-side author-membership check; preview budget cut to 18 KB/image, 27 K chars/message
  - [x] **History sync leak:** `startSync` / `_onNegInit` / `_onWant` / `_pushItems` serve every channel to every connected peer as plaintext with no membership check — filter both sides (needs Rust for the server-wide pass)
    - Done: sync frames carry `serverId`; we only reconcile, serve or accept servers where both we and the peer are members (`serversStore.isServerMember`). Rust `sync_*` commands take `server_id` and check the channel is in that server; `sync_get_*` return only rows of the scoped channel/server whatever IDs are asked; new `sync_scope_messages`/`sync_scope_mutations` gate pushes at the top of `_onPush`. The server-wide pass runs per server: `__server__` mutations are attributed from the row alone (`target_id` for server/governance types, else `newContent.serverId`), so `channel_update`/`channel_delete`/`emoji_remove` now carry `serverId`; unattributable rows never sync
  - [x] **Unverified mutations:** `handleMutationMessage` applies any peer's mutation with `verified: true` and no signature or author check (anyone can edit/delete anyone's messages) — sign per spec 08 §5 and check authorship. Done: every mutation is signed at creation (`signMutation`, signed fields in spec 08 §5), `mutations.sig` column (migration 014), one receive check `authorizeMutation` (`src/services/mutationAuth.ts`) for the live path and the sync push path; unsigned rejected; edit = own message, delete = own or admin, reactions by the signer, `member_join` self-only with no key replacement and elevated roles only for the owner; unknown targets dropped (sync re-offers them). The joiner no longer forges the owner's `member_join` — the owner signs its own in `createServer`
    - [x] **Gap:** server / role / channel / moderation / emoji / voice / governance mutations are checked for a valid signature only — no per-author permission check (spec 11 `hasPermission` does not exist yet), so any member can still sign e.g. `role_assign` or `channel_delete`
      - Done: `src/utils/permissions.ts` (`hasPermission`, `canAssignRole`, `outranks`, built-in role flags and levels, spec 11 §2). `authorizeMutation` (live + sync) attributes every mutation to one known server, rejects banned and non-member authors and unsupported types (incl. `device_*`), and checks the per-type permission table in spec 11 §3.1 (role/kick/ban/voice also need the author to outrank the target; `owner` is never assignable). `voice_mute`/`voice_unmute` now carry `serverId`. Sync retries rejected rows of a push while a pass accepts rows (dependency order inside a batch)
    - [x] **Gap (membership):** a validly self-signed `member_join` for any server we know is accepted (live and sync) — nothing proves the joiner was invited or approved, and history sync trusts the member list. Needs an invite/manifest-backed or admin-signed join proof (spec 11). What is enforced now: signature, self-join only (live sender = author), no key replacement, `owner`/`admin` roles only for the server owner
      - Done: join admission (spec 11 §4.1). The admitting member signs `{serverId, userId, both keys, admittedBy, issuedAt}` in `serversStore.admitMember` and sends it in `manifest.admission`; the joiner checks it and puts it in its `member_join`; receivers need it (except for the owner's own join), admitter = non-banned member with `CREATE_INVITE` (every member, as invites are not admin-only), signature under the admitter's known key. Banned joiners rejected. The joiner stores a non-owner host as `member`, not `admin`, and refuses a host whose key differs from a known one
      - [x] Non-mutation path into the member list: the host's open-mode join-request handler in `networkStore.ts` checks the invite token, then calls `serversStore.upsertMember` with whatever keys the joiner sends — it could overwrite an existing member's keys (reject a key change for a known user ID). Done: the open-mode handler, `approveJoinRequest` and `approveCapsule` all go through `admitMember` (refuses a key change for a known user ID, missing keys, our own ID, banned users; keeps an existing member's roles)
      - [ ] Server manifest is not owner-signed (spec 11 §4): the joiner trusts the answering host for the server record and `ownerId`
      - [ ] Permissions use the roles we hold now, not the roles at the mutation's logical time (no causal role replay); received `role_assign`/`role_revoke` are applied in memory only (not persisted to `members.roles`) and the UI does not create them; sync does not apply received `server_update`/`role_*`/`member_kick|ban|unban`/`access_mode_update` to in-memory state (stored only)
      - [ ] `closed` access mode is advisory against a modified member client: any member (`CREATE_INVITE`) can sign an admission (spec 11 §4.1 decision)
      - [ ] `handleDeviceAttest` fills a member record's empty keys from `identitySignKey`/`identityDHKey` gossip without checking that `device.userId` is the sending peer
    - [ ] Existing dev DBs hold unsigned mutation rows; peers now reject them when they are synced (no compat path by design)
  - [x] Receive: check the message's channel belongs to its server — live `chat_message` (retry while the channel is unknown, drop on mismatch) and live mutations (`channelId` must be a channel of the wire `serverId`); synced mutations must belong to the pushed channel and edit/delete/reactions must match their target's channel
    - [x] Synced chat messages (`sync_push` messages branch) are not yet checked for channel/server consistency — was already done by the history-sync scoping (`sync_scope_messages` keeps only rows of the frame's channel and server, channel must be in that server). Now also drops rows whose author is not a member of the server, and clears `verified` (synced rows are not signature-checked)
    - [ ] Synced chat messages carry no author signature: a peer that shares the server can forge history rows for any member's `author_id`
  - [x] Receive: edit text is E2E-encrypted — live `edit` mutations carry `newContent` and `sig` only inside per-recipient envelopes (spec 08 §4.2); history sync still sends rows in plaintext over DTLS to peers who share the server
  - [x] Typing indicators go only to members of the channel's server; received ones count only from members
  - [x] Attachment seeding scope: `attachment_have` and chunks only to peers who share a server where the file is in use (chat attachment, member avatar/banner, server avatar; spec 12); malformed hashes dropped (JS and Rust); unsolicited chunks not written
  - [x] 3b — Root cause: not webrtc-rs. The lab's coturn had no default route; its first failed send to a peer's private host address stopped all forwarding for the allocation. Lab `hf-pub` now has a default route (sym TURN rows ~2.1 s, no retry); new `*-turn-noroute` row keeps the 3a retry tested; plan advises `--denied-peer-ip` for private ranges
  - [x] 4 — ICE restart + heartbeat-timeout reconnect with backoff; probe `--duration`; rows `flap`, `rebind`, `host-restart` (details and lab numbers: plan step 4)
    - [x] Reload reconnect: `handle_offer` applied an offer from a new remote PC (new DTLS fingerprint) to a still-`Connected` PC as a renegotiation, so after a webview reload (also a stall-recovery or relay-only re-offer) neither side recovered. It now replaces the PC; e2e `reloads the page` tests reload each side
    - [x] A PC whose SCTP association closed while the PC stays `Connected` (remote went away without a new offer) kept its dead data channel in the slot: `get_connected_peers` still listed the peer and no `webrtc_disconnected` fired. The data channel `on_close` now removes the entry, emits one `webrtc_disconnected` and closes the PC (not for a connection being replaced)
    - [x] ICE restart on `disconnected` by the PC's original offerer (same PC, data channel kept); `handle_offer` reuses the PC for any same-fingerprint offer while not `Closed`; `handle_answer` re-offers when the answer comes from a new remote PC
    - [x] Reconnect with backoff (`src/utils/peerReconnect.ts`): after `webrtc_disconnected` or a heartbeat timeout, the lower-ID side re-offers (2 s … 60 s, 8 attempts); skips peers outside our servers; stopped by `disconnect()`
    - [x] Probe `--duration` / `--reconnect-after-secs` (reports `reconnects`, `ice_restarts`, `downtime_ms`, `recovered`); netlab event column + rows `cone-fwd-stun-flap`, `symA-coneB-fwd-turn-rebind`, `symA-symB-fwd-relay-rebind`, `cone-fwd-stun-host-restart` — 5/5 each in WSL
    - [ ] Relay-only PCs notice a dead path only after 25 s (`RELAY_ICE_DISCONNECTED`), so the relay rebind row recovers by the heartbeat reconnect (~26 s down), not an ICE restart
    - [ ] Two-instance manual test: Wi-Fi ↔ hotspot switch, laptop sleep/wake, kill and restart one instance (lab covers the probe only)
    - [ ] Signaling does not correlate answers with offers: a late answer to a replaced offer can be applied to the newer PC (seen in the flap row; `handle_answer`'s fingerprint check turns it into one extra re-offer). Add an offer/session id to `signal_offer`/`signal_answer`
    - [ ] Peer-relay signaling path for reconnects (plan: LAN → rendezvous → peer relay) — only LAN and rendezvous today
  - [x] 5 — UDP-blocked networks: TURN over TCP and TLS (`turns:` on 443, certificate checked against the OS trust store) instead of a WS relay; `HEXFIELD_TURN_URL` takes several URLs; lab rows `udpblock-fwd-turn` (fail), `udpblock-fwd-turn-tcp`, `web-only-rdv-turns`, `web-only-both-rdv-turns` (pass)
  - [ ] 6a — Data channels stall at 2–3% loss (webrtc-sctp `inflight queue TSN` / `Invalid SystemTime`; lab rows `*-lossy`, `*-loss` are `any`) — upstream check, app-level retry/ack, flip rows to `pass` at 20/20
    - [x] Root cause: webrtc-sctp 0.17.1 `process_selective_ack` pops in-flight chunks before validating the SACK, so one bad SACK desyncs the ack point forever. Watchdog added: reconnect when `buffered_amount()` hasn't drained for ~80 s (no measurable lab change: 7/10 vs 14/20)
    - [x] Patch webrtc-sctp (vendored 0.17.1 in `src-tauri/patches/webrtc-sctp`, `[patch.crates-io]`): validate the SACK before popping, apply phase can't fail. Injected clock step: 0/10 unpatched vs 10/10 patched. Matrix settings N=20: relay-loss 20/20 both builds, lossy 17/20 both (spontaneous stall didn't reproduce), so rows stay `any`
    - [x] Probe `--ping-interval-ms` / `--ping-timeout-secs`, `reconnects` in the result; `netlab.sh` `JOINER_ENV` (libfaketime clock-step recipe in `scripts/netlab/README.md`). Unpatched build with a 150 s echo window: the watchdog recovers 3/3 runs (one reconnect, 59/60 echoes)
    - [ ] Upstream: issue [webrtc-rs/webrtc#914](https://github.com/webrtc-rs/webrtc/issues/914) is closed; the maintainer accepts bug-fix PRs on `v0.17.x`. Open the two sctp PRs (SACK desync, delayed-ack timer; drafts in `docs/upstream/webrtc-sctp-sack.md`; 0.17.5 still has both bugs); drop the patch once a release has the fixes (`PATCHES.md`)
    - [x] Flip `symA-symB-fwd-relay-loss` to `pass`: CI 20/20 since the SACK patch (20 NAT-matrix runs), lab 20/20 with the current patch
    - [x] `cone-fwd-stun-lossy` connect-stage failures (all at `ice`). Root cause: webrtc-ice sent one STUN Binding request per server, no retransmit. Patched (vendored 0.17.5 in `src-tauri/patches/webrtc-ice`): lab 262/300 before, 299/300 after; row is `pass`. Upstream draft: `docs/upstream/webrtc-ice-stun-retransmit.md`. Rarer `sctp`: lost DTLS final flight, webrtc-rs#921, fixed by the bump to 0.17.5 (lab, 40 runs side by side: 0.17.5 34/40, all 6 failures at `ice` with one srflx timeout; 0.17.1 33/40)
    - [x] Bump `webrtc` 0.17.1 → 0.17.5 (DTLS final-flight fix #921, TURN over TCP/TLS #976, SCTP limits and panic fixes against hostile peers); webrtc-sctp 0.17.5 re-vendored with both fixes re-applied
    - [x] Spurious SCTP T3-rtx timeouts: webrtc-sctp `AckTimer` could not be restarted after it fired, so every second single message got no delayed SACK and the sender's T3-rtx fired. Patched (plus stale-timeout guard in both timers): delay 100ms, 30 pings: 14/13 T3 timeouts and 2 RTT samples → 0/0 and 28–29, 5 runs each
  - [x] 6b — Voice under impairment: probe `--media-secs` (synthetic Opus both ways; loss, jitter, RTCP round trip, pass/fail limits); lab rows `cone-fwd-voice`, `-lossy` (2% / 150 ms one way), `-slow` (512 kbit) are `pass`
    - [x] RTCP was never read, so webrtc-rs ignored receiver reports (no round-trip time). Read it for audio senders and receivers
    - [x] Voice loss concealment: `voice_playout.rs` (adaptive jitter buffer, Opus in-band FEC and PLC); the lab voice rows also limit audible silence
    - [x] Screen share loss recovery: `video_receive.rs` (reorder, wait for retransmits, skip to a keyframe), NACK and PLI answered by the sender, SRTP replay window 64 → 4096; lab rows `cone-fwd-screen`, `cone-fwd-screen-lossy`
    - [x] A renegotiation skipped because the PC was not `Stable` was never retried (a screen share started while voice was still negotiating never reached that peer), and simultaneous offers left both sides waiting (webrtc-rs has no working rollback). The manager now remembers the owed offer and sends one when the negotiation ends; the lower user ID yields on glare
    - [x] Relay policy on a changing path: tracks added while connecting were sent over TURN. Local media is now taken off a relayed connection, a changed path is reported to the frontend (`webrtc_connection_type`), and the tracks come back when the path is direct again
    - [ ] A keyframe request waits for the next captured frame, and Windows captures only on change, so a viewer who loses the picture of a static screen sees the old one until something moves. Re-encode the last frame instead
  - [x] 7 — IPv6 endpoints in invites, all invite addresses dialed at once, double-NAT and IPv6 lab rows
  - [ ] 7 follow-up — open the router firewall for IPv6 (PCP or UPnP `AddPinhole`); optional IPv6-only / NAT64 lab row
  - [ ] 8 — Deploy default infra (GCP e2-micro + Caddy + Cloudflare TURN, needs 1.0) with usage alerts at 80% of free tiers; real-world validation across home / hotspot / guest Wi-Fi
    - [x] Deployment files, setup guide and usage alerts (`server/deploy/`); server rate limit fixed (it refilled one request every `rps` seconds, and shared one limit behind a proxy)
    - [ ] Deploy (accounts, domain and secrets: by the user), then check the Cloudflare usage query against the real account
    - [ ] Set the default server in the app and add the privacy note (plan, "Default infrastructure") to Settings > Privacy
    - [ ] Real-network matrix, with a voice and screen share call between two apps
- [x] **Tests**
  - [x] `detectNATType()` returns expected type for full-cone, port-restricted, and symmetric setups (mock STUN)
  - [x] `buildICEConfig` includes relay candidates when NAT type is symmetric
  - [x] Relay peer advertisement is included in gossip message schema

**Phase 5c Rollup:** All checkpoint items complete. Symmetric NAT testing deferred to QA/integration phase (real NAT environment required; cannot be unit-tested). Rendezvous server framework deployed with Diesel 2 ORM; route handlers ready for implementation in Superpowers phase.

---

## Phase 6 — Polish & Hardening

**Goal**: Production-ready: notifications, search, key security, pruning, storage limits.

- [x] OS notifications via `tauri-plugin-notification` (mentions, DMs)
  - [x] Fix: Tauri `document.visibilityState` always `'visible'` → use `getCurrentWindow().isFocused()` instead
  - [x] Per-server notification prefs (`all` / `mentions` / `muted`) with timed mute
  - [x] Per-channel notification overrides (`inherit` / `all` / `mentions` / `muted`) with timed mute — accessible via channel right-click → Notification settings
  - [x] Keyword filters (global or per-server) — elevate 'mentions'-level notifications
  - [x] Rules hierarchy: channel mute → server mute → channel level → server level → keyword match
  - [x] Web Audio synth sounds (`soundService.ts`) for message / mention / voice join/leave events
  - [x] Per-event custom sound upload (data URL, ≤2 MB) with synth fallback on decode failure
  - [x] `notificationStore.notify()` replaces `messagesStore.maybeNotify()` — all callers migrated
  - [x] Voice join/leave events (self + peers) routed through notificationStore
  - [x] `SettingsNotificationsTab.vue` rewritten: global toggles, sound customization, per-server prefs, keyword filters
- [x] Unread badges on `ServerIcon` and `ChannelItem`
- [x] Mention highlights (`@username` parsing in messages)
- [x] Message search — SQLite FTS5 (only indexes non-null content)
- [x] Passphrase-wrapped key storage (Phase 2 crypto tier: Argon2id → requires `libsodium-wrappers-sumo`)
- [x] OS keychain integration (Phase 3 crypto tier: `keyring` crate)
- [x] Storage limit enforcement (5 GB default, 10 GB max, user-configurable)
  - [x] Background pruning: attachment files (oldest first), then message content
  - [x] Storage usage display in Settings > Privacy
- [x] Server admin archive / re-baseline
  - [x] Archive bundle export (signed, compressed snapshot)
  - [x] `server_rebaseline` mutation with `historyStartsAt` + `hexfield://archive/...` deep link
  - [x] Archive import flow (import prompt on deep-link click)
- [ ] macOS Rust-side screen capture fallback (`CGDisplayStream`) for macOS < 12.3
- [ ] Linux Wayland screen share via XDG Desktop Portal
- [ ] Auto-update flow (already in skeleton — verify works end-to-end)
- [x] Key export / import / device revocation UI in Settings > Privacy
- [x] Privacy settings: show-deleted-placeholder toggle, confirm-before-delete toggle
- [x] **Edit & delete messages**
  - [x] Permission model: own messages — edit + delete always allowed; others' messages — delete only for admins/owners; edit never allowed on others' messages
  - [x] `sendEditMutation(messageId, channelId, serverId, newContent)` in `messagesStore` — wraps existing `applyMutation` + broadcast (data layer already handles HLC last-write-wins)
  - [x] `sendDeleteMutation(messageId, channelId, serverId)` in `messagesStore` — same pattern as reactions
  - [x] Hover action bar in `MessageBubble.vue`: show edit (pencil) icon for own messages; show delete (trash) icon for own messages + admin messages
  - [x] Inline edit mode in `MessageBubble.vue`: clicking edit replaces content with a textarea pre-filled with current text; Enter to confirm, Escape to cancel; textarea auto-focuses and auto-sizes
  - [x] Delete confirmation: plain `window.confirm` (no modal) — controlled by Privacy settings toggle added below
  - [x] `getMessagesWithMutations` already folds `delete` → `content: null` and `edit` → latest `newContent`; ensure `isEdited` badge renders correctly in `MessageBubble.vue`
  - [x] Deleted message placeholder: render `"[message deleted]"` in muted italic when `content === null` — controlled by Privacy settings toggle
  - [x] Admin override: `isAdmin` check uses `roles.some(r => r === 'admin' || r === 'owner')` (already in codebase)
  - [x] P2P propagation: no new network code needed — `mutation` broadcast already in `sendMutation` flow; negentropy sync propagates mutations to late-joining peers
- [x] **Tests**
  - [x] FTS5 message search: exact match, partial match, no results
  - [x] FTS5 search excludes `content = NULL` (deleted) rows
  - [x] Passphrase key wrap: wrapped key cannot be decrypted with wrong passphrase
  - [x] Passphrase key wrap: correct passphrase recovers original keypair
  - [x] Storage pruning: oldest attachments deleted first; messages pruned only after attachments
  - [x] Storage usage calculation matches sum of attachment file sizes
  - [x] Archive export produces a valid signed bundle; import restores server state
  - [x] `server_rebaseline` mutation: messages before `historyStartsAt` are not synced to joining peers
  - [x] OS notification fires on mention; does not fire when window is focused
  - [x] Auto-update: version comparison correctly identifies when an update is available
  - [x] `sendEditMutation`: optimistic edit reflected in `getMessagesWithMutations` immediately; HLC last-write-wins rejects older edit
  - [x] `sendDeleteMutation`: message becomes `content: null` in reactive state and in DB
  - [x] Permission guard: non-admin cannot delete another user's message (mutation rejected client-side)
- [x] **Governance motion pipeline (superpowers plan 2026-04-22)**
  - [x] Task 1: governance schema + Rust row types
  - [x] Task 2: governance DB commands + deterministic tally helpers
  - [x] Task 3: TS governance types + feature flag plumbing
  - [x] Task 4: non-governance leave/heir fallback behavior
  - [x] Task 5: governance lifecycle store + projection wiring
  - [x] Task 6: Settings split (Network tab) + governance surfaces
  - [x] Task 7: negentropy sync pathway for governance mutations
  - [x] Task 8: multi-seat elections + deterministic runoff generation
  - [x] Task 9: verification sweep + plan checklist closeout

---

## Phase 7 — Auto-Update & CI/CD

**Goal**: Official GitHub releases with signed auto-update. Code is already 95% done (`updateService.ts`, `SettingsHelpTab.vue`, `tauri-plugin-updater` wired). What remains is one-time repo/key setup and the release workflow.

> **Status**: Fully implemented. All items below confirmed done via code audit (2026-06-28).

### 7a — One-time key & repo setup (do once, offline)
- [x] Create the GitHub repository (`HexField` or chosen name) — public or private — repo is `wolf123450/HexField`
- [x] Generate Ed25519 update signing key pair: `npm run tauri -- signer generate -w tauri-update-key.key`
  - Outputs `.key` (private) and `.key.pub` (public) — **never commit the private key**
  - Add `.key` to `.gitignore` immediately
- [x] Store private key as GitHub Actions secret `TAURI_SIGNING_PRIVATE_KEY` (base64-encoded)
- [x] Store passphrase (if set) as `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`
- [x] Add public key to `tauri.conf.json` under `plugins.updater.pubkey` — real key confirmed present
- [x] Set `plugins.updater.endpoints` to `["https://github.com/YOUR_ORG/HexField/releases/latest/download/latest.json"]`

### 7b — GitHub Actions release workflow
- [x] Copy `.github/workflows/release.yml` from GlyphAstra — update app name, identifier, repo URL
- [x] Matrix: `windows-latest`, `macos-latest` (x86_64 + aarch64), `ubuntu-22.04`
- [x] `update-manifest` job: use `actions/github-script` to assemble `latest.json` from `.sig` sidecars and upload as release asset
- [x] Copy `.github/workflows/ci.yml` from GlyphAstra — runs `npm run build` + `cargo check` on every PR
- [x] Tag-based trigger: `git tag v0.1.0 && git push --tags` → release builds for all platforms
- [x] Manual trigger (`workflow_dispatch`) → draft pre-release for testing

### 7c — Wire `autoCheckForUpdate()` into `App.vue`
- [x] Import `autoCheckForUpdate` from `@/utils/updateService` in `App.vue`
- [x] Call it once on `onMounted` (or after identity init completes) — it no-ops in DEV and non-Tauri
- [x] Update `SettingsHelpTab.vue` repo URL from `YOUR_ORG/YOUR_REPO` to real repo URL — confirmed `https://github.com/wolf123450/HexField`

### 7d — Validate end-to-end
- [ ] Build a release binary (tag a test version), publish manually, confirm `latest.json` is correct
- [ ] Install the release build, run it — verify `autoCheckForUpdate()` fires and notification appears
- [ ] Click "Install update" → verify download, install, restart prompt

- [x] **Tests**
  - [x] `checkForUpdate()` returns `{ available: false }` when `import.meta.env.DEV` is true
  - [x] `checkForUpdate()` returns `{ available: false }` when `!isTauri`
  - [x] `autoCheckForUpdate()` shows notification when `checkForUpdate` returns `available: true` (mock)

---

## Phase 8 — Mobile (Android & iOS)

> **Status**: **Tabled / Postponed.** Responsive layout (8b) is done; CI/CD (8a init, 8c) is deferred until mobile support becomes a priority.

**Goal**: Distribute HexField on Android and iOS using Tauri Mobile — same Rust backend, same Vue frontend. All mobile builds happen in GitHub Actions (no local mobile toolchain required for development). The primary implementation work is responsive CSS/layout so the app looks and functions well at phone-sized viewports.

> Local mobile toolchain (Android Studio, Xcode) is only needed for hands-on emulator debugging. Day-to-day development uses the desktop app; mobile builds are validated via CI.

### 8a — Tauri Mobile init (one-time, committed to repo)
- [ ] `npm run tauri android init` — commit generated `src-tauri/gen/android/` to the repo
- [ ] `npm run tauri ios init` — commit generated `src-tauri/gen/apple/` to the repo
- [ ] Add `android` and `ios` bundle identifier / version fields to `tauri.conf.json`
- [x] Disable LAN mDNS discovery on mobile (`#[cfg(not(mobile))]` gate in `lan.rs`) — use relay/rendezvous instead
- [x] Hide screen share UI when running on mobile (no `getDisplayMedia` equivalent)

### 8b — Responsive layout
- [x] Add `useBreakpoint` composable in `src/utils/` — `mobile` (< 640 px), `tablet` (640–1024 px), `desktop` (> 1024 px) via `window.matchMedia`
- [x] `MainLayout.vue`: on mobile replace 4-column CSS grid with a single-column view + bottom tab-bar; ServerRail and ChannelSidebar become swipe-in drawers; MemberList becomes a bottom sheet
- [x] `ChannelSidebar.vue`: full-screen when open on mobile; back button closes it
- [x] `MessageInput.vue`: bind to `visualViewport` resize so the input floats above the keyboard on iOS/Android
- [x] `MessageHistory.vue`: verify TanStack Virtual works with touch scroll; add pull-to-refresh for older history
- [x] `TitleBar.vue`: hidden on mobile (OS provides chrome)
- [x] All modals: `position: fixed; inset: 0` full-screen on mobile
- [x] Touch targets: all interactive elements ≥ 44 × 44 px; hover-only actions (message action bar) also reachable via long-press

### 8c — GitHub Actions CI/CD for mobile
- [ ] Add `android` job to `release.yml`: `ubuntu-22.04`, install NDK via `android-actions/setup-android`, run `tauri android build --apk`
- [ ] APK signing: `ANDROID_KEY_STORE`, `ANDROID_KEY_STORE_PASSWORD`, `ANDROID_KEY_ALIAS`, `ANDROID_KEY_PASSWORD` secrets
- [ ] Add `ios` job to `release.yml`: `macos-latest`, install Xcode toolchain, run `tauri ios build`
- [ ] iOS signing: Apple Developer certificate + provisioning profile as GitHub secrets
- [ ] Upload `.apk` / `.ipa` as release assets alongside desktop installers

- [ ] **Tests**
  - [x] `useBreakpoint` identifies `mobile` / `tablet` / `desktop` at breakpoint boundaries (mock `matchMedia`)
  - [x] `MainLayout.vue` renders tab-bar/drawer mode below 640 px and grid mode above 1024 px
  - [x] `MessageInput.vue` stays within viewport when `visualViewport.height` shrinks (mock resize)

---

## Stretch — Matrix Compatibility

- [ ] Abstract networking behind `NetworkProvider` interface
- [ ] `NativeP2PProvider` (current implementation)
- [ ] `MatrixProvider` — `matrix-js-sdk`, map rooms → Channels, spaces → Servers
- [ ] Settings toggle to switch providers
- [ ] Preserve Vue UI layer unchanged across both providers
- [ ] **Tests**
  - [ ] `NativeP2PProvider` and `MatrixProvider` satisfy the `NetworkProvider` interface contract
  - [ ] Switching providers: active channel messages remain visible and reactive
  - [ ] `MatrixProvider`: room → Channel mapping is bijective (no duplicates, no gaps)

---

## Superpowers — Extended Feature Specs & Infrastructure

> Extended feature specifications, infrastructure improvements, and operational enhancements beyond the core Phase 1–8 roadmap. Full specs and implementation plans live in [`docs/superpowers/`](superpowers/).
> Each spec documents data model, wire protocol, UI changes, implementation phases, and open questions.  
> Each infrastructure plan includes detailed checkpoint breakdowns for implementation.

### Infrastructure Plans

| Plan | Feature Area | Status | File |
|---|---|---|---|
| Diesel ORM Migration | Client app: raw SQL → Diesel ORM (src-tauri/) | Not started | [`docs/superpowers/plans/2026-04-09-diesel-migration.md`](superpowers/plans/2026-04-09-diesel-migration.md) |
| Rendezvous Server | Full implementation of `hexfield-server` with auth, discovery, relay, TURN | Partial (framework done) | [`docs/superpowers/plans/2026-04-09-rendezvous-server.md`](superpowers/plans/2026-04-09-rendezvous-server.md) |
| UPnP Port Forwarding | Auto-forward LAN signal port, discover public IP, embed endpoints in invites | Partial (module started) | [`docs/superpowers/plans/2026-04-09-upnp-public-endpoint.md`](superpowers/plans/2026-04-09-upnp-public-endpoint.md) |
| Image Asset Protocol | Replace data URLs with asset:// protocol, drop deprecated DB columns, optimize image serving | Not started | [`docs/superpowers/plans/2026-04-10-image-asset-protocol.md`](superpowers/plans/2026-04-10-image-asset-protocol.md) |
| Rust-Native Audio (Phase A) | Pure Rust voice chat: cpal mic capture → Opus → WebRTC tracks; Opus decode → cpal speaker; Rust VAD | 🔨 In Progress — `src-tauri/src/media_manager.rs` exists with cpal capture/playback, VAD, per-peer volume; Tauri commands and voiceStore wiring unverified | [`docs/superpowers/plans/2026-04-11-rust-native-audio.md`](superpowers/plans/2026-04-11-rust-native-audio.md) |
| Rust-Native Screen Share (Phase B) | Pure Rust screen share: xcap capture → VP8 → WebRTC; VP8 decode → JPEG → asset:// delivery; source picker UI | Not started | [`docs/superpowers/plans/2026-04-11-rust-native-screen-share.md`](superpowers/plans/2026-04-11-rust-native-screen-share.md) |
| Device Enumeration UI (Phase C) | Rust-backed device enum, mid-call switching, per-peer volume, hot-plug detection, browser audio API removal | Not started | [`docs/superpowers/plans/2026-04-11-device-enumeration-ui.md`](superpowers/plans/2026-04-11-device-enumeration-ui.md) |

### Rust-Native Media — Phase Roadmap

Restoring voice/screen share after the Rust WebRTC rewrite (commit `568c57f`) left media track methods as no-op stubs. Audio never touches JS — capture, encode, decode, playback, and VAD all happen in Rust. Screen share Phase B will follow the same pattern for video.

#### Phase A — Rust-Native Audio (Voice Chat)

> Plan: [`docs/superpowers/plans/2026-04-11-rust-native-audio.md`](superpowers/plans/2026-04-11-rust-native-audio.md)

- [ ] Add `cpal`, `opus`, `bytes` dependencies to `Cargo.toml`
- [ ] Create `media_manager.rs` skeleton + audio device enumeration
- [ ] Add `on_track()` callback to `WebRTCManager` for incoming media tracks
- [ ] Add `add_audio_track_to_all()` / `remove_audio_tracks_from_all()` with SDP renegotiation
- [ ] Mic capture pipeline: cpal → Opus encode → `TrackLocalStaticSample::write_sample()`
- [ ] Remote audio playback: `TrackRemote::read_rtp()` → Opus decode → cpal output stream
- [ ] Create Tauri commands: `media_start_mic`, `media_stop_mic`, `media_set_muted`, `media_set_deafened`, `media_set_peer_volume`, `media_set_loopback`, `media_enumerate_devices`, `media_set_input_device`, `media_set_output_device`
- [ ] Replace `webrtcService.ts` no-op stubs with `invoke()` calls to Rust
- [ ] Update `voiceStore.ts`: replace `getUserMedia()` with `invoke('media_start_mic')`, wire mute/deafen to Rust
- [ ] Refactor `audioService.ts`: remove JS audio processing, keep as event-driven VAD UI layer
- [ ] Update `networkStore.ts`: wire `webrtc_track` events, remove JS audio track handling
- [ ] E2E integration test: two-instance voice chat verification

#### Phase B — Rust-Native Screen Share

> Plan: [`docs/superpowers/plans/2026-04-11-rust-native-screen-share.md`](superpowers/plans/2026-04-11-rust-native-screen-share.md)

- [ ] Add `xcap`, `libvpx-sys`, `image` dependencies to `Cargo.toml`
- [ ] Screen/window source enumeration with thumbnails + `media_enumerate_screens` command
- [ ] Add `add_video_track_to_all()` / `remove_video_tracks_from_all()` to `WebRTCManager`
- [ ] VP8 encode/decode helpers with BGRA ↔ I420 color space conversion
- [ ] Screen capture pipeline: `xcap::VideoRecorder` → VP8 encode → `TrackLocalStaticSample::write_sample()`
- [ ] Video receive pipeline: `TrackRemote` → `SampleBuilder` → VP8 decode → JPEG → asset:// delivery
- [ ] Tauri commands: `media_start_screen_share`, `media_stop_screen_share`, `media_enumerate_screens`
- [ ] Source picker modal UI (`SourcePickerModal.vue`) with monitor/window tabs and thumbnails
- [ ] Replace `voiceStore.startScreenShare()` `getDisplayMedia()` with source picker + `invoke('media_start_screen_share')`
- [ ] Update `VoiceContentPane.vue`: replace `<video :srcObject>` with `<img :src>` via asset:// frame URLs
- [ ] E2E integration: two-instance screen share verification

#### Phase C — Device Enumeration UI

> Plan: [`docs/superpowers/plans/2026-04-11-device-enumeration-ui.md`](superpowers/plans/2026-04-11-device-enumeration-ui.md)

- [ ] Device change polling in `MediaManager`: 3-second `cpal` poll loop, `media_devices_changed` Tauri event, `device_lists_differ` helper
- [ ] Update `SettingsVoiceTab.vue`: replace `navigator.mediaDevices.enumerateDevices()` with `invoke('media_enumerate_devices')`, listen for hot-plug events
- [ ] Device validation on voice join: verify saved device exists, fallback to default with user notification
- [ ] Mid-call device quick-switch in `VoiceBar.vue`: dropdown popover with input/output sections
- [ ] Per-peer volume slider in voice tiles: 0–200% range, `invoke('media_set_peer_volume')`, hover-to-show UI
- [ ] Remove all browser audio API usage: audit + cleanup pass (no `getUserMedia`, `enumerateDevices`, `setSinkId`)
- [ ] E2E integration: device enumeration and switching verification

### Feature Enhancement Specs

| Spec | Feature Area | Status |
|---|---|---|
| [`2026-04-03-notification-system-design.md`](superpowers/specs/2026-04-03-notification-system-design.md) | OS notifications, in-app toasts, per-server/channel prefs, keyword filters, mute timers, sound customization | ✅ Implemented (Phase 6) |
| [`2026-04-04-moderation-and-access-control.md`](superpowers/specs/2026-04-04-moderation-and-access-control.md) | Kick, ban, voice channel kick, admin voice mute, per-channel ACL, personal block/mute, invite code constraints, moderation audit log, closed server mode | 🔨 Substantially Implemented — DB layer (migrations 003/004: invite_codes, mod_log, bans), all Tauri commands, ModerationActionModal, ChannelAccessModal, JoinCapsuleModal exist; voice kick / admin mute / personal block / closed server mode unverified |

### Superpowers implementation order

> Items marked ✅ confirmed implemented via code audit (2026-06-28); items marked ❓ need deeper verification.

1. ✅ **Invite code constraints** — `invite_codes` table (migration 003) has `max_uses`, `expires_at`, `use_count` *(moderation spec §5, Phase A)*
2. ✅ **Moderation reason + audit log** — `mod_log` table + `ModerationActionModal.vue` (reason textarea, 400-char limit) *(moderation spec §8, Phase B)*
3. ✅ **Server kick + ban** — `bans` table (migration 004) + `db_save_ban` / `db_load_bans` commands + `ModerationActionModal.vue` *(moderation spec §3, Phase C)* — unban flow needs verification
4. ❓ **Voice channel kick** *(moderation spec §3.1b, Phase D)*
5. ❓ **Admin voice mute/unmute** — persistent via mutations *(moderation spec §4, Phase E)*
6. ✅ **Per-channel access control** — `ChannelAccessModal.vue` (public / role-gated / private modes) *(moderation spec §6, Phase F)*
7. ❓ **Personal block & mute** — client-side, localStorage *(moderation spec §7, Phase G)*
8. ❓ **Closed server mode** — join approval flow *(moderation spec §9, Phase H)*
9. ✅ **Reverse invite** — `JoinCapsuleModal.vue` (QR capsule, no invite code required) *(moderation spec §9.3, Phase I)*
