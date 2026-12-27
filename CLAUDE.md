# HexField — Claude Code Instructions

## Maintaining This File

**This file is a living document.** If you encounter an error or unexpected behavior while following instructions in this file — e.g., an API has changed, a pattern no longer compiles, a path has moved, or an assumption is wrong — **fix the CLAUDE.md entry immediately** after identifying the correct information. Do not leave stale instructions for the next session to trip over.

When updating:
- Fix the specific instruction that was wrong
- If a new pitfall is discovered, add it to the **Known Pitfalls** table
- If project structure changes (new files, renamed dirs), update the **Project Structure** tree
- If a phase is completed, update the **Phase Status** table
- Keep entries concise — this file is loaded into every conversation's context

## Project Overview

HexField is a privacy-first, server-optional P2P chat app (Tauri v2 + Vue 3.5 + Pinia 3 + TypeScript strict + rusqlite). Think Discord UX, but fully decentralized — no central server required.

## Project Structure

```
src/                          # Vue frontend
  App.vue                     # Root: mounts layout, modals, settings
  main.ts                     # Vue + Pinia + Router bootstrap
  appConfig.ts                # APP_NAME, STORAGE_PREFIX, constants
  types/core.ts               # ALL shared TypeScript interfaces (Message, Server, Channel, etc.)
  router/index.ts             # Vue Router: "/" → MainLayout, "/join/:code" → JoinView
  stores/                     # Pinia stores (Setup Store pattern)
    identityStore.ts           # Ed25519/X25519 keypair, userId, displayName
    serversStore.ts            # CRUD servers, members, role mutations
    channelsStore.ts           # CRUD channels per server
    messagesStore.ts           # Messages + mutations + reactions + HLC
    voiceStore.ts              # Voice session state (Phase 5)
    networkStore.ts            # Peer connections, signaling (Phase 3)
    emojiStore.ts              # Custom emoji metadata (Phase 4)
    uiStore.ts                 # Sidebar, modals, notifications, context menu
    settingsStore.ts           # User preferences persistence
  services/
    cryptoService.ts           # libsodium WASM — ALL crypto ops; private keys held here only
    mutationAuth.ts            # signMutation / authorizeMutation / join admissions — signing + receive checks (spec 08 §5, spec 11)
  components/
    layout/                    # 4-column grid: ServerRail, ChannelSidebar, MainPane, MemberList
    chat/                      # MessageHistory, MessageBubble, MessageInput, TypingIndicator
    modals/                    # ServerCreateModal, InviteModal, JoinModal
    settings/                  # Settings tabs: Profile, Voice, Privacy, Notifications
  utils/                       # Composables and helpers
  styles/global.css            # CSS custom properties (--bg-primary, --accent-color, etc.)

src-tauri/                    # Rust backend
  src/
    lib.rs                     # AppState, plugin init, invoke_handler registration
    main.rs                    # Entry point
    event_sink.rs              # EventSink: webrtc_manager/lan emit via AppHandle or a headless channel
    rendezvous.rs              # Rendezvous WS actor (primary + join-time extra connections), probe auth
    rtp_stats.rs               # RTP receive loss/jitter (RFC 3550)
    voice_playout.rs           # Voice jitter buffer + Opus FEC/PLC; the output device pulls from it
    video_receive.rs           # H.264 reorder, retransmit wait, skip to keyframe
    bin/netprobe.rs            # hexfield-netprobe (--features netprobe): headless LAN/WebRTC probe
    db/
      mod.rs                   # open() — creates/opens SQLite file
      migrations.rs            # rusqlite_migration runner, includes 001_initial.sql
      types.rs                 # Serde row structs (MessageRow, ChannelRow, etc.)
    commands/
      mod.rs                   # pub use
      db_commands.rs           # ALL Tauri commands (db_*, get_*)
  patches/webrtc-sctp/         # Vendored webrtc-sctp 0.17.5 + SACK and delayed-ack fixes via [patch.crates-io]; see PATCHES.md
  patches/webrtc-ice/          # Vendored webrtc-ice 0.17.5 + STUN request resends; see PATCHES.md
  migrations/
    001_initial.sql            # Schema: servers, channels, messages, mutations, members, etc.
  Cargo.toml                   # Rust dependencies
  tauri.conf.json              # Tauri config, CSP, window settings, plugins
  Info.plist                   # macOS privacy descriptions (camera, mic, screen)

scripts/netlab/               # NAT lab (netns + iptables NAT + netem + coturn); CI: .github/workflows/netlab.yml

server/                       # hexfield-server (rendezvous); deploy/ = GCP VM + Caddy + usage alerts

docs/                         # Planning (source of truth for scope and progress)
  architecture-plan.md         # Vision, stack, key decisions log
  TODO.md                      # Phase-by-phase checkbox list — UPDATE WHEN TASKS COMPLETE
  specs/01..13                 # Deep specs per feature area
```

---

## Documentation & Planning

All planning lives in [`docs/`](docs/):

| File | Purpose |
|------|---------|
| [`docs/architecture-plan.md`](docs/architecture-plan.md) | Vision, stack, key decisions log, spec index |
| [`docs/TODO.md`](docs/TODO.md) | Phase-by-phase task checklist — **the source of truth for progress** |
| [`docs/specs/01-13`](docs/specs/) | Deep specifications per feature area (see mapping below) |
| [`docs/network-compatibility-plan.md`](docs/network-compatibility-plan.md) | Roadmap to connectivity across NAT types / restrictive networks; steps tied to NAT lab rows |

### Spec-to-code mapping

Use this to know which spec to read before touching an area:

