import { DurableObject } from "cloudflare:workers";
import { disconnectMtprotoClient, resolveTelegramSourceMessage, scanTelegramChannel } from "./mtproto-channel.js";
import {
  MEDIA_CACHE_PREFIX,
  MEDIA_TICKET_TTL_MS,
  MAX_CHUNKS_PER_REQUEST,
  TELEGRAM_BOT_GETFILE_LIMIT_BYTES,
  TELEGRAM_CHUNK_LIMIT_BYTES,
  chunkRangePlan,
  encodeDispositionFilename,
  errorPayload,
  inferFilename,
  inferMimeType,
  normalizeOriginList,
  parseMessageId,
  parseSingleRange,
  safeAsciiFilename,
  safeKeyPart,
} from "./pure.js";

const DEFAULT_ALLOWED_ORIGINS = [
  "https://hj-groups-web.pages.dev",
  "http://localhost:5173",
  "http://127.0.0.1:5173",
];

const CONTENT_TYPES = new Set(["audio", "video", "document"]);
const MAX_R2_SINGLE_PUT_BYTES = (5 * 1024 * 1024 * 1024) - (5 * 1024 * 1024);
const R2_CACHE_DEFAULT_MAX_BYTES = 8 * 1024 * 1024 * 1024;
const R2_CACHE_EVICT_TARGET_RATIO = 0.85;
const R2_CACHE_STREAM_LEASE_MS = 15 * 60 * 1000;
const R2_CACHE_STREAM_RENEW_INTERVAL_MS = 5 * 60 * 1000;
const R2_CACHE_LRU_COORDINATOR_NAME = "cache:lru:v1";
const mtprotoCacheFillPromises = new Map();
const LISTENER_PATHS = new Set([
  "/listener/start",
  "/listener/heartbeat",
  "/listener/end",
]);

function envString(env, key, fallback = "") {
  const value = env?.[key];
  return value == null ? fallback : String(value).trim();
}

function required(env, keys) {
  const missing = keys.filter((key) => !envString(env, key));
  if (missing.length) {
    throw new Error("Missing required environment variables: " + missing.join(", "));
  }
}

function logEvent(event, fields = {}) {
  try {
    console.log(JSON.stringify({
      service: "hj-telegram-streaming",
      event,
      at: new Date().toISOString(),
      ...fields,
    }));
  } catch {}
}

function logFailure(event, error, fields = {}) {
  logEvent(event, {
    ...fields,
    error: String(error?.message || error || "unknown error")
      .replace(/[\r\n]+/g, " ")
      .slice(0, 220),
  });
}

function publicKey(env) {
  required(env, ["SUPABASE_URL", "SUPABASE_PUBLISHABLE_KEY"]);
  return envString(env, "SUPABASE_PUBLISHABLE_KEY");
}

function mediaIndexUrl(env) {
  const value = envString(env, "SUPABASE_URL");
  if (!value) throw new Error("Missing SUPABASE_URL.");
  return value;
}

function mediaIndexKey(env) {
  const value =
    envString(env, "SUPABASE_SECRET_KEY") ||
    envString(env, "SUPABASE_SERVICE_ROLE_KEY");
  if (!value) throw new Error("Missing SUPABASE_SECRET_KEY or SUPABASE_SERVICE_ROLE_KEY.");
  return value;
}

function serviceRoleAuthorization(key) {
  return String(key || "").startsWith("sb_secret_") ? "" : "Bearer " + String(key || "");
}

function episodeChunksUrl(env) {
  return (
    envString(env, "EPISODE_CHUNKS_SUPABASE_URL") ||
    envString(env, "SUPABASE_URL")
  );
}

function episodeChunksKey(env) {
  return (
    envString(env, "EPISODE_CHUNKS_SUPABASE_SERVICE_ROLE_KEY") ||
    envString(env, "SUPABASE_SECRET_KEY") ||
    envString(env, "SUPABASE_SERVICE_ROLE_KEY")
  );
}

async function supabaseJson(
  env,
  pathname,
  key,
  authHeader = "",
  baseOverride = ""
) {
  const base = String(
    baseOverride || envString(env, "SUPABASE_URL")
  ).trim();
  if (!base) throw new Error("Missing SUPABASE_URL.");

  const headers = {
    apikey: key,
    Accept: "application/json",
  };
  if (authHeader) headers.Authorization = authHeader;

  const response = await fetch(
    base.replace(/\/+$/, "") + pathname,
    { headers }
  );

  let payload = null;
  try {
    payload = await response.json();
  } catch {}

  if (!response.ok) {
    const error = new Error(
      "Supabase HTTP " +
      response.status +
      (payload?.message
        ? ": " + String(payload.message).slice(0, 220)
        : "")
    );
    error.statusCode = response.status;
    error.supabasePayload = payload;
    throw error;
  }

  return payload;
}

async function mediaIndexJson(env, pathname) {
  return supabaseJson(
    env,
    pathname,
    mediaIndexKey(env),
    "",
    mediaIndexUrl(env)
  );
}


async function getStreamingMediaSources(env, kind, messageId, contentId) {
  let serviceKey = "";
  try { serviceKey = mediaIndexKey(env); } catch {}
  if (!serviceKey || !envString(env, "SUPABASE_URL")) {
    return { present: false, indexed: null, chunkInfo: null, error: null };
  }

  const params = new URLSearchParams({
    select: "content_kind,content_id,source_group,part_index,part_count,source_telegram_message_id,media_kind,file_id,file_unique_id,file_name,mime_type,file_size,original_telegram_message_id,assembled_file_size,sha256,duration,width,height,verified_at,updated_at",
    original_telegram_message_id: "eq." + String(messageId),
    media_kind: "eq." + String(kind),
    order: "part_index.asc",
    limit: String(MAX_CHUNKS_PER_REQUEST),
  });

  let rows;
  try {
    rows = await supabaseJson(
      env,
      "/rest/v1/streaming_media_sources?" + params.toString(),
      serviceKey,
      serviceRoleAuthorization(serviceKey)
    );
  } catch (error) {
    const status = Number(error?.statusCode || 0);
    const message = String(error?.message || "");
    if (status === 404 || /PGRST205|relation .*streaming_media_sources.*does not exist/i.test(message)) {
      return { present: false, indexed: null, chunkInfo: null, error: null };
    }
    return { present: false, indexed: null, chunkInfo: null, error };
  }

  if (!Array.isArray(rows) || rows.length === 0) {
    return { present: false, indexed: null, chunkInfo: null, error: null };
  }

  const partCount = Number(rows[0]?.part_count);
  const sourceGroup = String(rows[0]?.source_group || "").trim();
  const chunks = rows.map((row) => ({
    episodeId: Number(contentId),
    idx: Number(row.part_index),
    telegramFileId: String(row.file_id || "").trim(),
    fileUniqueId: String(row.file_unique_id || "").trim(),
    size: Number(row.file_size),
    sha256: String(row.sha256 || "").trim().toLowerCase(),
  }));
  let totalSize = 0;
  const seenUniqueIds = new Set();

  const invalid = (detail) => ({
    present: true,
    indexed: null,
    chunkInfo: null,
    error: Object.assign(new Error(detail), { code: "STREAMING_MEDIA_SOURCES_INVALID" }),
  });

  if (
    !Number.isSafeInteger(partCount) ||
    partCount < 1 ||
    partCount > MAX_CHUNKS_PER_REQUEST ||
    rows.length !== partCount ||
    (partCount > 1 && (!sourceGroup || !["audio", "video"].includes(kind))) ||
    (partCount === 1 && kind === "document" && !chunks[0]?.telegramFileId)
  ) {
    return invalid("Invalid streaming_media_sources part count or source group.");
  }

  for (let index = 0; index < rows.length; index += 1) {
    const row = rows[index];
    const chunk = chunks[index];
    const rowSourceGroup = String(row.source_group || "").trim();
    const sourceMessageId = Number(row.source_telegram_message_id);
    if (
      Number(row.original_telegram_message_id) !== Number(messageId) ||
      String(row.media_kind || "") !== String(kind) ||
      (partCount > 1 && rowSourceGroup !== sourceGroup) ||
      !Number.isSafeInteger(sourceMessageId) ||
      sourceMessageId <= 0 ||
      chunk.idx !== index ||
      !chunk.telegramFileId ||
      !chunk.fileUniqueId ||
      seenUniqueIds.has(chunk.fileUniqueId) ||
      !Number.isSafeInteger(chunk.size) ||
      chunk.size <= 0 ||
      chunk.size > TELEGRAM_CHUNK_LIMIT_BYTES ||
      !/^[a-f0-9]{64}$/.test(chunk.sha256)
    ) {
      return invalid("Invalid streaming_media_sources row at part " + index + ".");
    }
    seenUniqueIds.add(chunk.fileUniqueId);
    totalSize += chunk.size;
    if (!Number.isSafeInteger(totalSize)) return invalid("Streaming media total size is invalid.");
  }

  const assembledSize = Number(rows[0]?.assembled_file_size);
  if (!Number.isSafeInteger(assembledSize) || assembledSize <= 0 || assembledSize !== totalSize) {
    return invalid("Streaming media assembled size does not match its verified parts.");
  }

  const first = rows[0];
  const indexed = {
    storage_chat_id: Number(envString(env, "STORAGE_CHAT_ID")) || 0,
    telegram_message_id: Number(messageId),
    media_kind: kind,
    file_id: chunks[0].telegramFileId,
    file_unique_id: chunks[0].fileUniqueId,
    file_name: String(first.file_name || ""),
    mime_type: String(first.mime_type || ""),
    file_size: totalSize,
    duration: Number(first.duration) || null,
    width: Number(first.width) || null,
    height: Number(first.height) || null,
    updated_at: String(first.updated_at || first.verified_at || ""),
  };

  return {
    present: true,
    indexed,
    chunkInfo: {
      present: partCount > 1,
      chunks,
      totalSize,
      error: null,
    },
    error: null,
  };
}

async function getIndexedMedia(env, kind, messageId) {
  const params = new URLSearchParams({
    select:
      "storage_chat_id,telegram_message_id,media_kind,file_id,file_unique_id,file_name,mime_type,file_size,duration,width,height,updated_at",
    telegram_message_id: "eq." + String(messageId),
    media_kind: "eq." + String(kind),
    limit: "1",
  });

  const storageChatId = Number(envString(env, "STORAGE_CHAT_ID"));
  if (Number.isSafeInteger(storageChatId) && storageChatId !== 0) {
    params.set("storage_chat_id", "eq." + String(storageChatId));
  }

  try {
    const rows = await mediaIndexJson(
      env,
      "/rest/v1/telegram_media_index?" + params.toString()
    );
    return Array.isArray(rows) ? rows[0] || null : null;
  } catch (error) {
    const status = Number(error?.statusCode || 0);
    const message = String(error?.message || "");
    if (status === 404 || /PGRST205|relation .*telegram_media_index.*does not exist/i.test(message)) {
      return null;
    }
    throw error;
  }
}

async function getEpisodeChunks(env, kind, contentId) {
  if (!["audio", "video"].includes(kind) || !Number.isSafeInteger(contentId)) {
    return { present: false, chunks: [], totalSize: 0, error: null };
  }

  const base = episodeChunksUrl(env);
  const key = episodeChunksKey(env);
  if (!base || !key) {
    return { present: false, chunks: [], totalSize: 0, error: null };
  }

  const params = new URLSearchParams({
    select: "episode_id,idx,telegram_file_id,file_unique_id,size,sha256",
    episode_id: "eq." + String(contentId),
    order: "idx.asc",
    limit: "100",
  });

  try {
    const rows = await supabaseJson(
      env,
      "/rest/v1/episode_chunks?" + params.toString(),
      key,
      "",
      base
    );

    if (!Array.isArray(rows) || rows.length === 0) {
      return { present: false, chunks: [], totalSize: 0, error: null };
    }

    const chunks = rows
      .map((row) => ({
        episodeId: Number(row.episode_id),
        idx: Number(row.idx),
        telegramFileId: String(row.telegram_file_id || "").trim(),
        fileUniqueId: String(row.file_unique_id || "").trim(),
        size: Number(row.size),
        sha256: String(row.sha256 || "").trim().toLowerCase(),
      }))
      .sort((a, b) => a.idx - b.idx);

    const seen = new Set();
    let totalSize = 0;

    for (let i = 0; i < chunks.length; i += 1) {
      const chunk = chunks[i];
      if (
        chunk.episodeId !== contentId ||
        !Number.isInteger(chunk.idx) ||
        chunk.idx < 0 ||
        seen.has(chunk.idx) ||
        chunk.idx !== i ||
        !chunk.telegramFileId ||
        !chunk.fileUniqueId ||
        !Number.isSafeInteger(chunk.size) ||
        chunk.size <= 0 ||
        chunk.size > TELEGRAM_CHUNK_LIMIT_BYTES ||
        !/^[a-f0-9]{64}$/i.test(chunk.sha256)
      ) {
        return {
          present: true,
          chunks: [],
          totalSize: 0,
          error: Object.assign(
            new Error("Invalid episode_chunks row."),
            { code: "EPISODE_CHUNKS_INVALID" }
          ),
        };
      }
      seen.add(chunk.idx);
      totalSize += chunk.size;
      if (!Number.isSafeInteger(totalSize)) {
        return {
          present: true,
          chunks: [],
          totalSize: 0,
          error: new Error("episode_chunks total size is invalid."),
        };
      }
    }

    return { present: true, chunks, totalSize, error: null };
  } catch (error) {
    const status = Number(error?.statusCode || 0);
    const message = String(error?.message || "");
    if (
      status === 404 ||
      /PGRST205|relation .*episode_chunks.*does not exist|schema cache/i.test(
        message
      )
    ) {
      return { present: false, chunks: [], totalSize: 0, error: null };
    }
    return { present: false, chunks: [], totalSize: 0, error };
  }
}

function parseAccessTypes(raw) {
  if (Array.isArray(raw)) {
    return raw
      .map(String)
      .map((x) => x.trim().toLowerCase())
      .filter(Boolean);
  }

  const text = String(raw ?? "").trim();
  if (!text) return ["free"];

  if (text.startsWith("[")) {
    try {
      const parsed = JSON.parse(text);
      if (Array.isArray(parsed)) {
        return parsed
          .map(String)
          .map((x) => x.trim().toLowerCase())
          .filter(Boolean);
      }
    } catch {}
  }

  return text
    .split(/[+,\s]+/)
    .map((x) => x.trim().toLowerCase())
    .filter((x) => ["free", "vip", "premium", "ads"].includes(x));
}

function isProtectedPolicy(row) {
  const types = parseAccessTypes(row?.access_type);
  return (
    types.includes("premium") ||
    types.includes("vip") ||
    types.includes("ads")
  );
}

async function attachPrivateTelegramSourceMapping(env, kind, messageId, sourcePeerId, row) {
  if (!row || !sourcePeerId) return { row, error: null };
  const baseParams = new URLSearchParams({
    select: "source_access_hash",
    media_kind: "eq." + String(kind),
    source_peer_id: "eq." + String(sourcePeerId),
    message_id: "eq." + String(messageId),
    limit: "1",
  });
  const fullParams = new URLSearchParams({
    ...Object.fromEntries(baseParams.entries()),
    select: "source_access_hash,document_id,file_size,mime_type,file_name",
  });
  const isSchemaMismatch = (error) => {
    const message = String(error?.message || "").toLowerCase();
    return message.includes("pgrst204") || message.includes("pgrst205") ||
      message.includes("column") || message.includes("schema cache");
  };

  try {
    let mappings;
    try {
      mappings = await supabaseJson(
        env,
        "/rest/v1/telegram_source_mappings?" + fullParams.toString(),
        mediaIndexKey(env)
      );
    } catch (error) {
      if (!isSchemaMismatch(error)) throw error;
      mappings = await supabaseJson(
        env,
        "/rest/v1/telegram_source_mappings?" + baseParams.toString(),
        mediaIndexKey(env)
      );
    }
    const mapping = Array.isArray(mappings) ? mappings[0] || null : null;
    return {
      row: {
        ...row,
        telegram_source_access_hash: String(mapping?.source_access_hash || ""),
        telegram_source_document_id: String(mapping?.document_id || ""),
        telegram_source_file_size: Number(mapping?.file_size || 0),
        telegram_source_mime_type: String(mapping?.mime_type || ""),
        telegram_source_file_name: String(mapping?.file_name || ""),
      },
      error: null,
    };
  } catch (error) {
    return { row: null, error };
  }
}

async function lookupMediaPolicy(env, kind, messageId, sourcePeerId = "") {
  if (kind === "document" && sourcePeerId) {
    try {
      const volumeParams = new URLSearchParams({
        select: "id,access_type,available,volumes,telegram_message_id,telegram_source_peer_id",
        volumes: "cs." + JSON.stringify([{
          telegramMessageId: Number(messageId),
          telegramSourcePeerId: String(sourcePeerId),
        }]),
        limit: "1",
      });
      const volumeRows = await supabaseJson(
        env,
        "/rest/v1/books?" + volumeParams.toString(),
        publicKey(env)
      );
      if (Array.isArray(volumeRows) && volumeRows[0]) {
        const bookRow = volumeRows[0];
        const matchedVolume = (Array.isArray(bookRow.volumes) ? bookRow.volumes : []).find((volume) =>
          Number(volume?.telegramMessageId) === Number(messageId) &&
          String(volume?.telegramSourcePeerId || "") === String(sourcePeerId)
        );
        if (matchedVolume) {
          return attachPrivateTelegramSourceMapping(env, kind, messageId, sourcePeerId, bookRow);
        }
      }

      const topLevelParams = new URLSearchParams({
        select: "id,access_type,available,telegram_message_id,telegram_source_peer_id",
        telegram_message_id: "eq." + String(messageId),
        telegram_source_peer_id: "eq." + String(sourcePeerId),
        limit: "1",
      });
      const topLevelRows = await supabaseJson(
        env,
        "/rest/v1/books?" + topLevelParams.toString(),
        publicKey(env)
      );
      return attachPrivateTelegramSourceMapping(
        env,
        kind,
        messageId,
        sourcePeerId,
        Array.isArray(topLevelRows) ? topLevelRows[0] || null : null
      );
    } catch (error) {
      return { row: null, error };
    }
  }

  const table = kind === "audio" ? "episodes" : kind === "video" ? "video_episodes" : "books";
  const baseSelect = kind === "video"
    ? "id,video_story_id,access_type,available,number,telegram_source_peer_id"
    : kind === "audio"
      ? "id,story_id,access_type,available,episode_number,number,telegram_source_peer_id"
      : "id,access_type";

  const params = new URLSearchParams({
    select: baseSelect,
    telegram_message_id: "eq." + String(messageId),
    limit: "1",
  });
  if (sourcePeerId) params.set("telegram_source_peer_id", "eq." + String(sourcePeerId));

  try {
    const rows = await supabaseJson(env, "/rest/v1/" + table + "?" + params.toString(), publicKey(env));
    return attachPrivateTelegramSourceMapping(
      env,
      kind,
      messageId,
      sourcePeerId,
      Array.isArray(rows) ? rows[0] || null : null
    );
  } catch (error) {
    return { row: null, error };
  }
}
async function getEpisodePreviewLimit(env, kind) {
  const key =
    kind === "video"
      ? "video_free_episodes"
      : "audio_free_episodes";

  try {
    const params = new URLSearchParams({
      select: key,
      id: "eq.default",
      limit: "1",
    });

    const rows = await supabaseJson(
      env,
      "/rest/v1/content_access_settings?" + params.toString(),
      publicKey(env)
    );

    return Math.max(
      0,
      Number(Array.isArray(rows) ? rows[0]?.[key] : 0) || 0
    );
  } catch {
    return 0;
  }
}

function episodeNumberForPolicy(kind, row) {
  return Number(
    kind === "video"
      ? row?.number
      : row?.number ?? row?.episode_number
  );
}

async function isFreeEpisodePreview(env, kind, row) {
  if (!["audio", "video"].includes(kind)) return false;

  const types = parseAccessTypes(row?.access_type);
  if (!types.some((type) =>
    ["premium", "vip", "ads"].includes(type)
  )) {
    return false;
  }

  const number = episodeNumberForPolicy(kind, row);
  if (!Number.isInteger(number) || number <= 0) return false;

  const limit = await getEpisodePreviewLimit(env, kind);
  return limit > 0 && number <= limit;
}

async function getSupabaseUser(env, authHeader) {
  if (!/^Bearer\s+\S+/i.test(String(authHeader || ""))) return null;
  try {
    return await supabaseJson(
      env,
      "/auth/v1/user",
      publicKey(env),
      authHeader
    );
  } catch {
    return null;
  }
}

async function verifyWebEntitlement(env, authHeader, kind, row) {
  if (!authHeader) {
    return {
      ok: false,
      status: 401,
      error: "Login is required for protected media.",
    };
  }

  const base = envString(env, "HJ_WEB_BASE_URL");
  if (!base) {
    return {
      ok: false,
      status: 503,
      error: "HJ_WEB_BASE_URL is not configured.",
    };
  }

  const contentType = kind === "document" ? "book" : kind;
  const contentId = Number(row?.id);
  if (!Number.isSafeInteger(contentId) || contentId <= 0) {
    return {
      ok: false,
      status: 400,
      error: "Media record is invalid.",
    };
  }

  try {
    const response = await fetch(
      base.replace(/\/+$/, "") + "/api/shortener/access",
      {
        method: "POST",
        headers: {
          Authorization: authHeader,
          "Content-Type": "application/json",
          Accept: "application/json",
        },
        body: JSON.stringify({ contentType, contentId }),
      }
    );

    let payload = null;
    try {
      payload = await response.json();
    } catch {}

    if (response.ok && payload?.ok) {
      return { ok: true, payload };
    }

    if (response.status === 401 || response.status === 403) {
      return {
        ok: false,
        status: response.status,
        error: String(
          payload?.error ||
          "Temporary or paid access required."
        ),
      };
    }

    return {
      ok: false,
      status: 503,
      error: "Protected media entitlement could not be verified.",
    };
  } catch {
    return {
      ok: false,
      status: 503,
      error: "Protected media entitlement could not be verified.",
    };
  }
}

