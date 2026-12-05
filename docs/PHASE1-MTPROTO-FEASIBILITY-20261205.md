# Phase 1 — MTProto / Cloudflare Free Feasibility Audit

**Date:** 2026-12-05  
**Repository:** `hilalaha1233203-tech/HJ-Telegram-Streaming`  
**Audited source:** `main` at `3069e0fa42d376f06928344d2559b5d1351c474f`  
**Audit branch:** `phase1-mtproto-feasibility-20261205`  
**Verdict:** **CONDITIONAL GO — proceed to an isolated Phase 2 runtime proof; not production-ready.**

## 1. Requested operating model

1. The website remains available normally.
2. MTProto has no permanent background process and no always-open Telegram connection.
3. An authenticated admin Scan request starts a short-lived MTProto task, reads channel history in pages, stores metadata only in HJ Web Supabase, then closes the Telegram connection.
4. Admin selects scanned messages and adds the selected episodes to the existing catalogue.
5. Playback checks R2 first. A cache hit is served without creating an MTProto client. A cache miss creates a short-lived client, retrieves the source media, writes/validates the temporary R2 cache object, serves it, and closes the Telegram connection.
6. No Bot API dependency for channel history or playback source retrieval.
7. Existing Telegram session is reused. No session regeneration.
8. Existing source media and Supabase Storage objects remain untouched.

## 2. Repository findings

### Existing Node / MTProto implementation

The repository root currently contains:
- `package.json` pins `teleproto: ^1.229.0`; `package-lock.json` resolves `1.229.0`.
- `server.js` imports `TelegramClient` and `StringSession`.
- Session lookup currently checks `TELEGRAM_SESSION` first and then `telegram-session.txt` using Node `fs` / `path`.
- `ensureTelegramConnected()` lazily creates a client, but keeps the connected client and connection promise in process-level variables. That is a persistent Node-server pattern, not the requested request-scoped Worker lifecycle.
- Admin-only `GET /telegram/messages` already reads the configured channel using `getMessages`, supports `limit` (maximum 100) and `offset_id`, filters audio/video/documents, and returns message ID, filename, MIME type, size, duration, dimensions, date and caption. This is metadata scanning; it does not download media bytes.
- Channel identity currently comes from `CHANNEL_ID` environment configuration.
- Existing playback routes use MTProto `getMessages` and `iterDownload` in the Node server.

**Implication:** the old Scan workflow logic can be reused conceptually. The Node server itself must not be copied wholesale into a Worker: the file-based session loader and process-global client lifecycle must be replaced with secret-backed session loading and request-scoped connect/close.

### Current Cloudflare Worker

- `cloudflare-worker/src/index.js` contains the current Bot API / R2 streaming implementation.
- It reads verified `streaming_media_sources` mappings, with legacy index/chunk fallbacks.
- It has no MTProto client, no user-session binding, and no `/telegram/messages` scan handler. The route mentioned in the README is not an implemented MTProto scan endpoint in this Worker.
- `cloudflare-worker/wrangler.jsonc` binds the existing `MEDIA_CACHE` R2 bucket (`hj-groups-media`).
- Current cache namespace is `streaming-cache/`.
- The Worker deployment workflow currently runs a containerless source guard that rejects `node:` imports in `src`. That guard will need a reviewed adjustment if the MTProto runtime depends on supported Node compatibility APIs.
- The current README explicitly states that simultaneous identical cache misses may both fetch and write. That is not single-flight protection and must be addressed in the reliability phase.
- Existing cache cleanup documentation describes a two-day R2 lifecycle expiry. It is not the requested combined LRU + TTL policy and does not protect active streams through an application-level eviction lock.

### Current baseline CI

On audited main commit `3069e0fa42d376f06928344d2559b5d1351c474f`:
- **Streaming Quality Check:** passed.
- **Verify streaming server:** passed.
- Worker integration tests and Wrangler dry-run passed.
- The tests cover the existing Bot API/R2 Worker. They do **not** prove MTProto compatibility, a live Telegram user-session handshake, channel scanning, or MTProto-to-R2 playback.

## 3. Cloudflare runtime feasibility

The current Worker compatibility date is `2026-10-06`.