| Spec | Governs |
|------|---------|
| `01-project-setup` | `Cargo.toml`, `package.json`, `tauri.conf.json`, deps, CSP |
| `02-data-model` | `types/core.ts`, `db/types.rs`, `001_initial.sql`, filesystem layout |
| `03-stores` | All 9 Pinia stores in `src/stores/` |
| `04-ui-architecture` | Layout components, router, virtual scroll, CSS grid |
| `05-backend-commands` | `db_commands.rs`, `AppState`, mutation side-effects |
| `06-networking` | `networkStore`, signaling, mDNS, peer-relay, WebRTC, device linking, NAT |
| `07-message-sync` | Negentropy, sync protocol, HLC, offline queue |
| `08-encryption` | `cryptoService.ts`, group messaging, key storage tiers |
| `09-voice-screen` | `voiceStore`, audio/video, screen capture per platform |
| `10-emoji` | `emojiStore`, picker, custom emoji upload + gossip |
| `11-permissions` | Roles, permission flags, signed role events, server manifest |
| `12-attachments` | Phase 1 inline, Phase 5b content-addressed P2P gossip |
| `13-matrix` | NetworkProvider interface, stretch goal |

**Always read the relevant spec before touching a feature area.** Update `TODO.md` checkboxes when phase tasks are completed.

---

## Context7 — Library Documentation Lookup

**Use the Context7 MCP server to fetch current documentation** whenever working with any library, framework, or API in this project. Do not rely on training data — these APIs evolve rapidly.

### When to use Context7

- **Planning phase**: Before starting any new phase, look up the primary libraries involved to verify API assumptions
- **New library integration**: Any time a new dependency is being used for the first time (e.g., `negentropy`, `mdns-sd`, `tokio-tungstenite`)
- **API uncertainty**: When unsure about the correct API for Tauri v2 plugins, Vue 3.5 composition API, Pinia 3, TanStack Virtual, libsodium-wrappers, rusqlite, etc.
- **Version-specific behavior**: When behavior may differ between versions (Tauri v1 vs v2 is a common trap)
- **Debugging library errors**: When encountering unexpected behavior from a dependency

### How to use

1. Call `resolve-library-id` with the library name and the question
2. Pick the best match by name, description, and snippet count
3. Call `query-docs` with the selected library ID and the full question
4. Use the fetched docs to inform implementation

### Key libraries in this project

| Library | Notes |
|---------|-------|
| Tauri v2 | API differs significantly from v1 — always verify plugin APIs |
| Vue 3.5 | Composition API only; `<script setup>` syntax |
| Pinia 3 | Setup Store pattern; `defineStore('id', () => { ... })` |
| TanStack Vue Virtual | `useVirtualizer` returns a `Ref` — use `.value` for method calls in script, auto-unwrapped in templates |
| libsodium-wrappers | WASM build; `await _sodium.ready` before use |
| rusqlite | Sync API; `query_map` borrows `stmt` — collect before block exit |
| rusqlite_migration | `Migrations::new(vec![M::up(...)])` |
| tokio-tungstenite | WebSocket client for signaling (Phase 3) |
| qrcode | `QRCode.toString(data, { type: 'svg' })` for SVG output |

---

## Development Loop

Follow this loop for every change:

**Repo workflow preference:** Default to a normal feature branch in the primary workspace. Git worktrees are allowed for genuinely parallel work (e.g. a subagent on a separate branch), **as long as the code compiles in every worktree**. Each worktree needs its own `npm ci`, and a separate `CARGO_TARGET_DIR` for WSL builds. Parallel branches that each bump the patch version must pick distinct versions up front (e.g. 0.2.10 / 0.2.11).

1. **Check docs** — read `TODO.md` and the relevant spec(s) before writing any code
2. **Look up library APIs** — use Context7 for any library API you're about to use, especially if it's the first time in this project or you're unsure of the exact signature
3. **Branch** — always work on a feature branch; `main` has push protection and requires a PR:
   ```bash
   git checkout -b feat/your-feature-name
   ```
   **Immediately bump the patch version** as the first commit on the new branch — every feature/fix branch increments `package.json` and `src-tauri/Cargo.toml` by one patch version (`npm run build`/`cargo check` afterward will refresh `package-lock.json`/`Cargo.lock`). This keeps `main` always ahead of the last published release tag, so a merge is never silently un-versioned. Match the existing convention (see e.g. commit `2bcf4f6`):
   ```bash
   npm version patch --no-git-tag-version   # bumps package.json + package-lock.json
   # then manually bump the `version = "..."` line in src-tauri/Cargo.toml to match
   git add package.json package-lock.json src-tauri/Cargo.toml
   git commit -m "chore: bump version to X.Y.Z"
   ```
4. **Verify baseline** — confirm the app builds cleanly before making changes:
   ```bash
   npm run build          # Frontend: vue-tsc --noEmit && vite build
   cd src-tauri && cargo check   # Rust: type-check without full compile
   ```
4. **Implement** — make the smallest correct change that moves a TODO item forward
5. **Verify** — run `npm run build` and `cargo check` to confirm no regressions; for UI changes, run `npm run dev:tauri` and visually confirm
6. **Fix & repeat** — if there are errors, diagnose the root cause and fix; never silence errors with workarounds
7. **Test** — write tests alongside the implementation (see Testing section); run `npm run test` and `cd src-tauri && cargo test`
8. **Commit** — commit with a clear message describing intent; update the relevant `TODO.md` checkboxes

---

## Build Commands

```bash
# Frontend type-check + Vite production build (fastest full check)
npm run build

# Frontend type-check only
npx vue-tsc --noEmit

# Rust type-check (no full compile — faster than cargo build)
cd src-tauri && cargo check

# Full dev run (Tauri + hot-reload frontend)
npm run dev:tauri

# Frontend tests
npm run test              # single run
npm run test:watch        # watch mode

# Rust tests
cd src-tauri && cargo test
```

