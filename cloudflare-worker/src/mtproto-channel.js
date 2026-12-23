import { Api, TelegramClient, sessions } from "teleproto";
import {
  buildTelegramScanPage,
  normalizeTelegramChannelSource,
  normalizeTelegramPeerId,
  normalizeTelegramScanMessage,
} from "./telegram-scan.js";

function logMtprotoEvent(event, fields = {}) {
  try {
    console.log(JSON.stringify({
      service: "hj-telegram-streaming",
      event,
      at: new Date().toISOString(),
      ...fields,
    }));
  } catch {}
}

function envValue(env, ...names) {
  for (const name of names) {
    const value = String(env?.[name] ?? "").trim();
    if (value) return value;
  }
  return "";
}

function getTelegramConfig(env) {
  const apiId = Number(envValue(env, "TELEGRAM_API_ID", "API_ID"));
  const apiHash = envValue(env, "TELEGRAM_API_HASH", "API_HASH");
  const session = envValue(env, "TELEGRAM_SESSION");
  if (!Number.isSafeInteger(apiId) || apiId <= 0 || !apiHash || !session) {
    const error = new Error("MTProto credentials are not configured.");
    error.code = "MTPROTO_CONFIG_MISSING";
    throw error;
  }
  return { apiId, apiHash, session };
}

export async function disconnectMtprotoClient(client) {
  try {
    await client?.disconnect?.();
  } catch {
    // Cleanup is best-effort; never expose Telegram transport details.
  }
}

export async function getAuthorizedMtprotoClient(
  env,
  clientFactory = (session, apiId, apiHash, options) =>
    new TelegramClient(session, apiId, apiHash, options),
  sessionFactory = (session) => new sessions.StringSession(session),
  diagnosticContext = {}
) {
  const config = getTelegramConfig(env);
  const client = clientFactory(
    sessionFactory(config.session),
    config.apiId,
    config.apiHash,
    {
      connectionRetries: 1,
      reconnectRetries: 1,
      autoReconnect: true,
      timeout: 15000,
    }
  );
  const context = {
    operation: "source-message",
    requestId: diagnosticContext.requestId || null,
    playbackTraceId: diagnosticContext.playbackTraceId || null,
    messageId: diagnosticContext.messageId || null,
    sourcePeerId: diagnosticContext.sourcePeerId || null,
  };
  let phase = "connect";
  let phaseStartedAt = Date.now();
  logMtprotoEvent("mtproto_client_phase_started", { ...context, phase });
  try {
    await client.connect();
    logMtprotoEvent("mtproto_client_phase_completed", {
      ...context, phase, durationMs: Date.now() - phaseStartedAt,
    });
    phase = "authorization";
    phaseStartedAt = Date.now();
    logMtprotoEvent("mtproto_client_phase_started", { ...context, phase });
    const authorized = await client.isUserAuthorized();
    logMtprotoEvent("mtproto_client_phase_completed", {
      ...context, phase, durationMs: Date.now() - phaseStartedAt, authorized: Boolean(authorized),
    });
    if (!authorized) {
      const error = new Error("The configured MTProto session is not authorized.");
      error.code = "MTPROTO_SESSION_NOT_AUTHORIZED";
      throw error;
    }
    return client;
  } catch (error) {
    logMtprotoEvent("mtproto_client_phase_failed", {
      ...context,
      phase,
      durationMs: Date.now() - phaseStartedAt,
      errorCode: String(error?.code || "MTPROTO_CLIENT_PHASE_FAILED").slice(0, 80),
    });
    await disconnectMtprotoClient(client);
    throw error;
  }
}

function telegramDateSeconds(value) {
  if (value instanceof Date) return Math.floor(value.getTime() / 1000);
  const number = Number(value || 0);
  if (!Number.isFinite(number) || number <= 0) return 0;
  return number > 100000000000 ? Math.floor(number / 1000) : Math.floor(number);
}

