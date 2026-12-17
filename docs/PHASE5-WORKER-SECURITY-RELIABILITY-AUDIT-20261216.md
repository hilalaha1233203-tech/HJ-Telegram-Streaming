# Phase 5 — Worker security and reliability audit

Audit date: 2026-12-16  
Status: **AUTOMATED WORKER CHECKS PASS; LIVE MTProto AND FREE-PLAN RUNTIME NOT VERIFIED.**

## Verified implementation

- Active Phase 3 Worker dependency: [PR #13](https://github.com/hilalaha1233203-tech/HJ-Telegram-Streaming/pull/13).
- Active Phase 4 private-mapping R2 cache: [PR #15](https://github.com/hilalaha1233203-tech/HJ-Telegram-Streaming/pull/15), still draft and not merged.
- Phase 3 dependency CI [#49793799800](https://github.com/hilalaha1233203-tech/HJ-Telegram-Streaming/actions/runs/49793799800) passed on synchronized Phase 3 head `23d81de3de4ccfcf0b860daa9242c32965081b45`.
- Latest PR-head Phase 4/5 CI [#49805213315](https://github.com/hilalaha1233203-tech/HJ-Telegram-Streaming/actions/runs/49805213315) passed on PR #15 head `47e5fecf411324dcd2a1d3db1cf5e8e15d74d335`. The earlier private scan-mapping implementation CI [#49804135553](https://github.com/hilalaha1233203-tech/HJ-Telegram-Streaming/actions/runs/49804135553) also passed on commit `078ed83b938a530f3421122d94b0bb67eb2f2534`.
- 50 Worker integration tests passed, including private mapping access, entitlement checks before cache use, source/document identity validation, Range/HEAD behavior, cache miss/fill/hit, concurrent fill behavior, the 4.995 GiB single-PUT ceiling, and rejection of the retired Voroa origin even when the stale CORS binding still contains it.
- Root and Worker production dependency audits passed; Worker development dependency audit passed with zero reported vulnerabilities.
- Wrangler 4.173.1 dry-run passed; containerless source guard passed. No Docker/Containers runtime was added.
- Existing Bot API streaming routes remain unchanged.
- The implementation accepts valid Telegram documents without a filename attribute by generating a safe fallback filename.
- Admin channel scans now persist each selected page's access hash and document metadata directly to the RLS-protected `telegram_source_mappings` table using the Worker service-role key before returning scan results. The account-scoped access hash is stripped from the browser response and is not written into public episode/book rows or volume JSON.
- When the Phase 3 mapping table exists but the additive Phase 4 metadata columns are not yet applied, the scan writer retries with Phase 3 columns only. R2 cache fill then remains unavailable until a rescan after Phase 4 migration; source-pinned direct streaming remains the Phase 3 fallback.
- Access hashes and Phase 4 cache metadata are read from the RLS-protected Supabase mapping table through the Worker service-role key; no private metadata is emitted in public episode/book catalog rows.

## Cloudflare runtime inspection — read-only

- Deployed Worker secret bindings include `TELEGRAM_API_ID`, `TELEGRAM_API_HASH`, `TELEGRAM_SESSION`, `TELEGRAM_BOT_TOKEN`, `SUPABASE_SERVICE_ROLE_KEY`, and `MEDIA_INDEX_SUPABASE_SERVICE_ROLE_KEY`. Values were not read. Existence does not prove the MTProto session is authorized or that the target channel is accessible.
- Existing `MEDIA_CACHE` binding points to `hj-groups-media`.
- Existing APAC R2 bucket contains one approximately 455 KB public-catalog object under `streaming-cache/`; no MTProto media-cache objects exist yet.
- Existing two-day lifecycle was not changed.
- Bucket CORS still lists retired Voroa/Vercel origins and does not list Pages. The deployed Worker `CORS_ALLOWED_ORIGINS` binding and Pages project binding also still include the retired Voroa origin. The Phase 4 source removes Voroa from the Worker default allowlist, but the deployed environment binding overrides that default. No bucket CORS or deployed Worker/Pages binding was changed; cleanup requires owner approval.
- The Phase 4 branch filters the retired Voroa origin from both the default and configured Worker CORS allowlists. A regression test proves the stale environment binding cannot re-enable it. The deployed Worker has not been updated.

## Free-plan constraints

- Workers Free limits include 100,000 requests/day, 10 ms CPU/request, 128 MB memory/isolate and 50 subrequests/request ([Cloudflare limits](https://developers.cloudflare.com/workers/platform/limits/)).
- R2 Standard Free includes 10 GB-month storage, 1 million Class A operations/month, 10 million Class B operations/month and free internet egress ([R2 pricing](https://developers.cloudflare.com/r2/pricing/)).
- The Worker uses a single R2 PUT path and rejects media larger than 4.995 GiB; multipart upload is not implemented.
- No real MTProto transfer, CPU/memory profiling, daily request load test, or monthly R2 operation/storage measurement has been performed. Free-plan feasibility is **NOT VERIFIED**.

## Production database dependency

- Supabase production migration history currently ends at `20261204031511_phase5v_dispatch_state_lockdown`.
- The Phase 3 `telegram_source_mappings` migration and Phase 4 metadata migration are not applied; the table and source-peer columns are absent in the production schema.
- The Worker private-mapping route cannot become operational against production until both migrations are reviewed and applied in dependency order. No migration was applied.

## Remaining gates

- **NOT VERIFIED:** MTProto session authorization, channel scanning, source mapping persistence, real Telegram media retrieval, first R2 fill, R2 cache hit and full media playback.
- **NOT VERIFIED:** Free-tier performance and usage feasibility with real media and audience load.
- **REQUIRES MY APPROVAL:** Production Supabase migrations, Worker deployment, secret/binding changes, R2 lifecycle or bucket CORS changes.
- No production Worker deployment, database migration, media copy, bulk mapping, or HJ-GROUPS-OF-FILES runtime dependency was created.
