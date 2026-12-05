# Phase 2 — MTProto Worker Compatibility Proof

Date: 2026-12-05

Status: **BUNDLE VERIFIED; LIVE WORKER TCP RUNTIME PROOF STILL REQUIRED.**

## Baseline

- Repository: `hilalaha1233203-tech/HJ-Telegram-Streaming`
- Base: `main` at `3069e0fa42d376f06928344d2559b5d1351c474f`
- Proof branch: `phase2-mtproto-worker-proof-20261205`
- Draft PR: [#12 — Phase 2 MTProto Worker compatibility proof](https://github.com/hilalaha1233203-tech/HJ-Telegram-Streaming/pull/12)
- Latest proof commit: `8307fffac3c5d63b9dc9f0733650450869f4dd49`
- Existing Worker compatibility date: `2026-10-06`
- Root lockfile resolves `teleproto@1.229.0` with a pinned npm tarball integrity hash.

## Exact Teleproto 1.229.0 source inspection

Inspected the `v1.229.0` source tag, not the moving default branch.

- `TelegramBaseClient` exposes a `networkSocket` constructor option; its default is `PromisedNetSockets`.
- `PromisedNetSockets` imports `node:net` and uses `new net.Socket()`, `connect()`, `write()`, data/error/close events, `setNoDelay()`, `setKeepAlive()`, and `destroy()`.
- `StringSession` extends `MemorySession`; it holds the auth key in memory and serializes it to a session string. It does not need disk persistence for ordinary operation.
- `StoreSession` uses `node-localstorage` and disk-backed persistence. It must not be used as the Worker session store.
- The package root imports the sessions namespace, including `StoreSession`; that dependency is present in the bundle, but the proof instantiates only an empty `StringSession` and does not create a disk store.
- The proof constructs a client with placeholder-only API parameters. It does not call `connect()`, `start()`, or any Telegram API method.

Source files:
- https://github.com/sanyok12345/teleproto/blob/v1.229.0/teleproto/client/telegramBaseClient.ts
- https://github.com/sanyok12345/teleproto/blob/v1.229.0/teleproto/extensions/PromisedNetSockets.ts
- https://github.com/sanyok12345/teleproto/blob/v1.229.0/teleproto/sessions/StringSession.ts
- https://github.com/sanyok12345/teleproto/blob/v1.229.0/teleproto/sessions/StoreSession.ts

## Isolated proof implementation

Added only on the proof branch:
- `cloudflare-worker/mtproto-proof.js`: isolated proof handler with:
  - `/__phase2/status`: constructs `TelegramClient` with an empty in-memory `StringSession`; no Telegram login.
  - `/__phase2/tcp-probe`: fixed TCP connect probe to Telegram production DC2 IPv4 `149.154.167.51:443`; it sends no Telegram payload or credentials and closes the socket immediately.
- `cloudflare-worker/wrangler.mtproto-proof.jsonc`: separate Worker config with no production bindings and `workers_dev: false`.
- `.github/workflows/phase2-mtproto-proof.yml`: installs using the repository lockfile, checks syntax, and runs an isolated Wrangler dry-run.
- The proof file is outside `cloudflare-worker/src` so the existing production containerless source guard remains intact. It is not imported by or wired into the production Worker.

## CI evidence

Latest Phase 2 proof workflow:
- [Run #47553896329 — Phase 2 MTProto Worker Proof](https://github.com/hilalaha1233203-tech/HJ-Telegram-Streaming/actions/runs/47553896329)
- Result: **success**
- Steps passed: root dependency installation, proof source syntax check, isolated Wrangler dry-run.
- Wrangler version: `4.146.0`.
- Bundle: **3559.54 KiB total / 418.02 KiB gzip**.
- No bindings found in the isolated proof Worker config.

Existing Worker regression workflow on the same final proof commit:
- [Run #47553896308 — Verify streaming server](https://github.com/hilalaha1233203-tech/HJ-Telegram-Streaming/actions/runs/47553896308)
- Result: **success**
- Passed: dependency installation, existing syntax/Node compatibility checks, Worker integration tests, production Worker dry-run, and containerless source guard.

Earlier failures were diagnosed and fixed on the proof branch:
- First install attempt failed in npm's dependency resolver; the proof was changed to use the repository's existing root lockfile.
- Existing source guard initially flagged the proof's `node:net` import while it was inside `src`; moving the isolated proof entry outside the production source tree restored the guard.
- The final commit has green Phase 2 proof CI and green existing streaming regression CI.

## Cloudflare platform facts

- The Worker compatibility date `2026-10-06` is later than Cloudflare's `2026-08-04` Node.js compatibility default date.
- Cloudflare documents that `node:net` creates outbound TCP sockets through the Workers `cloudflare:sockets` implementation.
- Cloudflare documents that `net.Server` is not supported; this package uses client sockets, not a listening server.
- Current Workers Free limits include 100,000 requests/day, 10 ms CPU per invocation, 128 MB memory, and 6 simultaneous outgoing connections per request.

Official docs:
- https://developers.cloudflare.com/workers/runtime-apis/nodejs/net/
- https://developers.cloudflare.com/workers/runtime-apis/tcp-sockets/
- https://developers.cloudflare.com/workers/configuration/compatibility-flags/
- https://developers.cloudflare.com/workers/platform/limits/

## What is VERIFIED

- Exact locked Teleproto package source inspected.
- Teleproto package resolves and bundles in the isolated Worker build.
- Isolated proof Worker JavaScript syntax passes.
- Wrangler dry-run passes and reports a 418.02 KiB gzip bundle.
- Existing production Worker CI regression suite and source guard pass on the same proof PR commit.
- No production Worker code/configuration, deployment, R2, Supabase, website, or Telegram session was changed.

## What is NOT VERIFIED

- The proof Worker has **not** been deployed or executed in Cloudflare's remote Workers runtime.
- The `/__phase2/tcp-probe` route has not run; outbound TCP connectivity to Telegram DC2 is therefore not yet verified.
- Teleproto's socket event behavior, `setKeepAlive`, and full MTProto handshake are not runtime-verified inside Workers.
- Telegram authentication, channel history scan, media download, and R2 streaming are not tested.
- The Free-plan 10 ms CPU ceiling may be a blocker for synchronous MTProto cryptographic work; actual handshake CPU has not been measured. Do not promise Free-plan viability until measured.
- No session exists and none was created.

## Phase 2 decision

**Conditional GO for a temporary isolated Cloudflare runtime probe only.** The package/build compatibility gate passed. Phase 2 cannot be marked fully end-to-end verified until the isolated proof Worker is executed remotely and the fixed Telegram DC2 TCP probe succeeds. This can be done without a Telegram session and without touching the production Worker, but it requires a temporary non-production Worker preview deployment.

After TCP proof, the next separate gate is a session-based Telegram handshake. Keep the session out of chat, Git, browser code, Supabase metadata, and logs.
