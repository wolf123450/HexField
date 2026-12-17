# Spec 11 — Permissions & Roles Model

> Parent: [Architecture Plan](../architecture-plan.md)

---

## 1. Built-In Roles

| Role | Description |
|------|-------------|
| `owner` | Full control; cannot be removed or demoted; exactly one per server |
| `admin` | All permissions except transferring ownership |
| `moderator` | Can delete messages, kick members |
| `member` | Default role for all joined members |

Custom roles can be created with arbitrary names and any subset of permission flags. **Not implemented yet:** an unknown role name grants no permissions and has level 0 (below `member`).

Role levels (for "only roles below your own", §3): `owner` 100, `admin` 80, `moderator` 50, `member` 10, unknown 0. The server owner (`servers.owner_id`) holds the `owner` role whatever its member record says.

| Role | Permission flags (`src/utils/permissions.ts`) |
|------|----------------|
| `owner`, `admin` | `ADMINISTRATOR` |
| `moderator` | member flags + `MANAGE_MESSAGES`, `MANAGE_MEMBERS` |
| `member` | `VIEW_CHANNELS`, `SEND_MESSAGES`, `ATTACH_FILES`, `ADD_REACTIONS`, `UPLOAD_EMOJI`, `CREATE_INVITE` |

---

## 2. Permission Flags

Each role has a permission bitfield:

| Flag | Description |
|------|-------------|
| `VIEW_CHANNELS` | Can see that channels exist and read history |
| `SEND_MESSAGES` | Can post messages to text channels |
| `ATTACH_FILES` | Can send file attachments |
| `ADD_REACTIONS` | Can react to messages |
| `UPLOAD_EMOJI` | Can add custom emoji to the server, and remove the ones they uploaded |
| `CREATE_INVITE` | Can create invites and admit joiners (sign a join admission, §4.1) |
| `MANAGE_MESSAGES` | Can delete or edit others' messages |
| `MANAGE_CHANNELS` | Can create, rename, reorder, delete channels |
| `MANAGE_MEMBERS` | Can kick members and assign roles below their own |
| `MANAGE_SERVER` | Can change server name, icon, description |
| `BAN_MEMBERS` | Can permanently ban a user from the server |
| `ADMINISTRATOR` | All permissions; equivalent to owner for day-to-day operations |

**Channel-level overrides**: any permission can be overridden per channel per role (allow/deny/inherit). Stored in `channel_permission_overrides` table — sparse, only overrides stored. **Not implemented yet:** nothing writes or syncs that table, so `hasPermission` takes an optional override lookup and the receive path passes none.

**Permission resolution order**:
1. `ADMINISTRATOR` flag → grant all
2. Channel-level `deny` override → deny
3. Channel-level `allow` override → allow
4. Server-level role permission → apply
5. Default → deny

---

## 3. Role Events as Mutations

All role changes are **signed mutations** stored in the `mutations` table with `channel_id = '__server__'`:

```json
{
  "id": "<uuid v7>",
  "type": "role_assign",
  "targetId": "<targetUserId>",
  "channelId": "__server__",
  "authorId": "<assignerUserId>",
  "newContent": "{\"roleName\": \"moderator\", \"serverId\": \"...\"}",
  "logicalTs": "<HLC>",
  "sig": "sign(assignerSignKey, hash(above))"
}
```

**Validation rules** (applied by every client before accepting):
- `role_assign` / `role_revoke` author must have `MANAGE_MEMBERS` permission
- Cannot assign a role at or above the assigner's own highest role
- `owner` role can only be assigned by the current owner (transfer)
- Owner's sign key is the root of trust (stored in server manifest)

**`role_revoke`** mutation: same structure, removes the role from `members.roles`.

