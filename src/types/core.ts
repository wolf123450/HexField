// ── Identity ──────────────────────────────────────────────────────────────────
export interface Identity {
  userId:          string        // UUID v7, generated locally on first launch
  displayName:     string
  avatarUrl?:      string        // data: URI or remote URL
  publicSignKey:   string        // Ed25519 public key, base64
  publicDHKey:     string        // X25519 public key, base64
  // Private keys are NEVER stored in this type — see cryptoService
}

// ── Server (community / guild) ─────────────────────────────────────────────────
export interface Server {
  id:              string
  name:            string
  description?:    string
  iconUrl?:        string
  avatarDataUrl?:  string | null
  iconBgColor?:    string          // background color for the default (no avatar) icon
  ownerId:         string
  memberCount:     number
  createdAt:       string        // ISO 8601
  inviteCode?:     string
  avatarHash?:     string
  customEmoji:     CustomEmoji[]
  historyStartsAt?: string       // set when server is re-baselined (Phase 6)
  accessMode?:     'open' | 'closed'   // default 'open'
  inviteMode?:     'code_open' | 'code_approval' | 'reverse_invite_only' // default 'code_open'
  governanceMotionPipelineEnabled?: boolean  // default false
}

export interface ServerMember {
  userId:          string
  serverId:        string
  displayName:     string
  roles:           string[]
  joinedAt:        string
  publicSignKey:   string
  publicDHKey:     string
  onlineStatus:    OnlineStatus
  avatarHash?:     string
  bio?:            string | null
  bannerColor?:    string | null
  bannerHash?:     string
}

export type OnlineStatus = 'online' | 'idle' | 'dnd' | 'offline'

export interface JoinRequest {
  id:             string
  serverId:       string
  userId:         string
  displayName:    string
  publicSignKey:  string
  publicDHKey:    string
  requestedAt:    string
  status:         'pending' | 'approved' | 'denied'
}

// ── Channels ───────────────────────────────────────────────────────────────────
export type ChannelType = 'text' | 'voice' | 'announcement'

export interface Channel {
  id:              string
  serverId:        string
  name:            string
  type:            ChannelType
  position:        number
  topic?:          string
  lastMessageId?:  string
  lastMessageAt?:  string
}

// ── Messages ───────────────────────────────────────────────────────────────────
export interface Message {
  id:              string
  channelId:       string
  serverId:        string
  authorId:        string
  content:         string | null
  contentType:     'text' | 'markdown' | 'system'
  attachments:     Attachment[]
  reactions:       ReactionSummary[]
  isEdited:        boolean
  replyToId?:      string
  logicalTs:       string
  createdAt:       string
  verified:        boolean
}

export type MutationType =
  | 'edit' | 'delete' | 'reaction_add' | 'reaction_remove'
  | 'server_update' | 'server_rebaseline'
  | 'role_assign' | 'role_revoke'
  | 'channel_create' | 'channel_update' | 'channel_delete' | 'channel_acl_update'
  | 'device_attest' | 'device_revoke'
  | 'member_kick' | 'member_ban' | 'member_unban'
  | 'member_join' | 'member_profile_update'
  | 'emoji_add' | 'emoji_remove'
  | 'voice_kick' | 'voice_mute' | 'voice_unmute'
  | 'access_mode_update'

export interface Mutation {
  id:              string
  type:            MutationType
  targetId:        string
  channelId:       string
  authorId:        string
  newContent?:     string
  emojiId?:        string
  logicalTs:       string
  createdAt:       string
  verified:        boolean
  /** Base64 Ed25519 signature by `authorId` over `mutationSigningPayload()` (spec 08 §5). */
  sig?:            string
}

export interface Attachment {
  id:              string
  name:            string
  size:            number
  mimeType:        string
  url?:            string
  contentHash?:    string        // blake3: for Phase 5b P2P
  chunkSize?:      number        // CHUNK_SIZE used for this file (default 256 KB)
  transferState:   'pending' | 'transferring' | 'complete' | 'failed'
  /** Small inline preview (images only, `data:image/...;base64`, ≤ ~40 K chars).
   *  Shown until the original arrives; the only image data that crosses a TURN
   *  relay (relay policy, network-compatibility-plan step 3d). */
  previewDataUrl?: string
}