function getDocumentMetadata(message) {
  const document = message?.media?.document || message?.document || null;
  if (!document) return null;
  const attributes = Array.isArray(document.attributes) ? document.attributes : [];
  const filename = attributes.find((item) => item?.className === "DocumentAttributeFilename" || item?.fileName || item?.file_name);
  const audio = attributes.find((item) => item?.className === "DocumentAttributeAudio" || item?.title || item?.performer);
  const video = attributes.find((item) => item?.className === "DocumentAttributeVideo" || item?.w || item?.h);
  return {
    document,
    documentId: String(document.id ?? ""),
    fileName: String(filename?.fileName || filename?.file_name || ""),
    mimeType: String(document.mimeType || document.mime_type || "").toLowerCase(),
    size: Number(document.size || document.fileSize || document.file_size || 0),
    duration: Number(audio?.duration || video?.duration || 0),
    width: Number(video?.w || video?.width || 0),
    height: Number(video?.h || video?.height || 0),
    audioTitle: String(audio?.title || ""),
    performer: String(audio?.performer || ""),
  };
}

function matchesMediaType(metadata, type) {
  const attributes = Array.isArray(metadata.document?.attributes) ? metadata.document.attributes : [];
  const audio = attributes.some((item) => item?.className === "DocumentAttributeAudio");
  const video = attributes.some((item) => item?.className === "DocumentAttributeVideo");
  if (type === "audio") return metadata.mimeType.startsWith("audio/") || audio;
  if (type === "video") return metadata.mimeType.startsWith("video/") || video;
  if (type === "document") return !metadata.mimeType.startsWith("audio/") && !metadata.mimeType.startsWith("video/");
  return false;
}

export async function scanTelegramChannel({ env, source, type = "audio", limit = 100, offsetId = 0, clientOverride, clientFactory, sessionFactory } = {}) {
  const normalizedSource = normalizeTelegramChannelSource(source);
  if (!normalizedSource) {
    const error = new Error("Invalid Telegram channel source.");
    error.code = "INVALID_TELEGRAM_CHANNEL_SOURCE";
    throw error;
  }
  const safeLimit = Math.min(100, Math.max(1, Number(limit) || 100));
  const safeOffset = Math.max(0, Number(offsetId) || 0);
  const ownsClient = !clientOverride;
  const client = clientOverride || await getAuthorizedMtprotoClient(env, clientFactory, sessionFactory);
  try {
    let entity;
    if (normalizedSource.kind === "invite") {
      // Check membership without joining. Telegram returns ChatInviteAlready with
      // a chat only when this authorized account is already a member.
      const inviteState = await client.invoke(
        new Api.messages.CheckChatInvite({ hash: normalizedSource.value })
      );
      if (!inviteState?.chat) {
        const error = new Error("The authorized Telegram account must join this private channel before it can be scanned.");
        error.code = "TELEGRAM_INVITE_LINK_REQUIRES_JOINED_CHANNEL";
        throw error;
      }
      entity = await client.getEntity(inviteState.chat);
    } else {
      entity = await client.getEntity(normalizedSource.value);
    }
    const sourcePeerId = normalizeTelegramPeerId(entity?.id ?? entity?.channelId);
    const sourceAccessHash = String(entity?.accessHash ?? entity?.access_hash ?? "").trim();
    if (!sourcePeerId) {
      const error = new Error("Telegram did not resolve this source to a channel peer ID.");
      error.code = "TELEGRAM_CHANNEL_PEER_ID_UNAVAILABLE";
      throw error;
    }
    if (!/^-?\d+$/.test(sourceAccessHash) || sourceAccessHash === "0") {
      const error = new Error("Telegram did not return the account-scoped channel access hash.");
      error.code = "TELEGRAM_CHANNEL_ACCESS_HASH_UNAVAILABLE";
      throw error;
    }

    const params = { limit: safeLimit };
    if (safeOffset > 0) params.offsetId = safeOffset;
    const telegramMessages = await client.getMessages(entity, params);
    const filtered = [];

    for (const message of Array.isArray(telegramMessages) ? telegramMessages : []) {
      const metadata = getDocumentMetadata(message);
      if (!metadata || !matchesMediaType(metadata, type)) continue;
      filtered.push(normalizeTelegramScanMessage({
        id: message.id,
        sourcePeerId,
        sourceAccessHash,
        document: metadata.document,
        documentId: metadata.documentId,
        fileName: metadata.fileName,
        mimeType: metadata.mimeType,
        size: metadata.size,
        duration: metadata.duration,
        width: metadata.width,
        height: metadata.height,
        date: telegramDateSeconds(message.date),
        caption: message.message || "",
        audioTitle: metadata.audioTitle,
        performer: metadata.performer,
      }));
    }

    const page = buildTelegramScanPage(filtered, safeLimit, (Array.isArray(telegramMessages) ? telegramMessages.length : 0) >= safeLimit, telegramMessages);
    return {
      ...page,
      sourcePeerId,
      sourceAccessHash,
      source: normalizedSource.kind === "invite" ? sourcePeerId : normalizedSource.value,
      scannedCount: filtered.length,
    };
  } finally {
    if (ownsClient) await disconnectMtprotoClient(client);
  }
}

