import { beforeEach, describe, expect, it, vi } from "vitest";
import { env } from "cloudflare:workers";
import { inferMimeType } from "../src/pure.js";
import worker, {
  buildMediaDescriptor,
  buildChunkDescriptor,
  createMediaTicket,
  serveMtprotoMediaFromR2,
  persistPrivateTelegramSourceMappings,
  sanitizeTelegramScanMessages,
  mediaHeadersByKind,
  applyRequestCorrelationHeaders,
} from "../src/index.js";

const MB = 1024 * 1024;
const TELEGRAM_CHUNK_LIMIT_BYTES_FOR_TEST = 19 * MB;
const ORIGIN = "https://test.example";

const BASE_MEDIA = {
  "audio:101": {
    index: {
      storage_chat_id: 12345,
      telegram_message_id: 101,
      media_kind: "audio",
      file_id: "fid-a101",
      file_unique_id: "uid-a101",
      file_name: "episode-101.m4a",
      mime_type: "audio/mp4",
      file_size: 20,
      duration: 10,
      updated_at: "2026-10-08T00:00:00Z",
    },
    policy: {
      id: 1,
      story_id: 10,
      access_type: "free",
      available: true,
      episode_number: 101,
      number: 101,
    },
    body: new TextEncoder().encode("0123456789ABCDEFGHIJ"),
  },
  "video:202": {
    index: {
      storage_chat_id: 12345,
      telegram_message_id: 202,
      media_kind: "video",
      file_id: "fid-v202",
      file_unique_id: "uid-v202",
      file_name: "clip-202.mp4",
      mime_type: "video/mp4",
      file_size: 10,
      duration: 5,
      updated_at: "2026-10-08T00:00:00Z",
    },
    policy: {
      id: 2,
      video_story_id: 20,
      access_type: "free",
      available: true,
      number: 1,
    },
    body: new TextEncoder().encode("VIDEO-202!"),
  },
  "document:303": {
    index: {
      storage_chat_id: 12345,
      telegram_message_id: 303,
      media_kind: "document",
      file_id: "fid-d303",
      file_unique_id: "uid-d303",
      file_name: "book-303.pdf",
      mime_type: "application/pdf",
      file_size: 10,
      updated_at: "2026-10-08T00:00:00Z",
    },
    policy: {
      id: 3,
      access_type: "free",
    },
    body: new TextEncoder().encode("%PDF-303!!"),
  },
  "document:304": {
    index: {
      storage_chat_id: 12345,
      telegram_message_id: 304,
      media_kind: "document",
      file_id: "fid-d304",
      file_unique_id: "uid-d304",
      file_name: "book-304.epub",
      mime_type: "application/epub+zip",
      file_size: 8,
      updated_at: "2026-12-20T00:00:00Z",
    },
    policy: {
      id: 304,
      access_type: "free",
      available: true,
    },
    body: new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0x45, 0x50, 0x55, 0x42]),
  },
  "audio:907": {
    index: {
      storage_chat_id: 12345,
      telegram_message_id: 907,
      media_kind: "audio",
      file_id: "fid-a907",
      file_unique_id: "uid-a907",
      file_name: "track.mp3",
      mime_type: "audio/mpeg",
      file_size: 10,
      duration: 10,
      updated_at: "2026-12-11T00:00:00Z",
    },
    policy: {
      id: 907,
      story_id: 10,
      access_type: "free",
      available: true,
      episode_number: 1,
      number: 1,
      telegram_source_peer_id: "-100123456",
    },
    body: new TextEncoder().encode("abcdefghij"),
  },
  "audio:908": {
    index: {
      storage_chat_id: 12345,
      telegram_message_id: 908,
      media_kind: "audio",
      file_id: "fid-a908",
      file_unique_id: "uid-a908",
      file_name: "track.mp3",
      mime_type: "audio/mpeg",
      file_size: 10,
      duration: 10,
      updated_at: "2026-12-11T00:00:00Z",
    },
    policy: {
      id: 908,
      story_id: 10,
      access_type: "premium",
      available: true,
      episode_number: 2,
      number: 2,
      telegram_source_peer_id: "-100123456",
    },
    body: new TextEncoder().encode("abcdefghij"),
  },
  "audio:404": {
    index: {
      storage_chat_id: 12345,
      telegram_message_id: 404,
      media_kind: "audio",
      file_id: "fid-a404",
      file_unique_id: "uid-a404",
      file_name: "large.m4a",
      mime_type: "audio/mp4",
      file_size: 21 * MB,
      updated_at: "2026-10-08T00:00:00Z",
    },
    policy: {
      id: 4,
      story_id: 10,
      access_type: "free",
      available: true,
      episode_number: 404,
      number: 404,
    },
    body: new TextEncoder().encode("not downloaded"),
  },
};

const CHUNKS = {
  1: [
    { episode_id: 1, idx: 0, telegram_file_id: "chunk-1-a", file_unique_id: "chunkuid-1-a", size: 10, value: "ABCDEFGHIJ" },
    { episode_id: 1, idx: 1, telegram_file_id: "chunk-1-b", file_unique_id: "chunkuid-1-b", size: 10, value: "klmnopqrst" },
  ],
  5: [
    { episode_id: 5, idx: 0, telegram_file_id: "chunk-5-a", file_unique_id: "chunkuid-5-a", size: 8, value: "aaaaaaaa" },
    { episode_id: 5, idx: 1, telegram_file_id: "chunk-5-b", file_unique_id: "chunkuid-5-b", size: 8, value: "bbbbbbbb" },
    { episode_id: 5, idx: 2, telegram_file_id: "chunk-5-c", file_unique_id: "chunkuid-5-c", size: 8, value: "cccccccc" },
  ],
};

const state = {
  media: new Map(),
  chunks: new Map(),
  streamingSources: [],
  sourceMappings: new Map(),
  fileMap: new Map(),
  nextMessageId: 9001,
  calls: { getFile: 0, file: 0, sendDocument: 0, privateMappingApiKeys: [], privateMappingAuthorization: [], streamingMediaReadApiKeys: [], streamingMediaReadAuthorization: [], streamingMediaWriteApiKeys: [], streamingMediaWriteAuthorization: [] },
  mappingSchemaMode: "phase4",
};

function cloneBaseMedia() {
  return new Map(
    Object.entries(BASE_MEDIA).map(([key, value]) => [
      key,
      {
        ...value,
        index: { ...value.index },
        policy: { ...value.policy },
        body: value.body.slice(),
      },
    ])
  );
}

async function sha256Hex(value) {
  const bytes =
    typeof value === "string"
      ? new TextEncoder().encode(value)
      : value;
  const digest = new Uint8Array(
    await crypto.subtle.digest("SHA-256", bytes)
  );
  return Array.from(digest, (b) =>
    b.toString(16).padStart(2, "0")
  ).join("");
}

async function makeChunkRows(episodeId) {
  return Promise.all(
    CHUNKS[episodeId].map(async (row) => ({
      ...row,
      sha256: await sha256Hex(row.value),
    }))
  );
}

function resetState() {
  state.media = cloneBaseMedia();
  state.chunks = new Map();
  state.streamingSources = [];
  state.sourceMappings = new Map([
    ["audio:-100123456:907", { source_access_hash: "987654321", document_id: "7654321", file_size: 10, mime_type: "audio/mpeg", file_name: "track.mp3" }],
    ["audio:-100123456:908", { source_access_hash: "987654321", document_id: "7654321", file_size: 10, mime_type: "audio/mpeg", file_name: "track.mp3" }],
  ]);
  state.fileMap = new Map();
  state.nextMessageId = 9001;
  state.calls = { getFile: 0, file: 0, sendDocument: 0, privateMappingApiKeys: [], privateMappingAuthorization: [], streamingMediaReadApiKeys: [], streamingMediaReadAuthorization: [], streamingMediaWriteApiKeys: [], streamingMediaWriteAuthorization: [] };
  state.mappingSchemaMode = "phase4";

  for (const item of state.media.values()) {
    state.fileMap.set(item.index.file_id, {
      size: item.index.file_size,
      body: item.body,
      path: "source/" + item.index.file_id,
    });
  }
}

function authUserFromHeaders(options) {
  const auth = String(
    options?.headers?.get?.("authorization") ||
    options?.headers?.Authorization ||
    ""
  );
  const match = auth.match(/^Bearer\s+(.+)$/i);
  if (!match) return null;
  return match[1];
}

function json(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json",
      ...extraHeaders,
    },
  });
}