function bytesToBase64Url(bytes) {
  let binary = "";
  for (const byte of new Uint8Array(bytes)) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary)
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/g, "");
}

function base64UrlToBytes(value) {
  const padded =
    String(value || "").replace(/-/g, "+").replace(/_/g, "/") +
    "=".repeat((4 - (String(value || "").length % 4)) % 4);
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function encodeBase64Url(value) {
  return bytesToBase64Url(
    new TextEncoder().encode(String(value))
  );
}

function decodeBase64Url(value) {
  return new TextDecoder().decode(base64UrlToBytes(value));
}

async function hmacSign(secret, value) {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(String(secret)),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign", "verify"]
  );
  return new Uint8Array(
    await crypto.subtle.sign(
      "HMAC",
      key,
      new TextEncoder().encode(String(value))
    )
  );
}

async function hmacVerify(secret, value, signatureBytes) {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(String(secret)),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign", "verify"]
  );
  return crypto.subtle.verify(
    "HMAC",
    key,
    signatureBytes,
    new TextEncoder().encode(String(value))
  );
}

async function sha256Base64Url(value) {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(String(value))
  );
  return bytesToBase64Url(digest);
}

async function sha256Hex(value) {
  const input =
    typeof value === "string"
      ? new TextEncoder().encode(value)
      : value;
  const digest = new Uint8Array(
    await crypto.subtle.digest("SHA-256", input)
  );
  return Array.from(digest, (byte) =>
    byte.toString(16).padStart(2, "0")
  ).join("");
}

async function createMediaTicket(env, kind, messageId, userId, userAgent, sourcePeerId = '') {
  const secret = envString(env, "MEDIA_TICKET_SECRET");
  if (!secret) throw new Error("MEDIA_TICKET_SECRET is not configured.");

  const payload = encodeBase64Url(
    JSON.stringify({
      kind,
      messageId: Number(messageId),
      sourcePeerId: String(sourcePeerId || ''),
      userId: String(userId),
      ua: await sha256Base64Url(String(userAgent || "")),
      exp: Date.now() + MEDIA_TICKET_TTL_MS,
    })
  );
  const signature = bytesToBase64Url(
    await hmacSign(secret, payload)
  );
  return payload + "." + signature;
}

async function verifyMediaTicket(
  env,
  token,
  kind,
  messageId,
  userAgent,
  sourcePeerId = ''
) {
  const secret = envString(env, "MEDIA_TICKET_SECRET");
  if (!secret || !token) return null;

  const parts = String(token).split(".");
  if (parts.length !== 2) return null;

  try {
    const verified = await hmacVerify(
      secret,
      parts[0],
      base64UrlToBytes(parts[1])
    );
    if (!verified) return null;

    const value = JSON.parse(decodeBase64Url(parts[0]));
    if (
      value.kind !== kind ||
      Number(value.messageId) !== Number(messageId) ||
      String(value.sourcePeerId || '') !== String(sourcePeerId || '') ||
      !value.userId ||
      Number(value.exp) <= Date.now()
    ) {
      return null;
    }

    const expectedUa = await sha256Base64Url(
      String(userAgent || "")
    );
    if (String(value.ua || "") !== expectedUa) return null;

    return value;
  } catch {
    return null;
  }
}

async function inspectMediaAccess(env, request, kind, messageId, sourcePeerId = '') {
  const ticket = String(
    new URL(request.url).searchParams.get("ticket") || ""
  ).trim();

  const ticketUser = await verifyMediaTicket(
    env,
    ticket,
    kind,
    messageId,
    request.headers.get("user-agent") || "",
    sourcePeerId
  );

  if (ticketUser) {
    const authHeader = String(
      request.headers.get("authorization") || ""
    ).trim();

    if (authHeader) {
      const authUser = await getSupabaseUser(env, authHeader);
      if (!authUser?.id || String(authUser.id) !== String(ticketUser.userId)) {
        return {
          ok: false,
          status: 403,
          error: "Media ticket is bound to a different user.",
        };
      }
    }

    if (sourcePeerId) {
      const policyResult = await lookupMediaPolicy(env, kind, messageId, sourcePeerId);
      if (policyResult.error || !policyResult.row || policyResult.row.available === false) {
        return { ok: false, status: policyResult.error ? 503 : 404, error: "Source-pinned media policy could not be verified." };
      }
      return { ok: true, viaTicket: true, userId: ticketUser.userId, row: policyResult.row };
    }
    return {
      ok: true,
      viaTicket: true,
      userId: ticketUser.userId,
    };
  }

  const policyResult = await lookupMediaPolicy(
    env,
    kind,
    messageId,
    sourcePeerId
  );
  if (policyResult.error) {
    return {
      ok: false,
      status: 503,
      error: "Media access policy could not be verified.",
    };
  }

  const row = policyResult.row;
  if (!row) {
    return {
      ok: false,
      status: 404,
      error: "Media record was not found in the content database.",
    };
  }

  if (row.available === false) {
    return {
      ok: false,
      status: 403,
      error: "This media is unavailable.",
    };
  }

  if (!isProtectedPolicy(row)) {
    return { ok: true, viaTicket: false, row };
  }

  if (await isFreeEpisodePreview(env, kind, row)) {
    return {
      ok: true,
      viaTicket: false,
      viaPreview: true,
      row,
    };
  }

  const authHeader = String(
    request.headers.get("authorization") || ""
  ).trim();
  if (!authHeader) {
    return {
      ok: false,
      status: 401,
      error: "Login is required for protected media.",
    };
  }

  const entitlement = await verifyWebEntitlement(
    env,
    authHeader,
    kind,
    row
  );
  if (!entitlement.ok) return entitlement;

  const user = await getSupabaseUser(env, authHeader);
  if (!user?.id) {
    return {
      ok: false,
      status: 401,
      error: "Invalid or expired login session.",
    };
  }

  return {
    ok: true,
    viaTicket: false,
    row,
    user,
  };
}

function cacheBucket(env) {
  if (!env?.MEDIA_CACHE || typeof env.MEDIA_CACHE.get !== "function") {
    throw new Error("MEDIA_CACHE R2 binding is not configured.");
  }
  return env.MEDIA_CACHE;
}

function buildExpectedMetadata({
  kind,
  messageId,
  contentId,
  sourceIdentity,
  size,
  mimeType,
  fileUniqueId,
  version,
  sha256 = "",
  sourceEtag = "",
}) {
  return {
    complete: "1",
    kind: String(kind),
    messageId: String(messageId),
    contentId: String(contentId || ""),
    sourceIdentity: String(sourceIdentity),
    sourceSize: String(size),
    mimeType: String(mimeType),
    fileUniqueId: String(fileUniqueId || ""),
    version: String(version),
    sha256: String(sha256 || "").toLowerCase(),
    sourceEtag: String(sourceEtag || ""),
  };
}

async function buildMediaDescriptor(kind, messageId, indexed, policyRow) {
  const size = Number(indexed?.file_size);
  const contentId = Number(policyRow?.id) || 0;
  const fileUniqueId = String(
    indexed?.file_unique_id || ""
  ).trim();

  const sourceIdentity = fileUniqueId
    ? "file_unique_id:" + fileUniqueId
    : "telegram:" +
      String(indexed?.storage_chat_id || "unknown") +
      ":" +
      String(messageId) +
      ":" +
      String(kind);

  const mimeType = inferMimeType(
    {
      mimeType: indexed?.mime_type,
      attributes: [
        {
          className: "DocumentAttributeFilename",
          fileName: indexed?.file_name || "",
        },
      ],
    },
    kind
  );

  const versionInput = [
    "v3",
    kind,
    messageId,
    contentId,
    sourceIdentity,
    String(indexed?.file_id || ""),
    size,
    mimeType,
    String(indexed?.updated_at || "0"),
  ].join("|");

  const version = await sha256Hex(versionInput);
  const key = [
    MEDIA_CACHE_PREFIX + "media",
    safeKeyPart(kind),
    safeKeyPart(sourceIdentity),
    String(size),
    version,
    "media",
  ].join("/");

  return {
    key,
    kind,
    messageId: Number(messageId),
    contentId,
    sourceIdentity,
    fileUniqueId,
    size,
    mimeType,
    version,
    filename: String(
      indexed?.file_name ||
      inferFilename(
        { attributes: [] },
        kind
      )
    ),
    fileId: String(indexed?.file_id || "").trim(),
  };
}

async function buildMtprotoCacheDescriptor(kind, messageId, sourcePeerId, policyRow) {
  const documentId = String(policyRow?.telegram_source_document_id || "").trim();
  const size = Number(policyRow?.telegram_source_file_size);
  const filename = String(policyRow?.telegram_source_file_name || "").trim();
  const mimeType = inferMimeType({
    mimeType: policyRow?.telegram_source_mime_type,
    attributes: [{ className: "DocumentAttributeFilename", fileName: filename }],
  }, kind);

  if (!/^[1-9]\d*$/.test(documentId) || !Number.isSafeInteger(size) || size <= 0) {
    return { error: "TELEGRAM_SOURCE_METADATA_INCOMPLETE" };
  }
  if (size > MAX_R2_SINGLE_PUT_BYTES) {
    return { error: "MTPROTO_R2_SINGLE_PUT_LIMIT" };
  }
  if (
    (kind === "audio" && !mimeType.startsWith("audio/")) ||
    (kind === "video" && !mimeType.startsWith("video/")) ||
    (kind === "document" && (mimeType.startsWith("audio/") || mimeType.startsWith("video/")))
  ) {
    return { error: "TELEGRAM_SOURCE_MEDIA_TYPE_MISMATCH" };
  }

  const sourceIdentity = "mtproto:" + String(sourcePeerId) + ":" + String(messageId) + ":" + documentId;
  const contentId = Number(policyRow?.id) || 0;
  const version = await sha256Hex([
    "mtproto-r2-v1",
    kind,
    messageId,
    sourceIdentity,
    size,
    mimeType,
    filename,
  ].join("|"));
  const key = [
    MEDIA_CACHE_PREFIX + "mtproto-media",
    safeKeyPart(kind),
    safeKeyPart(sourcePeerId),
    String(messageId),
    safeKeyPart(documentId),
    String(size),
    version,
    "media",
  ].join("/");

  return {
    key,
    kind,
    messageId: Number(messageId),
    contentId,
    sourceIdentity,
    fileUniqueId: "",
    size,
    mimeType,
    filename: filename || inferFilename({ attributes: [] }, kind),
    documentId,
    version,
  };
}

async function buildChunkDescriptor(kind, messageId, contentId, chunk, mimeType) {
  const version = await sha256Hex(
    [
      "v3-chunk",
      kind,
      messageId,
      contentId,
      chunk.episodeId,
      chunk.idx,
      chunk.fileUniqueId,
      chunk.size,
      chunk.sha256,
    ].join("|")
  );

  const key = [
    MEDIA_CACHE_PREFIX + "chunk",
    String(contentId),
    String(chunk.idx),
    safeKeyPart(chunk.fileUniqueId),
    String(chunk.size),
    version,
    "chunk",
  ].join("/");

  return {
    key,
    kind,
    messageId: Number(messageId),
    contentId: Number(contentId),
    idx: chunk.idx,
    sourceIdentity:
      "episode:" +
      String(contentId) +
      ":chunk:" +
      String(chunk.idx),
    fileUniqueId: chunk.fileUniqueId,
    fileId: chunk.telegramFileId,
    size: chunk.size,
    mimeType,
    version,
    expectedSha256: chunk.sha256,
  };
}

function cachePutOptions(expected, sourceEtag = "") {
  const customMetadata = {
    ...expected,
    sourceEtag: String(sourceEtag || expected.sourceEtag || ""),
  };

  const options = {
    httpMetadata: {
      contentType: expected.mimeType,
      contentDisposition: "inline",
      cacheControl: "private, no-store",
    },
    customMetadata,
  };

  if (/^[a-f0-9]{64}$/i.test(expected.sha256 || "")) {
    options.sha256 = expected.sha256;
  }

  return options;
}

function checksumHex(value) {
  if (!value) return "";
  if (typeof value === "string") return value.toLowerCase();
  if (value instanceof ArrayBuffer) {
    return Array.from(new Uint8Array(value), (byte) =>
      byte.toString(16).padStart(2, "0")
    ).join("");
  }
  if (ArrayBuffer.isView(value)) {
    return Array.from(new Uint8Array(
      value.buffer,
      value.byteOffset,
      value.byteLength
    ), (byte) =>
      byte.toString(16).padStart(2, "0")
    ).join("");
  }
  return "";
}

function validateCacheObject(object, expected) {
  if (!object || !Number.isSafeInteger(object.size)) {
    return { ok: false, reason: "missing" };
  }

  const metadata = object.customMetadata || {};
  const actualType = String(
    object.httpMetadata?.contentType || ""
  ).trim().toLowerCase();

  if (metadata.complete !== "1") {
    return { ok: false, reason: "incomplete" };
  }
  const expectedSize = Number(expected.sourceSize);
  if (!Number.isSafeInteger(expectedSize) || object.size !== expectedSize) {
    return {
      ok: false,
      reason: "size-mismatch",
      actual: object.size,
      expected: expected.sourceSize,
    };
  }
  if (
    actualType !== String(expected.mimeType).trim().toLowerCase()
  ) {
    return {
      ok: false,
      reason: "mime-mismatch",
      actual: actualType,
    };
  }

  for (const [key, value] of Object.entries(expected)) {
    if (value === "" || key === "sourceEtag") continue;
    if (String(metadata[key] || "") !== String(value)) {
      return { ok: false, reason: "metadata-mismatch:" + key };
    }
  }

  if (!String(object.etag || "").trim()) {
    return { ok: false, reason: "missing-r2-etag" };
  }

  if (expected.sourceEtag) {
    if (String(metadata.sourceEtag || "") !== expected.sourceEtag) {
      return { ok: false, reason: "source-etag-mismatch" };
    }
  }

  if (expected.sha256) {
    const actualSha = checksumHex(object.checksums?.sha256);
    if (!actualSha || actualSha !== expected.sha256.toLowerCase()) {
      return { ok: false, reason: "sha256-mismatch" };
    }
  }

  return { ok: true };
}

async function getValidatedCache(bucket, descriptor, expected) {
  const object = await bucket.head(descriptor.key);
  if (!object) {
    return { hit: false, object: null, reason: "not-found" };
  }

  const validation = validateCacheObject(object, expected);
  if (!validation.ok) {
    logEvent("cache_mismatch", {
      kind: descriptor.kind,
      messageId: descriptor.messageId,
      cacheKeyHash: await sha256Hex(descriptor.key),
      reason: validation.reason,
    });
    await bucket.delete(descriptor.key).catch(() => {});
    return { hit: false, object: null, reason: validation.reason };
  }

  logEvent("cache_hit", {
    kind: descriptor.kind,
    messageId: descriptor.messageId,
    cacheKeyHash: await sha256Hex(descriptor.key),
    size: descriptor.size,
    chunkIndex:
      Number.isInteger(descriptor.idx) ? descriptor.idx : null,
  });

  return { hit: true, object, reason: "validated" };
}

async function writeCacheAtomically(bucket, descriptor, body, expected) {
  if (!body) throw new Error("Source stream body is missing.");

  const tempKey =
    descriptor.key +
    ".tmp-" +
    crypto.randomUUID();

  logEvent("r2_write", {
    phase: "temp_begin",
    kind: descriptor.kind,
    messageId: descriptor.messageId,
    chunkIndex:
      Number.isInteger(descriptor.idx) ? descriptor.idx : null,
    cacheKeyHash: await sha256Hex(descriptor.key),
    size: descriptor.size,
  });

  try {
    await bucket.put(
      tempKey,
      body,
      cachePutOptions(expected)
    );

    const tempHead = await bucket.head(tempKey);
    const tempValidation = validateCacheObject(
      tempHead,
      expected
    );
    if (!tempValidation.ok) {
      logEvent("r2_write_validation", {
        phase: "temp",
        kind: descriptor.kind,
        messageId: descriptor.messageId,
        chunkIndex: Number.isInteger(descriptor.idx) ? descriptor.idx : null,
        expectedSize: expected.sourceSize,
        actualSize: tempHead?.size ?? null,
        reason: tempValidation.reason,
      });
      throw new Error(
        "Temporary R2 cache validation failed: " +
        tempValidation.reason
      );
    }

    const tempObject = await bucket.get(tempKey);
    if (!tempObject?.body) {
      throw new Error("Temporary R2 cache body is unavailable.");
    }

    await bucket.put(
      descriptor.key,
      tempObject.body,
      cachePutOptions(expected)
    );

    const finalHead = await bucket.head(descriptor.key);
    const finalValidation = validateCacheObject(
      finalHead,
      expected
    );
    if (!finalValidation.ok) {
      throw new Error(
        "Final R2 cache validation failed: " +
        finalValidation.reason
      );
    }

    logEvent("r2_write", {
      phase: "complete",
      kind: descriptor.kind,
      messageId: descriptor.messageId,
      chunkIndex:
        Number.isInteger(descriptor.idx) ? descriptor.idx : null,
      cacheKeyHash: await sha256Hex(descriptor.key),
      size: descriptor.size,
    });

    return finalHead;
  } finally {
    await bucket.delete(tempKey).catch(() => {});
  }
}

async function botApiGetFile(env, fileId) {
  required(env, ["TELEGRAM_BOT_TOKEN"]);
  const token = envString(env, "TELEGRAM_BOT_TOKEN");

  const response = await fetch(
    "https://api.telegram.org/bot" +
    token +
    "/getFile",
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: JSON.stringify({
        file_id: String(fileId),
      }),
    }
  );

  let payload = null;
  try {
    payload = await response.json();
  } catch {}

  if (
    !response.ok ||
    !payload?.ok ||
    !payload?.result?.file_path
  ) {
    const description = String(
      payload?.description ||
      "Telegram Bot API getFile failed"
    ).slice(0, 300);

    const error = new Error(description);
    error.statusCode = response.status || 502;
    if (/too large|file is too big|20\s*mb/i.test(description)) {
      error.code = "TELEGRAM_FILE_TOO_LARGE";
    }
    throw error;
  }

  return payload.result;
}

async function telegramFileResponse(
  env,
  filePath
) {
  const token = envString(env, "TELEGRAM_BOT_TOKEN");
  return fetch(
    "https://api.telegram.org/file/bot" +
    token +
    "/" +
    filePath,
    {
      redirect: "follow",
    }
  );
}

function contentDispositionHeaders(indexed, kind) {
  const filename = String(
    indexed?.file_name ||
    inferFilename(
      { attributes: [] },
      kind
    )
  );
  const fallback =
    kind === "video"
      ? "video.mp4"
      : kind === "document"
        ? "document"
        : "audio.m4a";

  const asciiName = safeAsciiFilename(
    filename,
    fallback
  );

  return {
    "Content-Disposition":
      "inline; filename=\"" +
      asciiName +
      "\"; filename*=UTF-8''" +
      encodeDispositionFilename(filename),
  };
}

function applyCors(headers, origin, env) {
  const configured = normalizeOriginList(
    envString(env, "CORS_ALLOWED_ORIGINS")
  );
  // The old Voroa deployment is retired. Ignore its stale environment binding
  // until the account-level binding is cleaned up through an approved change.
  const retiredOrigins = new Set([
    "https://hj-groups-website.getvoroa.com",
  ]);
  const allowed = new Set(
    [...DEFAULT_ALLOWED_ORIGINS, ...configured].filter(
      (candidate) => !retiredOrigins.has(candidate)
    )
  );

  const isPagesPreviewOrigin = (() => {
    if (!origin) return false;
    try {
      const parsed = new URL(origin);
      return (
        parsed.protocol === "https:" &&
        parsed.origin === origin &&
        !parsed.username &&
        !parsed.password &&
        /^(?:[a-f0-9]{8}|[a-z0-9](?:[a-z0-9-]{0,26}[a-z0-9])?)\.hj-groups-web\.pages\.dev$/.test(parsed.hostname)
      );
    } catch {
      return false;
    }
  })();

  if (origin && (allowed.has(origin) || isPagesPreviewOrigin)) {
    headers.set(
      "Access-Control-Allow-Origin",
      origin
    );
    headers.set("Vary", "Origin");
  }

  headers.set(
    "Access-Control-Allow-Methods",
    "GET, HEAD, POST, OPTIONS"
  );
  headers.set(
    "Access-Control-Allow-Headers",
    "Authorization, Cache-Control, Content-Type, Pragma, Range"
  );
  headers.set(
    "Access-Control-Expose-Headers",
    "Accept-Ranges, Content-Length, Content-Range, Content-Disposition, Content-Type, ETag, Last-Modified, X-HJ-Telegram-Source, X-HJ-Telegram-Cache, X-HJ-Telegram-Chunked"
  );
  headers.set("Cross-Origin-Resource-Policy", "cross-origin");
}

