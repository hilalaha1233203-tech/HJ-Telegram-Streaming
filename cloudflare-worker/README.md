# HJ GROUPS — Cloudflare Telegram Media Gateway

The cloudflare-worker directory is the final containerless streaming runtime for HJ GROUPS.

## Runtime

Browser -> Cloudflare Worker -> access/ticket check -> R2 temporary cache -> browser.

On a cache miss, the Worker resolves the stored Telegram Bot API file_id, downloads the source as a stream, writes a temporary R2 object, validates it, promotes it to the deterministic final key, and only then serves the requested bytes from R2.

The root server.js Node/MTProto implementation is retained only as a rollback/manual-maintenance path. It is not bound by the final Cloudflare Worker runtime.

## Production routes

Media:
- GET /audio/message/:messageId
- HEAD /audio/message/:messageId
- GET /video/message/:messageId
- HEAD /video/message/:messageId
- GET /document/message/:messageId
- HEAD /document/message/:messageId

Security:
- GET /media-ticket/:type/message/:messageId

Compatibility / admin:
- GET /health
- GET /telegram/status
- GET /telegram/messages
- /listener/start
- /listener/heartbeat
- /listener/end

OPTIONS is supported globally with CORS headers. Listener endpoints intentionally return 200 {"ok":true} and keep no state, so the existing frontend heartbeat code remains compatible without Durable Objects.

## R2 cache

Only the existing MEDIA_CACHE binding is used:

- Bucket: hj-groups-media
- Binding: MEDIA_CACHE

No additional bucket is created.

All streaming cache objects use the streaming-cache/ prefix.

Direct media keys include:
- media kind
- verified Telegram identity (file_unique_id where available, otherwise chat/message/kind identity)
- source size
- version hash derived from content identity, file_id, MIME type, and DB update version

Chunk keys include:
- episode/content id
- chunk index
- file_unique_id
- chunk size
- version hash

This prevents a stale cache object from being reused as a different file.

## Cache validation and writes

Every R2 cache HIT validates:
- expected object size
- MIME type
- cache completion metadata
- media/chunk identity and version
- non-empty R2 ETag
- SHA-256 checksum when the episode_chunks.sha256 value is available

A mismatch is treated as a MISS and the stale object is deleted before a safe rewrite.

Cache writes use a temporary object under streaming-cache/....tmp-*. The Worker waits for the write to complete, validates the temporary object, streams that object into the deterministic final key, validates the final key, and only then serves it.

Concurrent identical MISS requests are intentionally idempotent. They may both fetch/write the same deterministic key; only a fully validated object is served.

## Range / seek semantics

Single HTTP ranges are parsed without the previous 1 MiB cap.

For R2 HITs the Worker uses R2 ranged reads and returns:
- 206 for satisfiable ranges
- 416 plus Content-Range: bytes */SIZE for unsatisfiable ranges
- exact Content-Length
- Content-Range
- Accept-Ranges: bytes

HEAD never needs to download Telegram media. OPTIONS remains a CORS preflight.

## Chunked playback for >20 MB Telegram files

The Cloud Bot API getFile path cannot download a source above its 20 MB limit. For oversized episodes, the Worker checks the optional Phase 4 episode_chunks table.

Expected schema:

```
episode_id
idx
telegram_file_id
file_unique_id
size
sha256
```

Rules:
- chunks must be ordered from idx = 0
- each chunk must be <= 19 MB
- each chunk must have a file_id, unique id, positive size, and 64-character SHA-256
- logical media size is the sum of chunk sizes
- a requested byte range is mapped to only the intersecting chunks
- each chunk is cached independently in R2
- chunk R2 writes use the DB SHA-256 checksum
- full play streams the ordered chunk sequence without assembling the whole file in Worker memory
- the current Worker caps one request at 20 chunks so the Telegram getFile + file-download calls remain within normal Worker external-subrequest headroom

If an oversized source has no valid chunk rows, the Worker returns:

```json
{
  "error": "TELEGRAM_FILE_TOO_LARGE",
  "hint": "needs_split"
}
```

with HTTP 413.

The Worker never pretends an oversized source was cached successfully.

## Telegram source

Only the stored Bot API file_id is used. The Worker calls getFile, then streams the returned file URL directly into R2. It does not buffer the whole source in Worker memory.

If Telegram reports or returns a source size inconsistent with the verified index/chunk metadata, the request fails safely and the media is not served.

## Cleanup

No Durable Objects, heartbeats, leases, alarms, or listener state are used by the streaming runtime.

R2 lifecycle rule:

```
Bucket: hj-groups-media
Prefix: streaming-cache/
Rule: streaming-cache-2d
Expiration: 2 days after object age
```

Apply with Wrangler:

```bash
npx wrangler r2 bucket lifecycle add hj-groups-media streaming-cache-2d streaming-cache/ --expire-days 2 --force
```

This rule covers final cache objects and temporary write objects because both use the streaming-cache/ prefix. Lifecycle deletion simply turns the object into a cache MISS; the next play recreates it from Telegram.

## Environment / secrets

Set these in the Cloudflare Worker environment. Never commit real values:

```
TELEGRAM_BOT_TOKEN
SUPABASE_URL
SUPABASE_PUBLISHABLE_KEY
SUPABASE_SERVICE_ROLE_KEY
MEDIA_INDEX_SUPABASE_URL
MEDIA_INDEX_SUPABASE_SERVICE_ROLE_KEY
EPISODE_CHUNKS_SUPABASE_URL
EPISODE_CHUNKS_SUPABASE_SERVICE_ROLE_KEY
HJ_WEB_BASE_URL
MEDIA_TICKET_SECRET
CORS_ALLOWED_ORIGINS
STORAGE_CHAT_ID
```

