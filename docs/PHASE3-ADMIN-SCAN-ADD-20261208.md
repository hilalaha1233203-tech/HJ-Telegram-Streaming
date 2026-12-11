# Phase 3 — Admin Scan + Add (Worker)

Date: 2026-12-08  
Status: **SCAN + SOURCE-PINNED PLAYBACK CODE IMPLEMENTED; REQUEST-SCOPED CLIENT HARDENING + CI VERIFIED; LIVE SESSION / CHANNEL TESTS PENDING.**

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

## Implemented on the Phase 3 review branch

- Added admin-authenticated `GET /telegram/scan`, separate from the compatible indexed-media `GET /telegram/messages` route.
- The route validates the source, bounds page size to 100, validates the message cursor, and invokes the MTProto adapter. Missing credentials or an unauthorized session fail closed; the route does not write episode or media data.
- Added pure helpers for public username, private channel and invite-link normalization; metadata normalization; duplicate elimination; and stable cursor generation.
- Added unit tests for source normalization, malformed inputs, metadata normalization, duplicate IDs and pagination.
- Channel-pinned media requests resolve the exact stored source peer + message ID and fail closed; they cannot fall back to a message-ID-only indexed record from another channel.
- Existing `/telegram/messages`, media access, tickets, entitlements, R2 cache, Range/HEAD, CORS and cleanup code paths remain unchanged.

## Remaining hard gates

- The current Phase 2 proof is not an authorized account session. A real MTProto handshake, saved session, channel resolution/history scan, and message media lookup are not verified.
- Source-aware playback by immutable channel peer + message ID is implemented in code, but real Telegram message lookup and playback remain unverified.
- No live Telegram scan or playback is claimed by this branch.

## Current Phase 3 implementation

- Added a Worker-side MTProto adapter using pinned `teleproto@1.229.0`, `TELEGRAM_API_ID`, `TELEGRAM_API_HASH`, and `TELEGRAM_SESSION`. It connects only when these Worker secrets are configured and verifies `isUserAuthorized()`.
- Admin-only `GET /telegram/scan` resolves the saved public username/private channel reference, fetches bounded history, filters Audio/Video/Document metadata, returns the stable canonical channel peer ID (`-100...`) and message IDs, and performs no database writes.
- Scan pages use the oldest raw Telegram message ID as cursor, including pages with no matching media, so pagination does not stall.
- Source-pinned GET/HEAD media routes resolve the exact Telegram channel peer + message ID using MTProto `getMessages({ ids })` and `iterDownload`; single-range/seek/HEAD semantics are implemented.
- Protected media tickets are signed with both message ID and source peer ID. Policy lookup is channel-scoped, including book-volume JSON mappings.
- Existing Bot API indexed-media routes remain unchanged for legacy rows without source peer mapping. Source-pinned requests never fall back to message-ID-only Bot API lookup.
- `nodejs_compat` is enabled for the pinned Teleproto runtime. No session or API credentials are committed.

## Runtime verification still required

- The code is not deployed to Production. No MTProto API credentials or Telegram session have been configured in this branch's Worker environment.
- A real authorized session must pass connect + `isUserAuthorized()`, resolve the saved channel, scan several pages, and return a stable `-100...` peer ID.
- Verify exact channel + message lookup, audio/video/document HEAD, GET, Range, and protected ticket playback on a real channel.
- Private invite links are supported only after the Telegram account has joined the channel; otherwise use the private `t.me/c/...` link after joining.
- Phase 4 will add R2 on-demand caching for source-pinned MTProto media. This Phase 3 path currently streams from MTProto directly and does not claim R2 cache coverage.

- The scan adapter also captures Telegram's account-scoped channel access hash. The Admin Add action stores it in the private Supabase source-mapping columns / book-volume JSON. The public catalog strips it; browser playback sends only the peer ID.
- The Worker loads the access hash server-side from the matching source-mapped row, builds `Api.InputPeerChannel`, then fetches the exact message. This avoids relying on a warm in-memory entity cache after Worker isolate restarts.


## 2026-12-11 continuation — lifecycle and verification hardening

- Removed the isolate-global MTProto client promise/config fingerprint. Every scan or source-message lookup now creates a fresh authorized client for that request.
- Scan requests disconnect their owned client in a `finally` path, including Telegram lookup and metadata-normalization failures.
- Source-message resolution returns explicit client ownership to the playback handler. The playback handler disconnects after HEAD/early errors, iterator startup failure, completed GET/Range transfer, premature source termination, or client cancellation.
- Failed authorization attempts disconnect the newly created client before returning the sanitized authorization error.
- Added injectable client-factory regression tests for fresh-per-call creation, scan cleanup, lookup-failure cleanup, and unauthorized-session cleanup.
- Replaced the success response's misleading `liveScanVerified: true` claim with `liveScanPerformed: true`. This indicates the endpoint completed a live adapter call when configured; it does not claim independent production verification.
- GitHub Actions run [#48696172670](https://github.com/hilalaha1233203-tech/HJ-Telegram-Streaming/actions/runs/48696172670) on code commit `89f1d7f0f93c59820a855a7753b06e2369d3af49`: **SUCCESS**. This includes syntax/Node compatibility, Cloudflare Worker integration tests, Wrangler dry-run, and the containerless source guard. The informational live-runtime/CORS checks are not evidence of MTProto authorization.
- No production deployment, secrets/bindings changes, Supabase migration, R2 lifecycle change, HJ Files runtime dependency, Telegram media operation, or Episode Analytics change was made.