async function fakeFetch(input, options = {}) {
  const url = new URL(String(input));
  const path = url.pathname;

  if (url.origin === "https://supabase.test") {
    if (path === "/auth/v1/user") {
      const userId = authUserFromHeaders(options);
      if (!userId) return json({ message: "missing user" }, 401);
      return json({
        id: userId,
        app_metadata: { role: userId === "admin" ? "admin" : "user" },
      });
    }

    if (path === "/rest/v1/content_access_settings") {
      return json([{ audio_free_episodes: 0, video_free_episodes: 0 }]);
    }

    if (path === "/rest/v1/episode_chunks") {
      const rawId = url.searchParams.get("episode_id") || "";
      const episodeId = Number(rawId.replace(/^eq\./, ""));
      const rows = state.chunks.get(episodeId) || [];
      return json(rows);
    }
    if (path === "/rest/v1/streaming_media_sources") {
      if (String(options.method || "GET").toUpperCase() === "POST") {
        state.calls.streamingMediaWriteApiKeys.push(options.headers?.apikey || options.headers?.get?.("apikey") || "");
        state.calls.streamingMediaWriteAuthorization.push(options.headers?.Authorization || options.headers?.authorization || options.headers?.get?.("authorization") || "");
        const rows = JSON.parse(String(options.body || "[]"));
        state.streamingSources.push(...rows);
        return json(rows, 201);
      }
      state.calls.streamingMediaReadApiKeys.push(options.headers?.apikey || options.headers?.get?.("apikey") || "");
      state.calls.streamingMediaReadAuthorization.push(options.headers?.Authorization || options.headers?.authorization || options.headers?.get?.("authorization") || "");
      const group = String(url.searchParams.get("source_group") || "").replace(/^eq\./, "");
      const rawPart = url.searchParams.get("part_index");
      const originalId = String(url.searchParams.get("original_telegram_message_id") || "").replace(/^eq\./, "");
      const kind = String(url.searchParams.get("media_kind") || "").replace(/^eq\./, "");
      let rows = state.streamingSources.filter((row) => row.media_kind === kind);
      if (group) rows = rows.filter((row) => row.source_group === group);
      if (rawPart != null) rows = rows.filter((row) => Number(row.part_index) === Number(rawPart.replace(/^eq\./, "")));
      if (originalId) rows = rows.filter((row) => Number(row.original_telegram_message_id) === Number(originalId));
      rows.sort((a, b) => Number(a.part_index) - Number(b.part_index));
      return json(rows);
    }

    if (path === "/rest/v1/telegram_source_mappings") {
      state.calls.privateMappingApiKeys.push(options.headers?.apikey || options.headers?.get?.("apikey") || "");
      state.calls.privateMappingAuthorization.push(options.headers?.Authorization || options.headers?.authorization || options.headers?.get?.("authorization") || "");
      if (String(options.method || "GET").toUpperCase() === "POST") {
        const rows = JSON.parse(String(options.body || "[]"));
        if (state.mappingSchemaMode === "phase3-only" && rows.some((row) => Object.prototype.hasOwnProperty.call(row, "document_id"))) {
          return json({ code: "PGRST204", message: "Could not find the 'document_id' column in the schema cache" }, 400);
        }
        for (const row of rows) {
          state.sourceMappings.set(row.media_kind + ":" + row.source_peer_id + ":" + row.message_id, row);
        }
        return new Response(null, { status: 204 });
      }
      const mediaKind = String(url.searchParams.get("media_kind") || "").replace(/^eq\./, "");
      const sourcePeerId = String(url.searchParams.get("source_peer_id") || "").replace(/^eq\./, "");
      const messageId = Number(String(url.searchParams.get("message_id") || "").replace(/^eq\./, ""));
      const row = state.sourceMappings.get(mediaKind + ":" + sourcePeerId + ":" + messageId);
      return json(row ? [row] : []);
    }

    if (path === "/rest/v1/telegram_media_index") {
      const rawId =
        url.searchParams.get("telegram_message_id") || "";
      const messageId = Number(rawId.replace(/^eq\./, ""));
      const kind =
        String(
          url.searchParams.get("media_kind") || ""
        ).replace(/^eq\./, "");
      const item = state.media.get(kind + ":" + messageId);
      return json(item ? [item.index] : []);
    }

    if (
      path === "/rest/v1/episodes" ||
      path === "/rest/v1/video_episodes" ||
      path === "/rest/v1/books"
    ) {
      const rawId =
        url.searchParams.get("telegram_message_id") || "";
      const messageId = Number(rawId.replace(/^eq\./, ""));
      const item = [...state.media.entries()].find(
        ([key]) => key.endsWith(":" + messageId)
      )?.[1];

      if (!item) return json([]);
      const sourcePeerId = url.searchParams.get("telegram_source_peer_id")?.replace(/^eq\./, "");
      if (sourcePeerId && String(item.policy.telegram_source_peer_id || "") !== sourcePeerId) return json([]);
      return json([item.policy]);
    }

    return json({ error: "unknown supabase path", path }, 404);
  }

  if (url.origin === "https://web.test") {
    if (path === "/api/shortener/access") {
      return json({ ok: true });
    }
    return json({ error: "unknown web path" }, 404);
  }

  if (url.origin === "https://api.telegram.org") {
    if (path.includes("/sendDocument")) {
      state.calls.sendDocument += 1;
      const file = options.body?.get?.("document");
      if (!file) return json({ ok: false, description: "missing document" }, 400);
      const bytes = new Uint8Array(await file.arrayBuffer());
      const messageId = state.nextMessageId++;
      const fileId = "uploaded-file-" + messageId;
      const fileUniqueId = "uploaded-unique-" + messageId;
      state.fileMap.set(fileId, { size: bytes.byteLength, body: bytes, path: "uploaded/" + fileId });
      return json({
        ok: true,
        result: {
          message_id: messageId,
          document: {
            file_id: fileId,
            file_unique_id: fileUniqueId,
            file_size: bytes.byteLength,
            file_name: file.name,
            mime_type: file.type,
          },
        },
      });
    }
    if (path.includes("/getFile")) {
      state.calls.getFile += 1;
      let bodyText = "";
      if (typeof options.body === "string") {
        bodyText = options.body;
      } else if (options.body) {
        bodyText = await new Response(options.body).text();
      }
      const payload = bodyText ? JSON.parse(bodyText) : {};
      const file = state.fileMap.get(String(payload.file_id));
      if (!file) return json({ ok: false, description: "Bad Request: file not found" }, 400);

      if (Number(file.size) > 20 * MB) {
        return json({
          ok: false,
          description: "Bad Request: file is too big",
        }, 400);
      }

      return json({
        ok: true,
        result: {
          file_id: String(payload.file_id),
          file_size: Number(file.size),
          file_path: file.path,
        },
      });
    }

    if (path.includes("/file/bottest-bot-token/")) {
      state.calls.file += 1;
      const marker = "/file/bottest-bot-token/";
      const filePath = path.slice(
        path.indexOf(marker) + marker.length
      );
      const file = [...state.fileMap.values()].find(
        (entry) => entry.path === filePath
      );
      if (!file) return new Response("missing file", { status: 404 });

      return new Response(file.body, {
        status: 200,
        headers: {
          "Content-Length": String(file.body.byteLength),
          "Content-Type": "application/octet-stream",
          ETag: '"telegram-source"',
        },
      });
    }
  }

  return new Response("unhandled test fetch: " + url.toString(), {
    status: 500,
  });
}

async function request(path, init = {}) {
  return worker.fetch(
    new Request("https://worker.test" + path, init),
    env
  );
}

async function readText(response) {
  return new TextDecoder().decode(
    new Uint8Array(await response.arrayBuffer())
  );
}

async function clearBucket() {
  let cursor;
  do {
    const listed = await env.MEDIA_CACHE.list({
      prefix: "streaming-cache/",
      limit: 1000,
      cursor,
    });
    if (listed.objects.length) {
      await env.MEDIA_CACHE.delete(
        listed.objects.map((object) => object.key)
      );
    }
    cursor = listed.truncated ? listed.cursor : undefined;
  } while (cursor);
}

async function getOnlyCacheKey(prefix) {
  const listed = await env.MEDIA_CACHE.list({
    prefix,
    limit: 1000,
  });
  expect(listed.objects).toHaveLength(1);
  return listed.objects[0].key;
}

beforeEach(async () => {
  resetState();
  await clearBucket();
  vi.stubGlobal("fetch", vi.fn(fakeFetch));
});

describe("Private Telegram scan mapping persistence", () => {
  const page = {
    sourcePeerId: "-100123456",
    messages: [{
      messageId: 501,
      sourcePeerId: "-100123456",
      sourceAccessHash: "987654321",
      documentId: "7654321",
      size: 2048,
      mimeType: "audio/mpeg",
      fileName: "episode-501.mp3",
    }],
  };

  it("stores access hashes and Phase 4 document metadata with the service-role key", async () => {
    const result = await persistPrivateTelegramSourceMappings(env, "audio", page);
    expect(result).toEqual({ saved: 1, metadataSaved: true });
    expect(state.sourceMappings.get("audio:-100123456:501")).toMatchObject({
      source_access_hash: "987654321",
      document_id: "7654321",
      file_size: 2048,
      mime_type: "audio/mpeg",
      file_name: "episode-501.mp3",
    });
    expect(state.calls.privateMappingApiKeys).toContain(env.SUPABASE_SERVICE_ROLE_KEY);
    expect(state.calls.privateMappingAuthorization).toContain("Bearer " + env.SUPABASE_SERVICE_ROLE_KEY);
  });

  it("persists PDF and EPUB source mappings as Telegram documents", async () => {
    const documentPage = {
      sourcePeerId: "-100123456",
      messages: [
        {
          messageId: 502,
          sourcePeerId: "-100123456",
          sourceAccessHash: "987654321",
          documentId: "7654322",
          size: 4096,
          mimeType: "application/pdf",
          fileName: "novel.pdf",
        },
        {
          messageId: 503,
          sourcePeerId: "-100123456",
          sourceAccessHash: "987654321",
          documentId: "7654323",
          size: 8192,
          mimeType: "application/epub+zip",
          fileName: "novel.epub",
        },
      ],
    };

    const result = await persistPrivateTelegramSourceMappings(env, "document", documentPage);
    expect(result).toEqual({ saved: 2, metadataSaved: true });
    expect(state.sourceMappings.get("document:-100123456:502")).toMatchObject({
      media_kind: "document",
      document_id: "7654322",
      mime_type: "application/pdf",
      file_name: "novel.pdf",
    });
    expect(state.sourceMappings.get("document:-100123456:503")).toMatchObject({
      media_kind: "document",
      document_id: "7654323",
      mime_type: "application/epub+zip",
      file_name: "novel.epub",
    });
  });

  it("accepts the Supabase sb_secret key when the legacy service-role variable is unset", async () => {
    const secretOnlyEnv = {
      ...env,
      SUPABASE_SECRET_KEY: "sb_secret_test_key",
      SUPABASE_SERVICE_ROLE_KEY: "",
    };
    const result = await persistPrivateTelegramSourceMappings(secretOnlyEnv, "audio", page);
    expect(result).toEqual({ saved: 1, metadataSaved: true });
    expect(state.calls.privateMappingApiKeys).toContain("sb_secret_test_key");
    expect(state.calls.privateMappingAuthorization).toContain("");
  });

  it("falls back to Phase 3 mapping columns when Phase 4 metadata columns are absent", async () => {
    state.mappingSchemaMode = "phase3-only";
    const result = await persistPrivateTelegramSourceMappings(env, "audio", page);
    expect(result).toEqual({ saved: 1, metadataSaved: false });
    expect(state.sourceMappings.get("audio:-100123456:501")).toMatchObject({
      source_access_hash: "987654321",
    });
    expect(state.sourceMappings.get("audio:-100123456:501")).not.toHaveProperty("document_id");
  });

  it("removes account-scoped access hashes from the browser scan payload", () => {
    const safe = sanitizeTelegramScanMessages(page.messages);
    expect(safe).toHaveLength(1);
    expect(safe[0]).not.toHaveProperty("sourceAccessHash");
    expect(safe[0]).toMatchObject({ messageId: 501, sourcePeerId: "-100123456" });
  });
});

describe("Request correlation headers", () => {
  it("exposes a request ID and Server-Timing for media-ticket responses", () => {
    const headers = new Headers({
      "Access-Control-Expose-Headers": "Content-Type, ETag",
    });
    applyRequestCorrelationHeaders(headers, "req-ticket-123", ORIGIN);
    expect(headers.get("X-HJ-Request-ID")).toBe("req-ticket-123");
    expect(headers.get("Server-Timing")).toBe('hj;desc="req-ticket-123"');
    expect(headers.get("Timing-Allow-Origin")).toBe(ORIGIN);
    expect(headers.get("Access-Control-Expose-Headers")).toContain("X-HJ-Request-ID");
    expect(headers.get("Access-Control-Expose-Headers")).toContain("Server-Timing");
    expect(headers.get("Access-Control-Expose-Headers")).toContain("ETag");
  });
});