// ── Reactions ──────────────────────────────────────────────────────────────────
export interface ReactionSummary {
  emojiId:         string
  count:           number
  selfReacted:     boolean
}

export interface CustomEmoji {
  id:              string
  serverId:        string
  name:            string
  uploadedBy:      string
  createdAt:       string
}

// ── Server join manifest ───────────────────────────────────────────────────────
// Self-contained bundle sent over the WebRTC data channel after a joiner
// presents a valid invite token.  NOT embedded in QR codes (too large).
export interface ServerManifest {
  v:        1
  server:   Server
  channels: Channel[]
  owner: {
    userId:        string
    displayName:   string
    publicSignKey: string
    publicDHKey:   string
  }
  /** Join proof for the joiner, signed by the admitting member (spec 11 §4.1). */
  admission?: MemberAdmission
}

/**
 * Proof that a member admitted a joiner (spec 11 §4.1). Signed by `admittedBy`
 * over the joiner's user ID and keys; carried in the joiner's `member_join`.
 */
export interface MemberAdmission {
  v:             1
  serverId:      string
  userId:        string
  publicSignKey: string
  publicDHKey:   string
  admittedBy:    string
  issuedAt:      string
  sig:           string
}

// ── Peer invite (QR code / invite link) ───────────────────────────────────
// Small self-describing token that fits in a QR code.  Carries just enough
// information to establish a direct P2P connection; full server data is
// transferred over the WebRTC data channel after connection.
//
// Encoded as URL-safe base64 JSON in the hexfield://join/<b64> link.
export interface PeerEndpoint {
  type: 'lan' | 'direct'
  addr: string
  port: number
}

export interface PeerInvite {
  v:            2
  userId:       string          // inviter's userId
  displayName:  string
  publicSignKey: string
  publicDHKey:   string
  endpoints:    PeerEndpoint[]  // LAN endpoints first, then public IPs
  serverId:     string
  serverName:   string          // display-only, for join confirmation UI
  inviteToken:  string          // random nonce validated on the owner side
  // Optional rendezvous server URL the inviter is reachable through, used by
  // the joiner as a signaling fallback when no direct/LAN endpoint connects
  // (network-compatibility-plan step 1.1). Unset on older invites — older
  // clients ignore this field, so v stays 2.
  rendezvous?:  string
}

/**
 * JoinCapsule — generated by a user who wants to join a server.
 * Shared (out of band) with an admin who scans/clicks the link and
 * manually approves the join without needing an invite code.
 * Encoded as base64-URL in a `hexfield://approve/{base64}` deep link.
 */
export interface JoinCapsule {
  v:             1
  userId:        string
  displayName:   string
  publicSignKey: string
  publicDHKey:   string
  endpoints:     PeerEndpoint[]  // so admin can connect for manifest delivery
  serverId:      string
  serverName:    string
}

// ── Encryption envelope ────────────────────────────────────────────────────────
export interface EncryptedEnvelope {
  version:         1
  senderId:        string
  recipientId:     string
  ciphertext:      string        // base64 XSalsa20-Poly1305
  nonce:           string        // base64 24-byte nonce
  senderSignature: string        // base64 Ed25519 over (ciphertext + nonce)
  /** Optional (0.2.14+): the message's attachment key, boxed for this recipient.
   *  Present only when the chat message carries `attachmentsCipher` (spec 08 §4.1).
   *  Older clients ignore it. */
  attachmentKey?:  SealedBox
}

/** Base64 ciphertext + nonce pair (crypto_box or crypto_secretbox output). */
export interface SealedBox {
  ciphertext: string
  nonce:      string
}

// ── Peer / WebRTC ──────────────────────────────────────────────────────────────
export interface Peer {
  userId:          string
  connectionState: RTCPeerConnectionState
  audioEnabled:    boolean
  videoEnabled:    boolean
  screenSharing:   boolean
  speaking:        boolean
  adminMuted?:     boolean
}

export interface VoiceSession {
  channelId:       string
  serverId:        string
  joinedAt:        string
  peers:           Record<string, Peer>
}

export interface ChannelACL {
  channelId:       string
  allowedRoles?:   string[]
  allowedUsers?:   string[]
  deniedUsers?:    string[]
  privateChannel?: boolean
}