EPISODE_CHUNKS_* may remain unset until Phase 4 creates/exposes the episode_chunks table; the Worker then falls back to SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY.

## Tests

From cloudflare-worker:

```bash
npm install
npm test
npm run dry-run
```

The integration suite runs in Cloudflare's Workers test runtime with an R2 binding and covers:

```
MISS -> Telegram -> R2 -> response
HIT -> R2 only
Range / seek / 206
HEAD
OPTIONS / CORS
416
missing media
oversized source without chunks
chunked full play
chunked in-chunk range
chunked cross-boundary range
seek to the last chunk
missing/malformed chunk
corrupted cache -> rewrite
deleted cache -> recreate
ticket creation
expired ticket
wrong user
wrong user-agent
unauthorized protected media
listener compatibility
all three final media routes
```

A passing Worker build/test does not by itself prove live production media readiness. Live verification must still use the real Worker, real R2 binding, real Supabase data, and a permitted test media item.

## Rollback

Rollback remains possible because the original Node/MTProto source is retained at repository root, but the intended production streaming runtime is now the Cloudflare Worker.


## HJ GROUPS resumable Telegram media upload

The Worker exposes an admin-only `POST /admin/media/upload` route for browser uploads from HJ-GROUPS-WEB.

- Uploads are split into at most 20 parts, each no larger than 19 MiB.
- The Worker verifies the Supabase admin session, sends each part to the configured Telegram storage chat with the existing Bot API token, checks Telegram's returned size and unique file ID, computes SHA-256, then writes the mapping to HJ Web `public.streaming_media_sources`.
- The first uploaded part establishes the original Telegram message ID. Later parts must use the same upload group and part count.
- Retries reuse an existing verified `source_group/media_kind/part_index` mapping. The HJ Web migration that adds the SHA-256 column and unique partial index must be applied before enabling this route.
- Playback checks `streaming_media_sources` first, validates all parts and SHA-256 metadata, then falls back to the existing `telegram_media_index` / `episode_chunks` path for legacy media.
- No HJ-GROUPS-OF-FILES runtime call is made. The Files repository remains a separate, manually triggered maintenance workflow.
- `/telegram/status` reports `uploadConfigured` and `uploadMissing`. Upload remains disabled until `STORAGE_CHAT_ID` is configured.

Required public Worker variables are defined in `wrangler.jsonc`: `SUPABASE_URL`, `SUPABASE_PUBLISHABLE_KEY`, `HJ_WEB_BASE_URL`, and `CORS_ALLOWED_ORIGINS`. Keep `TELEGRAM_BOT_TOKEN`, `SUPABASE_SERVICE_ROLE_KEY`, and `MEDIA_TICKET_SECRET` as Cloudflare Worker secrets. Never commit their values.

## R2 lifecycle reference

`r2-lifecycle.json` is a review reference only. The Worker deployment workflow never applies it. Current intended temporary prefixes are `streaming-cache/` (2 days), `tts/` (7 days), and `tts-usage/` (2 days), with legacy `media/` cache objects expiring after 10 minutes and abandoned multipart uploads after 7 days. R2 deletion is eventual; do not assume objects disappear exactly at the expiry timestamp.

## Production deployment gate

The Worker workflow runs verification and Wrangler dry-run only when manually dispatched with `deploy=false`. A Production deployment requires a separate manual dispatch with `deploy=true` after the owner has reviewed the current PR and confirmed all secrets/bindings. It does not deploy on push and does not modify R2 lifecycle rules.

## Phase 3 — single-channel MTProto scan and immutable source playback

Admin workflow:
- Save one active public username or channel link in HJ Web Management & Settings.
- `GET /telegram/scan` is admin-authenticated and uses the saved source. It reads Telegram history only and never inserts episode rows.
- The Worker resolves the channel through the authorized MTProto user session and returns metadata plus canonical `sourcePeerId`; the browser's explicit Add action performs the existing HJ Web database write.
- Pagination is bounded to 100 messages and uses Telegram message IDs. Audio, Video, PDF and EPUB metadata is returned without downloading the media.

Immutable playback identity:
- New imports store `telegram_source_peer_id` + `telegram_message_id`; the original user-entered link is retained separately as `telegram_source_channel`.
- GET/HEAD media lookup uses the exact peer ID and message ID, not a message ID alone.
- Protected media tickets are cryptographically bound to the source peer ID as well as media kind, message ID, user and user-agent.
- Source-pinned media uses MTProto `getMessages({ ids })` and `iterDownload`, including HEAD and single byte-range handling.
- Legacy rows without source peer IDs continue to use the existing indexed Bot API route. The Worker never silently falls back to message-ID-only lookup when a source peer ID is present.

MTProto Worker secrets (configure only during approved pre-production):
```
TELEGRAM_API_ID
TELEGRAM_API_HASH
TELEGRAM_SESSION
```

The Worker uses the pinned `teleproto@1.229.0` package and `nodejs_compat`. Credentials and session strings must be configured as Cloudflare Worker secrets; never commit them. Live session authorization and real channel playback remain unverified until the final pre-production gate. Source-pinned media currently streams directly from MTProto; Phase 4 adds R2 on-demand caching.

Access-hash handling:
- The Admin scan response includes the resolved channel access hash so the explicit Add action can persist it.
- The value is stored server-side (episode columns / book-volume JSON) and is not included in the public catalog or playback URL.
- The media Worker loads it from the exact peer + message mapping and constructs an `Api.InputPeerChannel`; it does not depend on an entity cache surviving an isolate restart.
- The value is account-session-scoped. Keep the same authorized Telegram session for playback; if that account session is replaced, source mappings may need a reviewed refresh.