describe("R2 media response correlation", () => {
  it("exposes the same request ID in successful R2 response headers and structured logs", () => {
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      const headers = mediaHeadersByKind({
        indexed: {
          telegram_message_id: 901,
          file_name: "episode-901.m4a",
          mime_type: "audio/mp4",
        },
        kind: "audio",
        totalSize: 10,
        range: { partial: true, start: 2, end: 4, length: 3 },
        etag: '"r2-test"',
        source: "r2-cache",
        chunked: false,
        origin: ORIGIN,
        env,
        playbackTraceId: "trace_901_abcdefgh",
      });
      const requestId = headers.get("X-HJ-Request-ID");
      expect(requestId).toMatch(/^[0-9a-f-]{36}$/i);
      expect(headers.get("Server-Timing")).toContain(requestId);
      expect(headers.get("Timing-Allow-Origin")).toBe(ORIGIN);
      expect(headers.get("X-HJ-Playback-Trace-ID")).toBe("trace_901_abcdefgh");
      expect(headers.get("Access-Control-Expose-Headers")).toContain("X-HJ-Request-ID");
      const matchingLog = logSpy.mock.calls
        .map(([line]) => {
          try { return JSON.parse(line); } catch { return null; }
        })
        .find((entry) => entry?.event === "r2_media_response" && entry.requestId === requestId);
      expect(matchingLog).toMatchObject({
        event: "r2_media_response",
        requestId,
        playbackTraceId: "trace_901_abcdefgh",
        kind: "audio",
        messageId: 901,
        rangeStart: 2,
        rangeLength: 3,
      });
    } finally {
      logSpy.mockRestore();
    }
  });
});

describe("Sanitized media error correlation", () => {
  it("exposes and logs the same bounded request ID for failed media responses", async () => {
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      const response = await request("/audio/message/not-a-number", {
        headers: { Origin: ORIGIN },
      });
      expect(response.status).toBe(400);
      await expect(response.json()).resolves.toMatchObject({ error: "INVALID_MESSAGE_ID" });
      const requestId = response.headers.get("X-HJ-Request-ID");
      expect(requestId).toMatch(/^[0-9a-f-]{36}$/i);
      expect(response.headers.get("X-HJ-Media-Error-Code")).toBe("INVALID_MESSAGE_ID");
      expect(response.headers.get("Server-Timing")).toContain(requestId);
      expect(response.headers.get("Access-Control-Expose-Headers")).toContain("X-HJ-Request-ID");
      expect(response.headers.get("Access-Control-Expose-Headers")).toContain("X-HJ-Media-Error-Code");
      expect(response.headers.get("Timing-Allow-Origin")).toBe(ORIGIN);

      const matchingLog = logSpy.mock.calls
        .map(([line]) => {
          try { return JSON.parse(line); } catch { return null; }
        })
        .find((entry) => entry?.event === "media_error_response" && entry.requestId === requestId);
      expect(matchingLog).toMatchObject({
        service: "hj-telegram-streaming",
        event: "media_error_response",
        requestId,
        errorCode: "INVALID_MESSAGE_ID",
        status: 400,
      });
    } finally {
      logSpy.mockRestore();
    }
  });
});

