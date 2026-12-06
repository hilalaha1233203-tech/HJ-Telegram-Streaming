# Phase 2 — MTProto Worker Compatibility Proof

Last verified: 2026-12-06  
Status: **BUILD + ISOLATED WORKER TCP VERIFIED; MTProto HANDSHAKE / SCAN / MEDIA NOT VERIFIED.**

## Scope and safety

- Repository: `hilalaha1233203-tech/HJ-Telegram-Streaming`
- Base: `main` at `3069e0fa42d376f06928344d2559b5d1351c474f`
- Proof branch: `phase2-mtproto-worker-proof-20261205`
- Draft PR: [#12 — Phase 2 MTProto Worker compatibility proof](https://github.com/hilalaha1233203-tech/HJ-Telegram-Streaming/pull/12)
- Verified proof head at last check: `9b9cbc89ecdcea7d7c6598f61c00f779903c2b03`
- This is an isolated proof only. No production Worker, website, R2, Supabase, or Telegram session was changed.

## Verified evidence

### CI on proof head `9b9cbc89ecdcea7d7c6598f61c00f779903c2b03`

- [Phase 2 MTProto Worker Proof run #11](https://github.com/hilalaha1233203-tech/HJ-Telegram-Streaming/actions/runs/47555143125): **SUCCESS**
  - Repository lockfile dependency installation: passed
  - Proof Worker syntax check: passed
  - Isolated Wrangler bundle/dry-run: passed
  - Bundle artifact upload: passed
  - Artifact: `phase2-mtproto-worker-bundle`, artifact ID `15947656685`, SHA-256 `364e65d17d008a15a2f76a50f3a7ce1913e847911208e3219e85faf7e34b18ad`
- [Existing streaming regression run #205](https://github.com/hilalaha1233203-tech/HJ-Telegram-Streaming/actions/runs/47555143186): **SUCCESS**
  - Syntax and Node compatibility checks: passed
  - Cloudflare Worker integration tests: passed
  - Production Worker dry-run: passed
  - Containerless source guard: passed
  - Live Telegram runtime/CORS steps are informational, not live production verification.

### Isolated Cloudflare runtime TCP probe (2026-12-06)

A separate temporary Worker named `hj-mtproto-free-tcp-probe-20261206` was deployed solely for a no-payload TCP check. User-tested responses:

- `/__phase2/status`: `ok: true`, runtime `cloudflare-workers`, `nodeNet: true`.
- `/__phase2/tcp-probe`: `ok: true`, TCP connection to Telegram DC2 `149.154.167.51:443`, elapsed `29 ms`, `payloadSent: false`.

The temporary Worker was then deleted. A subsequent Cloudflare GET returned HTTP 404, confirming deletion. The production Worker was not modified.

### Package/source inspection

- Exact dependency is locked to `teleproto@1.229.0`.
- The package's default transport uses `node:net`; its client socket API is compatible enough to bundle and the isolated TCP probe confirmed outbound TCP from a Worker runtime.
- `StringSession` is in-memory. Do not use disk-backed `StoreSession` in Workers.
- Proof entrypoint: `cloudflare-worker/mtproto-proof.js`.
- Separate config: `cloudflare-worker/wrangler.mtproto-proof.jsonc`; it uses `workers_dev: true`, has no production bindings, and is not imported by the production Worker.

## What is VERIFIED

- Exact locked package resolves and bundles in the isolated Worker build.
- Proof source syntax and Wrangler dry-run pass.
- Existing streaming regression CI passes on the same proof head.
- Cloudflare Workers runtime can open an outbound TCP socket to Telegram DC2 using `node:net`.
- The temporary TCP-only Worker was deleted and deletion verified.
- No Telegram protocol payload, login, API credentials, or session were used for the TCP probe.
- No production system was changed.

## What is NOT VERIFIED

- Teleproto's full socket event lifecycle and MTProto auth-key handshake in a deployed Worker.
- Telegram account authorization/session import.
- Channel history scan and channel pagination.
- Downloading Telegram media of different sizes, including files over 20 MB.
- R2 hot-cache write/read, range streaming, concurrency/single-flight, and expiry/cleanup when MTProto is the source.
- Cloudflare Free 10 ms CPU budget under real MTProto cryptographic and parsing workload.
- End-to-end free-tier viability.

The `/__phase2/mtproto-connect` route in the isolated proof entrypoint has **not** been executed in a deployed proof Worker. Its result is still required. The empty in-memory session is not a Telegram account session. No Telegram session exists in this work and none has been generated.

## Free-plan decision

Cloudflare Workers Free currently has a 10 ms CPU limit per invocation. Network wait time is not equivalent to CPU time; MTProto cryptographic work, parsing, and media transfer still need real runtime measurement. Do not promise unlimited media size or end-to-end Free-plan operation until handshake, scan, and media tests pass. The successful TCP test alone does not establish these capabilities.

## Next gate — isolated MTProto connect only

The next test must use the isolated proof Worker and must not touch the production Worker. Deploy the exact proof branch artifact/config, call only `/__phase2/mtproto-connect`, and capture the JSON result and CPU/duration evidence. Do not add a real Telegram session yet. If the handshake passes, proceed to a tightly scoped channel scan test; then test one media file and R2 cache behavior before deciding whether the desired workflow is feasible on the Free plan.

## Phase decision

**Conditional GO for the next isolated MTProto connect test. Phase 2 remains IN PROGRESS, not complete.** Build, regression, and outbound TCP gates are verified; account auth, channel scan, media download, and Free-plan capacity remain open.