---

## Tauri IPC Contract

The frontend calls Rust commands via `invoke('command_name', { paramObject })`. The param object field names must match the **serde-deserialized** names on the Rust struct — which may differ from the Rust field name due to `#[serde(rename)]`.

### Serde rename traps

Two structs have `#[serde(rename = "type")]` attributes:

| Rust struct | Rust field | Serde wire name | SQL column |
|-------------|-----------|-----------------|------------|
| `MutationRow` | `mutation_type` | `type` | `type` |
| `ChannelRow` | `channel_type` | `type` | `type` |

The frontend must send `{ type: "text" }`, **not** `{ channel_type: "text" }`. The Rust code uses `mutation_type` / `channel_type` internally because `type` is a reserved keyword in Rust.

### Boolean fields

SQLite stores booleans as `INTEGER` (0/1). Rust `types.rs` uses `bool`. The command layer converts: `row.get::<_, i64>(n)? != 0` on read, `field as i64` on write. The frontend sends/receives native `boolean`.

### General rule

When writing a new `invoke` call, cross-reference three places:
1. The Rust struct in `src-tauri/src/db/types.rs` (check for `#[serde(rename)]`)
2. The SQL column names in `src-tauri/migrations/001_initial.sql`
3. The TypeScript interface in `src/types/core.ts`

---

## Rust / Tauri Standards

### General
- Target `edition = "2021"` idioms: use `?` for error propagation, avoid `.unwrap()` in production paths
- All Tauri commands return `Result<T, String>` — convert errors with `.map_err(|e| e.to_string())`
- Keep `AppState` minimal: `Mutex<rusqlite::Connection>` + async channel senders only; never store derived data
- Use `rusqlite_migration` for all schema changes — add new `M::up(...)` entries, never alter existing ones

### Borrow checker patterns
- **`query_map` + `if/else` blocks**: collect `stmt.query_map(...)` results into a local `let rows = ...;` **before** the block ends. The borrow on `stmt` must be released before the enclosing scope exits. Pattern:
  ```rust
  let rows = if condition {
      let mut stmt = conn.prepare(sql).map_err(|e| e.to_string())?;
      let rows = stmt.query_map(params, mapper)
          .map_err(|e| e.to_string())?
          .collect::<Result<Vec<_>, _>>()
          .map_err(|e| e.to_string())?;
      rows  // explicit binding, not a trailing expression
  } else { ... };
  ```
- **Mutex guards**: never hold across `.await` — drop before any async call

### Commands
- Name commands `db_<verb>_<noun>` for DB operations, `<noun>_<verb>` for everything else
- Validate inputs at the command boundary; trust nothing from the frontend
- Side effects (mutation application, file writes) belong in command handlers, not in frontend stores
- Register every new command in `lib.rs` `invoke_handler![]`

### Async
- Tauri commands are sync by default — use `async fn` only when calling `.await` inside the command
- WebSocket actor runs in its own `tokio::spawn` task; communicate via `mpsc` channels stored in `AppState`

### Error handling
- No `panic!` in release paths — use `Result` throughout
- Log errors with `log::error!` before returning `Err(...)` from commands
- Never use `.unwrap()` or `.expect()` on data from the network or SQLite

---

## Vue 3 / TypeScript Standards

### Composition API
- Use `<script setup>` exclusively — no Options API, no `defineComponent` wrapper
- Keep component logic focused: if a `<script setup>` block exceeds ~120 lines, extract a composable
- Composables live in `src/utils/` (generic) or inline in the component file if single-use

### Pinia stores
- All stores use the **Setup Store** pattern: `defineStore('id', () => { ... })`
- Store state is the single source of truth — components derive display values with `computed`, never duplicate state
- Async store actions handle their own error reporting via `uiStore.showNotification()`
- **Circular dependency avoidance**: never `import` a store at the top level of another store file. Use dynamic `await import()` inside actions:
  ```ts
  async function sendMessage(channelId: string, content: string) {
    const { useIdentityStore } = await import('./identityStore')
    const identityStore = useIdentityStore()
    // ... use identityStore.userId
  }
  ```
  Components can import any store freely — the restriction only applies to store-to-store imports.

### TanStack Vue Virtual
- `useVirtualizer()` accepts a `MaybeRef<Options>` — wrap the options object in `computed()` so reactive properties (like `count`) trigger re-renders:
  ```ts
  const virtualizer = useVirtualizer(computed(() => ({
    count: allMessages.value.length,
    getScrollElement: () => scrollContainer.value,
    estimateSize: () => 60,
  })))
  ```
- `useVirtualizer` returns a `Ref<Virtualizer>` — use `.value` for method calls in `<script>`, but templates auto-unwrap

### TypeScript
- `strict: true` with `noUnusedLocals` and `noUnusedParameters` — the build (`vue-tsc --noEmit`) treats these as errors
- No `any` except when bridging Tauri `invoke` raw rows — type with `any[]`, map immediately to typed interfaces
- Type all Tauri command inputs/outputs matching the `*Row` struct in `src-tauri/src/db/types.rs`
- Prefix intentionally unused parameters with `_` (e.g., `_iconFile?: File`)
- Prefer `interface` for object shapes; `type` for unions/aliases

### Components
- Single responsibility: layout components own grid/sizing; feature components own behaviour
- Use `Teleport to="body"` for modals and overlays — never nest them inside a scrolling container
- Prefer computed props for derived display values; avoid side-effectful watchers
- Use `v-if` for conditional rendering of heavy components (not `v-show`), except for elements that toggle very frequently

