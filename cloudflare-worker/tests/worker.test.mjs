import test from "node:test";
import assert from "node:assert/strict";
import worker from "../src/index.js";

const jsonResponse = (value, status = 200) => new Response(JSON.stringify(value), {
  status,
  headers: { "Content-Type": "application/json" },
});

const baseEnv = () => ({
  SUPABASE_URL: "https://supabase.test",
  SUPABASE_PUBLISHABLE_KEY: "sb_publishable_test",
  SUPABASE_SERVICE_ROLE_KEY: "service-role-test",
  TELEGRAM_BOT_TOKEN: "bot-token-test",
  STORAGE_CHAT_ID: "-1001234567890",
  MEDIA_TICKET_SECRET: "unit-test-ticket-secret",
  HJ_WEB_BASE_URL: "https://hj-groups-web.pages.dev",
});

test("upload readiness remains false until STORAGE_CHAT_ID is configured", async () => {
  const env = baseEnv();
  delete env.STORAGE_CHAT_ID;
  const response = await worker.fetch(new Request("https://worker.test/telegram/status"), env, {});
  const payload = await response.json();
  assert.equal(payload.ok, true);
  assert.equal(payload.uploadConfigured, false);
  assert.deepEqual(payload.uploadMissing, ["STORAGE_CHAT_ID"]);
});