describe("Phase 3 Cloudflare streaming worker", () => {

describe("Phase 3 admin channel scan contract", () => {
  it("rejects anonymous and non-admin channel scan requests", async () => {
    const anonymous = await request("/telegram/scan?source=@HJStories");
    expect(anonymous.status).toBe(401);
    await expect(anonymous.json()).resolves.toMatchObject({ error: "UNAUTHORIZED" });

    const nonAdmin = await request("/telegram/scan?source=@HJStories", {
      headers: { Authorization: "Bearer regular-user" },
    });
    expect(nonAdmin.status).toBe(403);
    await expect(nonAdmin.json()).resolves.toMatchObject({ error: "FORBIDDEN" });
  });

  it("validates channel sources and bounded cursors before the MTProto gate", async () => {
    const invalidSource = await request("/telegram/scan?source=https://example.com/channel", {
      headers: { Authorization: "Bearer admin" },
    });
    expect(invalidSource.status).toBe(400);
    await expect(invalidSource.json()).resolves.toMatchObject({ error: "INVALID_TELEGRAM_CHANNEL_SOURCE" });

    const invalidCursor = await request("/telegram/scan?source=https://t.me/HJStories&offset_id=-1", {
      headers: { Authorization: "Bearer admin" },
    });
    expect(invalidCursor.status).toBe(400);
    await expect(invalidCursor.json()).resolves.toMatchObject({ error: "INVALID_TELEGRAM_SCAN_CURSOR" });
  });

  it("returns an explicit MTProto readiness gate without querying or writing episode data", async () => {
    const response = await request("/telegram/scan?source=https://t.me/HJStories&limit=100", {
      headers: { Authorization: "Bearer admin" },
    });
    expect(response.status).toBe(503);
    const payload = await response.json();
    expect(payload).toMatchObject({ error: "MTPROTO_CONFIG_MISSING" });
    expect(payload).not.toHaveProperty("liveScanVerified");
    expect(state.calls.getFile).toBe(0);
    expect(state.calls.sendDocument).toBe(0);
  });
});

describe("Phase 3 channel-pinned playback guard", () => {
  it("uses the original source peer and refuses to fall back to message-ID-only playback", async () => {
    state.media.get("audio:101").policy.telegram_source_peer_id = "-100123456";
    state.sourceMappings.set("audio:-100123456:101", { source_access_hash: "987654" });
    const response = await request("/audio/message/101?source_peer_id=-100123456", {
      headers: { Origin: ORIGIN },
    });
    expect(response.status).toBe(503);
    await expect(response.json()).resolves.toMatchObject({
      error: "MTPROTO_CONFIG_MISSING",
    });
    expect(state.calls.getFile).toBe(0);
    expect(state.calls.privateMappingApiKeys).toContain(env.SUPABASE_SERVICE_ROLE_KEY);
    expect(state.calls.privateMappingApiKeys).not.toContain(env.SUPABASE_ANON_KEY);
  });

  it("rejects malformed source peer IDs before attempting media access", async () => {
    const response = await request("/video/message/202?source_peer_id=202", {
      headers: { Origin: ORIGIN },
    });
    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({
      error: "INVALID_TELEGRAM_SOURCE_PEER_ID",
    });
    expect(state.calls.getFile).toBe(0);
  });

  it("binds protected source-pinned tickets to the original Telegram peer ID", async () => {
    state.media.get("audio:101").policy.telegram_source_peer_id = "-100123456";
    state.media.get("audio:101").policy.access_type = "premium";
    state.media.get("audio:101").policy.telegram_source_access_hash = "987654";
    const response = await request("/media-ticket/audio/message/101?source_peer_id=-100123456", {
      headers: { Origin: ORIGIN, Authorization: "Bearer admin", "User-Agent": "HJ-Test/1.0" },
    });
    expect(response.status).toBe(200);
    const payload = await response.json();
    expect(payload.url).toContain("source_peer_id=-100123456");
    expect(payload.url).toContain("ticket=");
  });
});

  it("keeps legacy media-index lookup inside HJ Web Supabase only", async () => {
    const response = await request("/audio/message/101");
    expect(response.status).toBe(200);
    const urls = vi.mocked(fetch).mock.calls.map(([url]) => String(url));
    const indexUrl = urls.find((url) => url.includes("/rest/v1/telegram_media_index"));
    expect(indexUrl).toBeTruthy();
    expect(indexUrl).toContain(String(env.SUPABASE_URL));
    expect(indexUrl).not.toContain("tvnxwzrergujgvzvvlim.supabase.co");
  });

  it("uses sb_secret credentials for legacy streaming-source reads without a Bearer JWT", async () => {
    const secretOnlyEnv = new Proxy(env, {
      get(target, property) {
        if (property === "SUPABASE_SECRET_KEY") return "sb_secret_test_key";
        if (property === "SUPABASE_SERVICE_ROLE_KEY") return "";
        return Reflect.get(target, property);
      },
    });
    const response = await worker.fetch(
      new Request("https://worker.test/audio/message/101", { headers: { Origin: ORIGIN } }),
      secretOnlyEnv
    );
    expect(response.status).toBe(200);
    expect(await readText(response)).toBe("0123456789ABCDEFGHIJ");
    expect(state.calls.streamingMediaReadApiKeys).toContain("sb_secret_test_key");
    expect(state.calls.streamingMediaReadAuthorization).toContain("");
  });

  it("does R2 MISS -> Telegram -> R2 and then HIT, including Range/seek/HEAD/416", async () => {
    const first = await request("/audio/message/101", {
      headers: { Origin: ORIGIN, "User-Agent": "HJ-Test/1.0" },
    });
    expect(first.status).toBe(200);
    expect(await readText(first)).toBe("0123456789ABCDEFGHIJ");
    expect(state.calls.getFile).toBe(1);
    expect(state.calls.file).toBe(1);

    const second = await request("/audio/message/101", {
      headers: { Origin: ORIGIN, "User-Agent": "HJ-Test/1.0" },
    });
    expect(second.status).toBe(200);
    expect(await readText(second)).toBe("0123456789ABCDEFGHIJ");
    expect(state.calls.getFile).toBe(1);
    expect(state.calls.file).toBe(1);
    expect(second.headers.get("X-HJ-Telegram-Cache")).toBe("HIT");

    const range = await request("/audio/message/101", {
      headers: {
        Origin: ORIGIN,
        "User-Agent": "HJ-Test/1.0",
        Range: "bytes=5-9",
      },
    });
    expect(range.status).toBe(206);
    expect(range.headers.get("Content-Range")).toBe("bytes 5-9/20");
    expect(range.headers.get("Content-Length")).toBe("5");
    expect(await readText(range)).toBe("56789");
    expect(state.calls.getFile).toBe(1);

    const seek = await request("/audio/message/101", {
      headers: {
        Origin: ORIGIN,
        Range: "bytes=15-",
      },
    });
    expect(seek.status).toBe(206);
    expect(await readText(seek)).toBe("FGHIJ");

    const head = await request("/audio/message/101", {
      method: "HEAD",
      headers: { Origin: ORIGIN },
    });
    expect(head.status).toBe(200);
    expect(head.headers.get("Content-Length")).toBe("20");
    expect(await head.text()).toBe("");

    const unsat = await request("/audio/message/101", {
      headers: {
        Origin: ORIGIN,
        Range: "bytes=999-1000",
      },
    });
    expect(unsat.status).toBe(416);
    expect(unsat.headers.get("Content-Range")).toBe("bytes */20");
  });

  it("supports OPTIONS and all three final media routes", async () => {
    const options = await request("/audio/message/101", {
      method: "OPTIONS",
      headers: {
        Origin: ORIGIN,
        "Access-Control-Request-Method": "GET",
      },
    });
    expect(options.status).toBe(204);
    expect(options.headers.get("Access-Control-Allow-Origin")).toBe(ORIGIN);

    const video = await request("/video/message/202", {
      headers: { Origin: ORIGIN },
    });
    expect(video.status).toBe(200);
    expect(await readText(video)).toBe("VIDEO-202!");

    const document = await request("/document/message/303", {
      headers: { Origin: ORIGIN },
    });
    expect(document.status).toBe(200);
    expect(document.headers.get("Content-Type")).toBe("application/pdf");
    expect(await readText(document)).toBe("%PDF-303!!");

    const epub = await request("/document/message/304", {
      headers: { Origin: ORIGIN },
    });
    expect(epub.status).toBe(200);
    expect(epub.headers.get("Content-Type")).toBe("application/epub+zip");
    expect(await epub.arrayBuffer()).toHaveProperty("byteLength", 8);
  });

  it("does not expose full protected Telegram documents through an unconfigured preview route", async () => {
    const response = await request("/document/preview/message/303", {
      headers: { Origin: ORIGIN },
    });
    expect(response.status).toBe(501);
    const payload = await response.json();
    expect(payload.error).toBe("DOCUMENT_PREVIEW_NOT_CONFIGURED");
    expect(payload.detail).toMatch(/preview derivative has not been configured/i);
  });

  it("allows only valid HTTPS Cloudflare Pages preview deployment origins", async () => {
    for (const previewOrigin of [
      "https://26e31719.hj-groups-web.pages.dev",
      "https://feat-hj-ui-refresh-20261219.hj-groups-web.pages.dev",
    ]) {
      const allowed = await worker.fetch(
        new Request("https://worker.test/audio/message/101", {
          method: "OPTIONS",
          headers: {
            Origin: previewOrigin,
            "Access-Control-Request-Method": "GET",
          },
        }),
        env
      );
      expect(allowed.status).toBe(204);
      expect(allowed.headers.get("Access-Control-Allow-Origin")).toBe(previewOrigin);
    }

    for (const rejectedOrigin of [
      "http://26e31719.hj-groups-web.pages.dev",
      "https://-invalid.hj-groups-web.pages.dev",
      "https://invalid-.hj-groups-web.pages.dev",
      "https://bad..branch.hj-groups-web.pages.dev",
      "https://26e31719.hj-groups-web.pages.dev.attacker.test",
      "https://evil.hj-groups-web.pages.dev.attacker.test",
    ]) {
      const response = await worker.fetch(
        new Request("https://worker.test/audio/message/101", {
          method: "OPTIONS",
          headers: {
            Origin: rejectedOrigin,
            "Access-Control-Request-Method": "GET",
          },
        }),
        env
      );
      expect(response.status).toBe(204);
      expect(response.headers.get("Access-Control-Allow-Origin")).toBeNull();
    }
  });

  it("rejects the retired Voroa origin even while its stale binding remains configured", async () => {
    const retiredOrigin = "https://hj-groups-website.getvoroa.com";
    const response = await worker.fetch(
      new Request("https://worker.test/audio/message/101", {
        method: "OPTIONS",
        headers: {
          Origin: retiredOrigin,
          "Access-Control-Request-Method": "GET",
        },
      }),
      { ...env, CORS_ALLOWED_ORIGINS: retiredOrigin }
    );
    expect(response.status).toBe(204);
    expect(response.headers.get("Access-Control-Allow-Origin")).toBeNull();
  });

  it("fails safely for missing media and oversized source without chunks", async () => {
    const missing = await request("/audio/message/9999", {
      headers: { Origin: ORIGIN },
    });
    expect(missing.status).toBe(404);

    const oversized = await request("/audio/message/404", {
      headers: { Origin: ORIGIN },
    });
    expect(oversized.status).toBe(413);
    await expect(oversized.json()).resolves.toMatchObject({
      error: "TELEGRAM_FILE_TOO_LARGE",
      hint: "needs_split",
    });
    expect(state.calls.getFile).toBe(0);
  });

  it("requires a device identity before allocating a playback session", async () => {
    const response = await request("/listener/start?kind=audio&messageId=101", {
      method: "POST",
      headers: {
        Origin: ORIGIN,
        "CF-Connecting-IP": "198.51.100.212",
        "User-Agent": "HJ test browser",
      },
    });
    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({ error: "PLAYBACK_DEVICE_ID_REQUIRED" });
  });

  it("correlates a successful media-ticket route response with its structured log", async () => {
    state.media.get("audio:101").policy.access_type = "premium";
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      const response = await request("/media-ticket/audio/message/101", {
        headers: {
          Origin: ORIGIN,
          Authorization: "Bearer user-1",
          "User-Agent": "HJ-Phone/1",
        },
      });

      expect(response.status).toBe(200);
      const requestId = response.headers.get("X-HJ-Request-ID");
      expect(requestId).toMatch(/^[0-9a-f-]{36}$/i);
      expect(response.headers.get("Server-Timing")).toContain(requestId);
      expect(response.headers.get("Access-Control-Expose-Headers")).toContain("X-HJ-Request-ID");

      const matchingLog = logSpy.mock.calls
        .map(([line]) => {
          try { return JSON.parse(line); } catch { return null; }
        })
        .find((entry) => entry?.event === "media_ticket_response" && entry.requestId === requestId);
      expect(matchingLog).toMatchObject({
        event: "media_ticket_response",
        requestId,
        kind: "audio",
        messageId: 101,
        status: 200,
      });
    } finally {
      logSpy.mockRestore();
    }
  });

  it("correlates a rejected media-ticket route response with its structured log", async () => {
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      const response = await request("/media-ticket/audio/message/101?source_peer_id=invalid", {
        headers: { Origin: ORIGIN },
      });

      expect(response.status).toBe(400);
      await expect(response.json()).resolves.toMatchObject({
        error: "INVALID_TELEGRAM_SOURCE_PEER_ID",
      });
      const requestId = response.headers.get("X-HJ-Request-ID");
      expect(requestId).toMatch(/^[0-9a-f-]{36}$/i);
      expect(response.headers.get("Server-Timing")).toContain(requestId);

      const matchingLog = logSpy.mock.calls
        .map(([line]) => {
          try { return JSON.parse(line); } catch { return null; }
        })
        .find((entry) => entry?.event === "media_ticket_response" && entry.requestId === requestId);
      expect(matchingLog).toMatchObject({
        event: "media_ticket_response",
        requestId,
        kind: "audio",
        messageId: 101,
        status: 400,
      });
    } finally {
      logSpy.mockRestore();
    }
  });

  it("preserves ticket expiry, user binding, user-agent binding and protected access", async () => {
    state.media.get("audio:101").policy.access_type = "premium";

    const ticketResponse = await request(
      "/media-ticket/audio/message/101",
      {
        headers: {
          Origin: ORIGIN,
          Authorization: "Bearer user-1",
          "User-Agent": "HJ-Phone/1",
        },
      }
    );
    expect(ticketResponse.status).toBe(200);
    const ticketPayload = await ticketResponse.json();
    const ticketUrl = new URL(ticketPayload.url);

    const valid = await request(
      ticketUrl.pathname + ticketUrl.search,
      {
        headers: {
          Origin: ORIGIN,
          "User-Agent": "HJ-Phone/1",
        },
      }
    );
    expect(valid.status).toBe(200);

    const wrongUa = await request(
      ticketUrl.pathname + ticketUrl.search,
      {
        headers: {
          Origin: ORIGIN,
          "User-Agent": "HJ-Phone/2",
        },
      }
    );
    expect(wrongUa.status).toBe(401);

    const wrongUser = await request(
      ticketUrl.pathname + ticketUrl.search,
      {
        headers: {
          Origin: ORIGIN,
          Authorization: "Bearer user-2",
          "User-Agent": "HJ-Phone/1",
        },
      }
    );
    expect(wrongUser.status).toBe(403);

    const unauth = await request("/audio/message/101", {
      headers: {
        Origin: ORIGIN,
        "User-Agent": "HJ-Phone/1",
      },
    });
    expect(unauth.status).toBe(401);

    const expiredTicket = await makeExpiredTicket("user-1", "HJ-Phone/1");
    const expired = await request(
      "/audio/message/101?ticket=" +
      encodeURIComponent(expiredTicket),
      {
        headers: {
          Origin: ORIGIN,
          "User-Agent": "HJ-Phone/1",
        },
      }
    );
    expect(expired.status).toBe(401);
  });

  it("detects corrupted direct R2 cache and recreates it after deletion", async () => {
    const first = await request("/audio/message/101");
    expect(first.status).toBe(200);
    await first.arrayBuffer();

    const descriptor = await buildMediaDescriptor(
      "audio",
      101,
      state.media.get("audio:101").index,
      state.media.get("audio:101").policy
    );
    const key = await getOnlyCacheKey("streaming-cache/media/audio");

    await env.MEDIA_CACHE.put(key, "bad-cache", {
      httpMetadata: { contentType: "audio/mp4" },
      customMetadata: {
        complete: "1",
        kind: "audio",
        messageId: "101",
        contentId: "1",
        sourceIdentity: descriptor.sourceIdentity,
        sourceSize: "20",
        mimeType: "audio/mp4",
        fileUniqueId: descriptor.fileUniqueId,
        version: descriptor.version,
      },
    });

    const repaired = await request("/audio/message/101");
    expect(repaired.status).toBe(200);
    expect(await readText(repaired)).toBe("0123456789ABCDEFGHIJ");
    expect(state.calls.getFile).toBe(2);

    await env.MEDIA_CACHE.delete(key);
    const recreated = await request("/audio/message/101");
    expect(recreated.status).toBe(200);
    expect(await readText(recreated)).toBe("0123456789ABCDEFGHIJ");
    expect(state.calls.getFile).toBe(3);
  });

  it("plays chunked media as one logical file, including boundary ranges and last-chunk seek", async () => {
    const rows = await makeChunkRows(1);
    state.chunks.set(1, rows);
    state.media.get("audio:101").index.file_size = 20;

    for (const row of rows) {
      state.fileMap.set(row.telegram_file_id, {
        size: row.size,
        body: new TextEncoder().encode(row.value),
        path: "source/" + row.telegram_file_id,
      });
    }

    const full = await request("/audio/message/101", {
      headers: { Origin: ORIGIN },
    });
    expect(full.status).toBe(200);
    expect(full.headers.get("Content-Length")).toBe("20");
    expect(await readText(full)).toBe("ABCDEFGHIJklmnopqrst");
    expect(state.calls.getFile).toBe(2);

    const boundary = await request("/audio/message/101", {
      headers: {
        Origin: ORIGIN,
        Range: "bytes=8-12",
      },
    });
    expect(boundary.status).toBe(206);
    expect(boundary.headers.get("Content-Range")).toBe("bytes 8-12/20");
    expect(await readText(boundary)).toBe("IJklm");
    expect(state.calls.getFile).toBe(2);

    const last = await request("/audio/message/101", {
      headers: {
        Origin: ORIGIN,
        Range: "bytes=18-19",
      },
    });
    expect(last.status).toBe(206);
    expect(await readText(last)).toBe("st");
    expect(state.calls.getFile).toBe(2);
  });

  it("fetches only the chunk(s) needed for a ranged request and verifies chunk cache integrity", async () => {
    const rows = await makeChunkRows(5);
    state.chunks.set(5, rows);
    state.media.set("audio:505", {
      index: {
        storage_chat_id: 12345,
        telegram_message_id: 505,
        media_kind: "audio",
        file_id: "unused",
        file_unique_id: "uid-a505",
        file_name: "episode-505.m4a",
        mime_type: "audio/mp4",
        file_size: 24,
        updated_at: "2026-10-08T00:00:00Z",
      },
      policy: {
        id: 5,
        story_id: 10,
        access_type: "free",
        available: true,
        episode_number: 505,
        number: 505,
      },
      body: new Uint8Array(),
    });

    for (const row of rows) {
      state.fileMap.set(row.telegram_file_id, {
        size: row.size,
        body: new TextEncoder().encode(row.value),
        path: "source/" + row.telegram_file_id,
      });
    }

    const middle = await request("/audio/message/505", {
      headers: {
        Origin: ORIGIN,
        Range: "bytes=9-11",
      },
    });
    expect(middle.status).toBe(206);
    expect(await readText(middle)).toBe("bbb");
    expect(state.calls.getFile).toBe(1);

    const middleKey = (await env.MEDIA_CACHE.list({
      prefix: "streaming-cache/chunk/5/1",
    })).objects[0]?.key;
    expect(middleKey).toBeTruthy();

    await env.MEDIA_CACHE.put(middleKey, "x", {
      httpMetadata: { contentType: "audio/mp4" },
      customMetadata: { complete: "1" },
    });

    const repaired = await request("/audio/message/505", {
      headers: {
        Origin: ORIGIN,
        Range: "bytes=9-11",
      },
    });
    expect(repaired.status).toBe(206);
    expect(await readText(repaired)).toBe("bbb");
    expect(state.calls.getFile).toBe(2);
  });

  it("fails safely when a declared chunk cannot be fetched from Telegram", async () => {
    const rows = await makeChunkRows(1);
    rows[0].telegram_file_id = "missing-telegram-chunk";
    state.chunks.set(1, rows);

    const response = await request("/audio/message/101", {
      headers: { Origin: ORIGIN },
    });
    expect(response.status).toBe(502);
    await expect(response.json()).resolves.toMatchObject({
      error: "TELEGRAM_CHUNK_DOWNLOAD_FAILED",
    });
    expect(state.calls.getFile).toBe(1);
  });

  it("rejects malformed or missing chunk metadata instead of fetching an unsafe source", async () => {
    state.chunks.set(1, [
      {
        episode_id: 1,
        idx: 0,
        telegram_file_id: "",
        file_unique_id: "bad",
        size: 10,
        sha256: "0".repeat(64),
      },
    ]);

    const response = await request("/audio/message/101");
    expect(response.status).toBe(422);
    await expect(response.json()).resolves.toMatchObject({
      error: "EPISODE_CHUNKS_INVALID",
    });
    expect(state.calls.getFile).toBe(0);
  });
});