### Icons
- **Never write inline `<svg>` elements in components.** Always use the `<AppIcon>` component with a path from `@mdi/js`.
- `AppIcon` is globally registered — no import needed in `<script setup>`.
- Import the path constant: `import { mdiEmoticonPlus } from '@mdi/js'` then use `<AppIcon :path="mdiEmoticonPlus" :size="20" />`.
- Browse available icons at https://pictogrammers.com/library/mdi/ — the export name is the camelCase version of the icon name (e.g. `emoticon-plus` → `mdiEmoticonPlus`).
- Icon buttons that override the global `button` reset **must** set `padding: 0` and `transform: none` in their scoped CSS to prevent the global `button` rule from shrinking the icon or adding a hover translateY.

### CSS
- Use CSS custom properties from `styles/global.css` (`--bg-primary`, `--text-secondary`, `--accent-color`, `--spacing-md`, etc.)
- Always `<style scoped>` — only `global.css` is unscoped
- Use `:deep()` sparingly and only for third-party component overrides

### Naming
- Files: PascalCase for components (`ServerRail.vue`), camelCase for services/utils (`cryptoService.ts`)
- Events: kebab-case (`emit('channel-selected', id)`)
- Store refs: noun only (`channels`, `activeServerId`); actions: verb + noun (`loadChannels`, `createServer`)

---

## Testing

### Frontend — Vitest + @vue/test-utils
- Test file convention: `src/<path>/__tests__/<filename>.test.ts`
- Mock the Tauri IPC bridge in every store test:
  ```ts
  import { vi } from 'vitest'
  vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }))
  ```
- Component tests: mount with `createTestingPinia()` from `@pinia/testing` (install if missing: `npm i -D @pinia/testing`)
- Cover: happy path, empty/null inputs, error paths
- Write tests alongside implementation, not as a separate pass after the fact

### Rust — `cargo test`
- Unit-test pure helper functions in the same file under `#[cfg(test)]`
- DB command tests use an in-memory SQLite connection:
  ```rust
  #[cfg(test)]
  fn test_conn() -> rusqlite::Connection {
      let mut conn = rusqlite::Connection::open_in_memory().unwrap();
      crate::db::migrations::run(&mut conn);
      conn
  }
  ```
- Never write tests that depend on filesystem paths or network

### Priority test targets
- `cryptoService`: encrypt → decrypt round-trip; signature verify; bad key rejection
- `identityStore`: first-launch key generation, key reload from existing DB
- `messagesStore`: `sendMessage` optimistic flow, `getMessagesWithMutations` reaction/edit folding, HLC ordering
- `channelsStore`: create, rename, delete; position ordering
- `db_load_messages` / `db_save_message`: cursor pagination boundary conditions
- `db_save_mutation`: side-effects (delete nulls content, edit respects HLC last-write-wins)

---

## Security

- **Private keys never leave `cryptoService`** — do not store them in Pinia state, do not pass them to Rust
- Validate and sanitise all user-supplied strings before inserting into SQLite — use parameterised queries exclusively, never string interpolation
- CSP is locked in `tauri.conf.json` — do not loosen it without a documented reason and comment in the config
- No `eval()` or dynamic `import()` of untrusted strings in the frontend
- Audit all `v-html` usage — only allow it for trusted generated content (e.g., QR code SVG from `qrcode` library)

---

## Code Quality

- **No dead code** — remove unused imports, variables, and functions immediately; `vue-tsc` with `noUnusedLocals`/`noUnusedParameters` enforces this
- **No TODO comments in committed code** — track work items in `docs/TODO.md` instead
- **Abstractions should match known requirements** — if the roadmap already calls for multiple implementations (e.g., per-platform screen capture, multiple storage backends), define the trait/interface now so the first implementation is clean and the second slots in. Don't hardcode what you know will need abstraction. But don't invent abstractions for hypothetical future needs that aren't on any roadmap — wait until the pattern actually recurs
- Keep components, commands, and store actions focused enough that their intent is obvious from their name alone
- Prefer explicit over implicit: spell out field names in struct initialisers, avoid positional destructuring of tuples in complex functions
- When fixing a bug, understand the root cause first — don't apply workarounds that may mask deeper issues

---

## Known Pitfalls

Issues that have already been encountered and fixed. **Do not re-introduce these.**