test("authenticated non-admin users cannot upload Telegram media", async () => {
  const originalFetch = globalThis.fetch;
  let telegramCalls = 0;
  globalThis.fetch = async (input) => {
    const url = new URL(String(input));
    if (url.pathname === "/auth/v1/user") {
      return jsonResponse({ id: "ordinary-user-1", app_metadata: {} });
    }
    if (url.hostname === "api.telegram.org") telegramCalls += 1;
    throw new Error("Unexpected request");
  };
  try {
    const form = new FormData();
    form.set("file", new File([new Uint8Array([1, 2, 3])], "episode.mp3", { type: "audio/mpeg" }));
    form.set("media_kind", "audio");
    form.set("content_kind", "audio");
    form.set("source_group", "unit-test-upload-user");
    form.set("part_index", "0");
    form.set("part_count", "1");
    form.set("assembled_file_size", "3");
    form.set("file_name", "episode.mp3");
    form.set("mime_type", "audio/mpeg");
    const response = await worker.fetch(new Request("https://worker.test/admin/media/upload", {
      method: "POST",
      headers: { Authorization: "Bearer ordinary-user-token" },
      body: form,
    }), baseEnv(), {});
    assert.equal(response.status, 403);
    assert.equal(telegramCalls, 0);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("unauthenticated Telegram media upload is rejected before external calls", async () => {
  const originalFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => { calls += 1; throw new Error("unexpected network call"); };
  try {
    const form = new FormData();
    form.set("file", new File([new Uint8Array([1, 2, 3])], "episode.mp3", { type: "audio/mpeg" }));
    const response = await worker.fetch(new Request("https://worker.test/admin/media/upload", {
      method: "POST",
      body: form,
    }), baseEnv(), {});
    assert.equal(response.status, 401);
    assert.equal(calls, 0);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("admin Telegram upload stores only verified Bot API file metadata", async () => {
  const originalFetch = globalThis.fetch;
  const inserted = [];
  let telegramCalls = 0;
  globalThis.fetch = async (input, init = {}) => {
    const url = new URL(String(input));
    if (url.pathname === "/auth/v1/user") {
      return jsonResponse({ id: "admin-user-1", app_metadata: { role: "admin" } });
    }
    if (url.pathname === "/rest/v1/streaming_media_sources" && init.method === "POST") {
      const rows = JSON.parse(init.body);
      inserted.push(...rows);
      return jsonResponse(rows, 201);
    }
    if (url.pathname === "/rest/v1/streaming_media_sources") {
      const originalId = url.searchParams.get("original_telegram_message_id")?.replace(/^eq\./, "");
      if (originalId) {
        const mediaKind = url.searchParams.get("media_kind")?.replace(/^eq\./, "");
        return jsonResponse(inserted.filter((row) =>
          row.original_telegram_message_id === Number(originalId) && row.media_kind === mediaKind
        ));
      }
      const group = url.searchParams.get("source_group")?.replace(/^eq\./, "");
      const part = Number(url.searchParams.get("part_index")?.replace(/^eq\./, ""));
      return jsonResponse(inserted.filter((row) => row.source_group === group && row.part_index === part));
    }
    if (url.pathname === "/rest/v1/episodes") {
      return jsonResponse([{ id: 77, story_id: 7, access_type: "free", available: true, number: 1 }]);
    }
    if (url.hostname === "api.telegram.org" && url.pathname.endsWith("/sendDocument")) {
      telegramCalls += 1;
      const document = init.body.get("document");
      return jsonResponse({
        ok: true,
        result: {
          message_id: 501,
          document: {
            file_id: "bot-api-file-id-501",
            file_unique_id: "bot-api-unique-501",
            file_size: document.size,
          },
        },
      });
    }
    throw new Error("Unexpected test fetch: " + url.pathname);
  };
  try {
    const form = new FormData();
    form.set("file", new File([new Uint8Array([1, 2, 3])], "episode.mp3", { type: "audio/mpeg" }));
    form.set("media_kind", "audio");
    form.set("content_kind", "audio");
    form.set("source_group", "unit-test-upload-501");
    form.set("part_index", "0");
    form.set("part_count", "1");
    form.set("assembled_file_size", "3");
    form.set("file_name", "episode.mp3");
    form.set("mime_type", "audio/mpeg");

    const response = await worker.fetch(new Request("https://worker.test/admin/media/upload", {
      method: "POST",
      headers: {
        Authorization: "Bearer test-admin-token",
        Origin: "https://hj-groups-web.pages.dev",
      },
      body: form,
    }), baseEnv(), {});
    const payload = await response.json();
    assert.equal(response.status, 201);
    assert.equal(payload.telegramMessageId, 501);
    assert.equal(payload.url, "https://worker.test/audio/message/501");
    assert.equal(telegramCalls, 1);
    assert.equal(inserted.length, 1);
    assert.equal(inserted[0].file_id, "bot-api-file-id-501");
    assert.equal(inserted[0].file_unique_id, "bot-api-unique-501");
    assert.equal(inserted[0].original_telegram_message_id, 501);
    assert.equal(inserted[0].source_telegram_message_id, 501);
    assert.equal(inserted[0].assembled_file_size, 3);

    const retryForm = new FormData();
    retryForm.set("file", new File([new Uint8Array([1, 2, 3])], "episode.mp3", { type: "audio/mpeg" }));
    retryForm.set("media_kind", "audio");
    retryForm.set("content_kind", "audio");
    retryForm.set("source_group", "unit-test-upload-501");
    retryForm.set("part_index", "0");
    retryForm.set("part_count", "1");
    retryForm.set("assembled_file_size", "3");
    retryForm.set("file_name", "episode.mp3");
    retryForm.set("mime_type", "audio/mpeg");
    const retry = await worker.fetch(new Request("https://worker.test/admin/media/upload", {
      method: "POST",
      headers: { Authorization: "Bearer test-admin-token" },
      body: retryForm,
    }), baseEnv(), {});
    const retryPayload = await retry.json();
    assert.equal(retry.status, 200);
    assert.equal(retryPayload.reused, true);
    assert.equal(telegramCalls, 1);
    assert.equal(inserted.length, 1);

    const head = await worker.fetch(new Request("https://worker.test/audio/message/501", {
      method: "HEAD",
      headers: { Range: "bytes=0-1" },
    }), baseEnv(), {});
    assert.equal(head.status, 206);
    assert.equal(head.headers.get("Content-Range"), "bytes 0-1/3");
    assert.equal(head.headers.get("Content-Length"), "2");
    assert.equal(head.headers.get("Content-Type"), "audio/mpeg");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("media ticket contains a signed token rather than a pending Promise", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input) => {
    const url = new URL(String(input));
    if (url.pathname === "/auth/v1/user") {
      return jsonResponse({ id: "premium-user-1", app_metadata: { role: "admin" } });
    }
    if (url.pathname === "/rest/v1/episodes") {
      return jsonResponse([{ id: 77, access_type: "premium", available: true, number: 20 }]);
    }
    if (url.pathname === "/rest/v1/content_access_settings") {
      return jsonResponse([{ audio_free_episodes: 10 }]);
    }
    if (url.pathname === "/api/shortener/access") return jsonResponse({ ok: true });
    throw new Error("Unexpected test fetch: " + url.pathname);
  };
  try {
    const response = await worker.fetch(new Request("https://worker.test/media-ticket/audio/message/501", {
      headers: { Authorization: "Bearer premium-user-token", "User-Agent": "HJ test client" },
    }), baseEnv(), {});
    const payload = await response.json();
    assert.equal(response.status, 200);
    const token = new URL(payload.url).searchParams.get("ticket");
    assert.ok(token);
    assert.match(token, /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);
    assert.ok(!payload.url.includes("[object Promise]"));
  } finally {
    globalThis.fetch = originalFetch;
  }
});