describe("verified streaming_media_sources and Telegram admin upload", () => {
  it("uploads one authenticated part, stores Telegram IDs plus SHA-256, and serves it through the new mapping table", async () => {
    const bytes = new TextEncoder().encode("new-audio-part");
    const form = new FormData();
    form.set("file", new File([bytes], "new-episode.mp3", { type: "audio/mpeg" }));
    form.set("media_kind", "audio");
    form.set("content_kind", "audio");
    form.set("source_group", "uploadgroup01");
    form.set("part_index", "0");
    form.set("part_count", "1");
    form.set("assembled_file_size", String(bytes.byteLength));
    form.set("file_name", "new-episode.mp3");
    form.set("mime_type", "audio/mpeg");

    const uploaded = await request("/admin/media/upload", {
      method: "POST",
      headers: { Origin: ORIGIN, Authorization: "Bearer admin" },
      body: form,
    });
    expect(uploaded.status).toBe(201);
    const payload = await uploaded.json();
    expect(payload).toMatchObject({
      ok: true,
      partIndex: 0,
      partCount: 1,
      reused: false,
    });
    expect(payload.telegramMessageId).toBeGreaterThan(0);
    expect(state.calls.sendDocument).toBe(1);
    expect(state.streamingSources).toHaveLength(1);
    expect(state.streamingSources[0]).toMatchObject({
      source_group: "uploadgroup01",
      media_kind: "audio",
      part_index: 0,
      part_count: 1,
      original_telegram_message_id: payload.telegramMessageId,
      source_telegram_message_id: payload.sourceMessageId,
      file_size: bytes.byteLength,
      assembled_file_size: bytes.byteLength,
      sha256: await sha256Hex(bytes),
    });

    state.media.set("audio:" + payload.telegramMessageId, {
      index: {
        storage_chat_id: 12345,
        telegram_message_id: payload.telegramMessageId,
        media_kind: "audio",
        file_id: state.streamingSources[0].file_id,
        file_unique_id: state.streamingSources[0].file_unique_id,
        file_name: "new-episode.mp3",
        mime_type: "audio/mpeg",
        file_size: bytes.byteLength,
        updated_at: "2026-12-03T00:00:00Z",
      },
      policy: {
        id: 91,
        story_id: 10,
        access_type: "free",
        available: true,
        episode_number: 1,
        number: 1,
      },
      body: bytes,
    });

    const head = await request("/audio/message/" + payload.telegramMessageId, {
      method: "HEAD",
      headers: { Origin: ORIGIN, Range: "bytes=0-1" },
    });
    expect(head.status).toBe(206);
    expect(head.headers.get("Content-Range")).toBe("bytes 0-1/" + bytes.byteLength);
    expect(head.headers.get("Content-Length")).toBe("2");

    const retryForm = new FormData();
    retryForm.set("file", new File([bytes], "new-episode.mp3", { type: "audio/mpeg" }));
    retryForm.set("media_kind", "audio");
    retryForm.set("content_kind", "audio");
    retryForm.set("source_group", "uploadgroup01");
    retryForm.set("part_index", "0");
    retryForm.set("part_count", "1");
    retryForm.set("assembled_file_size", String(bytes.byteLength));
    retryForm.set("file_name", "new-episode.mp3");
    retryForm.set("mime_type", "audio/mpeg");
    const retry = await request("/admin/media/upload", {
      method: "POST",
      headers: { Origin: ORIGIN, Authorization: "Bearer admin" },
      body: retryForm,
    });
    expect(retry.status).toBe(200);
    await expect(retry.json()).resolves.toMatchObject({ reused: true });
    expect(state.calls.sendDocument).toBe(1);
    expect(state.streamingSources).toHaveLength(1);
  });

  it("writes legacy streaming upload mappings with sb_secret credentials and no Bearer JWT", async () => {
    const secretOnlyEnv = new Proxy(env, {
      get(target, property) {
        if (property === "SUPABASE_SECRET_KEY") return "sb_secret_test_key";
        if (property === "SUPABASE_SERVICE_ROLE_KEY") return "";
        return Reflect.get(target, property);
      },
    });
    const bytes = new TextEncoder().encode("secret-key-upload");
    const form = new FormData();
    form.set("file", new File([bytes], "secret-key-episode.mp3", { type: "audio/mpeg" }));
    form.set("media_kind", "audio");
    form.set("content_kind", "audio");
    form.set("source_group", "secretkeygroup01");
    form.set("part_index", "0");
    form.set("part_count", "1");
    form.set("assembled_file_size", String(bytes.byteLength));
    form.set("file_name", "secret-key-episode.mp3");
    form.set("mime_type", "audio/mpeg");
    const response = await worker.fetch(
      new Request("https://worker.test/admin/media/upload", {
        method: "POST",
        headers: { Origin: ORIGIN, Authorization: "Bearer admin" },
        body: form,
      }),
      secretOnlyEnv
    );
    expect(response.status).toBe(201);
    expect(state.calls.streamingMediaWriteApiKeys).toContain("sb_secret_test_key");
    expect(state.calls.streamingMediaWriteAuthorization).toContain("");
  });

  it("denies anonymous and non-admin upload attempts before Telegram", async () => {
    const makeForm = () => {
      const form = new FormData();
      form.set("file", new File([new Uint8Array([1, 2, 3])], "episode.mp3", { type: "audio/mpeg" }));
      form.set("media_kind", "audio");
      form.set("content_kind", "audio");
      form.set("source_group", "uploadgroup02");
      form.set("part_index", "0");
      form.set("part_count", "1");
      form.set("assembled_file_size", "3");
      form.set("file_name", "episode.mp3");
      form.set("mime_type", "audio/mpeg");
      return form;
    };

    const anonymous = await request("/admin/media/upload", {
      method: "POST",
      headers: { Origin: ORIGIN },
      body: makeForm(),
    });
    expect(anonymous.status).toBe(401);

    const nonAdmin = await request("/admin/media/upload", {
      method: "POST",
      headers: { Origin: ORIGIN, Authorization: "Bearer regular-user" },
      body: makeForm(),
    });
    expect(nonAdmin.status).toBe(403);
    expect(state.calls.sendDocument).toBe(0);
  });

  it("reports upload as unavailable until STORAGE_CHAT_ID is configured", async () => {
    const noStorageChat = new Proxy(env, {
      get(target, property) {
        if (property === "STORAGE_CHAT_ID") return "";
        return Reflect.get(target, property);
      },
    });
    const response = await worker.fetch(
      new Request("https://worker.test/telegram/status"),
      noStorageChat
    );
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      uploadConfigured: false,
      uploadMissing: ["STORAGE_CHAT_ID"],
    });
  });

  it("recognizes SUPABASE_SECRET_KEY as the private media-index credential", async () => {
    const secretOnlyEnv = new Proxy(env, {
      get(target, property) {
        if (property === "SUPABASE_SECRET_KEY") return "sb_secret_test_key";
        if (property === "SUPABASE_SERVICE_ROLE_KEY") return "";
        return Reflect.get(target, property);
      },
    });
    const response = await worker.fetch(
      new Request("https://worker.test/telegram/status"),
      secretOnlyEnv
    );
    expect(response.status).toBe(200);
    const payload = await response.json();
    expect(payload).toMatchObject({
      ok: true,
      mediaIndexConfigured: true,
    });
    expect(payload.missing).not.toContain("SUPABASE_SECRET_KEY_OR_SERVICE_ROLE_KEY");
  });

  it("serves multi-part mappings from streaming_media_sources with verified hashes", async () => {
    const totalSize = TELEGRAM_CHUNK_LIMIT_BYTES_FOR_TEST + 1;
    const originalId = 9100;
    const common = {
      content_kind: "audio",
      content_id: 92,
      source_group: "largegroup01",
      part_count: 2,
      media_kind: "audio",
      file_name: "large-episode.mp3",
      mime_type: "audio/mpeg",
      original_telegram_message_id: originalId,
    };
    state.streamingSources = [
      {
        ...common,
        part_index: 0,
        source_telegram_message_id: 9100,
        file_id: "large-part-0",
        file_unique_id: "large-unique-0",
        file_size: TELEGRAM_CHUNK_LIMIT_BYTES_FOR_TEST,
        assembled_file_size: totalSize,
        sha256: "a".repeat(64),
      },
      {
        ...common,
        part_index: 1,
        source_telegram_message_id: 9101,
        file_id: "large-part-1",
        file_unique_id: "large-unique-1",
        file_size: 1,
        assembled_file_size: null,
        sha256: "b".repeat(64),
      },
    ];
    state.media.set("audio:" + originalId, {
      index: {
        storage_chat_id: 12345,
        telegram_message_id: originalId,
        media_kind: "audio",
        file_id: "large-part-0",
        file_unique_id: "large-unique-0",
        file_name: "large-episode.mp3",
        mime_type: "audio/mpeg",
        file_size: totalSize,
        updated_at: "2026-12-03T00:00:00Z",
      },
      policy: {
        id: 92,
        story_id: 10,
        access_type: "free",
        available: true,
        episode_number: 1,
        number: 1,
      },
      body: new Uint8Array(),
    });

    const response = await request("/audio/message/" + originalId, {
      method: "HEAD",
      headers: { Origin: ORIGIN, Range: "bytes=0-1" },
    });
    expect(response.status).toBe(206);
    expect(response.headers.get("Content-Range")).toBe("bytes 0-1/" + totalSize);
    expect(response.headers.get("Content-Length")).toBe("2");
    expect(state.calls.getFile).toBe(0);
  });

  it("rejects streaming_media_sources rows without valid SHA-256 before Telegram access", async () => {
    state.streamingSources = [{
      content_kind: "audio",
      content_id: 93,
      source_group: "invalidgrp01",
      part_index: 0,
      part_count: 1,
      source_telegram_message_id: 9200,
      media_kind: "audio",
      file_id: "invalid-sha-file",
      file_unique_id: "invalid-sha-unique",
      file_name: "invalid.mp3",
      mime_type: "audio/mpeg",
      file_size: 3,
      original_telegram_message_id: 9200,
      assembled_file_size: 3,
      sha256: "not-a-hash",
    }];
    state.media.set("audio:9200", {
      index: {
        storage_chat_id: 12345,
        telegram_message_id: 9200,
        media_kind: "audio",
        file_id: "invalid-sha-file",
        file_unique_id: "invalid-sha-unique",
        file_name: "invalid.mp3",
        mime_type: "audio/mpeg",
        file_size: 3,
        updated_at: "2026-12-03T00:00:00Z",
      },
      policy: {
        id: 93,
        story_id: 10,
        access_type: "free",
        available: true,
        episode_number: 1,
        number: 1,
      },
      body: new Uint8Array([1, 2, 3]),
    });

    const response = await request("/audio/message/9200");
    expect(response.status).toBe(422);
    await expect(response.json()).resolves.toMatchObject({
      error: "STREAMING_MEDIA_SOURCES_INVALID",
    });
    expect(state.calls.getFile).toBe(0);
  });

  it("uploads and reassembles two Telegram parts within the 20-part playback cap", async () => {
    const partSize = TELEGRAM_CHUNK_LIMIT_BYTES_FOR_TEST;
    const assembledSize = partSize + 1;
    const group = "multipartgroup01";
    const firstBytes = new Uint8Array(partSize);
    const lastBytes = new Uint8Array([7]);
    const makeForm = (bytes, name, partIndex) => {
      const form = new FormData();
      form.set("file", new File([bytes], name, { type: "audio/mpeg" }));
      form.set("media_kind", "audio");
      form.set("content_kind", "audio");
      form.set("source_group", group);
      form.set("part_index", String(partIndex));
      form.set("part_count", "2");
      form.set("assembled_file_size", String(assembledSize));
      form.set("file_name", "multipart-episode.mp3");
      form.set("mime_type", "audio/mpeg");
      return form;
    };

    const first = await request("/admin/media/upload", {
      method: "POST",
      headers: { Origin: ORIGIN, Authorization: "Bearer admin" },
      body: makeForm(firstBytes, "multipart-episode.part0.mp3", 0),
    });
    expect(first.status).toBe(201);
    const firstPayload = await first.json();

    const second = await request("/admin/media/upload", {
      method: "POST",
      headers: { Origin: ORIGIN, Authorization: "Bearer admin" },
      body: makeForm(lastBytes, "multipart-episode.part1.mp3", 1),
    });
    expect(second.status).toBe(201);
    const secondPayload = await second.json();

    expect(secondPayload.telegramMessageId).toBe(firstPayload.telegramMessageId);
    expect(state.calls.sendDocument).toBe(2);
    expect(state.streamingSources).toHaveLength(2);
    expect(state.streamingSources.map((row) => row.part_index)).toEqual([0, 1]);
    expect(state.streamingSources.every((row) => /^[a-f0-9]{64}$/.test(row.sha256))).toBe(true);
    expect(state.streamingSources[0].assembled_file_size).toBe(assembledSize);

    state.media.set("audio:" + firstPayload.telegramMessageId, {
      index: {
        storage_chat_id: 12345,
        telegram_message_id: firstPayload.telegramMessageId,
        media_kind: "audio",
        file_id: state.streamingSources[0].file_id,
        file_unique_id: state.streamingSources[0].file_unique_id,
        file_name: "multipart-episode.mp3",
        mime_type: "audio/mpeg",
        file_size: assembledSize,
        updated_at: "2026-12-03T00:00:00Z",
      },
      policy: {
        id: 94,
        story_id: 10,
        access_type: "free",
        available: true,
        episode_number: 1,
        number: 1,
      },
      body: new Uint8Array(),
    });

    const head = await request("/audio/message/" + firstPayload.telegramMessageId, {
      method: "HEAD",
      headers: { Origin: ORIGIN, Range: "bytes=0-1" },
    });
    expect(head.status).toBe(206);
    expect(head.headers.get("Content-Range")).toBe("bytes 0-1/" + assembledSize);
    expect(head.headers.get("Content-Length")).toBe("2");
  });
});