export function resetMtprotoClientForTests() {
  // Kept as a compatibility export; clients are no longer cached between requests.
}



export async function resolveTelegramSourceMessage({
  env,
  sourcePeerId,
  sourceAccessHash,
  messageId,
  clientOverride,
  clientFactory,
  sessionFactory,
  requestId = "",
  playbackTraceId = "",
} = {}) {
  const peerId = normalizeTelegramPeerId(sourcePeerId);
  const accessHash = String(sourceAccessHash || "").trim();
  const id = Number(messageId);
  if (!peerId || !/^-?\\d+$/.test(accessHash) || accessHash === "0" || !Number.isSafeInteger(id) || id <= 0) {
    const error = new Error("Invalid Telegram source peer, access hash or message ID.");
    error.code = "INVALID_TELEGRAM_SOURCE_IDENTITY";
    throw error;
  }
  const ownsClient = !clientOverride;
  const context = {
    operation: "source-message",
    requestId: requestId || null,
    playbackTraceId: playbackTraceId || null,
    messageId: id,
    sourcePeerId: peerId,
  };
  const client = clientOverride || await getAuthorizedMtprotoClient(
    env,
    clientFactory,
    sessionFactory,
    context
  );
  try {
    const rawChannelId = BigInt(peerId.slice(4));
    const inputPeer = new Api.InputPeerChannel({
      channelId: rawChannelId,
      accessHash: BigInt(accessHash),
    });
    const lookupStartedAt = Date.now();
    logMtprotoEvent("mtproto_source_message_fetch_started", context);
    let messages;
    try {
      messages = await client.getMessages(inputPeer, { ids: [id] });
    } catch (error) {
      logMtprotoEvent("mtproto_source_message_fetch_failed", {
        ...context,
        durationMs: Date.now() - lookupStartedAt,
        errorCode: String(error?.code || "TELEGRAM_SOURCE_MESSAGE_FETCH_FAILED").slice(0, 80),
      });
      throw error;
    }
    const candidate = Array.isArray(messages) ? messages[0] : null;
    const message = candidate && Number(candidate.id) === id && candidate.file ? candidate : null;
    logMtprotoEvent("mtproto_source_message_fetch_completed", {
      ...context,
      durationMs: Date.now() - lookupStartedAt,
      found: Boolean(message),
      hasFile: Boolean(candidate?.file),
    });
    return { client, entity: inputPeer, message, ownsClient };
  } catch (error) {
    if (ownsClient) await disconnectMtprotoClient(client);
    throw error;
  }
}