| Pitfall | Fix |
|---------|-----|
| `ResizeObserver loop completed with undelivered notifications` shown as fatal startup error | This is a benign Chromium/WebView2 noise; `window.onerror` and `unhandledrejection` handlers in `main.ts` now filter it out with `msg.includes('ResizeObserver loop')` |
| `libsodium-wrappers` ESM build references non-existent `libsodium.mjs` | Aliased to CJS build in `vite.config.ts` resolve.alias |
| `macOS.infoPlist` in `tauri.conf.json` rejects inline JSON objects | Must be a file path string or empty object; see `src-tauri/Info.plist` |
| `useVirtualizer` options passed as plain object with computed fields | Wrap entire options in `computed(() => ({ ... }))` |
| `useVirtualizer` returns `Ref` — calling methods without `.value` in script | Use `virtualizer.value.scrollToIndex(...)` in `<script>`, bare `virtualizer.scrollToIndex()` in `<template>` |
| `rusqlite` `query_map` borrow outlives `stmt` in `if/else` | Collect into local `let rows = ...; rows` before block exit |
| `MutationRow.mutation_type` / `ChannelRow.channel_type` have `#[serde(rename = "type")]` | Frontend must send `{ type: ... }` not `{ mutation_type: ... }` |
| Global `button, .btn` rule sets `padding: var(--spacing-sm) var(--spacing-md)` | Icon-only buttons need `padding: 0; transform: none` in scoped CSS, otherwise the padding consumes almost the entire fixed width and the icon renders at 2-3px | 
| `fetchMembers` reads `display_name` from the `members` table, which goes stale after name changes | `fetchMembers` now hydrates own record from `identityStore` (name + avatar) after loading. The `members` table has `avatar_data_url` column (migration 002) — peer avatars are persisted when received via gossip and survive restarts |
| Members DB had no avatar column — peer avatars wiped on every server switch or app restart | Fixed: `002_member_avatar.sql` adds `avatar_data_url TEXT` to members; `db_upsert_member`/`db_load_members` include the column; `upsertMember` persists it on gossip |
| Members DB had no bio/banner columns — peer bios lost on every restart | Fixed: `009_member_profile_fields.sql` adds `bio`, `banner_color`, `banner_data_url` to members; `updateMemberProfile` now calls `db_upsert_member` to persist; `fetchMembers` reads from DB rows directly |
| `isAdmin` checks used `roles.includes('admin')` but server creator (pre-change) had role `'owner'` | All `isAdmin` checks now use `.some(r => r === 'admin' \|\| r === 'owner')` |
| Voice participant rows in `ChannelSidebar` used text-initials `<div>` instead of `<AvatarImage>` | Always use `<AvatarImage>` for avatar display; text-initials divs won't react to avatar changes |
| User avatar GIF limit was 512 KB; should be 20 MB | `MAX_GIF_BYTES` in `UserProfileModal.vue` corrected to `20 * 1024 * 1024` |
| Server icon upload code was duplicated in `ServerRail.vue` and `ChannelSidebar.vue` | Both removed; icon changes now go through `ServerSettingsModal.vue`; context menus show "Server Settings" → `uiStore.openServerSettings(serverId)` |
| Members appear 'online' by default on fresh load even when offline | `fetchMembers` now sets remote members to `'offline'`; own status read from `localStorage.getItem('hexfield_own_status')` |
| Status mirroring: B changes to 'busy', A's status in B's view becomes 'busy' after ~10s | `hexfield_own_status` localStorage key was not user-scoped; two instances on same machine shared it. All reads/writes now use `hexfield_own_status_${userId}` |
| mDNS causes both peers to dial each other simultaneously; stale `register_peer` cleanup emptied `lan_peers` | Added `PEER_GENERATION: AtomicU64` to `lan.rs`; `LanPeers` is now `HashMap<String, (u64, UnboundedSender<Value>)>`; cleanup only removes if `gen` still matches |
| `gossipOwnDevice/Membership/Presence/Profile/ServerAvatars` called without `.catch()` in `onConnected` callback | Any async failure (e.g. import mock mismatch in tests) produces an unhandled rejection that poisons the test run; all five gossip calls now have `.catch(e => console.warn(...))` |
| Ubuntu 24.04 (and Debian) `libwebkit2gtk-4.1-0` does **not** compile WebRTC in — `RTCPeerConnection` is `undefined` regardless of the `enable-webrtc` GObject setting | The setting (`webkit_settings_set_enable_webrtc`) exists as API stub since WebKit 2.38, but the WebRTC implementation is not compiled in. `with_webview`+`reload()` workaround is ineffective. **Fix**: `networkStore.init()` checks `webrtcService.isAvailable()` and shows a user-facing warning. For real WebRTC: use Arch/Fedora/openSUSE (which compile WebRTC in), or distribute as Flatpak (GNOME runtime includes full WebKitGTK). |
| VS Code snap leaks `GIO_MODULE_DIR` pointing to snap-compiled GIO modules whose RPATH includes `/snap/core20/current/lib/…` — `WebKitNetworkProcess: symbol lookup error: __libc_pthread_init` | **Root cause**: `GIO_MODULE_DIR=/home/cday/snap/code/common/.cache/gio-modules` (snap VS Code). Fix in `scripts/dev-tauri.mjs`: delete `GIO_MODULE_DIR`, `GTK_PATH`, `GTK_EXE_PREFIX`, `GTK_IM_MODULE_FILE`, `GSETTINGS_SCHEMA_DIR`, `LOCPATH` from the env object before spawning the Tauri process on Linux. |
| Named dev instances (`dev:alice`, `dev:bob`) pop up a window and instantly close — **three separate causes**: (1) `tauri-plugin-deep-link` single-instance named pipe; (2) WebView2 UserDataDir lock; (3) WebView2 can't find runtime if LOCALAPPDATA is overridden | (1) Skip `tauri_plugin_deep_link::init()` when `HEXFIELD_MULTI_INSTANCE=1`. (2) Window is now created programmatically in `setup()` via `WebviewWindowBuilder` with `.data_directory()` set to `HEXFIELD_DATA_DIR` — isolates WebView2's EBWebView folder per instance. (3) Do NOT override LOCALAPPDATA — WebView2 needs it to find its runtime at `%LOCALAPPDATA%\Microsoft\EdgeWebView\`. The `tauri.conf.json` `windows` array is empty; all window config lives in `lib.rs`. |
| Rust WebRTC relay in `networkStore.ts` omits `from` field in relayed signals — all peers silently drop every offer/answer/ICE | The relay listeners added in `feat/webrtc-rs` sent `{ type: 'signal_offer', to, sdp }` without `from`. `handleSignalMessage` guards `if (!from) return`, so all signals were dropped. Fix: add `from: localUserId` to every `sendSignal()` call in the three `webrtc_offer/answer/ice` relay listeners. |
| `tauri-pilot` CLI and plugin are **Linux-only** — `cargo install tauri-pilot-cli` fails on Windows/macOS | `tauri-pilot` uses Unix sockets and WebKitGTK APIs. The Rust plugin compiles only when `target_os = "linux"` (hard-gated in `Cargo.toml`); the CLI uses `uid()` and other Unix syscalls that won't compile elsewhere. macOS/Windows support is planned upstream. |
| `playwright:default` in `capabilities/default.json` causes build failure on non-e2e builds | Tauri validates all capability permissions at build time against currently-compiled plugins. `playwright:default` only exists when `tauri-plugin-playwright` is compiled in via `--features e2e-testing`. Since the plugin communicates over TCP (not Tauri IPC), no capability entry is needed at all — do NOT add `playwright:default` to any capabilities file. |
| `migrate_data_urls_to_files` queries `avatar_data_url`/`banner_data_url` columns that migration 012 drops — fails with "no such column" on fresh DBs | Both sections now use `if let Ok(mut stmt) = conn.prepare(...)` so they skip gracefully when the columns don't exist |
| `canvas.toDataURL()` throws `SecurityError` when source image is an `asset://` URL (cross-origin canvas taint) | Added `img.crossOrigin = 'anonymous'` before `img.src = src` in `AvatarImage.vue`; wrapped `toDataURL()` in `try/catch` to fall back to `null` (animated GIF display) |
| `JoinView.vue` always calls `connectToPeer(invite.userId)` even when mDNS has already connected that peer — `create_offer` replaces the mDNS peer entry, the old PC fires `webrtc_disconnected`, and `destroyPeer` removes the new entry | (1) `JoinView.vue` now skips `connectToPeer` if already in `connectedPeers`. (2) `webrtc_manager.rs` `PeerEntry` has a `being_replaced: Arc<AtomicBool>` flag; `create_offer`/`handle_offer` set it on any old entry before replacing, so its `on_peer_connection_state_change(Closed)` callback skips emitting `webrtc_disconnected` |
| `serde_json` without `preserve_order` uses `BTreeMap` (alphabetical keys). Signal payloads with nested objects (e.g. `signal_ice` → `candidate: { candidate, sdpMid, sdpMLineIndex }`) had nested keys reordered in transit through the Rust WS/LAN relay. Fix: added `deepSortObj()` helper that recursively sorts ALL object keys before canonicalization. Both `signJson` and `verifyJsonSignature` now use `canonicalJson()` which deep-sorts. |
| Tauri v2 asset protocol configured as `"core:asset:allow"` capability | `"core:asset:allow"` is **not** a valid Tauri v2 capability identifier — the build script rejects it. The correct approach: (1) add `"assetProtocol": { "enable": true, "scope": ["$APPDATA/**"] }` under `app.security` in `tauri.conf.json`; (2) add `"protocol-asset"` to the `tauri` dependency features in `Cargo.toml`. No capability entry needed. |
| `webrtc_manager.rs` `handle_offer` inserted peer entry AFTER `set_local_description`, causing "no peer entry" for ICE candidates arriving during SDP negotiation | The offerer starts trickling ICE candidates the moment `set_local_description` is called. Those `signal_ice` messages arrive on the callee while `handle_offer` is still awaiting. Fix: insert `PeerEntry { pc: pc.clone(), dc: dc_slot }` into `self.peers` immediately after `wire_callbacks`, before any SDP awaits. |
| `_pushItems` in syncService sent all messages/mutations in a single `sync_push`, exceeding the ~65 KB SCTP max message size | Fixed: byte-size-based chunking (`SCTP_SAFE_BYTES = 60_000`) — batches accumulate until the next item would exceed the limit, then a new frame starts. Single messages whose `content` is a data URL longer than `SCTP_SAFE_BYTES` have the content replaced with `'[image: too large to sync inline]'` before sending, breaking the endless negentropy retry loop. Inline attachment cap in `MessageInput.vue` lowered from 100 KB to 40 KB (40 KB binary → ~53 KB base64 → safely under 60 KB with JSON overhead). |
| On join, `startSync` fires when the data channel opens (before `joinFromManifest`), so the host pushes messages that fail with `FOREIGN KEY constraint failed` (server/channels not in joiner's DB yet) | Fixed: `JoinView.vue` calls `networkStore.resyncPeer(invite.userId)` after `joinFromManifest` + `loadChannels` to recover the missed messages. |
| `rustls` panics at startup: "Could not automatically determine the process-level CryptoProvider" | `webrtc`/`dtls` pulls in `ring` and `reqwest`/`hyper-rustls` pulls in `aws-lc-rs` — both land on the same `rustls` instance. Fix: add `rustls = { version = "0.23", default-features = false, features = ["ring","std"] }` as a direct dep and call `rustls::crypto::ring::default_provider().install_default()` at the very top of `run()` in `lib.rs`. |
| Rate limit of 15 msg/s blocked legitimate sync traffic during initial negentropy + push burst | `RATE_LIMIT` raised to 100 in `networkStore.ts`. |
| `handle_offer` in `webrtc_manager.rs` always created a new `RTCPeerConnection`, even for SDP renegotiation (e.g. adding audio/video tracks) | This destroyed the existing data channel when a peer joined a voice channel — `add_audio_track_to_all` triggers renegotiation, the remote side's `handle_offer` replaced the PC, breaking the connection. Fix: if the existing PC is `Connected` **and the offer has the same DTLS fingerprint as its remote description**, apply the offer to it (set_remote_description + create_answer). A different fingerprint means the remote built a new PC (webview reload, app restart, stall-recovery or relay-only re-offer) and needs a new PC here too — applying it to the old PC left both sides stuck (`is_new_remote_session`). |
| Editing some files turns the whole file into a diff (3,000+ changed lines for a small edit) | There is no `.gitattributes`, `core.autocrlf=true`, and blobs are mixed: most are LF, a few are CRLF. On disk both check out as CRLF. The staging rule depends on the **blob**: count CR bytes in `git cat-file -p HEAD:<file>` with Python (`subprocess.run(...).stdout.count(b'\r')`) — shell `grep -c $'\r'` was unreliable in this environment (it mislabelled LF blobs as CRLF). LF blob (count 0) → plain `git add`. CRLF blob → `git -c core.autocrlf=false add <file>`. A plain `git add` skips re-hashing a file whose stat is unchanged, so to turn a wrongly staged CRLF index entry back into LF use `git add --renormalize <file>`. Using the `autocrlf=false` add on an LF blob commits CRLF and makes the whole-file diff (three parallel agents hit this). Always check `git show --stat HEAD` after committing. Git Bash `sed -i` strips CRs; PowerShell `>`/`Set-Content` can mangle bytes, so use Python in binary mode for scripted edits |
| `hexfield-server` failed to compile: `no function or associated item named new_from_slice found for Hmac` | hmac 0.13 moved `new_from_slice` to the `KeyInit` trait: `use hmac::{Hmac, KeyInit, Mac};`. The server is now built and tested in CI (`ci.yml` job `server`) so this can't rot silently again |
| TURN URLs webrtc-rs can use (0.17.5): `turn:` over UDP or TCP, `turns:` over TCP only. `turns:` servers are silently skipped without a TLS config, and an unknown `?transport=` value makes the whole `RTCConfiguration` fail | Keep `set_turn_tls_config(turn_tls_config())` in `build_pc` (OS trust store) and filter URLs in `is_usable_ice_url`. In the lab, trust the test certificate with `SSL_CERT_FILE`; never add a switch that turns the certificate check off |
| A peer behind NAT sometimes had no srflx candidate under packet loss (lab stage `ice`, `could not get server reflexive address … deadline has elapsed`) | Upstream webrtc-ice sends one STUN Binding request per server. The vendored copy (`src-tauri/patches/webrtc-ice`) sends it again; keep that when bumping `webrtc` (plan step 6a) |
| NAT lab: `cone` NAT behaved like symmetric; coturn failed to relay between sides | Routers must drop unsolicited WAN INPUT (else conntrack clash forces port rewrite); lab "internet" must be one bridged subnet (coturn binds relay sockets to the relay IP's interface) and needs a default route (else coturn's failed send to a private host candidate stops the whole allocation relaying — this, not webrtc-rs, was the "mixed candidates fail across symmetric NAT" bug, plan step 3b). See `scripts/netlab/README.md` |
| `cargo check` in a fresh target dir fails: `audiopus_sys` "Compatibility with CMake < 3.5 has been removed" | CMake 4 rejects the bundled opus `CMakeLists.txt`. Set `CMAKE_POLICY_VERSION_MINIMUM=3.5` in the environment before building |
| `hexfield-server` used the raw Bearer / `/ws` `token` string as the user ID, and `/auth/verify` let any key overwrite a user's stored key | Fixed in step 1.0: routes take `middleware::AuthUser` (or `optional_user`) which verifies the HMAC session token from `session.rs`; `/auth/verify` rejects a different key for an existing user ID. Never read a user ID from a client-supplied field on the server |
| Previews are already base64; once attachment metadata is encrypted (spec 08 §4.1), base64 of the ciphertext inflates them by 4/3 | `MESSAGE_PREVIEW_BUDGET_CHARS` (27 K) / `PREVIEW_TARGET_BYTES` (18 KB) are sized for the *encrypted* frame. `chatWire.test.ts` asserts a full-budget message with 20 envelopes stays < 60 000 bytes — keep it passing when touching previews or envelopes |
| Signed server blobs sharing one HMAC secret can be confused (serde ignores unknown fields, so a `{sub,nonce,exp}` challenge parsed as session `Claims {sub,exp}`) | `session.rs` MACs challenges under a separate context prefix and both claim structs use `#[serde(deny_unknown_fields)]`. Any new signed token type needs its own context. Also: `/ws` takes the token only from `Authorization: Bearer` (never `?token=`, it leaks into proxy logs) |
| Mutations were applied from any peer with `verified: true` and no signature or author check | Create every mutation with `signMutation({...})` and send it with `serializeMutation()` (carries `sig` and `emojiId`); persist with `mutationToRow()` (carries `sig`). Receivers run `authorizeMutation()` — a hand-built literal or a wire subset without `sig` is rejected by every peer |
| `[patch.crates-io]` is silently ignored when the vendored version does not match what `Cargo.lock` resolves (cargo only warns "patch was not used") | After touching a crate in `src-tauri/patches/` (webrtc-sctp, webrtc-ice) or bumping `webrtc`, use `cargo update -p webrtc` (not `--recursive`, which bumps ~100 unrelated crates and can pick versions newer than the vendored ones), then confirm with `cargo tree -i webrtc-sctp` and `cargo tree -i webrtc-ice` that the path copies are used. Run the vendored crate's own tests from its directory with a separate `CARGO_TARGET_DIR`; the 2 `fuzz_artifact_test` failures of webrtc-sctp are upstream (the crates.io package lacks `fuzz/artifacts`) |
| webrtc-rs only processes incoming RTCP (receiver reports, NACK) while the app reads it | Every new sender needs `read_sender_rtcp` (audio) or `read_video_sender_rtcp` (video: also answers NACKs and keyframe requests), every receiver `read_receiver_rtcp` (`webrtc_manager.rs`). Retransmits also need `SRTP_REPLAY_WINDOW`: at the default of 64 packets SRTP drops them as replays |
| Opus sends no in-band FEC data for a steady tone (its voice detector calls it noise) | Test loss recovery with a speech-like signal (`speech()` in `voice_playout.rs`), not a sine wave |
| First message on a new data channel got no reply (`send` returned `Ok(false)`, nothing logged; 1 of 20 echoes lost in CI) | webrtc-rs runs `on_open` and the message reader as separate tasks, so a message can be handled before `on_open` has stored the channel. `wire_data_channel` holds messages until the open handler is done; keep that when touching it |
| An invite address behind a NAT or firewall never answers, and the OS waits 20 s or more | Pass all of a peer's endpoints to one `lan_connect_peer` call (`{ userId, endpoints }`): they are dialed at once with an 8 s limit. Do not loop over them in the frontend |
| `tower_governor`: `per_second(n)` means one request every **n seconds**, not n per second; and behind a proxy every client shares the proxy's IP | Use `rate_limit::layer` (`server/src/rate_limit.rs`), and set `HEXFIELD_TRUST_PROXY=true` behind Caddy |
| NAT lab `flock /tmp/netlab.lock` hangs after a case was killed mid-run | The killed case's `turnserver` inherits the lock fd. Kill the leftover `turnserver` before the next run |
| Members could sign any server/role/channel mutation, and any self-signed `member_join` was accepted | `authorizeMutation` checks spec 11 permissions (`src/utils/permissions.ts`) and needs a join admission (spec 11 §4.1). Admit joiners only via `serversStore.admitMember` (never a raw `upsertMember` with peer-sent keys); a new server-level mutation type must be added to `SUPPORTED_TYPES` and the spec 11 §3.1 table, and its content must let it be attributed to one server (`serverId`) |
| Live `edit` mutations sent with plaintext `newContent` | Send edits only through `messagesStore.sendEditMutation`: the wire mutation has no `newContent`/`sig`, they travel in `envelopes` (spec 08 §4.2). The receiver restores them with `openEditMutation` before `authorizeMutation`. A plaintext edit is rejected |
| Attachment hashes from peers used as file paths without checks | Peer hashes must be bare 64-char lowercase hex (`attachmentHashHex` in networkStore, `is_valid_content_hash` in Rust). Serve only to peers who pass `peerMayFetchAttachment` (shared server where the file is in use, spec 12) |
| Vitest: two concurrent first-time dynamic `import()`s of a `vi.mock`ed store can skip the mock (one call got the real Pinia store, another never resolved its send) | In tests, `await` a flush between two calls that each dynamically import the same store for the first time |
| `handleMutationMessage` in networkStore.ts did not handle `channel_create/update/delete` mutations | Real-time channel mutations (e.g. creating a voice channel) only synced via negentropy, not the real-time broadcast path. Fix: added channel mutation routing in `handleMutationMessage` to call `channelsStore.applyChannelMutation(mutation)`. |
| webrtc-rs 0.17.5 can't roll back: `set_local_description` with type `Rollback` fails in `have-local-offer`, so "polite peer rolls back" left both sides stuck on simultaneous offers | See `Negotiation` in `webrtc_manager.rs`: the lower user ID sends its offer without applying it locally until the answer arrives, so it can drop it. After changing tracks always call `renegotiate()`; never call `create_offer`/`set_local_description` on an established PC without the connection's `negotiation` lock. Emitted SDPs carry our own increasing `o=` version (webrtc-rs's is random) so late ones are ignored |
| `pc.add_track` fails with "new track must have the same envelope as previous" when the same track was removed from that PC before | It picks the stopped sender again. To put a local track back (after the relay policy removed it), use `add_transceiver_from_track`, as `ensure_tracks_for_peer` does |
| webrtc-rs makes up nameless `video` tracks (also for audio) when media arrives before the answer that describes it, and they take packets from the real tracks | `on_track` in `webrtc_manager.rs` ignores tracks without an ID and removes their placeholder sender |
| Tests with a loopback TURN server time out when many test processes run at once | A stray STUN request on a reused port ends the `turn` client's read loop. Run one test process at a time; not a fault in our code |
| `webrtc_manager` tests that open a real DTLS connection panic: "Could not automatically determine the process-level CryptoProvider" | Tests don't run `lib.rs` `run()`, so nothing installed the rustls provider. `test_manager()` calls `rustls::crypto::ring::default_provider().install_default()` (result ignored, it is idempotent); any new test helper that builds PeerConnections must too |

---

## Key Architectural Decisions

See [`docs/architecture-plan.md`](docs/architecture-plan.md) for the full log. Quick reference:

- **P2P first** — no central server required; rendezvous server is optional convenience
- **Feature flags are local-only** — feature flags must never change the wire protocol or inter-client message format; they control local behaviour (pipeline, UI, encoding params). Clients must gracefully handle unknown capabilities from peers (ignore unknown fields, fall back when a feature isn't available)
- **libsodium-wrappers (WASM)** for all crypto — keys stay in JS, never cross IPC boundary
- **rusqlite (bundled)** for SQLite — sync API, `Mutex<Connection>` in `AppState`
- **TanStack Virtual** for message list — headless, handles 100k+ rows
- **Negentropy** for message sync set-reconciliation (Phase 3b)
- **UUID v7** for all IDs — time-sortable, simplifies range queries and Negentropy partitioning
- **HLC (Hybrid Logical Clock)** for message ordering — `logical_ts` string format `{wallMs}-{seq:06}`
- **WebRTC browser-native API** — Tauri WebView has full Chromium WebRTC; Rust crates are for SFUs, not clients

---

## Phase Status

Check [`docs/TODO.md`](docs/TODO.md) for detailed task-level progress.

| Phase | Status |
|-------|--------|
| 1 — Foundation | Complete |
| 2 — Servers & Channels UI | Complete |
| 3 — Text Chat & Encryption | Complete |
| 3b — Message Sync | Complete |
| 4 — Reactions & Emoji | Complete |
| 4b — Device Linking | Complete |
| 5 — Voice & Screen Share | Complete |
| 5b — P2P File Attachments | Complete (follow-ups in TODO) |
| 5c — NAT Relay | In progress (network-compatibility plan) |
| 6 — Polish & Hardening | Pending |
| Stretch — Matrix Compatibility | Pending |
