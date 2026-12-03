# HJ GROUPS — Cloudflare Telegram Media Gateway

This directory contains the Cloudflare Worker used by the HJ GROUPS media gateway.

## Runtime architecture

`HJ web → Cloudflare Worker → verified HJ Web Supabase mapping → R2 hot cache → Telegram Bot API on cache miss → browser`

The production media path is Cloudflare Workers + R2 + Supabase + Telegram Bot API. Voroa remains the website rollback option during cutover. Do not introduce a Node/VPS runtime as the normal media path.

## Production routes

- `GET /health`
- `GET /telegram/status`
- `GET /telegram/messages` (admin only)
- `POST /admin/media/upload` (admin only; chunked Telegram upload)
- `GET /media-ticket/:type/message/:messageId`
- `GET|HEAD /audio/message/:messageId`
- `GET|HEAD /video/message/:messageId`
- `GET|HEAD /document/message/:messageId`

The Worker preserves HTTP single-range semantics and emits `206`, `Content-Range`, `Content-Length`, and `Accept-Ranges` for satisfiable range requests. Protected Premium/VIP/Ads media still requires a verified user entitlement and a signed media ticket.

## Upload replacement

Direct public audio writes to Supabase Storage remain blocked. Admin audio/video uploads use `POST /admin/media/upload` instead:

1. The browser splits a selected file into deterministic chunks of at most **19 MiB**.
2. Each part is sent to the Worker with the admin Supabase access token.
3. The Worker verifies the Supabase admin role, sends each part to the configured Telegram storage chat using the existing bot token, and checks the Telegram-returned file size.
4. The Worker writes only the verified Bot API `file_id` and source message ID into `public.streaming_media_sources` using the service-role key.
5. Playback resolves the original message ID through the mapping table and streams verified parts in order. No original Telegram message is edited or deleted.

The upload endpoint supports up to 100 parts per file. It is idempotent for a successfully-written part when the browser retries with the same `source_group`. A failed Telegram upload or mapping write returns an error; an orphaned newly-sent derivative message may remain in the storage chat and must not be confused with a verified mapping.

The mapping table is deliberately not bulk-populated. Existing episodes without verified mappings remain unmapped until the one-message HJ Files workflow is run for that exact item. Do not fabricate `file_id` values or bulk-map the approximately 950 existing episodes.

## Telegram Bot API limits

The official cloud Bot API `getFile` download limit is **20 MB**. This Worker accepts no individual source part larger than 19 MiB, leaving a safety margin. Larger local uploads are split into new Telegram document messages; the original source file and any original Telegram message remain untouched. The Worker never claims that an unchunked source above the Bot API limit can be downloaded directly.

## Cloudflare resources and lifecycle

- Worker: `hj-telegram-streaming`
- R2 bucket binding: `MEDIA_CACHE` → `hj-groups-media`

R2 is a temporary hot cache only. New media cache keys use `streaming-cache/`. The reviewed lifecycle configuration in `r2-lifecycle.json` specifies:

- `streaming-cache/`: 2 days
- `tts/`: 7 days
- `tts-usage/`: 2 days
- legacy `media/`: 10 minutes
- incomplete multipart uploads: abort after 7 days

Cloudflare lifecycle deletion is asynchronous; expiration is not an exact deletion timestamp. **The workflow does not automatically apply lifecycle changes.** Live R2 rules must be reviewed and changed only after separate owner approval.

## Runtime variables and secrets

Public/non-secret variables are in `wrangler.jsonc`:

- `SUPABASE_URL`
- `SUPABASE_PUBLISHABLE_KEY`
- `HJ_WEB_BASE_URL`
- `CORS_ALLOWED_ORIGINS`

Configure these as Worker secrets in Cloudflare; never commit values:

- `TELEGRAM_BOT_TOKEN`
- `SUPABASE_SERVICE_ROLE_KEY`
- `MEDIA_TICKET_SECRET`

The following non-secret variable is also required to enable uploads:

- `STORAGE_CHAT_ID` — the private Telegram storage channel/chat ID. It is intentionally not guessed or committed. Until it is configured, `/telegram/status` reports `uploadConfigured: false`; normal playback does not depend on this upload-only setting.

## Verification and deployment

For every PR, the workflow runs syntax checks and a Wrangler dry run. It does not deploy Production on push and does not mutate R2 lifecycle rules.

A Production Worker deployment is available only through manual `workflow_dispatch` with `deploy=true`, after separate owner approval. The Cloudflare API token must be configured as a GitHub Actions secret. A successful dry run is not a live deployment or runtime test.

Before cutover, verify:

```text
/health
/telegram/status
/admin/media/upload unauthenticated -> 401
/admin/media/upload authenticated non-admin -> 403
/admin/media/upload valid admin + configured storage chat -> mapping created
GET/HEAD mapped media
Range bytes=0-524287
Range bytes=524288-1048575
multiple seek requests
Premium/VIP/Ads entitlement and ticket flow
CORS preflight
invalid message ID
unavailable media
large file split playback
R2 cache HIT/MISS behaviour
```

Do not switch the website's production streaming URL until the actual Worker and authenticated browser upload tests pass.

## Rollback

Keep the existing Voroa website deployment available until Cloudflare Pages + Worker + R2 + Supabase smoke tests pass. No original Telegram media, original Supabase Storage object, or Telegram session is deleted or regenerated by this Worker.