async function makeExpiredTicket(userId, userAgent) {
  const payload = {
    kind: "audio",
    messageId: 101,
    userId,
    ua: await base64Sha256(userAgent),
    exp: Date.now() - 60_000,
  };

  const encoded = base64Url(
    new TextEncoder().encode(JSON.stringify(payload))
  );
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode("phase3-test-secret"),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const signature = await crypto.subtle.sign(
    "HMAC",
    key,
    new TextEncoder().encode(encoded)
  );

  return encoded + "." + base64Url(signature);
}

async function base64Sha256(value) {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(String(value))
  );
  return base64Url(digest);
}

function base64Url(bytes) {
  let binary = "";
  for (const byte of new Uint8Array(bytes)) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary)
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/g, "");
}


describe("Phase 4 MTProto on-demand R2 cache", () => {
  const sourcePeerId = "-100123456";

  function policy(messageId, overrides = {}) {
    return {
      id: 900 + Number(messageId),
      telegram_source_access_hash: "987654321",
      telegram_source_document_id: "7654321",
      telegram_source_file_size: 10,
      telegram_source_mime_type: "audio/mpeg",
      telegram_source_file_name: "track.mp3",
      ...overrides,
    };
  }

  function resolverFor(bytes, overrides = {}) {
    const client = {
      disconnect: vi.fn(async () => {}),
      iterDownload: vi.fn(async function* () {
        const chunks = overrides.chunks || [bytes];
        for (const chunk of chunks) yield chunk;
      }),
    };
    const document = {
      id: overrides.documentId || "7654321",
      size: overrides.documentSize || bytes.byteLength,
      mimeType: "audio/mpeg",
      attributes: Object.prototype.hasOwnProperty.call(overrides, "fileName")
        ? (overrides.fileName ? [{ className: "DocumentAttributeFilename", fileName: overrides.fileName }] : [])
        : [{ className: "DocumentAttributeFilename", fileName: "track.mp3" }],
    };
    const message = {
      id: overrides.messageId || 901,
      file: { size: overrides.fileSize || bytes.byteLength },
      media: { document },
    };
    return {
      client,
      message,
      resolver: vi.fn(async () => ({ client, message, ownsClient: true })),
    };
  }

  async function serve(messageId, row, resolver, init = {}) {
    const traceQuery = init.traceId ? "&hj_trace_id=" + encodeURIComponent(init.traceId) : "";
    const request = new Request("https://worker.test/audio/message/" + messageId + "?source_peer_id=" + sourcePeerId + traceQuery, {
      headers: { Origin: ORIGIN, ...(init.headers || {}) },
      method: init.method || "GET",
    });
    return serveMtprotoMediaFromR2(request, env, "audio", messageId, sourcePeerId, row, ORIGIN, resolver);
  }

  it("routes source-pinned HEAD through saved metadata without a Telegram connection", async () => {
    const response = await request("/audio/message/907?source_peer_id=-100123456", {
      method: "HEAD",
      headers: { Origin: ORIGIN },
    });
    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Length")).toBe("10");
    expect(response.headers.get("X-HJ-Telegram-Cache")).toBe("MISS");
    expect(state.calls.getFile).toBe(0);
    expect(state.calls.file).toBe(0);
    expect(await response.text()).toBe("");
  });

  it("uses safe inferred filenames when Telegram metadata omits a filename", async () => {
    const bytes = new TextEncoder().encode("abcdefghij");
    const fake = resolverFor(bytes, { messageId: 910, fileName: "" });
    const response = await serve(910, policy(910, { telegram_source_file_name: "" }), fake.resolver);
    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Disposition")).toContain("audio.m4a");
    expect(await readText(response)).toBe("abcdefghij");
    expect(fake.resolver).toHaveBeenCalledTimes(1);
  });

  it("streams cold R2 misses directly from MTProto and preserves byte ranges without full-file cache writes", async () => {
    const bytes = new TextEncoder().encode("abcdefghij");
    const firstFake = resolverFor(bytes);
    const first = await serve(901, policy(901), firstFake.resolver);
    expect(first.status).toBe(200);
    expect(first.headers.get("X-HJ-Telegram-Source")).toBe("mtproto-channel");
    expect(first.headers.get("X-HJ-Telegram-Cache")).toBeNull();
    expect(first.headers.get("X-HJ-Request-ID")).toMatch(/^[0-9a-f-]{36}$/i);
    expect(first.headers.get("Server-Timing")).toContain(first.headers.get("X-HJ-Request-ID"));
    expect(await readText(first)).toBe("abcdefghij");
    expect(firstFake.resolver).toHaveBeenCalledTimes(1);
    expect(firstFake.client.disconnect).toHaveBeenCalledTimes(1);

    const rangeFake = resolverFor(bytes);
    const range = await serve(901, policy(901), rangeFake.resolver, {
      headers: { Range: "bytes=2-4" },
    });
    expect(range.status).toBe(206);
    expect(range.headers.get("Content-Range")).toBe("bytes 2-4/10");
    expect(range.headers.get("X-HJ-Telegram-Source")).toBe("mtproto-channel");
    expect(await readText(range)).toBe("cde");
    expect(rangeFake.resolver).toHaveBeenCalledTimes(1);

    const headResolver = vi.fn(async () => {
      throw new Error("HEAD cache miss must not connect to Telegram");
    });
    const head = await serve(901, policy(901), headResolver, { method: "HEAD" });
    expect(head.status).toBe(200);
    expect(head.headers.get("Content-Length")).toBe("10");
    expect(head.headers.get("X-HJ-Telegram-Cache")).toBe("MISS");
    expect(await head.text()).toBe("");
    expect(headResolver).not.toHaveBeenCalled();
  });

  it("does not let a cached premium episode bypass entitlement checks", async () => {
    const bytes = new TextEncoder().encode("abcdefghij");
    const fake = resolverFor(bytes, { messageId: 908 });
    const row = {
      ...state.media.get("audio:908").policy,
      telegram_source_access_hash: "987654321",
      telegram_source_document_id: "7654321",
      telegram_source_file_size: 10,
      telegram_source_mime_type: "audio/mpeg",
      telegram_source_file_name: "track.mp3",
    };
    const seeded = await serveMtprotoMediaFromR2(
      new Request("https://worker.test/audio/message/908?source_peer_id=-100123456"),
      env,
      "audio",
      908,
      sourcePeerId,
      row,
      ORIGIN,
      fake.resolver
    );
    expect(seeded.status).toBe(200);
    const cached = await env.MEDIA_CACHE.list({ prefix: "streaming-cache/mtproto-media/audio/" });
    expect(cached.objects.some((object) => object.key.includes("987654321"))).toBe(false);

    const denied = await request("/audio/message/908?source_peer_id=-100123456", {
      headers: { Origin: ORIGIN },
    });
    expect(denied.status).toBe(401);
    expect(state.calls.getFile).toBe(0);
  });

  it("answers HEAD on an R2 miss without opening an MTProto session", async () => {
    const resolver = vi.fn(async () => {
      throw new Error("HEAD cache miss must not connect to Telegram");
    });
    const response = await serve(902, policy(902), resolver, { method: "HEAD" });
    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Length")).toBe("10");
    expect(response.headers.get("X-HJ-Telegram-Cache")).toBe("MISS");
    expect(resolver).not.toHaveBeenCalled();
  });

  it("rejects stale Telegram document identity and disconnects the source client", async () => {
    const bytes = new TextEncoder().encode("abcdefghij");
    const fake = resolverFor(bytes, { messageId: 903, documentId: "9999999" });
    const response = await serve(903, policy(903), fake.resolver);
    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toMatchObject({ error: "TELEGRAM_SOURCE_METADATA_STALE" });
    expect(fake.client.disconnect).toHaveBeenCalledTimes(1);
  });

  it("rejects metadata larger than the R2 single-PUT limit before connecting to Telegram", async () => {
    const resolver = vi.fn(async () => {
      throw new Error("oversized source must be rejected before MTProto");
    });
    const response = await serve(904, policy(904, {
      telegram_source_file_size: (5 * 1024 * 1024 * 1024) - (5 * 1024 * 1024) + 1,
    }), resolver);
    expect(response.status).toBe(413);
    await expect(response.json()).resolves.toMatchObject({ error: "MTPROTO_R2_SINGLE_PUT_LIMIT" });
    expect(resolver).not.toHaveBeenCalled();
  });

  it("aligns large-offset MTProto range reads and returns the exact requested bytes", async () => {
    const alignment = 1024 * 1024;
    const rangeStart = alignment + 137;
    const rangeLength = 4096;
    const rangeEnd = rangeStart + rangeLength - 1;
    const bytes = new Uint8Array((3 * alignment) + 8192);
    for (let index = 0; index < bytes.length; index += 1) bytes[index] = index % 251;

    const fake = resolverFor(bytes, {
      messageId: 911,
      documentSize: bytes.byteLength,
      fileSize: bytes.byteLength,
    });
    fake.client.iterDownload = vi.fn(async function* (_message, options) {
      expect(options).toEqual({ offset: alignment });
      yield bytes.subarray(alignment, alignment + 2048);
      yield bytes.subarray(alignment + 2048, alignment + 6144);
    });

    const response = await serve(911, policy(911, {
      telegram_source_file_size: bytes.byteLength,
    }), fake.resolver, {
      headers: { Range: "bytes=" + rangeStart + "-" + rangeEnd },
    });

    expect(response.status).toBe(206);
    expect(response.headers.get("Content-Range")).toBe(
      "bytes " + rangeStart + "-" + rangeEnd + "/" + bytes.byteLength,
    );
    expect(response.headers.get("Content-Length")).toBe(String(rangeLength));
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(
      bytes.subarray(rangeStart, rangeEnd + 1),
    );
    expect(fake.client.iterDownload).toHaveBeenCalledTimes(1);
    expect(fake.client.disconnect).toHaveBeenCalledTimes(1);
  });

  it("records a bounded short-read diagnosis with requested and enqueued byte counts", async () => {
    const bytes = new TextEncoder().encode("abcde");
    const fake = resolverFor(bytes, {
      messageId: 912,
      documentSize: 10,
      fileSize: 10,
    });
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      const response = await serve(912, policy(912), fake.resolver, {
        traceId: "trace_short_read_1234567890",
      });
      expect(response.status).toBe(200);
      await expect(response.arrayBuffer()).rejects.toThrow(
        "Telegram source ended before the requested media range was complete."
      );
      const events = logSpy.mock.calls.map(([value]) => JSON.parse(value));
      const failure = events.find((event) => event.event === "mtproto_direct_stream_failed");
      expect(failure).toMatchObject({
        failureKind: "source_short_read",
        requestedBytes: 10,
        sourceBytesRead: 5,
        responseBytesEnqueued: 5,
        remainingBytes: 5,
      });
      expect(failure.requestId).toMatch(/^[0-9a-f-]{36}$/i);
      expect(failure.playbackTraceId).toBeTruthy();
      expect(fake.client.disconnect).toHaveBeenCalledTimes(1);
    } finally {
      logSpy.mockRestore();
    }
  });

  it("records downstream cancellation separately from a Telegram source failure", async () => {
    const bytes = new TextEncoder().encode("abcdefghij");
    const fake = resolverFor(bytes, { messageId: 913 });
    let finishRead;
    fake.client.iterDownload = vi.fn(async function* () {
      await new Promise((resolve) => { finishRead = resolve; });
      yield bytes;
    });
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      const response = await serve(913, policy(913), fake.resolver);
      await Promise.resolve();
      expect(finishRead).toBeTypeOf("function");
      const cancelPromise = response.body.cancel();
      finishRead();
      await cancelPromise;
      const events = logSpy.mock.calls.map(([value]) => JSON.parse(value));
      const cancellation = events.find((event) => event.event === "mtproto_direct_stream_cancelled");
      expect(cancellation).toMatchObject({
        cancellationReason: "consumer_cancelled",
        requestedBytes: 10,
        responseBytesEnqueued: 0,
        remainingBytes: 10,
      });
      expect(cancellation.requestId).toMatch(/^[0-9a-f-]{36}$/i);
      expect(fake.client.disconnect).toHaveBeenCalledTimes(1);
      expect(events.some((event) => event.failureKind === "source_read_failed")).toBe(false);
    } finally {
      logSpy.mockRestore();
    }
  });

  it("does not publish an R2 object when MTProto download startup fails", async () => {
    const bytes = new TextEncoder().encode("abcdefghij");
    const fake = resolverFor(bytes, { messageId: 905 });
    fake.client.iterDownload = vi.fn(async () => {
      throw new Error("simulated Telegram download startup failure");
    });
    const response = await serve(905, policy(905), fake.resolver);
    expect(response.status).toBe(502);
    await expect(response.json()).resolves.toMatchObject({ error: "TELEGRAM_SOURCE_DOWNLOAD_START_FAILED" });
    expect(fake.client.disconnect).toHaveBeenCalledTimes(1);
    const listed = await env.MEDIA_CACHE.list({ prefix: "streaming-cache/mtproto-media/audio/" });
    expect(listed.objects).toHaveLength(0);
  });

  it("keeps concurrent cold-cache playback requests on independent MTProto streams", async () => {
    const bytes = new TextEncoder().encode("abcdefghij");
    const clients = [];
    const resolver = vi.fn(async ({ messageId }) => {
      const client = {
        disconnect: vi.fn(async () => {}),
        iterDownload: vi.fn(async function* () {
          yield bytes;
        }),
      };
      clients.push(client);
      return {
        client,
        ownsClient: true,
        message: {
          id: messageId,
          file: { size: bytes.byteLength },
          media: {
            document: {
              id: "7654321",
              size: bytes.byteLength,
              mimeType: "audio/mpeg",
              attributes: [{ className: "DocumentAttributeFilename", fileName: "track.mp3" }],
            },
          },
        },
      };
    });
    const [first, second] = await Promise.all([
      serve(906, policy(906), resolver),
      serve(906, policy(906), resolver),
    ]);
    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(first.headers.get("X-HJ-Request-ID")).not.toBe(second.headers.get("X-HJ-Request-ID"));
    expect(resolver).toHaveBeenCalledTimes(2);
    expect(clients).toHaveLength(2);
    expect(await readText(first)).toBe("abcdefghij");
    expect(await readText(second)).toBe("abcdefghij");
    expect(clients[0].disconnect).toHaveBeenCalledTimes(1);
    expect(clients[1].disconnect).toHaveBeenCalledTimes(1);
  });
});