**Decisions** (most secure option where this spec was open):
- `owner` is never assigned or revoked by `role_assign`/`role_revoke`. Ownership transfer is a separate flow (not implemented), so no role mutation can make a second owner.
- The author must also outrank the **target** (its highest role is strictly above the target's), for both assign and revoke. A user cannot change their own roles.
- Only built-in roles can be assigned.

### 3.1 Enforcement (`authorizeMutation`, `src/services/mutationAuth.ts`)

Every received mutation (live `mutation` message and history sync push) is checked against the author's **current** roles in our DB before it is stored or applied:

1. Valid signature (spec 08 §5).
2. Attributed to one server: a real `channelId` → that channel's server (a `serverId` in the content that disagrees makes it unattributable); `__server__` → `targetId` for `server_update` / `access_mode_update` / `server_rebaseline` / `governance_*`, else `newContent.serverId`; `channelId: ''` (voice mute) → `newContent.serverId`. Unattributable, unknown server, or (live path) a server other than the wire's `serverId` → rejected.
3. Author not banned (`bans` table). Author is a member of that server, or its owner (except `member_join`, §4.1).
4. The type's permission:

| Mutation | Needs |
|---|---|
| `edit` | Own message |
| `delete` | Own message, or `MANAGE_MESSAGES` |
| `reaction_add` / `reaction_remove` | `ADD_REACTIONS` (the reactor is the signer) |
| `server_update`, `access_mode_update` | `MANAGE_SERVER` |
| `server_rebaseline` | `ADMINISTRATOR` |
| `role_assign` / `role_revoke` | `canAssignRole` + target is a member below the author |
| `channel_create` | `MANAGE_CHANNELS`; `newContent.id === targetId`; the ID is not a channel of another server |
| `channel_update` / `channel_delete` | `MANAGE_CHANNELS`; target channel is in the attributed server |
| `channel_acl_update` | `MANAGE_CHANNELS`; `targetId === channelId` |
| `member_kick` | `MANAGE_MEMBERS` + target below the author |
| `member_ban` / `member_unban` | `BAN_MEMBERS` + target below the author |
| `voice_kick` / `voice_mute` / `voice_unmute` | `MANAGE_MEMBERS` + target below the author (`voice_kick`: content `channelId` = mutation `channelId`) |
| `emoji_add` | `UPLOAD_EMOJI`; `newContent.id === targetId`; `uploadedBy` (if set) is the author |
| `emoji_remove` | `MANAGE_SERVER`, or `UPLOAD_EMOJI` and the author uploaded it |
| `member_profile_update` | `targetId === authorId` |
| `governance_*` | Membership only; the governance pipeline checks its own rules |
| anything else (incl. `device_*`) | Rejected |

A rejected row is not stored, so negentropy offers it again in a later session (e.g. once the author's `member_join` or the target has arrived). Within one sync push, rejected rows are retried while a pass still accepts rows.

**Known limit:** permissions are evaluated against the roles we hold **now**, not at the mutation's logical time. A mutation by a member whose role was revoked before we received it is rejected by us but may have been accepted by peers that got it earlier. Full causal replay of role history is not implemented. Also, received `role_assign`/`role_revoke` are applied in memory only (not persisted to `members.roles`), and the UI does not create them yet.

---

## 4. Server Manifest (Root Trust Document)

Generated when server is created; signed by owner; never mutated directly:

```json
{
  "serverId": "<uuid v7>",
  "name": "My Gaming Server",
  "createdAt": "<ISO8601>",
  "ownerId": "<uuid v7>",
  "ownerSignKey": "<base64 Ed25519>",
  "defaultRole": "member",
  "defaultPermissions": ["VIEW_CHANNELS", "SEND_MESSAGES", "ADD_REACTIONS"],
  "sig": "sign(ownerSignKey, hash(above))"
}
```

Embedded in QR code invites and gossiped to all members. Immutable. Any peer can verify it.

**Not implemented yet:** the owner-signed manifest. Today the `ServerManifest` (`types/core.ts`) is built by whichever member answers the join request and is not signed; the joiner trusts that host for the server record (including `ownerId`). The joiner stores the host with roles `['owner','admin']` only when the host is the server's `ownerId`, otherwise `['member']`, and refuses a host whose sign key differs from a key already known for its user ID.

### 4.1 Join admission (join proof)

A `member_join` is self-signed, so on its own it proves nothing about being invited. Every `member_join` except the server owner's must carry an **admission** in its payload (`payload.admission`, type `MemberAdmission`):

```json
{
  "v": 1,
  "serverId": "<serverId>",
  "userId": "<joinerUserId>",
  "publicSignKey": "<joiner Ed25519>",
  "publicDHKey": "<joiner X25519>",
  "admittedBy": "<admitting member userId>",
  "issuedAt": "<ISO8601>",
  "sig": "signJson(admitterSignKey, {kind:'hexfield/member-admission', ...above})"
}
```

- The admitting member creates it in `serversStore.admitMember` (open-mode `server_join_request`, approved join request, approved join capsule) and sends it in the `server_manifest` (`manifest.admission`). The `kind` field separates it from every other signed payload.
- `admitMember` first refuses: missing keys, our own user ID, a banned user, and a **key change for a known user ID** (sign key known from any member record, DH key from any in-memory record). An existing member keeps its roles and join time.
- The joiner (`joinFromManifest`) refuses a manifest whose admission is missing, names another user/server/keys, is not by the host, or does not verify under the host's key. It puts the admission in its `member_join`.
- Receivers accept the join only if: the admission matches the join's server, user and both keys; `admittedBy` is not the joiner; the admitter is a member (or owner), not banned, and has `CREATE_INVITE`; and the signature verifies under a key already known for the admitter. A banned joiner is rejected.

**Decision:** `CREATE_INVITE` is held by every member (as in the current UI, where any member can make an invite). So the proof shows "a member admitted this user", not "an admin approved it". In `closed` access mode the host queues the request for an admin, but a modified member client can still sign admissions; receivers cannot enforce the access mode without making the result depend on when the row arrives. A stricter flag for closed servers is a possible follow-up.

Changes to server settings (name, icon, etc.) are separate `server_update` mutations:

```json
{
  "type": "server_update",
  "targetId": "<serverId>",
  "channelId": "__server__",
  "newContent": "{\"name\": \"New Name\", \"iconUrl\": \"...\"}",
  "sig": "sign(authorSignKey, hash(above))"
}
```

Applied last-write-wins by `logical_ts`.

---

## 5. Soft Enforcement

In a P2P model there is no authoritative server to enforce permissions at runtime:

- **Forgery is impossible**: signed events from users who lack permission will be rejected by peers who validate signatures and trust chains
- **Ignoring is possible**: a malicious modified client could ignore role checks locally, but its events will not be rendered by honest peers
- **Practical effect**: permissions reliably prevent accidental mistakes and casual abuse; a determined attacker running a modified client cannot affect other honest clients' views

---

## 6. TypeScript Permission Helpers

Implemented in `src/utils/permissions.ts` (pure functions; the caller passes the server owner and an optional channel-override lookup). `getRolePermissions`, `getRoleLevel`, `outranks` and `effectiveRoles` are exported too. Sketch:

```typescript
// src/utils/permissions.ts

export function hasPermission(
  member: ServerMember,
  permission: PermissionFlag,
  channelId?: string
): boolean {
  // 1. Check ADMINISTRATOR
  if (member.roles.some(r => getRolePermissions(r).includes('ADMINISTRATOR'))) return true

  // 2. Check channel overrides (if channelId provided)
  if (channelId) {
    const override = getChannelOverride(channelId, member.roles, permission)
    if (override === 'allow') return true
    if (override === 'deny') return false
  }

  // 3. Check server-level role permissions
  return member.roles.some(r => getRolePermissions(r).includes(permission))
}

export function canAssignRole(assigner: ServerMember, roleName: string): boolean {
  const assignerHighest = getHighestRoleLevel(assigner.roles)
  const targetRoleLevel = getRoleLevel(roleName)
  return hasPermission(assigner, 'MANAGE_MEMBERS') && assignerHighest > targetRoleLevel
}
```