export interface InviteLink {
  code:            string
  serverId:        string
  createdBy:       string
  expiresAt?:      string
  maxUses?:        number
  uses:            number
}

// ── SQLite row types (Tauri IPC wire format) ───────────────────────────────────
// These match the Rust serde-serialized structs in src-tauri/src/db/types.rs.
// Used by sync commands that exchange raw rows between peers.

export interface MessageRow {
  id:              string
  channel_id:      string
  server_id:       string
  author_id:       string
  content:         string | null
  content_type:    string
  reply_to_id:     string | null
  created_at:      string
  logical_ts:      string
  verified:        boolean
  raw_attachments: string | null
}

export interface MutationRow {
  id:           string
  type:         string       // serde rename from mutation_type
  target_id:    string
  channel_id:   string
  author_id:    string
  new_content:  string | null
  emoji_id:     string | null
  logical_ts:   string
  created_at:   string
  verified:     boolean
  sig?:         string | null
}

// ── Device ─────────────────────────────────────────────────────────────────────
export interface Device {
  deviceId:        string
  userId:          string
  publicSignKey:   string
  publicDHKey:     string
  attestedBy?:     string
  attestationSig?: string
  revoked:         boolean
  createdAt:       string
}

// ── Notifications & Sounds ─────────────────────────────────────────────────

export type NotificationLevel = 'all' | 'mentions' | 'muted'

export interface ServerNotificationPrefs {
  level: NotificationLevel   // default treated as 'mentions' when absent
  muteUntil?: number         // epoch ms; absent or past = not muted
}

export interface ChannelNotificationPrefs {
  level: NotificationLevel | 'inherit'  // 'inherit' = defer to server setting
  muteUntil?: number
}

export interface KeywordFilter {
  id: string                 // UUID v7
  keyword: string            // case-insensitive substring match
  serverId?: string          // undefined = applies globally
}

export type SoundEvent = 'message' | 'mention' | 'join_self' | 'join_other' | 'leave'

// ── Governance motion pipeline ─────────────────────────────────────────────────
// Wire types match Rust GovernanceMotionRow / GovernanceBallotRow etc. in
// src-tauri/src/db/types.rs.  The `motion_type` field maps to the SQL column
// named `type` (renamed in the Rust row mapper).

export type GovernanceMotionType =
  | 'election'
  | 'runoff'
  | 'non_binding_poll'
  | 'rule_change'
  | 'server_transfer'

export type GovernanceMotionState =
  | 'draft'
  | 'discussion'
  | 'voting'
  | 'tallying'
  | 'closed_passed'
  | 'closed_failed'
  | 'cancelled'

export interface GovernanceMotion {
  id:                         string
  server_id:                  string
  motion_type:                GovernanceMotionType
  state:                      GovernanceMotionState
  is_binding:                 boolean
  seat_count:                 number
  proposer_user_id:           string
  eligibility_snapshot_json:  string | null
  discussion_open_at:         string | null
  vote_open_at:               string | null
  vote_close_at:              string | null
  ruleset_json:               string | null
  created_at:                 string
  updated_at:                 string
}

export type GovernanceCandidateSource = 'self_nominated' | 'nominated' | 'admin_appointed'
export type GovernanceCandidateStatus = 'pending' | 'confirmed' | 'withdrawn' | 'disqualified'

export interface GovernanceCandidate {
  motion_id:            string
  candidate_user_id:    string
  source:               GovernanceCandidateSource
  nominated_by_user_id: string | null
  seconded_by_user_id:  string | null
  status:               GovernanceCandidateStatus
  created_at:           string
  updated_at:           string
}

export interface GovernanceBallot {
  motion_id:                   string
  voter_user_id:               string
  approved_candidate_ids_json: string    // JSON array of candidate user IDs
  reject_vote:                 boolean
  abstain_vote:                boolean
  revision:                    number
  updated_at:                  string
}

export interface GovernancePost {
  id:             string
  motion_id:      string
  parent_post_id: string | null
  author_user_id: string
  content:        string
  created_at:     string
  edited_at:      string | null
  deleted_at:     string | null
}

export interface GovernanceOutcome {
  passed:      boolean
  fail_reason: 'quorum' | 'majority' | 'reject_veto' | null
}