Cloudflare's official documentation states:
- For compatibility dates on or after `2026-08-04`, Node.js compatibility APIs are enabled by default.
- `node:net` is supported for outbound TCP sockets and uses Cloudflare's TCP socket implementation.
- Cloudflare Workers support outbound TCP connections and readable/writable socket streams.
- An HTTP-triggered Worker has no hard wall-clock duration limit while the client remains connected; network wait time does not count as CPU time.

Official references:
- https://developers.cloudflare.com/workers/runtime-apis/nodejs/net/
- https://developers.cloudflare.com/workers/runtime-apis/tcp-sockets/
- https://developers.cloudflare.com/workers/configuration/compatibility-flags/
- https://developers.cloudflare.com/workers/platform/limits/

### Free-plan constraints

The documented Workers Free limits include:
- 100,000 requests per day.
- 10 ms CPU time per invocation.
- 128 MB memory.
- 50 subrequests per invocation.
- 6 simultaneous outgoing connections per request.

Network waiting is not CPU time, and HTTP request wall time is unlimited while the client remains connected. However, MTProto encryption, serialization, message parsing, hashing and stream orchestration consume CPU. The 10 ms CPU ceiling is therefore a material test gate, not something this static audit can certify.

### Feasibility conclusion

There is **no documented fundamental prohibition** against using outbound TCP from this Worker: the current compatibility date enables Node compatibility, and Cloudflare documents `node:net` TCP support.

That makes a request-scoped MTProto implementation technically plausible:
- construct the client inside the request handler;
- load the existing session string from a server-only secret;
- connect, perform the bounded Telegram operation, then disconnect/close;
- never hold a Telegram socket in module-global state;
- do not create the Telegram client at all on an R2 cache hit.

However, this audit did not run the pinned `teleproto@1.229.0` package inside the deployed Cloudflare runtime or authenticate to Telegram. Package import/bundle compatibility, MTProto handshake, Telegram DC connectivity, session reuse, CPU consumption, and media streaming remain **NOT VERIFIED**.

## 4. Session and data safety

- No Telegram session value was read, copied, printed, regenerated or changed.
- The current Worker Wrangler file does not declare a Telegram user-session variable. Dashboard secret names/values were not inspected in this audit.
- Phase 2 must first confirm whether the already-existing authorized session can be supplied as a server-only Worker secret. If it cannot, stop and report the missing prerequisite; do not regenerate the session.
- Never put the session string, API hash, or authorization key in browser code, normal Supabase episode metadata, logs, or Git.
- Supabase should store channel/message identity and non-secret media metadata only. Telegram file references may expire, so playback should be able to re-read the original channel message when a reference is stale.
- Scan must not download or copy episode media to R2. It must paginate and deduplicate by channel + message ID.

## 5. Required Phase 2 proof gates

Do not implement the full Scan or playback migration until these isolated tests pass:

1. **Bundle/import:** pinned `teleproto@1.229.0` can be imported by a minimal Worker using the repository's compatibility date and Free-compatible configuration.
2. **Socket:** Worker can open a Telegram DC TCP connection and close it cleanly.
3. **Session reuse:** existing session authenticates successfully without login, OTP, QR, or session regeneration.
4. **Request lifecycle:** two separate requests can each restore the same existing session, connect, perform a small operation, and close without relying on isolate memory.
5. **Scan metadata:** fetch one page of channel history and return metadata only; no media bytes are downloaded.
6. **CPU / memory:** record CPU and memory behavior for handshake + scan; fail closed if Free limits are exceeded.
7. **No-secret leakage:** inspect logs, responses and generated bundle for session/API credentials.

If any gate fails, do not modify production. Report the exact failure and reassess the Free-only architecture before continuing.

## 6. Phase 1 exit decision

**Phase 1 static audit is complete. Conditional GO for Phase 2 proof-of-concept only.**

Not claimed or verified:
- live MTProto connection from Cloudflare;
- Telegram user-session availability in Cloudflare secrets;
- actual Scan operation on the production channel;
- MTProto media fetch into R2;
- cache-hit/cache-miss playback;
- LRU + TTL cleanup;
- single-flight concurrent fetch;
- production readiness.

No production code, Worker deployment, Cloudflare binding/secret, Supabase schema/data, R2 object/lifecycle rule, Telegram session, original Telegram media, or Episode Analytics was changed by this audit.