function applyRequestCorrelationHeaders(headers, requestId, origin) {
  if (!requestId) return headers;
  headers.set("X-HJ-Request-ID", requestId);
  headers.set("Server-Timing", 'hj;desc="' + requestId + '"');
  headers.set("Timing-Allow-Origin", origin || "*");
  const exposed = String(headers.get("Access-Control-Expose-Headers") || "")
    .split(",").map((value) => value.trim()).filter(Boolean);
  for (const name of ["X-HJ-Request-ID", "Server-Timing"]) {
    if (!exposed.some((value) => value.toLowerCase() === name.toLowerCase())) exposed.push(name);
  }
  headers.set("Access-Control-Expose-Headers", exposed.join(", "));
  return headers;
}

function getPlaybackTraceId(request) {
  try {
    const value = String(new URL(request.url).searchParams.get("hj_trace_id") || "").trim();
    return /^[A-Za-z0-9_-]{16,64}$/.test(value) ? value : null;
  } catch {
    return null;
  }
}

function applyPlaybackTraceHeaders(headers, playbackTraceId) {
  if (!playbackTraceId) return headers;
  headers.set("X-HJ-Playback-Trace-ID", playbackTraceId);
  const exposed = String(headers.get("Access-Control-Expose-Headers") || "")
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean);
  if (!exposed.some((value) => value.toLowerCase() === "x-hj-playback-trace-id")) {
    exposed.push("X-HJ-Playback-Trace-ID");
  }
  headers.set("Access-Control-Expose-Headers", exposed.join(", "));
  return headers;
}