describe("Playback session guard", () => {
  it("limits five active sessions per public IP and releases slots on end", async () => {
    const ip = "198.51.100.210";
    const sessions = [];
    for (let index = 0; index < 5; index += 1) {
      const listenerId = "device-" + String(index).padStart(16, "0");
      const response = await request("/listener/start?kind=audio&messageId=" + (700 + index) + "&listenerId=" + listenerId, {
        method: "POST",
        headers: { "CF-Connecting-IP": ip, "User-Agent": "HJ test browser" },
      });
      expect(response.status).toBe(200);
      const payload = await response.json();
      expect(payload).toMatchObject({ ok: true, maxSessions: 5 });
      sessions.push({ sessionId: payload.sessionId, listenerId });
    }

    const blocked = await request("/listener/start?kind=audio&messageId=799&listenerId=device-0000000000000006", {
      method: "POST",
      headers: { "CF-Connecting-IP": ip, "User-Agent": "HJ test browser" },
    });
    expect(blocked.status).toBe(429);
    expect(blocked.headers.get("Retry-After")).toBe("120");
    await expect(blocked.json()).resolves.toMatchObject({ error: "ACTIVE_SESSION_LIMIT", maxSessions: 5 });

    const heartbeat = await request("/listener/heartbeat?kind=audio&messageId=700&sessionId=" + sessions[0].sessionId + "&listenerId=" + sessions[0].listenerId, {
      method: "POST",
      headers: { "CF-Connecting-IP": ip, "User-Agent": "HJ test browser" },
    });
    expect(heartbeat.status).toBe(200);

    const ended = await request("/listener/end?kind=audio&messageId=700&sessionId=" + sessions[0].sessionId + "&listenerId=" + sessions[0].listenerId, {
      method: "POST",
      headers: { "CF-Connecting-IP": ip, "User-Agent": "HJ test browser" },
    });
    expect(ended.status).toBe(200);

    const allowed = await request("/listener/start?kind=document&messageId=800&listenerId=device-0000000000000006", {
      method: "POST",
      headers: { "CF-Connecting-IP": ip, "User-Agent": "HJ test browser" },
    });
    expect(allowed.status).toBe(200);
  });

  it("applies the one-minute cooldown to the offending device only", async () => {
    const ip = "198.51.100.211";
    const listenerId = "device-abuse-00000001";
    let last;
    for (let index = 0; index < 5; index += 1) {
      last = await request("/listener/start?kind=audio&messageId=900&listenerId=" + listenerId + "&ticket=invalid-ticket", {
        method: "POST",
        headers: { "CF-Connecting-IP": ip, "User-Agent": "HJ abuse test browser" },
      });
    }
    expect(last.status).toBe(429);
    expect(last.headers.get("Retry-After")).toBe("60");
    await expect(last.json()).resolves.toMatchObject({ error: "DEVICE_COOLDOWN", retryAfter: 60 });

    const otherDevice = await request("/listener/start?kind=audio&messageId=901&listenerId=device-clean-00000001", {
      method: "POST",
      headers: { "CF-Connecting-IP": ip, "User-Agent": "HJ clean test browser" },
    });
    expect(otherDevice.status).toBe(200);
  });

  it("evicts the oldest idle lease before rejecting a sixth playback session", async () => {
    const guardName = "playback-idle-eviction-test-" + crypto.randomUUID();
    const guard = env.PLAYBACK_GUARD.get(env.PLAYBACK_GUARD.idFromName(guardName));
    const first = await guard.startSession({
      sessionId: "old-idle-session",
      deviceHash: "old-idle-device",
      kind: "audio",
      messageId: 1,
      now: 1_000,
      maxSessions: 5,
      idleTtlMs: 120_000,
    });
    expect(first.ok).toBe(true);

    for (let index = 1; index < 5; index += 1) {
      const active = await guard.startSession({
        sessionId: "active-session-" + index,
        deviceHash: "active-device-" + index,
        kind: "audio",
        messageId: index + 1,
        now: 50_000 + index,
        maxSessions: 5,
        idleTtlMs: 120_000,
      });
      expect(active.ok).toBe(true);
    }

    const sixth = await guard.startSession({
      sessionId: "sixth-session",
      deviceHash: "sixth-device",
      kind: "audio",
      messageId: 6,
      now: 102_000,
      maxSessions: 5,
      idleTtlMs: 120_000,
    });
    expect(sixth).toMatchObject({ ok: true, activeSessions: 5 });
    await expect(guard.heartbeat({
      sessionId: "old-idle-session",
      deviceHash: "old-idle-device",
      now: 102_001,
      idleTtlMs: 120_000,
    })).resolves.toMatchObject({ ok: false });
  });

  it("cools down only a device that opens an abnormal burst of playback sessions", async () => {
    const guardName = "playback-burst-test-" + crypto.randomUUID();
    const guard = env.PLAYBACK_GUARD.get(env.PLAYBACK_GUARD.idFromName(guardName));
    let last;

    for (let index = 0; index < 15; index += 1) {
      last = await guard.startSession({
        sessionId: "burst-session-" + index,
        deviceHash: "burst-device",
        kind: "audio",
        messageId: 1_000 + index,
        now: 10_000 + index,
        maxSessions: 5,
        idleTtlMs: 60_000,
      });
      if (index < 14) expect(last.ok).toBe(true);
    }

    expect(last).toMatchObject({ ok: false, error: "DEVICE_COOLDOWN", retryAfterMs: 60_000 });
    await expect(guard.checkCooldown("burst-device", 10_100)).resolves.toMatchObject({ cooldownUntil: 70_014 });

    const otherDevice = await guard.startSession({
      sessionId: "other-device-session",
      deviceHash: "unaffected-device",
      kind: "audio",
      messageId: 2_000,
      now: 10_100,
      maxSessions: 5,
      idleTtlMs: 60_000,
    });
    expect(otherDevice.ok).toBe(true);
  });

  it("cools down only a device that exceeds the media-request burst threshold", async () => {
    const guardName = "playback-media-rate-test-" + crypto.randomUUID();
    const guard = env.PLAYBACK_GUARD.get(env.PLAYBACK_GUARD.idFromName(guardName));
    let last;

    for (let index = 0; index < 181; index += 1) {
      last = await guard.recordMediaRequest("media-rate-device", "audio", 20_000 + index, 180);
      if (index < 180) expect(last.cooldownUntil).toBe(0);
    }

    expect(last).toMatchObject({ cooldownUntil: 80_180, requests: 181 });
    await expect(guard.checkCooldown("media-rate-device", 20_200)).resolves.toMatchObject({ cooldownUntil: 80_180 });

    const otherDevice = await guard.recordMediaRequest("unaffected-media-device", "audio", 20_200, 180);
    expect(otherDevice.cooldownUntil).toBe(0);
    expect(otherDevice.requests).toBe(1);
  });

  it("enforces the device media-request cooldown on real media routes", async () => {
    const ip = "198.51.100.211";
    const listenerId = "device-media-route-000001";
    let last;

    for (let index = 0; index < 181; index += 1) {
      last = await request("/audio/message/99999?listener_id=" + listenerId, {
        headers: { "CF-Connecting-IP": ip, "User-Agent": "HJ media rate test browser" },
      });
      if (index < 180) expect(last.status).toBe(404);
    }

    expect(last.status).toBe(429);
    expect(last.headers.get("Retry-After")).toBe("60");
    await expect(last.json()).resolves.toMatchObject({ error: "DEVICE_COOLDOWN", limit: 180 });

    const otherDevice = await request("/audio/message/99999?listener_id=device-media-route-000002", {
      headers: { "CF-Connecting-IP": ip, "User-Agent": "HJ media rate test browser" },
    });
    expect(otherDevice.status).toBe(404);
  });

  it("requires the Cloudflare client IP rather than sharing an unknown-IP bucket", async () => {
    const response = await request("/listener/start?kind=audio&messageId=902&listenerId=device-no-ip-00001", {
      method: "POST",
      headers: { "User-Agent": "HJ test browser" },
    });
    expect(response.status).toBe(503);
    await expect(response.json()).resolves.toMatchObject({ error: "PLAYBACK_GUARD_UNAVAILABLE" });
  });
});


