# Phase 2 — MTProto Worker Compatibility Proof

Last checked: 2026-12-07  
Status: **BUILD + REGRESSION + OUTBOUND TCP VERIFIED; MTProto HANDSHAKE / SCAN / MEDIA NOT VERIFIED.**

## Scope and safety

- Repository: `hilalaha1233203-tech/HJ-Telegram-Streaming`
- Base: `main` at `3069e0fa42d376f06928344d2559b5d1351c474f`
- Proof branch: `phase2-mtproto-worker-proof-20261205`
- Current branch head: `c272ed8f4738d460c65f055e729c0eb7f040c848`
- Draft PR: [#12 — Phase 2 MTProto Worker compatibility proof](https://github.com/hilalaha1233203-tech/HJ-Telegram-Streaming/pull/12)
- PR remains open, draft, unmerged.
- Isolated proof Worker config: `cloudflare-worker/wrangler.mtproto-proof.jsonc`
- Isolated proof entrypoint: `cloudflare-worker/mtproto-proof.js`
- Deployment workflow prepared: `.github/workflows/phase2-mtproto-deploy.yml`
- Per user direction, Cloudflare credentials and deployment are deferred to the final pre-production gate. The deployment workflow has not been triggered.
- No production Worker, website, R2, Supabase, Telegram session, or production configuration was changed.

## Verified evidence

### CI on current branch head `c272ed8f4738d460c65f055e729c0eb7f040c848`

- [Phase 2 MTProto Worker Proof run #13](https://github.com/hilalaha1233203-tech/HJ-Telegram-Streaming/actions/runs/47680816976): **SUCCESS**
  - Repository lockfile dependency installation: passed
  - Proof Worker syntax check: passed
  - Isolated Wrangler bundle/dry-run: passed
  - Bundle artifact upload: passed
- [Existing streaming regression run #207](https://github.com/hilalaha1233203-tech/HJ-Telegram-Streaming/actions/runs/47680816990): **SUCCESS**
  - Dependency installation: passed
  - Syntax and Node compatibility checks: passed
  - Cloudflare Worker integration tests: passed
  - Production Worker dry-run: passed
  - Containerless source guard: passed
  - Live Telegram runtime/CORS checks are informational only, not live production verification.

### Isolated Cloudflare runtime TCP probe (2026-12-06)

A separate temporary Worker named `hj-mtproto-free-tcp-probe-20261206` was deployed solely for a no-payload TCP check. User-tested responses:

- `/__phase2/status`: `ok: true`, runtime `cloudflare-workers`, `nodeNet: true`.
- `/__phase2/tcp-probe`: `ok: true`, TCP connection to Telegram DC2 `149.154.167.51:443`, elapsed `29 ms`, `payloadSent: false`.

The temporary Worker was deleted and a subsequent Cloudflare GET returned HTTP 404, confirming deletion. The production Worker was not modified.

### Package/source inspection

- `teleproto` is pinned in `package-lock.json` to `1.229.0`.
- The package's default transport uses `node:net`; its client socket API bundles in the isolated Worker build and outbound TCP from a Worker runtime has been verified.
- `StringSession` is in-memory. Do not use disk-backed `StoreSession` in Workers.
- The proof Worker uses a separate Wrangler config, `workers_dev: true`, and has no production bindings. It is not imported by the production Worker.
- The isolated `/__phase2/mtproto-connect` route uses placeholder build-probe credentials and an empty in-memory session. It does not attempt Telegram account login.

## What is VERIFIED

- Locked dependency resolves and bundles in the isolated Worker build.
- Proof source syntax and Wrangler dry-run pass on current branch head.
- Existing streaming regression CI passes on current branch head.
- Cloudflare Workers runtime can open an outbound TCP socket to Telegram DC2 using `node:net`.
- Temporary TCP-only Worker deletion was verified.
- Deployment workflow is committed and awaits the user's final pre-production credentials gate.
- No Telegram account session has been generated or stored.
- No production system was changed.

## What is NOT VERIFIED / remains a release gate

- Teleproto's full socket event lifecycle and MTProto auth-key handshake in a deployed proof Worker.
- Telegram account authorization/session import.
- Channel history scan and channel pagination.
- Downloading Telegram media of different sizes, including files over 20 MB.
- R2 hot-cache write/read, range streaming, concurrency/single-flight, and expiry/cleanup when MTProto is the source.
- Cloudflare Free 10 ms CPU budget under real MTProto cryptographic and parsing workload.
- End-to-end free-tier viability and the intended simple admin workflow:
  `Telegram Channel → Scan → Episodes → Select → Add → Website Playback`.

## Free-plan decision

Cloudflare Workers Free has a 10 ms CPU limit per invocation. Network wait time is not equivalent to CPU time; MTProto cryptographic work, parsing, and media transfer still need real runtime measurement. Do not promise unlimited media size or end-to-end Free-plan operation until handshake, scan, and media tests pass. A successful TCP test does not establish these capabilities.

## Deferred pre-production gates

1. Add narrowly scoped Cloudflare API token and Account ID as GitHub Actions repository secrets.
2. Run the isolated deploy workflow only; do not deploy the production Worker.
3. Call `/__phase2/mtproto-connect` and capture result plus CPU/duration evidence.
4. If handshake passes, perform an authorized, limited channel scan test.
5. Test one small and one greater-than-20-MB media file, then R2 cache and Range streaming.
6. Measure Free-plan CPU, memory, request and transfer behavior.
7. Review findings and surgical production integration/rollback plan. Production cutover requires explicit user approval.

## Phase decision

**Phase 2 code/build preparation is complete; Phase 2 runtime validation is deferred and remains IN PROGRESS.** The build, regression, and outbound TCP gates are verified. MTProto handshake, account auth, scan, media download, R2 integration, Free-plan capacity, and end-to-end workflow are not yet verified. Do not mark Phase 2 fully complete or begin production cutover until these gates pass.