function jsonResponse(data, status, origin, env) {
  const headers = new Headers({
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  applyCors(headers, origin, env);
  return new Response(
    JSON.stringify(data),
    { status, headers }
  );
}

function mediaError(
  status,
  code,
  origin,
  env,
  detail = "",
  hint = ""
) {
  const response = jsonResponse(
    errorPayload(code, detail, hint),
    status,
    origin,
    env
  );
  // Keep failed media requests correlatable with Worker logs without exposing
  // signed URLs, credentials, Telegram identifiers, or private mapping data.
  const requestId = crypto.randomUUID();
  response.headers.set("X-HJ-Request-ID", requestId);
  response.headers.set("X-HJ-Media-Error-Code", String(code || "MEDIA_ERROR").slice(0, 80));
  response.headers.set("Server-Timing", 'hj;desc="' + requestId + '"');
  response.headers.set("Timing-Allow-Origin", origin || "*");
  // The response ID must also exist in Worker logs; otherwise the browser can
  // report an ID that operators cannot use to find the failing request.
  logEvent("media_error_response", {
    requestId,
    errorCode: String(code || "MEDIA_ERROR").slice(0, 80),
    status: Number(status) || 500,
  });
  const exposedHeaders = String(response.headers.get("Access-Control-Expose-Headers") || "")
    .split(",").map((value) => value.trim()).filter(Boolean);
  for (const name of ["X-HJ-Request-ID", "X-HJ-Media-Error-Code", "Server-Timing"]) {
    if (!exposedHeaders.some((value) => value.toLowerCase() === name.toLowerCase())) exposedHeaders.push(name);
  }
  response.headers.set("Access-Control-Expose-Headers", exposedHeaders.join(", "));
  return response;
}

function mediaHeaders({
  filename,
  mimeType,
  totalSize,
  range,
  etag,
  source,
  chunked,
  origin,
  env,
}) {
  const headers = new Headers({
    "Content-Type": mimeType,
    "Accept-Ranges": "bytes",
    "Cache-Control": "private, no-store",
    ETag: etag,
    "X-HJ-Telegram-Source": source,
    "X-HJ-Telegram-Cache": source === "r2-cache" ? "HIT" : "MISS",
    "X-HJ-Telegram-Chunked": chunked ? "true" : "false",
  });

  Object.entries(
    contentDispositionHeaders(
      { file_name: filename },
      "document"
    )
  ).forEach(([key, value]) => headers.set(key, value));

  if (range.partial) {
    headers.set(
      "Content-Range",
      "bytes " +
      range.start +
      "-" +
      range.end +
      "/" +
      totalSize
    );
    headers.set(
      "Content-Length",
      String(range.length)
    );
  } else {
    headers.set(
      "Content-Length",
      String(totalSize)
    );
  }

  applyCors(headers, origin, env);
  return headers;
}

function mediaHeadersByKind({
  indexed,
  kind,
  totalSize,
  range,
  etag,
  source,
  chunked,
  origin,
  env,
  requestId = source === "r2-cache" ? crypto.randomUUID() : null,
  playbackTraceId = null,
}) {
  const filename = String(
    indexed?.file_name ||
    inferFilename({ attributes: [] }, kind)
  );

  const asciiName = safeAsciiFilename(
    filename,
    kind === "video"
      ? "video.mp4"
      : kind === "document"
        ? "document"
        : "audio.m4a"
  );

  const headers = new Headers({
    "Content-Type":
      inferMimeType(
        {
          mimeType: indexed?.mime_type,
          attributes: [
            {
              className: "DocumentAttributeFilename",
              fileName: filename,
            },
          ],
        },
        kind
      ),
    "Accept-Ranges": "bytes",
    "Content-Disposition":
      "inline; filename=\"" +
      asciiName +
      "\"; filename*=UTF-8''" +
      encodeDispositionFilename(filename),
    "Cache-Control": "private, no-store",
    ETag: etag,
    "X-HJ-Telegram-Source": source,
    "X-HJ-Telegram-Cache":
      source === "r2-cache" ? "HIT" : "MISS",
    "X-HJ-Telegram-Chunked": chunked
      ? "true"
      : "false",
  });

  if (range.partial) {
    headers.set(
      "Content-Range",
      "bytes " +
      range.start +
      "-" +
      range.end +
      "/" +
      totalSize
    );
  }

  headers.set(
    "Content-Length",
    String(range.partial ? range.length : totalSize)
  );

  applyCors(headers, origin, env);
  if (source === "r2-cache" && requestId) {
    applyRequestCorrelationHeaders(headers, requestId, origin);
    applyPlaybackTraceHeaders(headers, playbackTraceId);
    logEvent("r2_media_response", {
      requestId,
      playbackTraceId,
      kind,
      messageId: Number.isSafeInteger(Number(indexed?.telegram_message_id))
        ? Number(indexed.telegram_message_id)
        : null,
      chunked: Boolean(chunked),
      rangeStart: range.partial ? range.start : 0,
      rangeLength: range.partial ? range.length : totalSize,
    });
  }
  return headers;
}

async function sourceEtagFromResponse(response) {
  return String(
    response?.headers?.get("etag") || ""
  ).trim();
}

async function fetchWholeToCache(
  env,
  descriptor,
  expected
) {
  if (!descriptor.fileId) {
    throw Object.assign(
      new Error("Telegram file_id is missing."),
      { code: "TELEGRAM_FILE_ID_MISSING" }
    );
  }

  let fileInfo;
  try {
    logEvent("telegram_fetch", {
      kind: descriptor.kind,
      messageId: descriptor.messageId,
      mode: "whole",
      size: descriptor.size,
    });
    fileInfo = await botApiGetFile(
      env,
      descriptor.fileId
    );
  } catch (error) {
    if (
      error?.code === "TELEGRAM_FILE_TOO_LARGE"
    ) {
      throw error;
    }
    throw error;
  }

  const telegramReportedSize = Number(
    fileInfo?.file_size || 0
  );

  if (
    Number.isSafeInteger(telegramReportedSize) &&
    telegramReportedSize > TELEGRAM_BOT_GETFILE_LIMIT_BYTES
  ) {
    throw Object.assign(
      new Error(
        "Telegram reports this source is above the cloud Bot API getFile download limit."
      ),
      { code: "TELEGRAM_FILE_TOO_LARGE" }
    );
  }

  const upstream = await telegramFileResponse(
    env,
    fileInfo.file_path
  );

  if (!upstream.ok || !upstream.body) {
    const error = new Error(
      "Telegram file delivery failed."
    );
    error.statusCode = upstream.status || 502;
    throw error;
  }

  const contentLength = Number(
    upstream.headers.get("content-length") || 0
  );

  if (
    Number.isSafeInteger(contentLength) &&
    contentLength > 0 &&
    contentLength !== descriptor.size
  ) {
    throw Object.assign(
      new Error(
        "Telegram source size does not match the verified media index."
      ),
      { code: "TELEGRAM_SOURCE_SIZE_MISMATCH" }
    );
  }

  const sourceEtag = await sourceEtagFromResponse(
    upstream
  );
  const expectedWithSourceEtag = {
    ...expected,
    sourceEtag,
  };

  await writeCacheAtomically(
    cacheBucket(env),
    descriptor,
    upstream.body,
    expectedWithSourceEtag
  );

  return {
    sourceEtag,
    expected: expectedWithSourceEtag,
  };
}

async function fetchChunkToCache(
  env,
  descriptor,
  expected
) {
  if (!descriptor.fileId) {
    throw Object.assign(
      new Error("Telegram chunk file_id is missing."),
      { code: "TELEGRAM_FILE_ID_MISSING" }
    );
  }

  logEvent("chunk_fetch", {
    kind: descriptor.kind,
    messageId: descriptor.messageId,
    chunkIndex: descriptor.idx,
    size: descriptor.size,
  });

  const fileInfo = await botApiGetFile(
    env,
    descriptor.fileId
  );

  const telegramReportedSize = Number(
    fileInfo?.file_size || 0
  );
  if (
    Number.isSafeInteger(telegramReportedSize) &&
    telegramReportedSize !== descriptor.size
  ) {
    throw Object.assign(
      new Error(
        "Telegram chunk size does not match episode_chunks."
      ),
      { code: "TELEGRAM_CHUNK_SIZE_MISMATCH" }
    );
  }

  if (
    Number.isSafeInteger(telegramReportedSize) &&
    telegramReportedSize > TELEGRAM_CHUNK_LIMIT_BYTES
  ) {
    throw Object.assign(
      new Error(
        "Telegram chunk exceeds the approved <=19 MB chunk limit."
      ),
      { code: "TELEGRAM_CHUNK_TOO_LARGE" }
    );
  }

  const upstream = await telegramFileResponse(
    env,
    fileInfo.file_path
  );

  if (!upstream.ok || !upstream.body) {
    const error = new Error(
      "Telegram chunk delivery failed."
    );
    error.statusCode = upstream.status || 502;
    throw error;
  }

  const contentLength = Number(
    upstream.headers.get("content-length") || 0
  );

  if (
    Number.isSafeInteger(contentLength) &&
    contentLength > 0 &&
    contentLength !== descriptor.size
  ) {
    throw Object.assign(
      new Error(
        "Telegram chunk HTTP size does not match episode_chunks."
      ),
      { code: "TELEGRAM_CHUNK_SIZE_MISMATCH" }
    );
  }

  await writeCacheAtomically(
    cacheBucket(env),
    descriptor,
    upstream.body,
    expected
  );
}

async function getCachedBody(
  bucket,
  key,
  range
) {
  const options = range?.partial
    ? {
        range: {
          offset: range.start,
          length: range.length,
        },
      }
    : undefined;

  return bucket.get(key, options);
}

function deterministicResponseEtag(descriptor, totalSize) {
  return (
    "\"hj-" +
    descriptor.kind +
    "-" +
    descriptor.messageId +
    "-" +
    String(totalSize) +
    "-" +
    descriptor.version.slice(0, 24) +
    "\""
  );
}

function isLruManagedR2Key(key) {
  const value = String(key || "");
  return value.startsWith(MEDIA_CACHE_PREFIX + "media/") ||
    value.startsWith(MEDIA_CACHE_PREFIX + "mtproto-media/") ||
    value.startsWith(MEDIA_CACHE_PREFIX + "chunk/");
}

function r2CacheLruCoordinator(env) {
  if (!env?.PLAYBACK_GUARD) return null;
  const id = env.PLAYBACK_GUARD.idFromName(R2_CACHE_LRU_COORDINATOR_NAME);
  return env.PLAYBACK_GUARD.get(id);
}

async function acquireR2StreamLease(env, descriptor, size) {
  if (!isLruManagedR2Key(descriptor?.key)) return null;
  const coordinator = r2CacheLruCoordinator(env);
  if (!coordinator) return null;
  const leaseId = crypto.randomUUID();
  try {
    const result = await coordinator.pinCacheObject({
      key: descriptor.key,
      size: Number(size) || Number(descriptor.size) || 0,
      leaseId,
      now: Date.now(),
      leaseMs: R2_CACHE_STREAM_LEASE_MS,
    });
    if (!result?.ok) {
      logEvent("r2_cache_stream_pin_skipped", {
        kind: descriptor.kind,
        messageId: descriptor.messageId,
        reason: result?.error || "unknown",
      });
      return null;
    }
    const configuredMax = Number(envString(env, "R2_CACHE_MAX_BYTES"));
    const maxBytes = Number.isSafeInteger(configuredMax) && configuredMax > 0
      ? configuredMax
      : R2_CACHE_DEFAULT_MAX_BYTES;
    if (!result.indexInitialized || Number(result.totalBytes) > maxBytes) {
      await enforceR2CacheLimit(env, cacheBucket(env)).catch((error) => {
        logFailure("r2_lru_enforcement_failed", error, {
          phase: "cache-hit",
          kind: descriptor.kind,
          messageId: descriptor.messageId,
        });
      });
    }
    return { coordinator, leaseId };
  } catch (error) {
    logFailure("r2_cache_stream_pin_failed", error, {
      kind: descriptor.kind,
      messageId: descriptor.messageId,
    });
    return null;
  }
}

function leasedR2Body(body, lease) {
  if (!lease || !body?.getReader) return body;
  const reader = body.getReader();
  let released = false;
  let lastRenewedAt = Date.now();
  const release = async () => {
    if (released) return;
    released = true;
    await lease.coordinator.releaseCacheStream({ leaseId: lease.leaseId }).catch(() => {});
  };
  return new ReadableStream({
    async pull(controller) {
      try {
        const now = Date.now();
        if (now - lastRenewedAt >= R2_CACHE_STREAM_RENEW_INTERVAL_MS) {
          await lease.coordinator.renewCacheStream({
            leaseId: lease.leaseId,
            now,
            leaseMs: R2_CACHE_STREAM_LEASE_MS,
          }).catch(() => null);
          lastRenewedAt = now;
        }
        const item = await reader.read();
        if (item.done) {
          controller.close();
          await release();
        } else {
          controller.enqueue(item.value);
        }
      } catch (error) {
        controller.error(error);
        await release();
      }
    },
    async cancel(reason) {
      try { await reader.cancel(reason); } catch {}
      await release();
    },
  });
}

async function enforceR2CacheLimit(env, bucket, freshObject = null) {
  const coordinator = r2CacheLruCoordinator(env);
  if (!coordinator) return { skipped: true, reason: "PLAYBACK_GUARD_UNAVAILABLE" };
  const configuredMax = Number(envString(env, "R2_CACHE_MAX_BYTES"));
  const maxBytes = Number.isSafeInteger(configuredMax) && configuredMax > 0
    ? configuredMax
    : R2_CACHE_DEFAULT_MAX_BYTES;
  const targetRaw = envString(env, "R2_CACHE_EVICT_TARGET_BYTES");
  const configuredTarget = targetRaw ? Number(targetRaw) : Number.NaN;
  const targetBytes = Number.isSafeInteger(configuredTarget) && configuredTarget >= 0
    ? Math.min(configuredTarget, maxBytes)
    : Math.floor(maxBytes * R2_CACHE_EVICT_TARGET_RATIO);

  if (freshObject?.key && Number.isSafeInteger(Number(freshObject.size))) {
    await coordinator.recordR2CacheObject({
      key: freshObject.key,
      size: Number(freshObject.size),
      now: Date.now(),
    }).catch(() => null);
  }
  const currentStats = await coordinator.getR2CacheStats();
  if (currentStats.indexInitialized && currentStats.totalBytes <= maxBytes) {
    return { skipped: false, totalBytes: currentStats.totalBytes, evicted: 0 };
  }

  const items = [];
  let cursor;
  do {
    const page = await bucket.list({ prefix: MEDIA_CACHE_PREFIX, limit: 1000, cursor });
    for (const object of page.objects || []) {
      if (!isLruManagedR2Key(object.key) || String(object.key).includes(".tmp-")) continue;
      items.push({
        key: String(object.key),
        size: Number(object.size) || 0,
        lastAccessAt: object.uploaded instanceof Date ? object.uploaded.getTime() : Date.parse(object.uploaded || "") || Date.now(),
      });
    }
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);

  const indexed = await coordinator.syncR2CacheIndex({ items, now: Date.now() });
  if (indexed.totalBytes <= maxBytes) return { skipped: false, totalBytes: indexed.totalBytes, evicted: 0 };

  const reservation = await coordinator.reserveR2CacheEvictions({ targetBytes, now: Date.now() });
  let evicted = 0;
  for (const candidate of reservation.candidates || []) {
    try {
      await bucket.delete(candidate.key);
      await coordinator.finishR2CacheEviction({ key: candidate.key, deleted: true });
      evicted += Number(candidate.size) || 0;
      logEvent("r2_lru_eviction", {
        cacheKeyHash: await sha256Hex(candidate.key),
        size: Number(candidate.size) || 0,
      });
    } catch (error) {
      await coordinator.finishR2CacheEviction({ key: candidate.key, deleted: false }).catch(() => {});
      logFailure("r2_lru_eviction_failed", error, {
        cacheKeyHash: await sha256Hex(candidate.key),
      });
    }
  }
  if (reservation.remainingBytes > targetBytes) {
    logEvent("r2_lru_limit_partially_enforced", {
      totalBytes: indexed.totalBytes,
      remainingBytes: reservation.remainingBytes,
      targetBytes,
      activeStreamsProtected: true,
    });
  }
  return { skipped: false, totalBytes: indexed.totalBytes, evicted };
}

async function r2ObjectResponse(
  object,
  range,
  descriptor,
  totalSize,
  origin,
  env,
  chunked = false,
  source = "r2-cache",
  filename = "",
  playbackTraceId = null
) {
  if (!object?.body) {
    throw new Error("R2 cache object body is unavailable.");
  }

  logEvent("r2_stream", {
    playbackTraceId,
    kind: descriptor.kind,
    messageId: descriptor.messageId,
    chunkIndex:
      Number.isInteger(descriptor.idx)
        ? descriptor.idx
        : null,
    size:
      Number.isSafeInteger(object.size)
        ? object.size
        : null,
    rangeStart:
      range.partial ? range.start : 0,
    rangeLength:
      range.partial ? range.length : totalSize,
  });

  const requestId = source === "r2-cache" ? crypto.randomUUID() : null;
  const headers = mediaHeadersByKind({
    indexed: {
      file_name: filename,
      mime_type: object.httpMetadata?.contentType ||
        descriptor.mimeType,
      telegram_message_id: descriptor.messageId,
    },
    kind: descriptor.kind,
    totalSize,
    range,
    etag:
      object.httpEtag ||
      deterministicResponseEtag(
        descriptor,
        totalSize
      ),
    source,
    chunked,
    origin,
    env,
    requestId,
    playbackTraceId,
  });

  const lruEnabled = isLruManagedR2Key(descriptor?.key) && Boolean(r2CacheLruCoordinator(env));
  const lease = await acquireR2StreamLease(env, descriptor, object.size || totalSize);
  if (lruEnabled && !lease) {
    return mediaError(
      503,
      "R2_CACHE_STREAM_PIN_FAILED",
      origin,
      env,
      "The media cache object is currently reserved for eviction. Retry playback shortly."
    );
  }
  return new Response(
    leasedR2Body(object.body, lease),
    {
      status: range.partial ? 206 : 200,
      headers,
    }
  );
}

async function serveWholeMedia(
  request,
  env,
  indexed,
  descriptor,
  range,
  origin
) {
  const bucket = cacheBucket(env);

  const expected = buildExpectedMetadata({
    kind: descriptor.kind,
    messageId: descriptor.messageId,
    contentId: descriptor.contentId,
    sourceIdentity: descriptor.sourceIdentity,
    size: descriptor.size,
    mimeType: descriptor.mimeType,
    fileUniqueId: descriptor.fileUniqueId,
    version: descriptor.version,
  });

  const cached = await getValidatedCache(
    bucket,
    descriptor,
    expected
  );

  if (cached.hit) {
    const object = await getCachedBody(
      bucket,
      descriptor.key,
      range
    );
    if (!object) {
      logEvent("cache_miss", {
        reason: "r2-get-after-head-miss",
        kind: descriptor.kind,
        messageId: descriptor.messageId,
      });
    } else {
      return await r2ObjectResponse(
        object,
        range,
        descriptor,
        descriptor.size,
        origin,
        env,
        false,
        "r2-cache",
        descriptor.filename
      );
    }
  } else {
    logEvent("cache_miss", {
      kind: descriptor.kind,
      messageId: descriptor.messageId,
      cacheKeyHash: await sha256Hex(descriptor.key),
      reason: cached.reason,
    });
  }

  let fetchResult;
  try {
    fetchResult = await fetchWholeToCache(
      env,
      descriptor,
      expected
    );
  } catch (error) {
    if (error?.code === "TELEGRAM_FILE_TOO_LARGE") {
      return mediaError(
        413,
        "TELEGRAM_FILE_TOO_LARGE",
        origin,
        env,
        "Cloud Bot API getFile cannot download this source above 20 MB.",
        "needs_split"
      );
    }
    if (error?.code === "TELEGRAM_FILE_ID_MISSING") {
      return mediaError(
        422,
        "TELEGRAM_FILE_ID_MISSING",
        origin,
        env,
        "The authoritative Telegram file_id is not recorded yet."
      );
    }
    if (error?.code === "TELEGRAM_SOURCE_SIZE_MISMATCH") {
      return mediaError(
        422,
        "TELEGRAM_SOURCE_SIZE_MISMATCH",
        origin,
        env,
        error.message
      );
    }
    logFailure("failure", error, {
      phase: "whole-cache-fill",
      kind: descriptor.kind,
      messageId: descriptor.messageId,
    });
    return mediaError(
      502,
      "TELEGRAM_FILE_DOWNLOAD_FAILED",
      origin,
      env,
      "Telegram file delivery failed."
    );
  }

  const refreshedExpected = {
    ...expected,
    sourceEtag: fetchResult.sourceEtag,
  };

  const final = await bucket.head(
    descriptor.key
  );
  const validation = validateCacheObject(
    final,
    refreshedExpected
  );
  if (!validation.ok) {
    logFailure(
      "failure",
      new Error(
        "R2 cache failed post-write validation: " +
        validation.reason
      ),
      {
        phase: "whole-cache-post-write",
        kind: descriptor.kind,
        messageId: descriptor.messageId,
      }
    );
    return mediaError(
      502,
      "R2_CACHE_WRITE_UNVERIFIED",
      origin,
      env
    );
  }

  await enforceR2CacheLimit(env, bucket, { key: descriptor.key, size: descriptor.size }).catch((error) => {
    logFailure("r2_lru_enforcement_failed", error, { phase: "whole-media-cache" });
  });
  const object = await getCachedBody(
    bucket,
    descriptor.key,
    range
  );
  if (!object) {
    return mediaError(
      502,
      "R2_CACHE_READ_FAILED",
      origin,
      env
    );
  }

  return await r2ObjectResponse(
    object,
    range,
    descriptor,
    descriptor.size,
    origin,
    env,
    false,
    "r2-cache",
    descriptor.filename
  );
}

async function ensureChunkCached(
  env,
  descriptor
) {
  const bucket = cacheBucket(env);
  const expected = buildExpectedMetadata({
    kind: descriptor.kind,
    messageId: descriptor.messageId,
    contentId: descriptor.contentId,
    sourceIdentity: descriptor.sourceIdentity,
    size: descriptor.size,
    mimeType: descriptor.mimeType,
    fileUniqueId: descriptor.fileUniqueId,
    version: descriptor.version,
    sha256: descriptor.expectedSha256,
  });

  const cached = await getValidatedCache(
    bucket,
    descriptor,
    expected
  );

  if (cached.hit) {
    return {
      hit: true,
      expected,
      object: cached.object,
    };
  }

  logEvent("cache_miss", {
    kind: descriptor.kind,
    messageId: descriptor.messageId,
    chunkIndex: descriptor.idx,
    cacheKeyHash: await sha256Hex(descriptor.key),
    reason: cached.reason,
  });

  try {
    await fetchChunkToCache(
      env,
      descriptor,
      expected
    );
  } catch (error) {
    if (
      error?.code === "TELEGRAM_FILE_TOO_LARGE" ||
      error?.code === "TELEGRAM_CHUNK_TOO_LARGE"
    ) {
      throw Object.assign(
        new Error(
          "A Telegram chunk exceeds the approved Bot API chunk size."
        ),
        { code: "TELEGRAM_CHUNK_TOO_LARGE" }
      );
    }
    throw error;
  }

  const final = await bucket.head(
    descriptor.key
  );
  const validation = validateCacheObject(
    final,
    expected
  );
  if (!validation.ok) {
    throw new Error(
      "R2 chunk cache failed validation: " +
      validation.reason
    );
  }

  return {
    hit: false,
    expected,
    object: final,
  };
}

async function streamChunkPlan(
  env,
  plan,
  descriptor,
  totalSize,
  range,
  origin,
  streamLeases = new Map()
) {
  const bucket = cacheBucket(env);
  const controllerStream = new ReadableStream({
    async start(controller) {
      try {
        for (const entry of plan) {
          const chunkDescriptor = entry.chunkDescriptor;
          const subrange = {
            partial:
              entry.localStart !== 0 ||
              entry.localEnd !==
                chunkDescriptor.size - 1,
            start: entry.localStart,
            end: entry.localEnd,
            length: entry.length,
          };

          const object = await getCachedBody(
            bucket,
            chunkDescriptor.key,
            subrange
          );

          if (!object?.body) {
            const missingLease = streamLeases.get(chunkDescriptor.key);
            if (missingLease) {
              await missingLease.coordinator.releaseCacheStream({ leaseId: missingLease.leaseId }).catch(() => {});
              streamLeases.delete(chunkDescriptor.key);
            }
            throw new Error(
              "R2 chunk body became unavailable after validation."
            );
          }

          logEvent("r2_stream", {
            kind: descriptor.kind,
            messageId: descriptor.messageId,
            chunkIndex: chunkDescriptor.idx,
            rangeStart: entry.localStart,
            rangeLength: entry.length,
          });

          const lease = streamLeases.get(chunkDescriptor.key) || null;
          streamLeases.delete(chunkDescriptor.key);
          const reader = leasedR2Body(object.body, lease).getReader();
          try {
            while (true) {
              const result = await reader.read();
              if (result.done) break;
              controller.enqueue(result.value);
            }
          } finally {
            try {
              reader.releaseLock();
            } catch {}
          }
        }

        for (const lease of streamLeases.values()) {
          await lease.coordinator.releaseCacheStream({ leaseId: lease.leaseId }).catch(() => {});
        }
        streamLeases.clear();
        controller.close();
      } catch (error) {
        for (const lease of streamLeases.values()) {
          await lease.coordinator.releaseCacheStream({ leaseId: lease.leaseId }).catch(() => {});
        }
        streamLeases.clear();
        logFailure("failure", error, {
          phase: "chunk-stream",
          kind: descriptor.kind,
          messageId: descriptor.messageId,
        });
        controller.error(error);
      }
    },
  });

  const headers = mediaHeadersByKind({
    indexed: {
      file_name: descriptor.filename,
      mime_type: descriptor.mimeType,
    },
    kind: descriptor.kind,
    totalSize,
    range,
    etag: descriptor.responseEtag,
    source: "r2-cache",
    chunked: true,
    origin,
    env,
  });

  return new Response(
    controllerStream,
    {
      status: range.partial ? 206 : 200,
      headers,
    }
  );
}

async function handleChunkedMedia(
  request,
  env,
  indexed,
  policyRow,
  chunkInfo,
  kind,
  messageId,
  range,
  origin
) {
  if (chunkInfo.totalSize <= 0) {
    return mediaError(
      422,
      "EPISODE_CHUNKS_INVALID",
      origin,
      env,
      "Episode chunk metadata has no usable total size."
    );
  }

  const indexedSize = Number(indexed?.file_size || 0);
  if (
    Number.isSafeInteger(indexedSize) &&
    indexedSize > 0 &&
    indexedSize !== chunkInfo.totalSize
  ) {
    return mediaError(
      422,
      "EPISODE_CHUNKS_SIZE_MISMATCH",
      origin,
      env,
      "Chunk total size does not match the authoritative media index."
    );
  }

  const chunkRange = parseSingleRange(
    request.headers.get("range"),
    chunkInfo.totalSize
  );
  if (chunkRange.error) {
    const headers = new Headers({
      "Content-Range":
        "bytes */" + chunkInfo.totalSize,
      "Accept-Ranges": "bytes",
    });
    applyCors(headers, origin, env);
    return new Response(null, {
      status: 416,
      headers,
    });
  }

  const descriptors = [];
  for (const chunk of chunkInfo.chunks) {
    descriptors.push(
      await buildChunkDescriptor(
        kind,
        messageId,
        policyRow?.id,
        chunk,
        inferMimeType(
          {
            mimeType: indexed?.mime_type,
            attributes: [
              {
                className:
                  "DocumentAttributeFilename",
                fileName: indexed?.file_name || "",
              },
            ],
          },
          kind
        )
      )
    );
  }

  const planEntries = chunkRangePlan(
    chunkInfo.chunks,
    chunkRange.start,
    chunkRange.end
  ).map((entry) => {
    const descriptor =
      descriptors[entry.chunk.idx];
    return {
      ...entry,
      chunkDescriptor: descriptor,
    };
  });

  if (
    !planEntries.length ||
    planEntries.length > MAX_CHUNKS_PER_REQUEST
  ) {
    return mediaError(
      413,
      "CHUNK_REQUEST_TOO_LARGE",
      origin,
      env,
      "This request would require too many Telegram chunks for one Worker invocation."
    );
  }

  if (request.method === "HEAD") {
    const firstDescriptor =
      descriptors[0];

    const headers = mediaHeadersByKind({
      indexed,
      kind,
      totalSize: chunkInfo.totalSize,
      range: chunkRange,
      etag:
        deterministicResponseEtag(
          firstDescriptor,
          chunkInfo.totalSize
        ),
      source: "r2-cache",
      chunked: true,
      origin,
      env,
    });

    return new Response(null, {
      status: chunkRange.partial ? 206 : 200,
      headers,
    });
  }

  for (const planEntry of planEntries) {
    try {
      await ensureChunkCached(
        env,
        planEntry.chunkDescriptor
      );
    } catch (error) {
      if (
        error?.code === "TELEGRAM_CHUNK_TOO_LARGE"
      ) {
        return mediaError(
          413,
          "TELEGRAM_FILE_TOO_LARGE",
          origin,
          env,
          "A chunk exceeds the approved 19 MB chunk size.",
          "needs_split"
        );
      }
      if (
        error?.code === "TELEGRAM_FILE_ID_MISSING"
      ) {
        return mediaError(
          422,
          "TELEGRAM_FILE_ID_MISSING",
          origin,
          env,
          "A chunk does not have an authoritative Telegram file_id."
        );
      }
      logFailure("failure", error, {
        phase: "chunk-cache-fill",
        kind,
        messageId,
        chunkIndex:
          planEntry.chunkDescriptor.idx,
      });
      return mediaError(
        502,
        "TELEGRAM_CHUNK_DOWNLOAD_FAILED",
        origin,
        env,
        "Telegram chunk delivery failed."
      );
    }
  }

  const streamLeases = new Map();
  for (const planEntry of planEntries) {
    const chunkDescriptor = planEntry.chunkDescriptor;
    const lease = await acquireR2StreamLease(env, chunkDescriptor, chunkDescriptor.size);
    if (lease) streamLeases.set(chunkDescriptor.key, lease);
  }
  const lruEnabled = planEntries.every((entry) =>
    isLruManagedR2Key(entry.chunkDescriptor?.key)
  ) && Boolean(r2CacheLruCoordinator(env));
  if (lruEnabled && streamLeases.size !== planEntries.length) {
    for (const lease of streamLeases.values()) {
      await lease.coordinator.releaseCacheStream({ leaseId: lease.leaseId }).catch(() => {});
    }
    logEvent("r2_lru_enforcement_skipped", {
      phase: "chunk-stream",
      reason: "not-all-requested-chunks-pinned",
      pinnedChunks: streamLeases.size,
      requestedChunks: planEntries.length,
    });
    return mediaError(
      503,
      "R2_CACHE_STREAM_PIN_FAILED",
      origin,
      env,
      "One or more media chunks are currently reserved for eviction. Retry playback shortly."
    );
  }
  if (lruEnabled) {
    await enforceR2CacheLimit(env, cacheBucket(env)).catch((error) => {
      logFailure("r2_lru_enforcement_failed", error, { phase: "chunk-stream" });
    });
  }

  const first = descriptors[0];
  const aggregateVersion = await sha256Hex(
    descriptors
      .map((descriptor) => descriptor.version)
      .join("|")
  );

  const responseDescriptor = {
    kind,
    messageId: Number(messageId),
    version: aggregateVersion,
    mimeType: first.mimeType,
    filename: String(
      indexed?.file_name ||
      inferFilename({ attributes: [] }, kind)
    ),
    responseEtag:
      "\"hj-" +
      kind +
      "-" +
      String(messageId) +
      "-" +
      String(chunkInfo.totalSize) +
      "-" +
      aggregateVersion.slice(0, 24) +
      "\"",
  };

  return streamChunkPlan(
    env,
    planEntries,
    responseDescriptor,
    chunkInfo.totalSize,
    chunkRange,
    origin,
    streamLeases
  );
}

async function fillMtprotoMediaCache(env, descriptor, expected, sourcePeerId, sourceAccessHash, resolveSourceMessage = resolveTelegramSourceMessage) {
  if (!/^-?\d+$/.test(String(sourceAccessHash || "")) || String(sourceAccessHash) === "0") {
    throw Object.assign(new Error("The original Telegram channel access mapping is missing."), {
      code: "TELEGRAM_SOURCE_ACCESS_HASH_MISSING",
    });
  }

  const resolved = await resolveSourceMessage({
    env,
    sourcePeerId,
    sourceAccessHash,
    messageId: descriptor.messageId,
  });
  const ownedClient = Boolean(resolved?.ownsClient);
  let released = false;
  const releaseClient = async () => {
    if (released || !ownedClient) return;
    released = true;
    await disconnectMtprotoClient(resolved?.client);
  };

  try {
    if (!resolved?.message) {
      throw Object.assign(new Error("The original Telegram channel message was not found."), {
        code: "TELEGRAM_SOURCE_MESSAGE_NOT_FOUND",
      });
    }
    if (Number(resolved.message.id) !== Number(descriptor.messageId)) {
      throw Object.assign(new Error("Telegram resolved a different source message than the imported identity."), {
        code: "TELEGRAM_SOURCE_MESSAGE_ID_MISMATCH",
      });
    }
    const document = resolved.message.media?.document || resolved.message.document || null;
    if (!document) {
      throw Object.assign(new Error("The original Telegram message has no document media."), {
        code: "TELEGRAM_SOURCE_MEDIA_NOT_FOUND",
      });
    }

    const actualDocumentId = String(document.id ?? "").trim();
    const actualSize = Number(resolved.message.file?.size || document.size || 0);
    const actualMimeType = inferMimeType(document, descriptor.kind);
    if (
      actualDocumentId !== descriptor.documentId ||
      actualSize !== descriptor.size ||
      actualMimeType !== descriptor.mimeType
    ) {
      throw Object.assign(new Error("The scanned Telegram media metadata no longer matches the original channel message. Re-scan and re-import this episode."), {
        code: "TELEGRAM_SOURCE_METADATA_STALE",
      });
    }

    let iterator;
    try {
      const download = await resolved.client.iterDownload(resolved.message, { offset: 0 });
      iterator = download[Symbol.asyncIterator]();
    } catch {
      throw Object.assign(new Error("Telegram MTProto media download could not be started."), {
        code: "TELEGRAM_SOURCE_DOWNLOAD_START_FAILED",
      });
    }

    let received = 0;
    const body = new ReadableStream({
      async pull(controller) {
        try {
          const next = await iterator.next();
          if (next.done) {
            if (received !== descriptor.size) {
              throw Object.assign(new Error("Telegram media ended before the scanned file size was received."), {
                code: "TELEGRAM_SOURCE_SIZE_MISMATCH",
              });
            }
            await releaseClient();
            controller.close();
            return;
          }

          const chunk = next.value instanceof Uint8Array
            ? next.value
            : new Uint8Array(next.value);
          if (received + chunk.byteLength > descriptor.size) {
            throw Object.assign(new Error("Telegram media exceeded the scanned file size."), {
              code: "TELEGRAM_SOURCE_SIZE_MISMATCH",
            });
          }
          if (chunk.byteLength > 0) {
            received += chunk.byteLength;
            controller.enqueue(chunk);
          }

          if (received === descriptor.size) {
            const extra = await iterator.next();
            if (!extra.done) {
              throw Object.assign(new Error("Telegram media contains bytes beyond the scanned file size."), {
                code: "TELEGRAM_SOURCE_SIZE_MISMATCH",
              });
            }
            await releaseClient();
            controller.close();
          }
        } catch (error) {
          try { await iterator.return?.(); } catch {}
          await releaseClient();
          controller.error(error);
        }
      },
      async cancel() {
        try { await iterator.return?.(); } catch {}
        await releaseClient();
      },
    });

    const fixedLength = new FixedLengthStream(descriptor.size);
    const writePromise = writeCacheAtomically(
      cacheBucket(env),
      descriptor,
      fixedLength.readable,
      expected
    );
    const pipePromise = body.pipeTo(fixedLength.writable);
    try {
      await Promise.all([writePromise, pipePromise]);
    } catch (error) {
      try { await fixedLength.writable.abort(error); } catch {}
      await Promise.allSettled([writePromise, pipePromise]);
      throw error;
    }
  } finally {
    await releaseClient();
  }
}

async function ensureMtprotoMediaCache(env, descriptor, expected, sourcePeerId, sourceAccessHash, resolveSourceMessage = resolveTelegramSourceMessage) {
  const bucket = cacheBucket(env);
  const existingPromise = mtprotoCacheFillPromises.get(descriptor.key);
  if (existingPromise) {
    try {
      await existingPromise;
    } catch (error) {
      const afterWait = await getValidatedCache(bucket, descriptor, expected).catch(() => ({ hit: false }));
      if (!afterWait.hit) throw error;
    }
    return;
  }

  const fillPromise = (async () => {
    const existing = await getValidatedCache(bucket, descriptor, expected);
    if (existing.hit) return;

    let coordinator = null;
    let ownerToken = "";
    let ownsLock = false;
    const cacheKeyHash = await sha256Hex(descriptor.key);
    let renewalTimer = null;
    let stopLockRenewal = false;
    const renewCacheLock = async () => {
      if (stopLockRenewal || !coordinator || !ownerToken) return;
      try {
        const renewed = await coordinator.renewCacheFill({
          ownerToken,
          now: Date.now(),
          leaseMs: CACHE_FILL_LOCK_LEASE_MS,
        });
        if (!renewed?.renewed) {
          logEvent("cache_fill_lock_renewal_lost", { kind: descriptor.kind, messageId: descriptor.messageId, cacheKeyHash });
          return;
        }
      } catch (error) {
        logFailure("cache_fill_lock_renewal_failed", error, { kind: descriptor.kind, messageId: descriptor.messageId });
      }
      if (!stopLockRenewal) renewalTimer = setTimeout(renewCacheLock, CACHE_FILL_LOCK_RENEW_MS);
    };
    if (env?.PLAYBACK_GUARD) {
      const coordinatorId = env.PLAYBACK_GUARD.idFromName("cache:" + cacheKeyHash);
      coordinator = env.PLAYBACK_GUARD.get(coordinatorId);
      ownerToken = crypto.randomUUID();
      const lock = await coordinator.acquireCacheFill({
        ownerToken,
        now: Date.now(),
        leaseMs: CACHE_FILL_LOCK_LEASE_MS,
      });
      ownsLock = Boolean(lock?.acquired);

      if (!ownsLock) {
        logEvent("cache_fill_lock_wait", { kind: descriptor.kind, messageId: descriptor.messageId, cacheKeyHash });
        // Another Worker isolate owns the source fetch. Wait for its validated R2 object
        // rather than opening a second MTProto connection for the same media.
        const waitUntil = Date.now() + 15_000;
        let pollDelayMs = 500;
        while (Date.now() < waitUntil) {
          await new Promise((resolve) => setTimeout(resolve, pollDelayMs));
          const current = await bucket.head(descriptor.key);
          if (validateCacheObject(current, expected).ok) {
            logEvent("cache_fill_wait_completed", { kind: descriptor.kind, messageId: descriptor.messageId, cacheKeyHash });
            return;
          }
          pollDelayMs = Math.min(2_000, Math.round(pollDelayMs * 1.5));
        }

        const retryLock = await coordinator.acquireCacheFill({
          ownerToken,
          now: Date.now(),
          leaseMs: 600_000,
        });
        ownsLock = Boolean(retryLock?.acquired);
        if (!ownsLock) {
          logEvent("cache_fill_lock_busy", { kind: descriptor.kind, messageId: descriptor.messageId, cacheKeyHash });
          throw Object.assign(
            new Error("Another Worker isolate is still filling this Telegram media cache."),
            { code: "MTPROTO_R2_CACHE_FILL_IN_PROGRESS" }
          );
        }
      }
      if (ownsLock) {
        logEvent("cache_fill_lock_acquired", { kind: descriptor.kind, messageId: descriptor.messageId, cacheKeyHash });
        renewalTimer = setTimeout(renewCacheLock, CACHE_FILL_LOCK_RENEW_MS);
      }
    }

    try {
      const rechecked = await getValidatedCache(bucket, descriptor, expected);
      if (rechecked.hit) return;
      logEvent("telegram_origin_fetch_started", { kind: descriptor.kind, messageId: descriptor.messageId, cacheKeyHash, size: descriptor.size });
      await fillMtprotoMediaCache(env, descriptor, expected, sourcePeerId, sourceAccessHash, resolveSourceMessage);
      logEvent("telegram_origin_fetch_completed", { kind: descriptor.kind, messageId: descriptor.messageId, cacheKeyHash, size: descriptor.size });
    } finally {
      stopLockRenewal = true;
      if (renewalTimer) clearTimeout(renewalTimer);
      if (ownsLock && coordinator && ownerToken) {
        await coordinator.releaseCacheFill({ ownerToken }).then((result) => {
          if (result?.released) {
            logEvent("cache_fill_lock_released", { kind: descriptor.kind, messageId: descriptor.messageId, cacheKeyHash });
          }
        }).catch((error) => {
          logFailure("cache_fill_lock_release_failed", error, {
            kind: descriptor.kind,
            messageId: descriptor.messageId,
          });
        });
      }
    }
  })();
  mtprotoCacheFillPromises.set(descriptor.key, fillPromise);

  try {
    await fillPromise;
  } catch (error) {
    const afterFailure = await getValidatedCache(bucket, descriptor, expected).catch(() => ({ hit: false }));
    if (!afterFailure.hit) throw error;
  } finally {
    if (mtprotoCacheFillPromises.get(descriptor.key) === fillPromise) {
      mtprotoCacheFillPromises.delete(descriptor.key);
    }
  }
}

export async function serveMtprotoMediaFromR2(request, env, kind, messageId, sourcePeerId, policyRow, origin, resolveSourceMessage = resolveTelegramSourceMessage) {
  const playbackTraceId = getPlaybackTraceId(request);
  const descriptor = await buildMtprotoCacheDescriptor(kind, messageId, sourcePeerId, policyRow);
  if (descriptor.error) {
    const status = descriptor.error === "MTPROTO_R2_SINGLE_PUT_LIMIT" ? 413
      : descriptor.error === "TELEGRAM_SOURCE_MEDIA_TYPE_MISMATCH" ? 415
      : 422;
    const detail = descriptor.error === "MTPROTO_R2_SINGLE_PUT_LIMIT"
      ? "This file exceeds the current R2 single-PUT cache limit of 4.995 GiB (5 GiB minus 5 MiB). Multipart caching is not implemented; no media was copied."
      : descriptor.error === "TELEGRAM_SOURCE_MEDIA_TYPE_MISMATCH"
        ? "The saved Telegram media type does not match this playback route."
        : "The imported Telegram media metadata is incomplete. Re-scan and re-import this episode.";
    return mediaError(status, descriptor.error, origin, env, detail);
  }

  const range = parseSingleRange(request.headers.get("range"), descriptor.size);
  if (range.error) {
    const headers = new Headers({
      "Content-Range": "bytes */" + descriptor.size,
      "Accept-Ranges": "bytes",
      "Cache-Control": "private, no-store",
    });
    applyCors(headers, origin, env);
    applyPlaybackTraceHeaders(headers, playbackTraceId);
    return new Response(null, { status: 416, headers });
  }

  const bucket = cacheBucket(env);
  const expected = buildExpectedMetadata({
    kind: descriptor.kind,
    messageId: descriptor.messageId,
    contentId: descriptor.contentId,
    sourceIdentity: descriptor.sourceIdentity,
    size: descriptor.size,
    mimeType: descriptor.mimeType,
    fileUniqueId: descriptor.fileUniqueId,
    version: descriptor.version,
  });

  let cached;
  try {
    cached = await getValidatedCache(bucket, descriptor, expected);
  } catch (error) {
    logFailure("failure", error, { playbackTraceId, phase: "mtproto-r2-cache-check", kind, messageId });
    return mediaError(503, "MTPROTO_R2_CACHE_CHECK_FAILED", origin, env);
  }

  if (cached.hit) {
    if (request.method === "HEAD") {
      const headers = mediaHeadersByKind({
        indexed: { file_name: descriptor.filename, mime_type: descriptor.mimeType },
        kind,
        totalSize: descriptor.size,
        range,
        etag: deterministicResponseEtag(descriptor, descriptor.size),
        source: "r2-cache",
        chunked: false,
        origin,
        env,
      });
      applyPlaybackTraceHeaders(headers, playbackTraceId);
    return new Response(null, { status: range.partial ? 206 : 200, headers });
    }

    const object = await getCachedBody(bucket, descriptor.key, range);
    if (object?.body) {
      return await r2ObjectResponse(
        object, range, descriptor, descriptor.size, origin, env, false, "r2-cache", descriptor.filename, playbackTraceId
      );
    }
  }

  if (request.method === "HEAD") {
    const headers = mediaHeadersByKind({
      indexed: { file_name: descriptor.filename, mime_type: descriptor.mimeType },
      kind,
      totalSize: descriptor.size,
      range,
      etag: deterministicResponseEtag(descriptor, descriptor.size),
      source: "mtproto-channel",
      chunked: false,
      origin,
      env,
    });
    applyPlaybackTraceHeaders(headers, playbackTraceId);
      return new Response(null, { status: range.partial ? 206 : 200, headers });
  }

  const requestId = crypto.randomUUID();
  logEvent("mtproto_cold_cache_direct_stream", {
    requestId,
    playbackTraceId,
    kind,
    messageId,
    sourcePeerId,
    size: descriptor.size,
    rangeStart: range.start,
    rangeLength: range.length,
    cacheState: cached.hit ? "cache-object-unavailable" : "miss",
  });
  return streamSourcePinnedMediaDirect(
    request,
    env,
    kind,
    messageId,
    sourcePeerId,
    String(policyRow?.telegram_source_access_hash || ""),
    origin,
    policyRow,
    resolveSourceMessage,
    requestId
  );
}

async function streamSourcePinnedMedia(request, env, kind, messageId, sourcePeerId, policyRow, origin) {
  const documentId = String(policyRow?.telegram_source_document_id || "").trim();
  const fileSize = Number(policyRow?.telegram_source_file_size);
  const mimeType = String(policyRow?.telegram_source_mime_type || "").trim();
  const fileName = String(policyRow?.telegram_source_file_name || "").trim();
  const hasAnyMetadata = Boolean(documentId || fileSize || mimeType || fileName);
  const hasCompleteMetadata = Boolean(
    /^[1-9]\d*$/.test(documentId) &&
    Number.isSafeInteger(fileSize) && fileSize > 0
  );

  if (hasAnyMetadata && !hasCompleteMetadata) {
    return mediaError(422, "TELEGRAM_SOURCE_METADATA_INCOMPLETE", origin, env, "Re-scan and re-import this episode to save complete MTProto media metadata.");
  }
  if (hasCompleteMetadata) {
    return serveMtprotoMediaFromR2(request, env, kind, messageId, sourcePeerId, policyRow, origin);
  }

  return streamSourcePinnedMediaDirect(
    request,
    env,
    kind,
    messageId,
    sourcePeerId,
    String(policyRow?.telegram_source_access_hash || ""),
    origin,
    policyRow
  );
}

async function streamSourcePinnedMediaDirect(request, env, kind, messageId, sourcePeerId, sourceAccessHash, origin, policyRow = null, resolveSourceMessage = resolveTelegramSourceMessage, requestId = crypto.randomUUID()) {
  const playbackTraceId = getPlaybackTraceId(request);
  if (!/^-?\d+$/.test(String(sourceAccessHash || "")) || String(sourceAccessHash) === "0") {
    return mediaError(422, "TELEGRAM_SOURCE_ACCESS_HASH_MISSING", origin, env, "The original channel access mapping is missing. Re-scan and re-import this item before playback.");
  }

  let resolved;
  try {
    resolved = await resolveSourceMessage({
      env,
      sourcePeerId,
      sourceAccessHash,
      messageId,
      requestId,
      playbackTraceId,
    });
  } catch (error) {
    logFailure("mtproto_direct_source_lookup_failed", error, { requestId, playbackTraceId, kind, messageId, sourcePeerId });
    const code = String(error?.code || "");
    const status = code === "MTPROTO_CONFIG_MISSING" || code === "MTPROTO_SESSION_NOT_AUTHORIZED" ? 503
      : code === "TELEGRAM_SOURCE_PEER_MISMATCH" ? 403
      : 502;
    const safeCode = code || "MTPROTO_SOURCE_MEDIA_LOOKUP_FAILED";
    const detail = code === "MTPROTO_CONFIG_MISSING"
      ? "Telegram MTProto credentials and authorized session are not configured."
      : code === "MTPROTO_SESSION_NOT_AUTHORIZED"
        ? "The Telegram MTProto session is not authorized."
        : "The original Telegram channel message could not be resolved.";
    return mediaError(status, safeCode, origin, env, detail);
  }

  const ownedClient = Boolean(resolved?.ownsClient);
  let clientReleased = false;
  const releaseClient = async () => {
    if (clientReleased || !ownedClient) return;
    clientReleased = true;
    await disconnectMtprotoClient(resolved?.client);
  };

  let streamOwnsClient = false;
  try {
    if (!resolved?.message) return mediaError(404, "TELEGRAM_SOURCE_MESSAGE_NOT_FOUND", origin, env);
    const resolvedMessageId = Number(resolved.message.id);
    if (!Number.isSafeInteger(resolvedMessageId) || resolvedMessageId !== Number(messageId)) {
      return mediaError(409, "TELEGRAM_SOURCE_MESSAGE_MISMATCH", origin, env);
    }
    const document = resolved.message.media?.document || resolved.message.document || null;
    if (!document) return mediaError(404, "TELEGRAM_SOURCE_MEDIA_NOT_FOUND", origin, env);

    const attributes = Array.isArray(document.attributes) ? document.attributes : [];
    const hasAudio = attributes.some((item) => item?.className === "DocumentAttributeAudio");
    const hasVideo = attributes.some((item) => item?.className === "DocumentAttributeVideo");
    const mimeType = inferMimeType(document, kind);
    if (
      (kind === "audio" && !mimeType.startsWith("audio/") && !hasAudio) ||
      (kind === "video" && !mimeType.startsWith("video/") && !hasVideo) ||
      (kind === "document" && (mimeType.startsWith("audio/") || mimeType.startsWith("video/")))
    ) {
      return mediaError(415, "TELEGRAM_SOURCE_MEDIA_TYPE_MISMATCH", origin, env);
    }

    const fileSize = Number(resolved.message.file?.size || document.size || 0);
    if (!Number.isSafeInteger(fileSize) || fileSize <= 0) {
      return mediaError(422, "TELEGRAM_SOURCE_SIZE_INVALID", origin, env);
    }
    const expectedDocumentId = String(policyRow?.telegram_source_document_id || "").trim();
    const actualDocumentId = String(document.id ?? document.documentId ?? "").trim();
    const expectedFileSize = Number(policyRow?.telegram_source_file_size);
    const expectedMimeType = String(policyRow?.telegram_source_mime_type || "").trim().toLowerCase();
    if (
      (expectedDocumentId && expectedDocumentId !== actualDocumentId) ||
      (Number.isSafeInteger(expectedFileSize) && expectedFileSize > 0 && expectedFileSize !== fileSize) ||
      (expectedMimeType && expectedMimeType !== mimeType.toLowerCase())
    ) {
      return mediaError(409, "TELEGRAM_SOURCE_METADATA_STALE", origin, env, "The original Telegram media metadata changed after import. Re-scan and re-import this episode.");
    }
    const range = parseSingleRange(request.headers.get("range"), fileSize);
    if (range.error) {
      if (range.error === "unsatisfiable" || range.error === "invalid-size") {
        const headers = new Headers({
          "Content-Range": "bytes */" + fileSize,
          "Accept-Ranges": "bytes",
          "Cache-Control": "private, no-store",
        });
        applyCors(headers, origin, env);
        return new Response(null, { status: 416, headers });
      }
      return mediaError(416, "INVALID_MEDIA_RANGE", origin, env);
    }

    const filename = inferFilename(document, kind);
    const headers = new Headers({
      "Content-Type": mimeType,
      "Content-Length": String(range.length),
      "Accept-Ranges": "bytes",
      "Content-Disposition": "inline; filename*=UTF-8''" + encodeDispositionFilename(filename),
      "Cache-Control": "private, no-store",
      "X-HJ-Telegram-Source": "mtproto-channel",
      "Cross-Origin-Resource-Policy": "cross-origin",
    });
    if (range.partial) headers.set("Content-Range", "bytes " + range.start + "-" + range.end + "/" + fileSize);
    applyCors(headers, origin, env);
    headers.set("X-HJ-Request-ID", requestId);
    headers.set("Server-Timing", 'hj;desc="' + requestId + '"');
    headers.set("Timing-Allow-Origin", origin || "*");
    const exposedHeaders = String(headers.get("Access-Control-Expose-Headers") || "")
      .split(",").map((value) => value.trim()).filter(Boolean);
    for (const name of ["X-HJ-Request-ID", "Server-Timing"]) {
      if (!exposedHeaders.some((value) => value.toLowerCase() === name.toLowerCase())) exposedHeaders.push(name);
    }
    headers.set("Access-Control-Expose-Headers", exposedHeaders.join(", "));
    applyPlaybackTraceHeaders(headers, playbackTraceId);

    const status = range.partial ? 206 : 200;
    if (request.method === "HEAD") return new Response(null, { status, headers });

    logEvent("mtproto_direct_stream_started", {
      requestId,
      playbackTraceId,
      kind,
      messageId,
      sourcePeerId,
      size: fileSize,
      rangeStart: range.start,
      rangeLength: range.length,
      streamMode: "cold-cache-direct",
    });

    const alignment = 1024 * 1024;
    const alignedOffset = Math.floor(range.start / alignment) * alignment;
    let iterator;
    try {
      const download = await resolved.client.iterDownload(resolved.message, { offset: alignedOffset });
      iterator = download[Symbol.asyncIterator]();
    } catch (error) {
      logFailure("mtproto_direct_stream_start_failed", error, { requestId, playbackTraceId, kind, messageId, sourcePeerId, rangeStart: range.start, rangeLength: range.length });
      return mediaError(502, "TELEGRAM_SOURCE_DOWNLOAD_START_FAILED", origin, env);
    }

    let skipRemaining = range.start - alignedOffset;
    let remaining = range.length;
    let sourceBytesRead = 0;
    let responseBytesEnqueued = 0;
    let streamCancelled = false;
    let cancellationLogged = false;
    let streamPhase = "source_read";
    const streamTelemetry = () => ({
      requestId,
      playbackTraceId,
      kind,
      messageId,
      sourcePeerId,
      rangeStart: range.start,
      requestedBytes: range.length,
      sourceBytesRead,
      responseBytesEnqueued,
      remainingBytes: remaining,
    });
    const logCancellation = (cancellationReason) => {
      if (cancellationLogged) return;
      cancellationLogged = true;
      logEvent("mtproto_direct_stream_cancelled", {
        ...streamTelemetry(),
        cancellationReason,
      });
    };
    const body = new ReadableStream({
      async pull(controller) {
        try {
          while (remaining > 0) {
            streamPhase = "source_read";
            const next = await iterator.next();
            if (next.done) {
              const error = new Error("Telegram source ended before the requested media range was complete.");
              logFailure("mtproto_direct_stream_failed", error, {
                ...streamTelemetry(),
                failureKind: "source_short_read",
              });
              streamPhase = "cleanup";
              await releaseClient();
              controller.error(error);
              return;
            }
            let chunk = next.value instanceof Uint8Array ? next.value : new Uint8Array(next.value);
            sourceBytesRead += chunk.byteLength;
            if (skipRemaining > 0) {
              if (chunk.byteLength <= skipRemaining) {
                skipRemaining -= chunk.byteLength;
                continue;
              }
              chunk = chunk.subarray(skipRemaining);
              skipRemaining = 0;
            }
            const take = Math.min(chunk.byteLength, remaining);
            if (take > 0) {
              streamPhase = "downstream_enqueue";
              controller.enqueue(chunk.subarray(0, take));
              responseBytesEnqueued += take;
              remaining -= take;
            }
            if (remaining === 0) {
              try { await iterator.return?.(); } catch {}
              logEvent("mtproto_direct_stream_completed", {
                ...streamTelemetry(),
                completion: "complete",
              });
              streamPhase = "cleanup";
              await releaseClient();
              controller.close();
            }
            return;
          }
          await releaseClient();
          controller.close();
        } catch (error) {
          // A browser may cancel a media request while pull() is awaiting MTProto.
          // An enqueue failure is downstream cancellation/closure, not proof that
          // Telegram failed to provide the requested source bytes.
          if (streamCancelled || streamPhase === "downstream_enqueue") {
            logCancellation("downstream_cancelled");
            await releaseClient();
            return;
          }
          logFailure("mtproto_direct_stream_failed", error, {
            ...streamTelemetry(),
            failureKind: streamPhase === "cleanup" ? "client_cleanup_failed" : "source_read_failed",
          });
          await releaseClient();
          controller.error(error);
        }
      },
      async cancel() {
        streamCancelled = true;
        logCancellation("consumer_cancelled");
        try { await iterator.return?.(); } catch {}
        await releaseClient();
      },
    });

    const response = new Response(body, { status, headers });
    streamOwnsClient = true;
    return response;
  } finally {
    if (!streamOwnsClient) await releaseClient();
  }
}
async function handleMedia(
  request,
  env,
  kind,
  messageId
) {
  const parsedMessageId = parseMessageId(
    messageId
  );
  if (!parsedMessageId) {
    return mediaError(
      400,
      "INVALID_MESSAGE_ID",
      request.headers.get("origin") || "",
      env
    );
  }

  const origin =
    request.headers.get("origin") || "";

  const mediaUrl = new URL(request.url);
  const requestedSourcePeerId = String(mediaUrl.searchParams.get("source_peer_id") || "").trim();
  const legacySource = String(mediaUrl.searchParams.get("source") || "").trim();
  if (legacySource || (requestedSourcePeerId && !/^-100\d+$/.test(requestedSourcePeerId))) {
    return mediaError(400, "INVALID_TELEGRAM_SOURCE_PEER_ID", origin, env);
  }

  const listenerId = String(mediaUrl.searchParams.get("listener_id") || "").trim().slice(0, 256);
  if (listenerId && env?.PLAYBACK_GUARD) {
    try {
      const guard = await getPlaybackGuard(env, request);
      const deviceHash = await playbackDeviceHash(listenerId, request.headers.get("user-agent") || "");
      const limit = PLAYBACK_MEDIA_REQUEST_LIMITS[kind] || PLAYBACK_MEDIA_REQUEST_LIMITS.audio;
      const rate = await guard.recordMediaRequest(deviceHash, kind, Date.now(), limit);
      if (rate.cooldownUntil > Date.now()) {
        const retryAfter = Math.max(1, Math.ceil((rate.cooldownUntil - Date.now()) / 1000));
        logEvent("playback_device_media_cooldown", { kind, messageId: parsedMessageId, requestCount: rate.requests, limit });
        return playbackGuardResponse({ error: "DEVICE_COOLDOWN", retryAfter, limit }, 429, origin, env, retryAfter);
      }
    } catch (error) {
      logFailure("playback_media_rate_guard_unavailable", error, { kind, messageId: parsedMessageId });
      // Do not interrupt otherwise-authorized media when the optional abuse guard is unavailable.
    }
  }

  const access = await inspectMediaAccess(
    env,
    request,
    kind,
    parsedMessageId,
    requestedSourcePeerId
  );

  if (!access.ok) {
    return mediaError(
      access.status || 403,
      "MEDIA_ACCESS_DENIED",
      origin,
      env,
      access.error
    );
  }

  const isPreview = Boolean(
    access.viaPreview
  );
  const isProtected = Boolean(
    access.viaTicket ||
    isProtectedPolicy(access.row || {})
  );

  if (
    isProtected &&
    !access.viaTicket &&
    !isPreview
  ) {
    return mediaError(
      403,
      "SECURE_TICKET_REQUIRED",
      origin,
      env
    );
  }

  if (requestedSourcePeerId) {
    return streamSourcePinnedMedia(request, env, kind, parsedMessageId, requestedSourcePeerId, access.row || {}, origin);
  }

  try {
    const policyRow =
      access.row ||
      (
        await lookupMediaPolicy(
          env,
          kind,
          parsedMessageId
        )
      ).row;

    const contentId =
      Number(policyRow?.id) || 0;

    const streamingSources = await getStreamingMediaSources(
      env,
      kind,
      parsedMessageId,
      contentId
    );
    if (streamingSources.error) {
      const invalid = streamingSources.error?.code === "STREAMING_MEDIA_SOURCES_INVALID";
      return mediaError(
        invalid ? 422 : 503,
        invalid ? "STREAMING_MEDIA_SOURCES_INVALID" : "STREAMING_MEDIA_SOURCES_LOOKUP_FAILED",
        origin,
        env,
        streamingSources.error?.message || ""
      );
    }

    const indexed = streamingSources.present
      ? streamingSources.indexed
      : await getIndexedMedia(env, kind, parsedMessageId);

    if (!indexed) {
      return mediaError(
        404,
        "MEDIA_INDEX_NOT_FOUND",
        origin,
        env
      );
    }

    const size = Number(indexed.file_size);
    if (!Number.isSafeInteger(size) || size <= 0) {
      return mediaError(
        422,
        "MEDIA_INDEX_SIZE_MISSING",
        origin,
        env
      );
    }

    const chunkInfo = streamingSources.present
      ? streamingSources.chunkInfo
      : await getEpisodeChunks(env, kind, contentId);

    if (chunkInfo.error) {
      const code =
        chunkInfo.error?.code === "EPISODE_CHUNKS_INVALID"
          ? "EPISODE_CHUNKS_INVALID"
          : "EPISODE_CHUNKS_LOOKUP_FAILED";
      const status =
        chunkInfo.error?.code === "EPISODE_CHUNKS_INVALID"
          ? 422
          : 503;
      return mediaError(
        status,
        code,
        origin,
        env,
        chunkInfo.error?.message || ""
      );
    }

    if (chunkInfo.present) {
      return handleChunkedMedia(
        request,
        env,
        indexed,
        policyRow,
        chunkInfo,
        kind,
        parsedMessageId,
        null,
        origin
      );
    }

    const range = parseSingleRange(
      request.headers.get("range"),
      size
    );

    if (range.error) {
      const headers = new Headers({
        "Content-Range": "bytes */" + size,
        "Accept-Ranges": "bytes",
      });
      applyCors(headers, origin, env);
      return new Response(null, {
        status: 416,
        headers,
      });
    }

    if (size > TELEGRAM_BOT_GETFILE_LIMIT_BYTES) {
      return mediaError(
        413,
        "TELEGRAM_FILE_TOO_LARGE",
        origin,
        env,
        "Cloud Bot API getFile cannot download this source above 20 MB.",
        "needs_split"
      );
    }

    const descriptor =
      await buildMediaDescriptor(
        kind,
        parsedMessageId,
        indexed,
        access.row
      );

    if (request.method === "HEAD") {
      const expected = buildExpectedMetadata({
        kind,
        messageId: parsedMessageId,
        contentId: descriptor.contentId,
        sourceIdentity: descriptor.sourceIdentity,
        size: descriptor.size,
        mimeType: descriptor.mimeType,
        fileUniqueId: descriptor.fileUniqueId,
        version: descriptor.version,
      });

      const cached =
        await getValidatedCache(
          cacheBucket(env),
          descriptor,
          expected
        ).catch(() => ({
          hit: false,
          reason: "head-cache-check-failed",
        }));

      const source = cached.hit
        ? "r2-cache"
        : "r2-cache";

      const headers =
        mediaHeadersByKind({
          indexed,
          kind,
          totalSize: size,
          range,
          etag:
            deterministicResponseEtag(
              descriptor,
              size
            ),
          source,
          chunked: false,
          origin,
          env,
        });

      return new Response(null, {
        status: range.partial ? 206 : 200,
        headers,
      });
    }

    return serveWholeMedia(
      request,
      env,
      indexed,
      descriptor,
      range,
      origin
    );
  } catch (error) {
    logFailure("failure", error, {
      phase: "media-route",
      kind,
      messageId: parsedMessageId,
    });
    return mediaError(
      502,
      "MEDIA_STREAM_ERROR",
      origin,
      env,
      "Media streaming failed safely."
    );
  }
}

async function handleMediaTicket(
  request,
  env
) {
  const url = new URL(request.url);
  const origin = request.headers.get("origin") || "";
  const requestId = crypto.randomUUID();
  const ticketResponse = (payload, status) => {
    const response = jsonResponse(payload, status, origin, env);
    applyRequestCorrelationHeaders(response.headers, requestId, origin);
    logEvent("media_ticket_response", {
      requestId,
      kind: CONTENT_TYPES.has(type) ? type : null,
      messageId: messageId || null,
      status: Number(status) || 500,
    });
    return response;
  };
  const parts = url.pathname
    .split("/")
    .filter(Boolean);

  const type = String(
    parts[1] || ""
  ).toLowerCase();
  const messageId = parseMessageId(
    parts[3]
  );

  const sourcePeerId = String(url.searchParams.get("source_peer_id") || "").trim();
  const legacySource = String(url.searchParams.get("source") || "").trim();
  if (legacySource || (sourcePeerId && !/^-100\d+$/.test(sourcePeerId))) {
    return ticketResponse({ error: "INVALID_TELEGRAM_SOURCE_PEER_ID" }, 400);
  }

  if (
    parts.length !== 4 ||
    !CONTENT_TYPES.has(type) ||
    parts[2] !== "message" ||
    !messageId
  ) {
    return jsonResponse(
      { error: "INVALID_MEDIA_TICKET_REQUEST" },
      400,
      request.headers.get("origin") || "",
      env
    );
  }

  try {
    const access =
      await inspectMediaAccess(
        env,
        request,
        type,
        messageId,
        sourcePeerId
      );

    if (!access.ok) {
      return mediaError(
        access.status || 403,
        "MEDIA_ACCESS_DENIED",
        request.headers.get("origin") || "",
        env,
        access.error
      );
    }

    if (
      !access.row ||
      !isProtectedPolicy(access.row)
    ) {
      return ticketResponse({ error: "Media is not protected" }, 400);
    }

    const userId = String(
      access.user?.id ||
      access.userId ||
      ""
    ).trim();

    if (!userId) {
      return ticketResponse({ error: "Login is required for premium/VIP media." }, 401);
    }

    const token =
      await createMediaTicket(
        env,
        type,
        messageId,
        userId,
        request.headers.get("user-agent") || "",
        sourcePeerId
      );

    const mediaUrl =
      new URL(
        "/" +
        type +
        "/message/" +
        messageId,
        request.url
      ).toString() +
      "?ticket=" +
      encodeURIComponent(token) +
      (sourcePeerId ? "&source_peer_id=" + encodeURIComponent(sourcePeerId) : "");

    const headers = new Headers({
      "Content-Type":
        "application/json; charset=utf-8",
      "Cache-Control": "no-store",
    });
    applyCors(headers, origin, env);
    applyRequestCorrelationHeaders(headers, requestId, origin);

    logEvent("media_ticket_response", {
      requestId,
      kind: type,
      messageId,
      status: 200,
    });

    return new Response(
      JSON.stringify({
        url: mediaUrl,
        expires_at:
          new Date(
            Date.now() +
            MEDIA_TICKET_TTL_MS
          ).toISOString(),
      }),
      {
        status: 200,
        headers,
      }
    );
  } catch (error) {
    logFailure("failure", error, { phase: "media-ticket", requestId, kind: type, messageId });
    return ticketResponse({ error: "MEDIA_TICKET_ERROR" }, 503);
  }
}

const PLAYBACK_SESSION_LIMIT = 5;
const PLAYBACK_SESSION_IDLE_TTL_MS = 120_000;
const PLAYBACK_SESSION_IDLE_EVICT_MS = 100_000;
const PLAYBACK_ABUSE_WINDOW_MS = 60_000;
const PLAYBACK_ABUSE_FAILURE_LIMIT = 5;
const PLAYBACK_START_BURST_LIMIT = 15;
const PLAYBACK_MEDIA_REQUEST_LIMITS = Object.freeze({ audio: 180, video: 180, document: 360 });
const PLAYBACK_COOLDOWN_MS = 60_000;
const CACHE_FILL_LOCK_LEASE_MS = 600_000;
const CACHE_FILL_LOCK_RENEW_MS = 120_000;

function playbackGuardResponse(payload, status, origin, env, retryAfter = 0) {
  const headers = new Headers({
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  applyCors(headers, origin, env);
  if (retryAfter > 0) headers.set("Retry-After", String(retryAfter));
  return new Response(JSON.stringify(payload), { status, headers });
}

async function getPlaybackGuard(env, request) {
  const ip = String(request.headers.get("cf-connecting-ip") || "").trim();
  if (!ip || !env?.PLAYBACK_GUARD) {
    throw Object.assign(new Error("Playback guard binding or client IP is unavailable."), {
      code: "PLAYBACK_GUARD_UNAVAILABLE",
    });
  }
  const ipHash = await sha256Hex(ip);
  const id = env.PLAYBACK_GUARD.idFromName("ip:" + ipHash);
  return env.PLAYBACK_GUARD.get(id);
}

async function playbackDeviceHash(listenerId, userAgent) {
  return sha256Hex(String(listenerId) + "|" + String(userAgent || ""));
}

async function listenerResponse(request, env, name) {
  const origin = request.headers.get("origin") || "";
  if (request.method === "HEAD") {
    const headers = new Headers({ "Cache-Control": "no-store" });
    applyCors(headers, origin, env);
    return new Response(null, { status: 200, headers });
  }
  if (request.method !== "POST") {
    return playbackGuardResponse({ error: "METHOD_NOT_ALLOWED" }, 405, origin, env);
  }

  const url = new URL(request.url);
  const kind = String(url.searchParams.get("kind") || "").trim().toLowerCase();
  const messageId = parseMessageId(url.searchParams.get("messageId"));
  const sessionId = String(url.searchParams.get("sessionId") || "").trim();
  const listenerId = String(url.searchParams.get("listenerId") || "").trim().slice(0, 256);
  const ticket = String(url.searchParams.get("ticket") || "").trim();
  const sourcePeerId = String(url.searchParams.get("source_peer_id") || "").trim();
  const userAgent = String(request.headers.get("user-agent") || "");

  if (!["audio", "video", "document"].includes(kind) || !messageId ||
      (sourcePeerId && !/^-100\d+$/.test(sourcePeerId))) {
    return playbackGuardResponse({ error: "INVALID_PLAYBACK_SESSION" }, 400, origin, env);
  }

  let ticketUser = null;
  if (name === "start" && ticket) {
    ticketUser = await verifyMediaTicket(env, ticket, kind, messageId, userAgent, sourcePeerId);
    if (!ticketUser) {
      if (listenerId) {
        try {
          const guard = await getPlaybackGuard(env, request);
          const deviceHash = await playbackDeviceHash(listenerId, userAgent);
          const failure = await guard.recordFailure(deviceHash, Date.now());
          if (failure.cooldownUntil > Date.now()) {
            const retryAfter = Math.max(1, Math.ceil((failure.cooldownUntil - Date.now()) / 1000));
            return playbackGuardResponse({ error: "DEVICE_COOLDOWN", retryAfter }, 429, origin, env, retryAfter);
          }
        } catch (error) {
          logFailure("playback_guard_failure", error, { action: name });
        }
      }
      return playbackGuardResponse({ error: "INVALID_MEDIA_TICKET" }, 401, origin, env);
    }
  }

  const effectiveListenerId = listenerId || (ticketUser?.userId ? "account:" + ticketUser.userId : "");
  if (!effectiveListenerId) {
    return playbackGuardResponse({ error: "PLAYBACK_DEVICE_ID_REQUIRED" }, 400, origin, env);
  }

  try {
    const guard = await getPlaybackGuard(env, request);
    const deviceHash = await playbackDeviceHash(effectiveListenerId, userAgent);
    const now = Date.now();

    if (name === "start") {
      const result = await guard.startSession({
        sessionId: crypto.randomUUID(),
        deviceHash,
        kind,
        messageId,
        now,
        maxSessions: PLAYBACK_SESSION_LIMIT,
        idleTtlMs: PLAYBACK_SESSION_IDLE_TTL_MS,
      });
      if (!result.ok) {
        const retryAfter = Math.max(1, Math.ceil((Number(result.retryAfterMs) || PLAYBACK_SESSION_IDLE_TTL_MS) / 1000));
        return playbackGuardResponse(
          { error: result.error || "ACTIVE_SESSION_LIMIT", activeSessions: result.activeSessions, maxSessions: PLAYBACK_SESSION_LIMIT, retryAfter },
          429, origin, env, retryAfter
        );
      }
      logEvent("playback_session_started", { kind, messageId, activeSessions: result.activeSessions });
      return playbackGuardResponse({
        ok: true,
        sessionId: result.sessionId,
        activeSessions: result.activeSessions,
        maxSessions: PLAYBACK_SESSION_LIMIT,
        idleTtlMs: PLAYBACK_SESSION_IDLE_TTL_MS,
      }, 200, origin, env);
    }

    if (!sessionId || sessionId.length > 128) {
      return playbackGuardResponse({ error: "INVALID_PLAYBACK_SESSION" }, 400, origin, env);
    }

    if (name === "heartbeat") {
      const cooldown = await guard.checkCooldown(deviceHash, now);
      if (cooldown.cooldownUntil > now) {
        const retryAfter = Math.max(1, Math.ceil((cooldown.cooldownUntil - now) / 1000));
        return playbackGuardResponse({ error: "DEVICE_COOLDOWN", retryAfter }, 429, origin, env, retryAfter);
      }
      const result = await guard.heartbeat({ sessionId, deviceHash, now, idleTtlMs: PLAYBACK_SESSION_IDLE_TTL_MS });
      if (!result.ok) {
        const failure = await guard.recordFailure(deviceHash, now);
        if (failure.cooldownUntil > now) {
          const retryAfter = Math.max(1, Math.ceil((failure.cooldownUntil - now) / 1000));
          return playbackGuardResponse({ error: "DEVICE_COOLDOWN", retryAfter }, 429, origin, env, retryAfter);
        }
        return playbackGuardResponse({ error: "PLAYBACK_SESSION_EXPIRED" }, 410, origin, env);
      }
      return playbackGuardResponse({ ok: true, activeSessions: result.activeSessions }, 200, origin, env);
    }

    if (name === "end") {
      const result = await guard.endSession({ sessionId, deviceHash });
      return playbackGuardResponse({ ok: true, released: result.released }, 200, origin, env);
    }

    return playbackGuardResponse({ error: "NOT_FOUND" }, 404, origin, env);
  } catch (error) {
    logFailure("playback_guard_failure", error, { action: name });
    return playbackGuardResponse({ error: "PLAYBACK_GUARD_UNAVAILABLE" }, 503, origin, env, 5);
  }
}

export class PlaybackSessionGuard extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => {
      ctx.storage.sql.exec(`
        CREATE TABLE IF NOT EXISTS playback_sessions (
          session_id TEXT PRIMARY KEY,
          device_hash TEXT NOT NULL,
          kind TEXT NOT NULL,
          message_id INTEGER NOT NULL,
          created_at INTEGER NOT NULL,
          last_seen_at INTEGER NOT NULL,
          expires_at INTEGER NOT NULL
        )
      `);
      ctx.storage.sql.exec("CREATE INDEX IF NOT EXISTS playback_sessions_expiry_idx ON playback_sessions(expires_at)");
      ctx.storage.sql.exec(`
        CREATE TABLE IF NOT EXISTS playback_cache_fill_lock (
          id INTEGER PRIMARY KEY CHECK (id = 1),
          owner_token TEXT NOT NULL,
          expires_at INTEGER NOT NULL
        )
      `);
      ctx.storage.sql.exec(`
        CREATE TABLE IF NOT EXISTS playback_device_abuse (
          device_hash TEXT PRIMARY KEY,
          window_started_at INTEGER NOT NULL,
          failure_count INTEGER NOT NULL,
          cooldown_until INTEGER NOT NULL
        )
      `);
      ctx.storage.sql.exec(`
        CREATE TABLE IF NOT EXISTS playback_device_start_rate (
          device_hash TEXT PRIMARY KEY,
          window_started_at INTEGER NOT NULL,
          start_count INTEGER NOT NULL,
          cooldown_until INTEGER NOT NULL
        )
      `);
      ctx.storage.sql.exec(`
        CREATE TABLE IF NOT EXISTS playback_device_media_rate (
          device_hash TEXT PRIMARY KEY,
          window_started_at INTEGER NOT NULL,
          request_count INTEGER NOT NULL,
          cooldown_until INTEGER NOT NULL
        )
      `);
      ctx.storage.sql.exec(`
        CREATE TABLE IF NOT EXISTS r2_cache_objects (
          cache_key TEXT PRIMARY KEY,
          size_bytes INTEGER NOT NULL,
          last_access_at INTEGER NOT NULL,
          evicting INTEGER NOT NULL DEFAULT 0,
          evicting_until INTEGER NOT NULL DEFAULT 0
        )
      `);
      ctx.storage.sql.exec("CREATE INDEX IF NOT EXISTS r2_cache_lru_idx ON r2_cache_objects(evicting, last_access_at)");
      ctx.storage.sql.exec(`
        CREATE TABLE IF NOT EXISTS r2_cache_stream_leases (
          lease_id TEXT PRIMARY KEY,
          cache_key TEXT NOT NULL,
          expires_at INTEGER NOT NULL
        )
      `);
      ctx.storage.sql.exec("CREATE INDEX IF NOT EXISTS r2_cache_stream_lease_idx ON r2_cache_stream_leases(cache_key, expires_at)");
      ctx.storage.sql.exec(`
        CREATE TABLE IF NOT EXISTS r2_cache_state (
          id INTEGER PRIMARY KEY CHECK (id = 1),
          index_initialized INTEGER NOT NULL DEFAULT 0
        )
      `);
      ctx.storage.sql.exec("INSERT OR IGNORE INTO r2_cache_state (id, index_initialized) VALUES (1, 0)");
    });
  }

  async checkCooldown(deviceHash, now = Date.now()) {
    const failureRows = this.ctx.storage.sql.exec(
      "SELECT cooldown_until FROM playback_device_abuse WHERE device_hash = ? LIMIT 1",
      deviceHash
    ).toArray();
    const startRows = this.ctx.storage.sql.exec(
      "SELECT cooldown_until FROM playback_device_start_rate WHERE device_hash = ? LIMIT 1",
      deviceHash
    ).toArray();
    const mediaRows = this.ctx.storage.sql.exec(
      "SELECT cooldown_until FROM playback_device_media_rate WHERE device_hash = ? LIMIT 1",
      deviceHash
    ).toArray();
    return {
      cooldownUntil: Math.max(
        Number(failureRows[0]?.cooldown_until || 0),
        Number(startRows[0]?.cooldown_until || 0),
        Number(mediaRows[0]?.cooldown_until || 0)
      ),
    };
  }

  async recordFailure(deviceHash, now = Date.now()) {
    const rows = this.ctx.storage.sql.exec(
      "SELECT window_started_at, failure_count, cooldown_until FROM playback_device_abuse WHERE device_hash = ? LIMIT 1",
      deviceHash
    ).toArray();
    const previous = rows[0] || null;
    const existingCooldown = Number(previous?.cooldown_until || 0);
    if (existingCooldown > now) return { cooldownUntil: existingCooldown, failures: Number(previous?.failure_count || 0) };

    let windowStartedAt = Number(previous?.window_started_at || 0);
    let failures = Number(previous?.failure_count || 0);
    if (!windowStartedAt || now - windowStartedAt > PLAYBACK_ABUSE_WINDOW_MS) {
      windowStartedAt = now;
      failures = 0;
    }
    failures += 1;
    const cooldownUntil = failures >= PLAYBACK_ABUSE_FAILURE_LIMIT ? now + PLAYBACK_COOLDOWN_MS : 0;
    this.ctx.storage.sql.exec(
      `INSERT INTO playback_device_abuse (device_hash, window_started_at, failure_count, cooldown_until)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(device_hash) DO UPDATE SET
         window_started_at = excluded.window_started_at,
         failure_count = excluded.failure_count,
         cooldown_until = excluded.cooldown_until`,
      deviceHash, windowStartedAt, failures, cooldownUntil
    );
    return { cooldownUntil, failures };
  }

  async recordStartAttempt(deviceHash, now = Date.now()) {
    const rows = this.ctx.storage.sql.exec(
      "SELECT window_started_at, start_count, cooldown_until FROM playback_device_start_rate WHERE device_hash = ? LIMIT 1",
      deviceHash
    ).toArray();
    const previous = rows[0] || null;
    const existingCooldown = Number(previous?.cooldown_until || 0);
    if (existingCooldown > now) return { cooldownUntil: existingCooldown, starts: Number(previous?.start_count || 0) };

    let windowStartedAt = Number(previous?.window_started_at || 0);
    let starts = Number(previous?.start_count || 0);
    if (!windowStartedAt || now - windowStartedAt > PLAYBACK_ABUSE_WINDOW_MS) {
      windowStartedAt = now;
      starts = 0;
    }
    starts += 1;
    const cooldownUntil = starts >= PLAYBACK_START_BURST_LIMIT ? now + PLAYBACK_COOLDOWN_MS : 0;
    this.ctx.storage.sql.exec(
      `INSERT INTO playback_device_start_rate (device_hash, window_started_at, start_count, cooldown_until)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(device_hash) DO UPDATE SET
         window_started_at = excluded.window_started_at,
         start_count = excluded.start_count,
         cooldown_until = excluded.cooldown_until`,
      deviceHash, windowStartedAt, starts, cooldownUntil
    );
    return { cooldownUntil, starts };
  }

  async recordMediaRequest(deviceHash, kind, now = Date.now(), limit = PLAYBACK_MEDIA_REQUEST_LIMITS[kind] || 180) {
    const cooldown = await this.checkCooldown(deviceHash, now);
    if (cooldown.cooldownUntil > now) {
      return { cooldownUntil: cooldown.cooldownUntil, requests: 0 };
    }
    const rows = this.ctx.storage.sql.exec(
      "SELECT window_started_at, request_count, cooldown_until FROM playback_device_media_rate WHERE device_hash = ? LIMIT 1",
      deviceHash
    ).toArray();
    const previous = rows[0] || null;
    let windowStartedAt = Number(previous?.window_started_at || 0);
    let requests = Number(previous?.request_count || 0);
    if (!windowStartedAt || now - windowStartedAt >= PLAYBACK_ABUSE_WINDOW_MS) {
      windowStartedAt = now;
      requests = 0;
    }
    requests += 1;
    const cooldownUntil = requests > limit ? now + PLAYBACK_COOLDOWN_MS : 0;
    this.ctx.storage.sql.exec(
      `INSERT INTO playback_device_media_rate (device_hash, window_started_at, request_count, cooldown_until)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(device_hash) DO UPDATE SET
         window_started_at = excluded.window_started_at,
         request_count = excluded.request_count,
         cooldown_until = excluded.cooldown_until`,
      deviceHash, windowStartedAt, requests, cooldownUntil
    );
    return { cooldownUntil, requests };
  }

  async startSession({ sessionId, deviceHash, kind, messageId, now = Date.now(), maxSessions = PLAYBACK_SESSION_LIMIT, idleTtlMs = PLAYBACK_SESSION_IDLE_TTL_MS }) {
    const cooldown = await this.checkCooldown(deviceHash, now);
    if (cooldown.cooldownUntil > now) {
      return { ok: false, error: "DEVICE_COOLDOWN", retryAfterMs: cooldown.cooldownUntil - now };
    }
    const burst = await this.recordStartAttempt(deviceHash, now);
    if (burst.cooldownUntil > now) {
      return { ok: false, error: "DEVICE_COOLDOWN", retryAfterMs: burst.cooldownUntil - now };
    }

    this.ctx.storage.sql.exec("DELETE FROM playback_sessions WHERE expires_at <= ?", now);
    // One active slot per browser/device identity; restarting playback replaces its old lease.
    this.ctx.storage.sql.exec("DELETE FROM playback_sessions WHERE device_hash = ?", deviceHash);

    const oldestIdle = this.ctx.storage.sql.exec(
      "SELECT session_id FROM playback_sessions WHERE expires_at > ? AND last_seen_at <= ? ORDER BY last_seen_at ASC LIMIT 1",
      now,
      now - PLAYBACK_SESSION_IDLE_EVICT_MS
    ).toArray()[0];
    if (oldestIdle) {
      this.ctx.storage.sql.exec("DELETE FROM playback_sessions WHERE session_id = ?", String(oldestIdle.session_id));
    }

    const count = Number(this.ctx.storage.sql.exec("SELECT COUNT(*) AS count FROM playback_sessions").toArray()[0]?.count || 0);
    if (count >= maxSessions) {
      return { ok: false, error: "ACTIVE_SESSION_LIMIT", activeSessions: count, retryAfterMs: idleTtlMs };
    }

    const expiresAt = now + idleTtlMs;
    this.ctx.storage.sql.exec(
      "INSERT INTO playback_sessions (session_id, device_hash, kind, message_id, created_at, last_seen_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
      sessionId, deviceHash, kind, messageId, now, now, expiresAt
    );
    return { ok: true, sessionId, activeSessions: count + 1, expiresAt };
  }

  async heartbeat({ sessionId, deviceHash, now = Date.now(), idleTtlMs = PLAYBACK_SESSION_IDLE_TTL_MS }) {
    this.ctx.storage.sql.exec("DELETE FROM playback_sessions WHERE expires_at <= ?", now);
    this.ctx.storage.sql.exec(
      "UPDATE playback_sessions SET last_seen_at = ?, expires_at = ? WHERE session_id = ? AND device_hash = ?",
      now, now + idleTtlMs, sessionId, deviceHash
    );
    const rows = this.ctx.storage.sql.exec("SELECT changes() AS changed").toArray();
    if (Number(rows[0]?.changed || 0) !== 1) return { ok: false, activeSessions: 0 };
    const count = Number(this.ctx.storage.sql.exec("SELECT COUNT(*) AS count FROM playback_sessions").toArray()[0]?.count || 0);
    return { ok: true, activeSessions: count };
  }

  async endSession({ sessionId, deviceHash }) {
    this.ctx.storage.sql.exec(
      "DELETE FROM playback_sessions WHERE session_id = ? AND device_hash = ?",
      sessionId, deviceHash
    );
    const rows = this.ctx.storage.sql.exec("SELECT changes() AS changed").toArray();
    return { released: Number(rows[0]?.changed || 0) === 1 };
  }

  async acquireCacheFill({ ownerToken, now = Date.now(), leaseMs = 600_000 }) {
    this.ctx.storage.sql.exec("DELETE FROM playback_cache_fill_lock WHERE expires_at <= ?", now);
    const existing = this.ctx.storage.sql.exec(
      "SELECT owner_token, expires_at FROM playback_cache_fill_lock WHERE id = 1 LIMIT 1"
    ).toArray()[0];
    if (existing && Number(existing.expires_at) > now && String(existing.owner_token) !== String(ownerToken)) {
      return { acquired: false, retryAfterMs: Number(existing.expires_at) - now };
    }
    this.ctx.storage.sql.exec(
      `INSERT INTO playback_cache_fill_lock (id, owner_token, expires_at)
       VALUES (1, ?, ?)
       ON CONFLICT(id) DO UPDATE SET owner_token = excluded.owner_token, expires_at = excluded.expires_at`,
      ownerToken, now + leaseMs
    );
    return { acquired: true, expiresAt: now + leaseMs };
  }

  async renewCacheFill({ ownerToken, now = Date.now(), leaseMs = CACHE_FILL_LOCK_LEASE_MS }) {
    this.ctx.storage.sql.exec(
      "UPDATE playback_cache_fill_lock SET expires_at = ? WHERE id = 1 AND owner_token = ?",
      now + leaseMs,
      ownerToken
    );
    const rows = this.ctx.storage.sql.exec("SELECT changes() AS changed").toArray();
    return { renewed: Number(rows[0]?.changed || 0) === 1, expiresAt: now + leaseMs };
  }

  async releaseCacheFill({ ownerToken }) {
    this.ctx.storage.sql.exec(
      "DELETE FROM playback_cache_fill_lock WHERE id = 1 AND owner_token = ?",
      ownerToken
    );
    const rows = this.ctx.storage.sql.exec("SELECT changes() AS changed").toArray();
    return { released: Number(rows[0]?.changed || 0) === 1 };
  }

  async syncR2CacheIndex({ items = [], now = Date.now() }) {
    const normalized = Array.isArray(items) ? items : [];
    this.ctx.storage.sql.exec(
      "UPDATE r2_cache_objects SET evicting = 0, evicting_until = 0 WHERE evicting = 1 AND evicting_until <= ?",
      now
    );
    const keys = new Set(normalized.map((item) => String(item?.key || "")).filter(Boolean));
    for (const item of normalized) {
      const key = String(item?.key || "");
      const size = Number(item?.size);
      const accessedAt = Number(item?.lastAccessAt) || now;
      if (!key || !Number.isSafeInteger(size) || size < 0) continue;
      this.ctx.storage.sql.exec(
        `INSERT INTO r2_cache_objects (cache_key, size_bytes, last_access_at, evicting)
         VALUES (?, ?, ?, 0)
         ON CONFLICT(cache_key) DO UPDATE SET
           size_bytes = excluded.size_bytes,
           last_access_at = MAX(r2_cache_objects.last_access_at, excluded.last_access_at)`,
        key, size, accessedAt
      );
    }
    const known = this.ctx.storage.sql.exec("SELECT cache_key, evicting FROM r2_cache_objects").toArray();
    for (const row of known) {
      const key = String(row.cache_key || "");
      if (!keys.has(key) && Number(row.evicting || 0) === 0) {
        this.ctx.storage.sql.exec("DELETE FROM r2_cache_objects WHERE cache_key = ?", key);
      }
    }
    this.ctx.storage.sql.exec("DELETE FROM r2_cache_stream_leases WHERE expires_at <= ?", now);
    this.ctx.storage.sql.exec("UPDATE r2_cache_state SET index_initialized = 1 WHERE id = 1");
    const total = this.ctx.storage.sql.exec("SELECT COALESCE(SUM(size_bytes), 0) AS total_bytes FROM r2_cache_objects").toArray()[0];
    return { indexed: keys.size, totalBytes: Number(total?.total_bytes || 0), indexInitialized: true };
  }

  async getR2CacheStats() {
    const total = this.ctx.storage.sql.exec("SELECT COALESCE(SUM(size_bytes), 0) AS total_bytes FROM r2_cache_objects").toArray()[0];
    const state = this.ctx.storage.sql.exec("SELECT index_initialized FROM r2_cache_state WHERE id = 1 LIMIT 1").toArray()[0];
    return {
      totalBytes: Number(total?.total_bytes || 0),
      indexInitialized: Number(state?.index_initialized || 0) === 1,
    };
  }

  async recordR2CacheObject({ key, size, now = Date.now() }) {
    const cacheKey = String(key || "");
    const bytes = Number(size);
    if (!cacheKey || !Number.isSafeInteger(bytes) || bytes < 0) return { ok: false, error: "INVALID_CACHE_OBJECT" };
    this.ctx.storage.sql.exec(
      "UPDATE r2_cache_objects SET evicting = 0, evicting_until = 0 WHERE cache_key = ? AND evicting = 1 AND evicting_until <= ?",
      cacheKey, now
    );
    const existing = this.ctx.storage.sql.exec(
      "SELECT evicting FROM r2_cache_objects WHERE cache_key = ? LIMIT 1",
      cacheKey
    ).toArray()[0];
    if (Number(existing?.evicting || 0) === 1) return { ok: false, error: "CACHE_OBJECT_EVICTING" };
    this.ctx.storage.sql.exec(
      `INSERT INTO r2_cache_objects (cache_key, size_bytes, last_access_at, evicting, evicting_until)
       VALUES (?, ?, ?, 0, 0)
       ON CONFLICT(cache_key) DO UPDATE SET
         size_bytes = excluded.size_bytes,
         last_access_at = MAX(r2_cache_objects.last_access_at, excluded.last_access_at)`,
      cacheKey, bytes, now
    );
    return { ok: true, ...(await this.getR2CacheStats()) };
  }

  async pinCacheObject({ key, size, leaseId, now = Date.now(), leaseMs = R2_CACHE_STREAM_LEASE_MS }) {
    const cacheKey = String(key || "");
    const token = String(leaseId || "");
    const bytes = Number(size);
    if (!cacheKey || !token || !Number.isSafeInteger(bytes) || bytes < 0) return { ok: false, error: "INVALID_CACHE_LEASE" };
    this.ctx.storage.sql.exec("DELETE FROM r2_cache_stream_leases WHERE expires_at <= ?", now);
    this.ctx.storage.sql.exec(
      "UPDATE r2_cache_objects SET evicting = 0, evicting_until = 0 WHERE cache_key = ? AND evicting = 1 AND evicting_until <= ?",
      cacheKey, now
    );
    const existing = this.ctx.storage.sql.exec(
      "SELECT evicting FROM r2_cache_objects WHERE cache_key = ? LIMIT 1",
      cacheKey
    ).toArray()[0];
    if (Number(existing?.evicting || 0) === 1) return { ok: false, error: "CACHE_OBJECT_EVICTING" };
    this.ctx.storage.sql.exec(
      `INSERT INTO r2_cache_objects (cache_key, size_bytes, last_access_at, evicting)
       VALUES (?, ?, ?, 0)
       ON CONFLICT(cache_key) DO UPDATE SET
         size_bytes = excluded.size_bytes,
         last_access_at = excluded.last_access_at`,
      cacheKey, bytes, now
    );
    const expiresAt = now + Math.max(30_000, Number(leaseMs) || R2_CACHE_STREAM_LEASE_MS);
    this.ctx.storage.sql.exec(
      "INSERT OR REPLACE INTO r2_cache_stream_leases (lease_id, cache_key, expires_at) VALUES (?, ?, ?)",
      token, cacheKey, expiresAt
    );
    const total = this.ctx.storage.sql.exec("SELECT COALESCE(SUM(size_bytes), 0) AS total_bytes FROM r2_cache_objects").toArray()[0];
    const state = this.ctx.storage.sql.exec("SELECT index_initialized FROM r2_cache_state WHERE id = 1 LIMIT 1").toArray()[0];
    return {
      ok: true,
      expiresAt,
      totalBytes: Number(total?.total_bytes || 0),
      indexInitialized: Number(state?.index_initialized || 0) === 1,
    };
  }

  async renewCacheStream({ leaseId, now = Date.now(), leaseMs = R2_CACHE_STREAM_LEASE_MS }) {
    const expiresAt = now + Math.max(30_000, Number(leaseMs) || R2_CACHE_STREAM_LEASE_MS);
    this.ctx.storage.sql.exec(
      "UPDATE r2_cache_stream_leases SET expires_at = ? WHERE lease_id = ?",
      expiresAt, String(leaseId || "")
    );
    const rows = this.ctx.storage.sql.exec("SELECT changes() AS changed").toArray();
    return { renewed: Number(rows[0]?.changed || 0) === 1, expiresAt };
  }

  async releaseCacheStream({ leaseId }) {
    this.ctx.storage.sql.exec("DELETE FROM r2_cache_stream_leases WHERE lease_id = ?", String(leaseId || ""));
    const rows = this.ctx.storage.sql.exec("SELECT changes() AS changed").toArray();
    return { released: Number(rows[0]?.changed || 0) === 1 };
  }

  async reserveR2CacheEvictions({ targetBytes, now = Date.now() }) {
    const target = Math.max(0, Number(targetBytes) || 0);
    this.ctx.storage.sql.exec("DELETE FROM r2_cache_stream_leases WHERE expires_at <= ?", now);
    this.ctx.storage.sql.exec(
      "UPDATE r2_cache_objects SET evicting = 0, evicting_until = 0 WHERE evicting = 1 AND evicting_until <= ?",
      now
    );
    let total = Number(this.ctx.storage.sql.exec(
      "SELECT COALESCE(SUM(size_bytes), 0) AS total_bytes FROM r2_cache_objects"
    ).toArray()[0]?.total_bytes || 0);
    const rows = this.ctx.storage.sql.exec(
      `SELECT o.cache_key, o.size_bytes
       FROM r2_cache_objects o
       WHERE o.evicting = 0
         AND NOT EXISTS (
           SELECT 1 FROM r2_cache_stream_leases l
           WHERE l.cache_key = o.cache_key AND l.expires_at > ?
         )
       ORDER BY o.last_access_at ASC, o.cache_key ASC`,
      now
    ).toArray();
    const candidates = [];
    for (const row of rows) {
      if (total <= target) break;
      const key = String(row.cache_key || "");
      const size = Number(row.size_bytes || 0);
      this.ctx.storage.sql.exec(
        "UPDATE r2_cache_objects SET evicting = 1, evicting_until = ? WHERE cache_key = ? AND evicting = 0",
        now + 60_000, key
      );
      const changed = Number(this.ctx.storage.sql.exec("SELECT changes() AS changed").toArray()[0]?.changed || 0);
      if (!changed) continue;
      candidates.push({ key, size });
      total = Math.max(0, total - size);
    }
    return { candidates, remainingBytes: total, targetBytes: target };
  }

  async finishR2CacheEviction({ key, deleted }) {
    const cacheKey = String(key || "");
    if (deleted) {
      this.ctx.storage.sql.exec("DELETE FROM r2_cache_objects WHERE cache_key = ?", cacheKey);
      this.ctx.storage.sql.exec("DELETE FROM r2_cache_stream_leases WHERE cache_key = ?", cacheKey);
    } else {
      this.ctx.storage.sql.exec("UPDATE r2_cache_objects SET evicting = 0, evicting_until = 0 WHERE cache_key = ?", cacheKey);
    }
    return { ok: true };
  }
}


const TELEGRAM_UPLOAD_PART_LIMIT = TELEGRAM_CHUNK_LIMIT_BYTES;
const TELEGRAM_UPLOAD_MAX_PARTS = MAX_CHUNKS_PER_REQUEST;

async function queryStreamingUploadPart(env, sourceGroup, mediaKind, partIndex) {
  const params = new URLSearchParams({
    select: "original_telegram_message_id,source_telegram_message_id,source_group,part_index,part_count,file_name,mime_type,file_size,assembled_file_size,sha256,file_id,file_unique_id,updated_at",
    source_group: "eq." + sourceGroup,
    media_kind: "eq." + mediaKind,
    part_index: "eq." + String(partIndex),
    limit: "1",
  });
  const key = mediaIndexKey(env);
  const rows = await supabaseJson(
    env,
    "/rest/v1/streaming_media_sources?" + params.toString(),
    key,
    serviceRoleAuthorization(key)
  );
  return Array.isArray(rows) ? rows[0] || null : null;
}

async function insertStreamingUploadMapping(env, row) {
  required(env, ["SUPABASE_URL"]);
  const key = mediaIndexKey(env);
  const headers = {
    apikey: key,
    "Content-Type": "application/json",
    Accept: "application/json",
    Prefer: "return=representation",
  };
  const authorization = serviceRoleAuthorization(key);
  if (authorization) headers.Authorization = authorization;
  const base = envString(env, "SUPABASE_URL").replace(/\/+$/, "");
  const response = await fetch(base + "/rest/v1/streaming_media_sources", {
    method: "POST",
    headers,
    body: JSON.stringify([row]),
  });
  let payload = null;
  try { payload = await response.json(); } catch {}
  if (!response.ok) {
    throw Object.assign(
      new Error("Verified Telegram media mapping write failed with HTTP " + response.status),
      { statusCode: response.status }
    );
  }
  return Array.isArray(payload) ? payload[0] || row : row;
}

async function sendTelegramDocument(env, file, fileName, mimeType, caption) {
  required(env, ["TELEGRAM_BOT_TOKEN", "STORAGE_CHAT_ID"]);
  const token = envString(env, "TELEGRAM_BOT_TOKEN");
  const form = new FormData();
  form.set("chat_id", envString(env, "STORAGE_CHAT_ID"));
  form.set("caption", caption);
  form.set("document", new File([file], fileName, { type: mimeType }), fileName);
  const response = await fetch("https://api.telegram.org/bot" + token + "/sendDocument", {
    method: "POST",
    body: form,
  });
  let payload = null;
  try { payload = await response.json(); } catch {}
  if (!response.ok || !payload?.ok || !payload?.result?.message_id || !payload?.result?.document?.file_id) {
    throw new Error("Telegram Bot API could not store this media part.");
  }
  const message = payload.result;
  const document = message.document;
  if (!document.file_unique_id) {
    throw new Error("Telegram did not return a verified file_unique_id.");
  }
  if (Number(document.file_size || file.size) !== Number(file.size)) {
    throw new Error("Telegram confirmed a different upload size; mapping was not written.");
  }
  return { message, document };
}

async function handleMediaUpload(request, env) {
  const origin = request.headers.get("origin") || "";
  const authHeader = request.headers.get("authorization") || "";
  const user = await getSupabaseUser(env, authHeader);
  if (user?.app_metadata?.role !== "admin") {
    return jsonResponse({ error: authHeader ? "FORBIDDEN" : "UNAUTHORIZED" }, authHeader ? 403 : 401, origin, env);
  }

  let form;
  try {
    form = await request.formData();
  } catch {
    return jsonResponse({ error: "INVALID_MULTIPART_UPLOAD" }, 400, origin, env);
  }

  const mediaKind = String(form.get("media_kind") || "").trim().toLowerCase();
  const contentKind = String(form.get("content_kind") || "").trim().toLowerCase();
  const sourceGroup = String(form.get("source_group") || "").trim();
  const file = form.get("file");
  const partIndex = Number(form.get("part_index"));
  const partCount = Number(form.get("part_count"));
  const assembledSize = Number(form.get("assembled_file_size"));
  const contentIdRaw = Number(form.get("content_id"));
  const contentId = Number.isSafeInteger(contentIdRaw) && contentIdRaw > 0 ? contentIdRaw : null;
  const requestedOriginalId = Number(form.get("original_telegram_message_id")) || 0;
  const fileName = String(form.get("file_name") || file?.name || "media.bin")
    .replace(/[\r\n\0-\x1f\x7f]/g, "").slice(0, 180);
  const mimeType = String(form.get("mime_type") || file?.type || "application/octet-stream")
    .replace(/[\r\n]/g, "").slice(0, 120);

  if (!["audio", "video"].includes(mediaKind) || contentKind !== mediaKind) {
    return jsonResponse({ error: "UNSUPPORTED_MEDIA_KIND" }, 400, origin, env);
  }
  if (!(file instanceof File) || file.size < 1 || file.size > TELEGRAM_UPLOAD_PART_LIMIT) {
    return jsonResponse({ error: "MEDIA_PART_SIZE_INVALID", maxPartBytes: TELEGRAM_UPLOAD_PART_LIMIT }, 413, origin, env);
  }
  const extension = fileName.split(".").pop().toLowerCase();
  const allowedExtensions = mediaKind === "audio"
    ? new Set(["mp3", "m4a", "wav", "aac", "ogg", "flac"])
    : new Set(["mp4", "webm", "mov", "m4v"]);
  if (!allowedExtensions.has(extension)) {
    return jsonResponse({ error: "UNSUPPORTED_MEDIA_FILE_TYPE" }, 415, origin, env);
  }
  const expectedMimePrefix = mediaKind + "/";
  if (mimeType !== "application/octet-stream" && !mimeType.toLowerCase().startsWith(expectedMimePrefix)) {
    return jsonResponse({ error: "MEDIA_MIME_TYPE_MISMATCH" }, 415, origin, env);
  }
  if (!/^[A-Za-z0-9_-]{8,80}$/.test(sourceGroup)) {
    return jsonResponse({ error: "INVALID_UPLOAD_GROUP" }, 400, origin, env);
  }
  if (
    !Number.isSafeInteger(partIndex) || partIndex < 0 ||
    !Number.isSafeInteger(partCount) || partCount < 1 || partCount > TELEGRAM_UPLOAD_MAX_PARTS ||
    partIndex >= partCount ||
    !Number.isSafeInteger(assembledSize) || assembledSize < 1 ||
    Math.ceil(assembledSize / TELEGRAM_UPLOAD_PART_LIMIT) !== partCount
  ) {
    return jsonResponse({ error: "INVALID_MEDIA_PART_PLAN" }, 400, origin, env);
  }
  const expectedPartSize = Math.min(TELEGRAM_UPLOAD_PART_LIMIT, assembledSize - partIndex * TELEGRAM_UPLOAD_PART_LIMIT);
  if (file.size !== expectedPartSize) {
    return jsonResponse({ error: "MEDIA_PART_LENGTH_MISMATCH", expectedBytes: expectedPartSize }, 400, origin, env);
  }

  try {
    const existing = await queryStreamingUploadPart(env, sourceGroup, mediaKind, partIndex);
    if (existing) {
      const originalId = Number(existing.original_telegram_message_id);
      const mediaUrl = new URL("/" + mediaKind + "/message/" + originalId, request.url).toString();
      return jsonResponse({
        ok: true,
        telegramMessageId: originalId,
        sourceMessageId: Number(existing.source_telegram_message_id),
        partIndex,
        partCount,
        fileName: existing.file_name || fileName,
        mimeType: existing.mime_type || mimeType,
        size: Number(existing.assembled_file_size || assembledSize),
        url: mediaUrl,
        reused: true,
      }, 200, origin, env);
    }

    let originalId = requestedOriginalId;
    if (partIndex === 0 && originalId) {
      const first = await queryStreamingUploadPart(env, sourceGroup, mediaKind, 0);
      if (!first || Number(first.original_telegram_message_id) !== originalId) {
        return jsonResponse({ error: "UPLOAD_GROUP_FIRST_PART_MISMATCH" }, 409, origin, env);
      }
    }
    if (partIndex > 0) {
      const first = await queryStreamingUploadPart(env, sourceGroup, mediaKind, 0);
      if (!first || Number(first.part_count) !== partCount) {
        return jsonResponse({ error: "UPLOAD_FIRST_PART_REQUIRED" }, 409, origin, env);
      }
      if (!originalId) originalId = Number(first.original_telegram_message_id);
      if (Number(first.original_telegram_message_id) !== originalId) {
        return jsonResponse({ error: "UPLOAD_GROUP_MESSAGE_MISMATCH" }, 409, origin, env);
      }
    }

    const sha256 = await sha256Hex(new Uint8Array(await file.arrayBuffer()));
    const caption = "HJ GROUPS " + sourceGroup + " part " + String(partIndex + 1) + "/" + String(partCount);
    const uploaded = await sendTelegramDocument(env, file, fileName, mimeType, caption);
    const sourceMessageId = Number(uploaded.message.message_id);
    if (!originalId) originalId = sourceMessageId;

    const row = {
      content_kind: contentKind,
      content_id: contentId,
      source_group: sourceGroup,
      part_index: partIndex,
      part_count: partCount,
      source_telegram_message_id: sourceMessageId,
      media_kind: mediaKind,
      file_id: String(uploaded.document.file_id),
      file_unique_id: String(uploaded.document.file_unique_id || ""),
      file_name: fileName,
      mime_type: mimeType,
      file_size: Number(uploaded.document.file_size || file.size),
      original_telegram_message_id: originalId,
      assembled_file_size: partIndex === 0 ? assembledSize : null,
      sha256,
    };
    await insertStreamingUploadMapping(env, row);

    const mediaUrl = new URL("/" + mediaKind + "/message/" + originalId, request.url).toString();
    return jsonResponse({
      ok: true,
      telegramMessageId: originalId,
      sourceMessageId,
      partIndex,
      partCount,
      fileName,
      mimeType,
      size: assembledSize,
      url: mediaUrl,
      reused: false,
    }, 201, origin, env);
  } catch {
    logEvent("media_upload_failed", { mediaKind, partIndex, partCount, code: "MEDIA_UPLOAD_FAILED" });
    return jsonResponse({
      error: "MEDIA_UPLOAD_FAILED",
      detail: "Telegram upload or verified mapping failed. Retry this part with the same upload ID.",
    }, 503, origin, env);
  }
}

async function handleTelegramMessages(
  request,
  env
) {
  const origin =
    request.headers.get("origin") || "";
  const authHeader =
    request.headers.get("authorization") || "";
  const user =
    await getSupabaseUser(
      env,
      authHeader
    );

  if (user?.app_metadata?.role !== "admin") {
    return jsonResponse(
      {
        error: authHeader
          ? "FORBIDDEN"
          : "UNAUTHORIZED",
      },
      authHeader ? 403 : 401,
      origin,
      env
    );
  }

  const url = new URL(request.url);
  const requestedLimit = Number(
    url.searchParams.get("limit")
  );
  const limit = Number.isSafeInteger(
    requestedLimit
  )
    ? Math.min(
        100,
        Math.max(1, requestedLimit)
      )
    : 100;

  const requestedOffsetId =
    Number(
      url.searchParams.get("offset_id")
    );
  const offsetId =
    Number.isSafeInteger(
      requestedOffsetId
    ) && requestedOffsetId > 0
      ? requestedOffsetId
      : 0;

  const requestedType = String(
    url.searchParams.get("type") ||
    "audio"
  ).toLowerCase();

  const mediaType =
    CONTENT_TYPES.has(requestedType)
      ? requestedType
      : "audio";

  try {
    const params = new URLSearchParams({
      select:
        "telegram_message_id,file_name,mime_type,file_size,duration,width,height,updated_at",
      media_kind:
        "eq." + mediaType,
      order:
        "telegram_message_id.desc",
      limit: String(limit),
    });

    if (offsetId > 0) {
      params.set(
        "telegram_message_id",
        "lt." + String(offsetId)
      );
    }

    const rows =
      await mediaIndexJson(
        env,
        "/rest/v1/telegram_media_index?" +
        params.toString()
      );

    const mediaMessages =
      Array.isArray(rows)
        ? rows.map((row) => ({
            messageId: Number(
              row.telegram_message_id
            ),
            fileName:
              row.file_name ||
              (
                mediaType === "video"
                  ? "video.mp4"
                  : mediaType === "document"
                    ? "book.pdf"
                    : "audio.m4a"
              ),
            mimeType:
              row.mime_type || "",
            size: Number(
              row.file_size || 0
            ),
            duration: Number(
              row.duration || 0
            ),
            width: Number(
              row.width || 0
            ),
            height: Number(
              row.height || 0
            ),
            date:
              row.updated_at ||
              null,
          }))
        : [];

    const nextOffsetId =
      mediaMessages.length >= limit
        ? Number(
            mediaMessages[
              mediaMessages.length - 1
            ]?.messageId || 0
          )
        : 0;

    const headers = new Headers();
    applyCors(headers, origin, env);
    headers.set(
      "Cache-Control",
      "no-store"
    );
    headers.set(
      "X-HJ-Telegram-Next-Offset",
      nextOffsetId
        ? String(nextOffsetId)
        : ""
    );
    headers.set(
      "X-HJ-Telegram-Has-More",
      nextOffsetId
        ? "true"
        : "false"
    );
    headers.set(
      "Content-Type",
      "application/json; charset=utf-8"
    );

    return new Response(
      JSON.stringify(mediaMessages),
      { status: 200, headers }
    );
  } catch (error) {
    return jsonResponse(
      {
        error:
          "TELEGRAM_MESSAGES_ERROR",
        detail: String(
          error?.message || error
        )
          .replace(/[\r\n]+/g, " ")
          .slice(0, 180),
      },
      503,
      origin,
      env
    );
  }
}

export async function persistPrivateTelegramSourceMappings(env, type, page) {
  if (!["audio", "video", "document"].includes(String(type))) {
    throw Object.assign(new Error("Invalid Telegram media kind for source mapping."), {
      code: "INVALID_TELEGRAM_MEDIA_TYPE",
    });
  }

  const sourcePeerId = String(page?.sourcePeerId || "").trim();
  const messages = Array.isArray(page?.messages) ? page.messages : [];
  if (!messages.length) return { saved: 0, metadataSaved: true };
  if (!/^-100\d+$/.test(sourcePeerId)) {
    throw Object.assign(new Error("Telegram scan did not produce a canonical source peer ID."), {
      code: "TELEGRAM_CHANNEL_PEER_ID_UNAVAILABLE",
    });
  }

  const rows = messages.map((message) => {
    const messageId = Number(message?.messageId);
    const sourceAccessHash = String(message?.sourceAccessHash || "").trim();
    if (!Number.isSafeInteger(messageId) || messageId <= 0 ||
        !/^-?\d+$/.test(sourceAccessHash) || sourceAccessHash === "0" ||
        String(message?.sourcePeerId || sourcePeerId) !== sourcePeerId) {
      throw Object.assign(new Error("Telegram scan returned an invalid private source mapping."), {
        code: "TELEGRAM_SOURCE_MAPPING_INVALID",
      });
    }
    const documentId = String(message?.documentId || "").trim();
    const fileSize = Number(message?.size);
    const mimeType = String(message?.mimeType || "").trim().toLowerCase();
    const fileName = String(message?.fileName || "").trim();
    return {
      media_kind: type,
      source_peer_id: sourcePeerId,
      message_id: messageId,
      source_access_hash: sourceAccessHash,
      document_id: /^[1-9]\d*$/.test(documentId) ? documentId : null,
      file_size: Number.isSafeInteger(fileSize) && fileSize > 0 ? fileSize : null,
      mime_type: mimeType || null,
      file_name: fileName || null,
    };
  });

  const key = mediaIndexKey(env);
  const base = mediaIndexUrl(env).replace(/\/+$/, "");
  const endpoint = base + "/rest/v1/telegram_source_mappings?on_conflict=media_kind,source_peer_id,message_id";
  const headers = {
    apikey: key,
    "Content-Type": "application/json",
    Prefer: "resolution=merge-duplicates,return=minimal",
  };
  // Supabase sb_secret_* keys are opaque API keys, not JWTs. Send them only
  // via apikey; legacy service_role JWTs still require Authorization: Bearer.
  if (!key.startsWith("sb_secret_")) {
    headers.Authorization = "Bearer " + key;
  }
  const write = async (payload) => {
    const response = await fetch(endpoint, {
      method: "POST",
      headers,
      body: JSON.stringify(payload),
    });
    const body = await response.text().catch(() => "");
    return { response, body };
  };

  let result = await write(rows);
  let metadataSaved = true;
  if (!result.response.ok &&
      /PGRST204|PGRST205|could not find the .*column|column .* does not exist|schema cache/i.test(result.body)) {
    // Phase 3 supports private access-hash mappings without the Phase 4
    // document metadata. Retry only the additive Phase 4 columns.
    const phase3Rows = rows.map(({ document_id, file_size, mime_type, file_name, ...row }) => row);
    result = await write(phase3Rows);
    metadataSaved = false;
  }

  if (!result.response.ok) {
    const error = new Error("Unable to persist private Telegram source mappings (HTTP " + result.response.status + ").");
    error.statusCode = result.response.status;
    error.code = "TELEGRAM_SOURCE_MAPPING_WRITE_FAILED";
    throw error;
  }

  return { saved: rows.length, metadataSaved };
}

export function sanitizeTelegramScanMessages(messages) {
  return (Array.isArray(messages) ? messages : []).map(({ sourceAccessHash, ...message }) => message);
}

async function handleTelegramChannelScan(request, env) {
  const origin = request.headers.get("origin") || "";
  const authHeader = request.headers.get("authorization") || "";
  const user = await getSupabaseUser(env, authHeader);

  if (user?.app_metadata?.role !== "admin") {
    return jsonResponse(
      { error: authHeader ? "FORBIDDEN" : "UNAUTHORIZED" },
      authHeader ? 403 : 401,
      origin,
      env
    );
  }

  const url = new URL(request.url);
  const source = String(url.searchParams.get("source") || "").trim();
  const validUsername = /^@?[a-zA-Z][a-zA-Z0-9_]{3,}$/.test(source);
  const validTelegramLink = /^https:\/\/(?:www\.)?t\.me\/(?:[a-zA-Z][a-zA-Z0-9_]{3,}|\+?[A-Za-z0-9_-]+|c\/[0-9]+(?:\/[0-9]+)?)$/i.test(source);
  if (!source || source.length > 255 || (!validUsername && !validTelegramLink)) {
    return jsonResponse({ error: "INVALID_TELEGRAM_CHANNEL_SOURCE" }, 400, origin, env);
  }

  const requestedLimit = Number(url.searchParams.get("limit") || 100);
  const limit = Number.isSafeInteger(requestedLimit) ? Math.min(100, Math.max(1, requestedLimit)) : 100;
  const offsetId = Number(url.searchParams.get("offset_id") || 0);
  if (!Number.isSafeInteger(offsetId) || offsetId < 0) {
    return jsonResponse({ error: "INVALID_TELEGRAM_SCAN_CURSOR" }, 400, origin, env);
  }
  const type = String(url.searchParams.get("type") || "audio").toLowerCase();
  if (!["audio", "video", "document"].includes(type)) {
    return jsonResponse({ error: "INVALID_TELEGRAM_MEDIA_TYPE" }, 400, origin, env);
  }

  try {
    const page = await scanTelegramChannel({
      env,
      source,
      type,
      limit,
      offsetId,
    });
    const mappingWrite = await persistPrivateTelegramSourceMappings(env, type, page);
    const response = jsonResponse({
      messages: sanitizeTelegramScanMessages(page.messages),
      sourcePeerId: page.sourcePeerId,
      nextOffsetId: page.nextOffsetId,
      hasMore: page.hasMore,
      scannedCount: page.scannedCount,
      sourceMappingsSaved: mappingWrite.saved,
      sourceMetadataSaved: mappingWrite.metadataSaved,
      liveScanPerformed: true,
    }, 200, origin, env);
    response.headers.set("X-HJ-Telegram-Next-Offset", page.nextOffsetId ? String(page.nextOffsetId) : "");
    response.headers.set("X-HJ-Telegram-Has-More", page.hasMore ? "true" : "false");
    return response;
  } catch (error) {
    const code = String(error?.code || "");
    const status = code === "INVALID_TELEGRAM_CHANNEL_SOURCE" ? 400
      : code === "TELEGRAM_INVITE_LINK_REQUIRES_JOINED_CHANNEL" ? 403
      : code === "MTPROTO_SESSION_NOT_AUTHORIZED" || code === "MTPROTO_CONFIG_MISSING" ? 503
      : code === "TELEGRAM_CHANNEL_PEER_ID_UNAVAILABLE" || code === "TELEGRAM_CHANNEL_ACCESS_HASH_UNAVAILABLE" || code === "TELEGRAM_SOURCE_MAPPING_INVALID" ? 422
      : code === "TELEGRAM_SOURCE_MAPPING_WRITE_FAILED" ? 503
      : 502;
    const safeErrors = {
      MTPROTO_CONFIG_MISSING: "Telegram MTProto API credentials and authorized session are not configured.",
      MTPROTO_SESSION_NOT_AUTHORIZED: "The saved Telegram session is not authorized. Complete the Telegram session setup.",
      TELEGRAM_INVITE_LINK_REQUIRES_JOINED_CHANNEL: "The Telegram account must already be a member of this private channel. Use its private channel link after joining.",
      TELEGRAM_CHANNEL_PEER_ID_UNAVAILABLE: "Telegram did not return a stable channel ID; this scan cannot be imported safely.",
      TELEGRAM_CHANNEL_ACCESS_HASH_UNAVAILABLE: "Telegram did not return the account-scoped channel access mapping; this scan cannot be imported safely.",
      TELEGRAM_SOURCE_MAPPING_WRITE_FAILED: "The private Telegram source mapping store is unavailable. Verify the Phase 3 migration and Worker Supabase service configuration.",
      TELEGRAM_SOURCE_MAPPING_INVALID: "Telegram returned an invalid private source mapping; refresh the channel scan.",
      INVALID_TELEGRAM_CHANNEL_SOURCE: "The Telegram channel link or username is invalid.",
    };
    return jsonResponse({
      error: code || "TELEGRAM_SCAN_FAILED",
      detail: safeErrors[code] || "Telegram channel scan failed. Check channel access and retry.",
    }, status, origin, env);
  }
}

async function handleTelegramStatus(
  request,
  env
) {
  const requiredKeys = [
    "TELEGRAM_BOT_TOKEN",
    "SUPABASE_URL",
    "SUPABASE_PUBLISHABLE_KEY",
  ];

  const missing = requiredKeys.filter(
    (key) => !envString(env, key)
  );
  try { mediaIndexKey(env); } catch { missing.push("SUPABASE_SECRET_KEY_OR_SERVICE_ROLE_KEY"); }

  if (!env?.MEDIA_CACHE) missing.push("MEDIA_CACHE");

  const uniqueMissing = [...new Set(missing)];
  const uploadMissing = ["STORAGE_CHAT_ID"].filter((key) => !envString(env, key));
  const configured = uniqueMissing.length === 0;
  const uploadConfigured = configured && uploadMissing.length === 0;

  let botIdentity = null;
  const url = new URL(request.url);
  if (url.searchParams.get("ping") === "1" && envString(env, "TELEGRAM_BOT_TOKEN")) {
    try {
      const response = await fetch(
        "https://api.telegram.org/bot" + envString(env, "TELEGRAM_BOT_TOKEN") + "/getMe"
      );
      const payload = await response.json();
      if (response.ok && payload?.ok && payload?.result?.id) {
        botIdentity = {
          id: Number(payload.result.id),
          username: String(payload.result.username || ""),
        };
      } else {
        missing.push("TELEGRAM_BOT_TOKEN_INVALID");
      }
    } catch {
      missing.push("TELEGRAM_BOT_API_UNREACHABLE");
    }
  }

  const finalMissing = [...new Set(missing)];
  const finalConfigured = finalMissing.length === 0;

  return jsonResponse(
    {
      ok: finalConfigured,
      uploadConfigured: finalConfigured && uploadMissing.length === 0,
      uploadMissing,
      telegramConfigured: Boolean(envString(env, "TELEGRAM_BOT_TOKEN")),
      botIdentity,
      botApiStreaming: true,
      r2CacheConfigured: Boolean(env?.MEDIA_CACHE),
      durableObjectsUsed: Boolean(env?.PLAYBACK_GUARD),
      mediaIndexConfigured: Boolean(
        envString(env, "SUPABASE_URL") &&
        (envString(env, "SUPABASE_SECRET_KEY") || envString(env, "SUPABASE_SERVICE_ROLE_KEY"))
      ),
      mediaIndexSource: "HJ_WEB_SUPABASE_ONLY",
      missing: finalMissing,
    },
    finalConfigured ? 200 : 503,
    request.headers.get("origin") || "",
    env
  );
}

export {
  buildMediaDescriptor,
  buildChunkDescriptor,
  getEpisodeChunks,
  parseSingleRange,
  createMediaTicket,
  verifyMediaTicket,
  mediaHeadersByKind,
  applyRequestCorrelationHeaders,
};

export default {
  async fetch(request, env) {
    const origin =
      request.headers.get("origin") || "";
    const url = new URL(request.url);

    try {
      const method =
        request.method.toUpperCase();

      if (method === "OPTIONS") {
        const headers = new Headers();
        applyCors(
          headers,
          origin,
          env
        );
        return new Response(null, {
          status: 204,
          headers,
        });
      }

      if (
        LISTENER_PATHS.has(
          url.pathname
        )
      ) {
        return listenerResponse(
          request,
          env,
          url.pathname
            .split("/")
            .filter(Boolean)
            .pop() || "unknown"
        );
      }

      if (method === "POST" && url.pathname === "/admin/media/upload") {
        return handleMediaUpload(request, env);
      }

      if (
        method !== "GET" &&
        method !== "HEAD"
      ) {
        return jsonResponse(
          { error: "METHOD_NOT_ALLOWED" },
          405,
          origin,
          env
        );
      }

      if (
        url.pathname === "/" ||
        url.pathname === "/health"
      ) {
        return jsonResponse(
          {
            status: "ok",
            service:
              "hj-telegram-streaming-cloudflare",
            directTelegram: false,
            botApiStreaming: true,
            r2Cache: true,
            durableObjectsUsed: Boolean(env?.PLAYBACK_GUARD),
          },
          200,
          origin,
          env
        );
      }

      if (
        url.pathname ===
        "/telegram/status"
      ) {
        return handleTelegramStatus(
          request,
          env
        );
      }

      if (
        url.pathname ===
        "/telegram/messages"
      ) {
        return handleTelegramMessages(
          request,
          env
        );
      }

      if (
        url.pathname ===
        "/telegram/scan"
      ) {
        return handleTelegramChannelScan(
          request,
          env
        );
      }

      const parts = url.pathname
        .split("/")
        .filter(Boolean);

      if (
        parts.length === 4 &&
        parts[0] === "document" &&
        parts[1] === "preview" &&
        parts[2] === "message"
      ) {
        return mediaError(
          501,
          "DOCUMENT_PREVIEW_NOT_CONFIGURED",
          origin,
          env,
          "A protected PDF/EPUB preview derivative has not been configured. Unlock the full book to continue; the original Telegram document is not exposed as a free preview."
        );
      }

      if (
        parts.length === 4 &&
        parts[0] === "media-ticket" &&
        parts[2] === "message"
      ) {
        return handleMediaTicket(
          request,
          env
        );
      }

      if (
        parts.length === 3 &&
        CONTENT_TYPES.has(
          parts[0]
        ) &&
        parts[1] === "message"
      ) {
        return handleMedia(
          request,
          env,
          parts[0],
          parts[2]
        );
      }

      return jsonResponse(
        { error: "NOT_FOUND" },
        404,
        origin,
        env
      );
    } catch (error) {
      logFailure(
        "failure",
        error,
        { phase: "unhandled" }
      );
      return jsonResponse(
        { error: "INTERNAL_SERVER_ERROR" },
        500,
        origin,
        env
      );
    }
  },
};