describe("Telegram document MIME inference", () => {
  it("preserves PDF and EPUB content types for Telegram documents", () => {
    const pdf = { attributes: [{ className: "DocumentAttributeFilename", fileName: "story.pdf" }] };
    const epub = { attributes: [{ className: "DocumentAttributeFilename", fileName: "story.epub" }] };
    expect(inferMimeType(pdf, "document")).toBe("application/pdf");
    expect(inferMimeType(epub, "document")).toBe("application/epub+zip");
  });
});

describe("Cross-isolate cache fill coordination", () => {
  it("allows only one Worker isolate to own a cache-fill lock at a time", async () => {
    const coordinatorName = "cache-lock-test-" + crypto.randomUUID();
    const coordinator = env.PLAYBACK_GUARD.get(env.PLAYBACK_GUARD.idFromName(coordinatorName));

    const first = await coordinator.acquireCacheFill({
      ownerToken: "owner-a",
      now: 1_000,
      leaseMs: 10_000,
    });
    expect(first.acquired).toBe(true);

    const blocked = await coordinator.acquireCacheFill({
      ownerToken: "owner-b",
      now: 2_000,
      leaseMs: 10_000,
    });
    expect(blocked.acquired).toBe(false);

    const wrongRelease = await coordinator.releaseCacheFill({ ownerToken: "owner-b" });
    expect(wrongRelease.released).toBe(false);

    const released = await coordinator.releaseCacheFill({ ownerToken: "owner-a" });
    expect(released.released).toBe(true);

    const nextOwner = await coordinator.acquireCacheFill({
      ownerToken: "owner-b",
      now: 2_000,
      leaseMs: 10_000,
    });
    expect(nextOwner.acquired).toBe(true);
  });

  it("renews a long-running cache-fill lease before another isolate can take ownership", async () => {
    const coordinatorName = "cache-lock-renew-test-" + crypto.randomUUID();
    const coordinator = env.PLAYBACK_GUARD.get(env.PLAYBACK_GUARD.idFromName(coordinatorName));

    const first = await coordinator.acquireCacheFill({
      ownerToken: "long-owner",
      now: 1_000,
      leaseMs: 5_000,
    });
    expect(first.acquired).toBe(true);

    const renewed = await coordinator.renewCacheFill({
      ownerToken: "long-owner",
      now: 4_000,
      leaseMs: 5_000,
    });
    expect(renewed).toMatchObject({ renewed: true, expiresAt: 9_000 });

    const blocked = await coordinator.acquireCacheFill({
      ownerToken: "second-owner",
      now: 7_000,
      leaseMs: 5_000,
    });
    expect(blocked.acquired).toBe(false);
  });

  it("reclaims a cache-fill lock after its lease expires", async () => {
    const coordinatorName = "cache-lock-expiry-test-" + crypto.randomUUID();
    const coordinator = env.PLAYBACK_GUARD.get(env.PLAYBACK_GUARD.idFromName(coordinatorName));

    const first = await coordinator.acquireCacheFill({
      ownerToken: "owner-old",
      now: 1_000,
      leaseMs: 5_000,
    });
    expect(first.acquired).toBe(true);

    const replacement = await coordinator.acquireCacheFill({
      ownerToken: "owner-new",
      now: 6_001,
      leaseMs: 5_000,
    });
    expect(replacement.acquired).toBe(true);
  });
});


describe("R2 cache LRU and active stream protection", () => {
  it("evicts least-recently-used cache objects but never reserves an active stream", async () => {
    const coordinatorName = "cache-lru-test-" + crypto.randomUUID();
    const coordinator = env.PLAYBACK_GUARD.get(env.PLAYBACK_GUARD.idFromName(coordinatorName));
    const items = [
      { key: "streaming-cache/mtproto-media/audio/old", size: 20, lastAccessAt: 100 },
      { key: "streaming-cache/mtproto-media/audio/active", size: 30, lastAccessAt: 200 },
      { key: "streaming-cache/mtproto-media/audio/recent", size: 40, lastAccessAt: 300 },
    ];

    await expect(coordinator.syncR2CacheIndex({ items, now: 1_000 }))
      .resolves.toMatchObject({ indexed: 3, totalBytes: 90 });

    const pinned = await coordinator.pinCacheObject({
      key: items[1].key,
      size: items[1].size,
      leaseId: "active-stream-lease",
      now: 1_000,
      leaseMs: 10_000,
    });
    expect(pinned.ok).toBe(true);

    const reservation = await coordinator.reserveR2CacheEvictions({
      targetBytes: 50,
      now: 1_100,
    });
    expect(reservation.candidates.map((item) => item.key)).toEqual([
      items[0].key,
      items[2].key,
    ]);
    expect(reservation.candidates.some((item) => item.key === items[1].key)).toBe(false);

    await coordinator.finishR2CacheEviction({ key: items[0].key, deleted: true });
    await coordinator.finishR2CacheEviction({ key: items[2].key, deleted: true });
    const afterEviction = await coordinator.syncR2CacheIndex({
      items: [items[1]],
      now: 1_200,
    });
    expect(afterEviction.totalBytes).toBe(30);

    await coordinator.releaseCacheStream({ leaseId: "active-stream-lease" });
    const afterRelease = await coordinator.reserveR2CacheEvictions({
      targetBytes: 0,
      now: 1_300,
    });
    expect(afterRelease.candidates.map((item) => item.key)).toEqual([items[1].key]);
  });

  it("reclaims an abandoned stream pin after its lease expires", async () => {
    const coordinatorName = "cache-lru-expiry-test-" + crypto.randomUUID();
    const coordinator = env.PLAYBACK_GUARD.get(env.PLAYBACK_GUARD.idFromName(coordinatorName));
    const key = "streaming-cache/mtproto-media/audio/expired-pin";
    await coordinator.syncR2CacheIndex({
      items: [{ key, size: 64, lastAccessAt: 100 }],
      now: 1_000,
    });
    await coordinator.pinCacheObject({
      key,
      size: 64,
      leaseId: "expired-stream-lease",
      now: 1_000,
      leaseMs: 1_000,
    });

    const reservation = await coordinator.reserveR2CacheEvictions({
      targetBytes: 0,
      now: 31_001,
    });
    expect(reservation.candidates).toEqual([{ key, size: 64 }]);
  });
});
