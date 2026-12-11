# Phase 4 — MTProto on-demand R2 cache

Status: **IMPLEMENTATION ADDED; CI PENDING; LIVE TELEGRAM / FREE-PLAN RUNTIME NOT VERIFIED.**

## Source-pinned media path

- Imported rows with complete Telegram document metadata use the R2-first path.
- A validated R2 cache hit is served without creating an MTProto client.
- A cache miss resolves the exact stored channel peer + message ID, verifies the document ID, size, and MIME type against the imported metadata, then streams MTProto chunks into a temporary R2 object.
- The temporary object is size/metadata validated before it is copied to the final key; the temporary object is deleted in a finally path.
- Final cache reads support GET, Range, seek, HEAD, 416, and ETag.
- HEAD on an R2 miss returns saved metadata without connecting to Telegram.
- A cache miss uses a request-scoped MTProto client and disconnects on completion, error, or cancellation.
- An in-isolate single-flight map coalesces concurrent misses. Cross-isolate coordination is not provided; concurrent writes are handled by rechecking the final validated cache after a fill failure.
- Rows without Phase 4 metadata retain the Phase 3 direct source-pinned streaming fallback. Partial metadata fails closed rather than silently falling back.

## Explicit size and plan limits

- This implementation uses R2 single-PUT uploads only and rejects files above 4.995 GiB (5 GiB minus 5 MiB) with `MTPROTO_R2_SINGLE_PUT_LIMIT`. Multipart upload is not implemented.
- Cloudflare's current R2 Free tier includes 10 GB-month storage, 1 million Class A operations, and 10 million Class B operations; internet egress is free. The account's actual storage/operation consumption is not visible to this repository audit, so the Free-tier budget is not verified.
- Existing `streaming-cache/` lifecycle expiry is 172800 seconds (2 days); no lifecycle rule was changed.
- Cloudflare Workers Free currently documents a 10 ms CPU-time limit per request. Streaming network waits do not count as CPU, but Teleproto parsing/encryption and R2 stream processing still require real runtime measurements.
- The account's current R2 storage, operation, and Workers usage are not visible from repository CI; Free-plan feasibility is therefore not verified.
- Cross-isolate duplicate fills, very large files, slow clients, cancellation, and retry behavior still require further tests and runtime measurement.

## Tests added

- R2 miss → MTProto source validation → temporary/final R2 write → R2 hit.
- Cache hit and Range playback without a second MTProto call.
- HEAD on cache hit and miss without Telegram.
- Stale document identity rejection.
- 5 GiB single-PUT cap.
- Short/truncated source stream cleanup.
- In-isolate concurrent miss coalescing.

## Safety

- No production deployment, R2 lifecycle mutation, secret/binding change, or Supabase migration was performed.
- No original Telegram media or Supabase Storage object was modified.
- Episode Analytics and HJ-GROUPS-OF-FILES remain untouched.
