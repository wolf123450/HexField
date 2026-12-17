# Spec 12 — File & Attachment Strategy

> Parent: [Architecture Plan](../architecture-plan.md)

---

## Phase 1–2: Inline Embeddings

Small inline content only:

| Type | Handling |
|------|----------|
| External image URLs | Rendered inline with user-confirmation prompt (privacy — don't auto-load; URL stays as text until user accepts) |
| Files ≤100KB | Base64 encoded, stored in message `raw_attachments` JSON, synced via Negentropy |
| Images >100KB | Auto-downscaled client-side (Canvas API) before embedding; original never sent |
| Files >100KB (non-image) | Blocked in Phase 1; wait for Phase 5b |

**Inline attachment format** (stored in `raw_attachments` JSON column):

```json
[{
  "id": "<uuid v7>",
  "name": "screenshot.png",
  "mimeType": "image/png",
  "size": 45200,
  "inlineData": "<base64>"
}]
```

---

## Phase 4+: Content-Addressed P2P Distribution (torrent-style)

### Content Addressing

Every attachment identified by BLAKE3 hash. Message carries only metadata. On the
wire this metadata is encrypted (`chat_message.attachmentsCipher`, one key boxed per
envelope). Clients before 0.2.14 sent it as plaintext `attachments`; receivers still
accept that. See [spec 08 §4.1](08-encryption.md#41-encrypted-attachment-metadata-0214).
`attachment_want` for a chat attachment goes only to members of the message's server.
See **Seeding scope** below for what a seeder serves.
Metadata shape:

```json
{
  "id": "<uuid v7>",
  "name": "video.mp4",
  "mimeType": "video/mp4",
  "size": 52428800,
  "contentHash": "blake3:abc123...",
  "chunkSize": 262144
}
```

### Storage on Disk

```
$APPDATA/hexfield/attachments/
  {hash[0:2]}/{hash}.bin      ← complete file
  {hash[0:2]}/{hash}.part     ← incomplete download (chunks as bitfield)
```

### Download Flow

```
1. Recipient sees message with attachment metadata
2. Client broadcasts attachment_want { contentHash, to: [all online peers in channel] }
3. Any peer who has the file responds: attachment_have { contentHash, from: peerId }
4. Recipient opens WebRTC data channel to responding peer(s)
5. Download in 256KB chunks; multiple peers serve different chunks (BitTorrent-style)
6. Each chunk verified against content hash; corrupt chunks re-requested
7. On completion: rename .part → .bin
```

### Seeding

Once downloaded, clients automatically serve chunks to requesting peers for the configured retention period (default: 30 days, configurable). After retention period: file deleted from disk, but content hash + metadata in message remains.

**Seeding scope.** A peer gets `attachment_have` and chunks only if we share a server
where the file is in use: a chat attachment in that server's messages
(`raw_attachments`), a member avatar or banner in it, or its server avatar. Our own
avatar and banner count as in use in every server we joined. The Rust command
`attachment_server_ids(contentHash)` returns these servers; `networkStore`
(`peerMayFetchAttachment`) then checks that we joined the server and the peer is a
member. Decisions are cached per peer and hash for 30 s. Other rules:

- A content hash must be bare 64-char lowercase BLAKE3 hex (with or without the
  `blake3:` prefix on the wire). Anything else is dropped before it reaches the disk:
  peer-supplied hashes become file paths. The Rust commands `has_attachment`,
  `read_attachment_chunk` and `save_attachment_chunk` also reject invalid hashes.
- An inbound `attachment_chunk` is written only for a download we started
  (`attachmentService.isDownloading`).
- Chunk indices that are not non-negative integers are skipped.
- The relay policy still applies: no attachments over a TURN relay.

**Sender responsibility**: sender continues to serve for the retention period. If sender goes offline before anyone downloads it, any peer who already has it becomes a seeder. If no peer has it and sender is offline: attachment unavailable until sender reconnects.

### Rust Commands (Phase 5b)

```rust
get_attachment_path(content_hash: String) -> Option<String>
// Returns $APPDATA/hexfield/attachments/{hash[0:2]}/{hash}.bin if it exists

save_attachment_chunk(content_hash: String, chunk_index: u32, data: Vec<u8>) -> ()
// Write chunk to .part file; update bitfield; if all chunks received: rename to .bin

read_attachment_chunk(content_hash: String, chunk_index: u32) -> Option<Vec<u8>>
// Read and return chunk for seeding to requesting peer

attachment_server_ids(content_hash: String) -> Vec<String>
// Servers where the hash is in use (message attachment, member avatar/banner, server avatar)
```

---

## Attachment Type in TypeScript

```typescript
export interface Attachment {
  id:              string
  name:            string
  size:            number
  mimeType:        string
  // Phase 1 inline:
  inlineData?:     string        // base64
  // Phase 5b P2P:
  contentHash?:    string        // blake3:...
  chunkSize?:      number
  url?:            string        // blob: URI after download completes
  transferState:   'pending' | 'transferring' | 'complete' | 'failed' | 'inline'
}
```

---

## AttachmentPreview.vue

Renders attachment based on type:

| MIME prefix | Rendering |
|-------------|-----------|
| `image/*` | Inline image thumbnail, click to expand |
| `video/*` | Video thumbnail with play button |
| `audio/*` | Audio player bar |
| `application/pdf` | PDF icon + filename + size |
| Other | Generic file icon + filename + size + download button |

For external URLs: show preview only after user explicitly clicks "Load image" (privacy protection). Store consent per-URL in local settings.

Progress indicator shown during `transferState === 'transferring'`: animated progress bar with percentage and peer count ("downloading from 2 peers").
