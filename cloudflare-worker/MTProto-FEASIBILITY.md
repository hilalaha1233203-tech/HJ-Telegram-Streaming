# Phase 1 — MTProto on Cloudflare Workers feasibility audit

Date: 2026-12-04  
Scope: read-only production audit plus an isolated compatibility test branch. No production resources were changed.

## Current architecture findings

- The production Worker in `cloudflare-worker/src/index.js` is Bot API + R2 based. It resolves verified Bot API `file_id` mappings and does not contain the MTProto user-session scan path.
- The repository root `server.js` contains the legacy Node.js MTProto implementation. It uses `teleproto@1.229.0`, `StringSession`, channel history lookup, and `iterDownload`.
- The root Node server is not an on-demand Worker implementation: `startServer()` calls `ensureTelegramConnected()` during startup. It must not be copied/deployed as-is for the requested sleeping/request-triggered design.
- The existing Node code loads the session from `TELEGRAM_SESSION` or `telegram-session.txt`. No session value was read, printed, regenerated, or moved.

## Cloudflare compatibility findings

- The current Worker config uses compatibility date `2026-10-06`.
- Cloudflare Workers documents an outbound WebSocket client API through `new WebSocket(url)`.
- The exact `teleproto@1.229.0` version already used by the root server includes `PromisedWebSockets`; it can be supplied through the `networkSocket` client option. That transport uses Telegram's `*.web.telegram.org:443/apiws` endpoints and avoids depending on a long-lived Node TCP daemon.
- `StringSession` is an in-memory session format; it does not require the legacy server's filesystem session file. A Worker request can construct a client, perform a bounded operation, call `destroy()`, and discard the isolate-local client. The existing encrypted session must remain in a server-only secret/store.
- Cloudflare Worker invocations can remain active while a connected HTTP response is streaming. This supports a request-scoped operation model; it does not create a persistent sleeping daemon.

## Free-plan constraint / risk

Current Cloudflare Workers Free limits include 100,000 requests/day, 10 ms CPU per invocation, and 128 MB memory. Network waiting does not count as CPU time, but MTProto packet parsing, cryptography, media decryption, and cache orchestration do. A full media cache-fill on one request may exceed 10 ms even if the network transfer itself is not CPU-bound.

Therefore:
- Egress billing is not the same as execution capacity.
- The Free plan cannot yet be certified for full-size MTProto cache fills.
- Large media may need bounded per-range/per-part invocations and/or a different request orchestration strategy. This must be measured, not assumed.
- Do not promise unlimited free streaming.

## Isolated compatibility probe

PR: https://github.com/hilalaha1233203-tech/HJ-Telegram-Streaming/pull/10

The probe pins `teleproto@1.229.0` in the Worker test workspace and tests:
1. Worker runtime WebSocket availability.
2. Loading the exact existing teleproto package.
3. Constructing a `TelegramClient` with `PromisedWebSockets`.
4. Destroying the client without opening a Telegram connection.

This test deliberately contains no Telegram API ID/hash, no user session, no Bot token, and no production bindings. It is a package/runtime compatibility test only.

## Phase 1 verdict

**Conditional feasibility: YES for an isolated prototype; NOT YET VERIFIED for authenticated Telegram operations or production streaming.**

The library/runtime combination has a credible on-demand path, so the previous assumption that MTProto necessarily requires an always-on Node server is too strong. However, the two decisive gates remain:
- A live authenticated Telegram connection and channel history scan using the existing session (without regenerating it).
- Measured Free-plan CPU usage for channel scan, metadata fetch, and 20 MB / 50 MB / 100 MB media cache fills.

## Required gates before Phase 2

- Run the compatibility test and Worker dry-run successfully.
- Confirm the existing MTProto session can be made available to the Worker as a protected server-side secret without exposing it to browser code or logs.
- Run an authenticated Telegram smoke test with a single known channel message.
- Measure CPU time and memory on a representative media fetch.
- If any gate fails, keep Production unchanged and report the exact blocker.

## Explicitly not performed

No Production Worker deployment, Worker secret/binding update, Supabase migration/write, R2 write/delete/lifecycle change, Telegram session access or regeneration, original media deletion, bulk episode migration, Episode Analytics modification, or HJ-GROUPS-OF-FILES runtime dependency.
