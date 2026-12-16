# Phase 4 — MTProto on-demand R2 cache

Status: **PRIVATE-MAPPING R2 IMPLEMENTATION + AUTOMATED CI VERIFIED; LIVE TELEGRAM / FREE-PLAN RUNTIME NOT VERIFIED.**

## Private mapping contract

- Phase 3 stores the account-scoped Telegram access hash only in `public.telegram_source_mappings`, protected by RLS and HJ-admin policy.
- Phase 4 adds document ID, file size, MIME type, and filename to that same private mapping table.
- The Worker loads source hash + metadata with its server-side Supabase service-role key. It does not read those values from public episode/book rows or book-volume JSON.
- Cache hits require the private mapping metadata but do not create an MTProto client.
- Public catalog sanitization strips legacy access hashes and the new metadata from volume JSON.

## Source-pinned R2 path

- Imported rows with complete private Telegram document metadata use the R2-first path.
- A validated R2 cache hit is served without creating an MTProto client.
- A cache miss resolves the exact stored channel peer + message ID, verifies the document ID, size, and MIME type against the private mapping, then streams MTProto chunks into a temporary R2 object.
- A Cloudflare `FixedLengthStream` enforces the exact object length for R2 upload.
- The temporary object is size/metadata validated before it is copied to the final key; the temporary object is deleted in a finally path.
- Final cache reads support GET, Range, seek, HEAD, 416, and ETag.
- HEAD on an R2 miss returns saved private metadata without connecting to Telegram.
- A cache miss uses a request-scoped MTProto client and disconnects on completion, error, or cancellation.
- An in-isolate single-flight map coalesces concurrent misses. Cross-isolate coordination is not provided; concurrent writes are handled by rechecking the final validated cache after a fill failure.
- Rows without Phase 4 metadata retain the Phase 3 direct source-pinned streaming fallback. Partial metadata fails closed rather than silently falling back.

## Explicit size and plan limits

- This implementation uses R2 single-PUT uploads only and rejects files above 4.995 GiB (5 GiB minus 5 MiB) with `MTPROTO_R2_SINGLE_PUT_LIMIT`. Multipart upload is not implemented.
- Existing `streaming-cache/` lifecycle expiry is 172800 seconds (2 days); no lifecycle rule was changed.
- Cloudflare Workers Free currently documents a 10 ms CPU-time limit per request. Streaming network waits do not count as CPU, but Teleproto parsing/encryption and R2 stream processing still require real runtime measurements.
- [Cloudflare R2 pricing](https://developers.cloudflare.com/r2/pricing/) currently lists Standard Free allowances of 10 GB-month storage, 1 million Class A operations/month, 10 million Class B operations/month, and free internet egress. The account's actual monthly storage/operation consumption is not visible to repository CI, so Free-tier feasibility is not verified. [Cloudflare's 2026-12-08 pricing notice](https://developers.cloudflare.com/changelog/post/2026-12-08-r2-pricing-update/) announces a Standard storage price increase for new pay-as-you-go subscriptions on 2027-01-01 and existing subscriptions on 2027-03-15; this is not an immediate change to the current Free allowance.
- Cross-isolate duplicate fills, very large files, slow clients, cancellation, and retry behavior still require further tests and runtime measurement.

## Read-only live R2 inspection (2026-12-11)

- The existing `hj-groups-media` R2 bucket exists in the APAC location.
- The bucket currently has one object under `streaming-cache/`: the public catalog JSON (about 455 KB). No MTProto media-cache objects exist yet.
- Account-level R2 metrics showed 5 objects / about 11.28 MB across the account at inspection time; this is a point-in-time object snapshot, not monthly operation or billing usage.
- The existing `streaming-cache/` lifecycle expiry is 172800 seconds (2 days); it was not changed.
- The bucket-level CORS list still contains retired Voroa/Vercel origins and does not list the current Pages origin. The Worker-proxied media path uses Worker CORS headers instead of direct browser-to-R2 access. The bucket CORS configuration was not changed; any cleanup requires explicit production approval.

## Tests added

- R2 miss → private mapping lookup → MTProto source validation → fixed-length temporary/final R2 write → R2 hit.
- Cache hit and Range playback without a second MTProto call.
- HEAD on cache hit and miss without Telegram.
- Stale document identity rejection.
- 4.995 GiB (5 GiB minus 5 MiB) single-PUT cap.
- MTProto download-start failure cleanup.
- In-isolate concurrent miss coalescing.
- Premium entitlement denial even when a matching R2 object is already cached.
- Service-role-only private mapping lookup; public content rows do not contain the access hash or cache metadata.

## Verification

- Latest GitHub Actions run [#49791504647](https://github.com/hilalaha1233203-tech/HJ-Telegram-Streaming/actions/runs/49791504647) on commit `9432a8b4e181e696f8e96b022efcedfbd3d3e1a6`: **SUCCESS**.
- 46 Worker integration tests passed; root and Worker production dependency audits passed with zero reported vulnerabilities, the Worker development dependency audit also reported zero vulnerabilities, Wrangler 4.173.1 dry-run and the containerless source guard passed.
- The live Telegram status and CORS steps are informational checks against the existing deployed Worker; they do not prove MTProto session authorization, channel scanning, or real playback.

## Safety

- No production deployment, R2 lifecycle mutation, secret/binding change, or Supabase migration was performed.
- No original Telegram media or Supabase Storage object was modified.
- Episode Analytics and HJ-GROUPS-OF-FILES remain untouched.
