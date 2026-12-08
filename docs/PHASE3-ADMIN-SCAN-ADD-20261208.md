# Phase 3 — Admin Scan + Add (Worker)

Date: 2026-12-08  
Status: **AUDIT STARTED — MOCKED IMPLEMENTATION ONLY; LIVE TELEGRAM NOT VERIFIED.**

## Goal

Provide the HJ Web Admin Create → Telegram Import flow with a real single-channel scan contract:

`source channel → metadata scan → paginated results → select → import through existing HJ Web callbacks`

## Existing production Worker behavior

- `GET /telegram/messages` authenticates the Supabase user and requires `app_metadata.role === "admin"`.
- It currently queries `telegram_media_index` via the configured media-index Supabase connection. It does not call Telegram and is not a live channel scanner.
- It supports `type`, `limit` (bounded to 100), and `offset_id`, and emits the existing pagination headers.
- Production health response intentionally reports `directTelegram: false` and `botApiStreaming: true`.
- Existing media streaming, R2 cache, tickets, entitlements, Range/HEAD, CORS, and cleanup must remain unchanged.

## Phase 2 dependency

Phase 2 PR #12 contains a separate Teleproto/MTProto compatibility proof and deployment workflow. Build and TCP checks are green, but actual deployed MTProto handshake, session authorization, channel scan, large media and Free CPU limits are not verified. Phase 3 may use a mocked adapter for development; it must not claim live Telegram scanning works.

## Planned isolated changes

- Introduce a channel-source parser/validator and a provider interface with deterministic mock implementation for tests.
- Keep source input explicit; never fall back silently to a hard-coded channel.
- Add a separately gated admin scan endpoint/contract rather than changing the existing indexed-media scan semantics.
- Bound page size, validate cursors, preserve stable pagination and metadata-only responses.
- Never return session strings, API hashes, bot tokens, or other secrets.
- Keep channel access errors distinct from invalid input, admin authorization failures, and transient Telegram failures.
- Avoid writing media, Telegram file IDs, or episode rows during scanning. Import is a separate explicit user action in HJ Web.
- No Telegram channel history bulk import; no media transfer in this phase.

## Tests required

Admin auth; source validation; public/private source parsing; mock channel resolution; pagination; duplicate IDs; empty channel; media-type filters; metadata normalization; error sanitization; no database writes during scan; existing Worker regression suite.

## Safety

- Branch is stacked on the Phase 2 proof branch; do not merge independently.
- No production Worker deployment or binding/secret changes.
- No R2, Supabase Production SQL, HJ Files, Telegram originals, or Episode Analytics changes.
- No containers, VPS, paid runtime, or always-on Node runtime.
- Live MTProto tests remain deferred to final pre-production after Phase 2 handshake gate.
