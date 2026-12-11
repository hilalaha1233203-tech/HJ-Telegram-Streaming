# Phase 3 — Admin Scan + Add (Streaming Worker)

Date: 2026-12-11 continuation  
Status: **SCAN + SOURCE-PINNED PLAYBACK CODE, REQUEST-SCOPED CLIENT HARDENING, PRIVATE MAPPING LOOKUP + CI VERIFIED; LIVE TELEGRAM NOT VERIFIED.**

## Required flow

`single Telegram channel → metadata scan → paginated results → select → explicit HJ Web import → source-pinned playback`

## Implemented Worker contract

- Admin-authenticated `GET /telegram/scan` is separate from the compatible indexed-media `GET /telegram/messages` route.
- The scan route validates source, bounds page size to 100, validates message cursors, normalizes metadata, filters audio/video/document types, removes duplicate IDs, and returns canonical channel peer ID + message IDs.
- Scanning performs no database writes, media writes, or episode creation.
- Source-pinned GET/HEAD playback resolves the exact channel peer + message ID with MTProto. It never falls back to message-ID-only Bot API lookup.
- Protected media tickets remain bound to the source peer ID and message ID.
- Existing Bot API indexed-media paths remain unchanged for legacy rows without source peer mapping.

## Private source mapping security

- The Worker reads content policy from the existing public content tables, then loads the matching access hash from `public.telegram_source_mappings` using `SUPABASE_SERVICE_ROLE_KEY`.
- The private mapping key is media kind + source peer ID + message ID.
- The table is RLS-protected; anonymous privileges are revoked and authenticated writes/reads are limited to HJ admins. The service-role Worker lookup bypasses RLS server-side.
- The access hash is no longer read from public `episodes`, `video_episodes`, `books` columns or book-volume JSON.
- The access hash is not returned to the browser, catalog, or API response.
- If the private mapping is absent, source-pinned playback fails closed; it does not use an unrelated message-ID-only media record.

## MTProto client lifecycle

- No isolate-global client promise/config fingerprint remains.
- Every scan/source lookup creates a fresh request-scoped authorized client.
- Scan cleanup runs in `finally`; playback cleanup runs after HEAD/early errors, iterator startup failure, completed GET/Range transfer, source termination, or cancellation.
- Unauthorized clients are disconnected before the authorization error is returned.
- Raw Telegram transport error messages are not returned to clients.

## Phase 2 dependency and runtime gate

- The pinned Teleproto bundle/build proof and mocked adapter tests exist.
- Real MTProto handshake, saved session authorization, live channel history scan, exact message media lookup, and real playback remain **NOT VERIFIED**.
- Telegram session and Cloudflare secrets remain deferred until final pre-production. No credentials are committed or requested in this phase.

## Verification

- GitHub Actions run [#48700747882](https://github.com/hilalaha1233203-tech/HJ-Telegram-Streaming/actions/runs/48700747882) on the latest Phase 3 code/dependency commit passed: root production dependency audit, live informational status/CORS checks, syntax/Node compatibility, Worker integration tests, Wrangler 4.173.1 dry-run, and the containerless source guard.
- GitHub Actions run [#48698454827](https://github.com/hilalaha1233203-tech/HJ-Telegram-Streaming/actions/runs/48698454827) on code commit `1ce52f05f725faf7a5880d6724d01829ea680aea`: **SUCCESS**. It passed syntax/Node compatibility, Worker integration tests, Wrangler dry-run, and the containerless source guard. The live Telegram status and CORS checks are informational only.
- Informational live-runtime/CORS checks are not evidence of MTProto authorization.

## Migration and safety

- HJ Web migration: `20261208160000_phase3_telegram_source_mapping.sql` creates the private mapping table and source peer columns. It is not applied to Production.
- No production Worker deployment, secret/binding changes, Supabase migration execution, R2 lifecycle mutation, or HJ Files runtime dependency.
- No bulk import of the existing ~950 episodes; no original Telegram media or Supabase Storage object is modified/deleted.
- Episode Analytics is untouched.
- Preserve Premium/VIP/Ads, tickets, Range/HEAD/CORS, R2 cache, and cleanup behavior.
- No Docker, Containers, Render, Railway, Vercel, Koyeb, VPS, Oracle, Voroa, or always-on Node runtime.

## Review dependency

- Streaming Worker Phase 3 branch: `phase3-admin-scan-add-20261208`, draft PR #13.
- PR #13 is stacked on Phase 2 draft PR #12; do not merge independently ahead of Phase 2.
