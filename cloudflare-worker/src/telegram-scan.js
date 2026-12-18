const USERNAME_RE = /^@?([a-zA-Z][a-zA-Z0-9_]{3,})$/;

export function normalizeTelegramChannelSource(value) {
  const source = String(value || "").trim();
  if (!source || source.length > 255) return null;

  const username = source.match(USERNAME_RE);
  if (username) return { kind: "username", value: "@" + username[1].toLowerCase() };

  let url;
  try {
    url = new URL(source);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" || !["t.me", "www.t.me"].includes(url.hostname.toLowerCase())) return null;
  const path = url.pathname.replace(/^\/+|\/+$/g, "");
  if (/^[a-zA-Z][a-zA-Z0-9_]{3,}$/.test(path)) {
    return { kind: "username", value: "@" + path.toLowerCase() };
  }
  const privateChannel = path.match(/^c\/(\d+)(?:\/\d+)?$/);
  if (privateChannel) return { kind: "private_channel", value: "-100" + privateChannel[1] };
  const invite = path.match(/^\+([A-Za-z0-9_-]+)$/);
  if (invite) return { kind: "invite", value: invite[1] };
  return null;
}

export function normalizeTelegramPeerId(value) {
  const peerId = String(value ?? "").trim();
  if (/^-100\d+$/.test(peerId)) return peerId;
  if (/^\d+$/.test(peerId) && Number(peerId) > 0) return "-100" + peerId;
  return null;
}

export function normalizeTelegramScanMessage(message = {}) {
  const media = message.media || message.document || message.audio || message.video || {};
  const attributes = Array.isArray(media.attributes) ? media.attributes : [];
  const filename = attributes.find((item) => item?.fileName || item?.file_name);
  const audio = attributes.find((item) => item?.title || item?.performer);
  const video = attributes.find((item) => item?.w || item?.h || item?.width || item?.height);
  const id = Number(message.id ?? message.messageId);
  if (!Number.isSafeInteger(id) || id <= 0) return null;
  const timestamp = Number(message.date || 0);
  const date = Number.isFinite(timestamp) && timestamp > 0 ? new Date(timestamp * 1000).toISOString() : null;
  return {
    messageId: id,
    sourcePeerId: normalizeTelegramPeerId(message.sourcePeerId || message.peerId || message.channelId),
    sourceAccessHash: String(message.sourceAccessHash || message.accessHash || ''),
    documentId: String(message.documentId || media.id || ''),
    fileName: String(message.fileName || filename?.fileName || filename?.file_name || ""),
    mimeType: String(message.mimeType || media.mimeType || media.mime_type || ""),
    size: Number(message.size || media.size || media.fileSize || media.file_size || 0),
    duration: Number(message.duration || audio?.duration || video?.duration || 0),
    width: Number(message.width || video?.w || video?.width || 0),
    height: Number(message.height || video?.h || video?.height || 0),
    date,
    caption: String(message.caption || message.message || ""),
    audioTitle: String(message.audioTitle || audio?.title || ""),
    performer: String(message.performer || audio?.performer || ""),
  };
}

export function buildTelegramScanPage(messages, limit = 100, hasMoreOverride = null, cursorMessages = messages) {
  const safeLimit = Number.isSafeInteger(Number(limit)) ? Math.min(100, Math.max(1, Number(limit))) : 100;
  const seen = new Set();
  const normalized = [];
  const rawMessages = Array.isArray(messages) ? messages : [];
  for (const raw of rawMessages) {
    const item = normalizeTelegramScanMessage(raw);
    if (!item || seen.has(item.messageId)) continue;
    seen.add(item.messageId);
    normalized.push(item);
    if (normalized.length >= safeLimit) break;
  }
  const cursorSource = Array.isArray(cursorMessages) ? cursorMessages : rawMessages;
  const cursorIds = cursorSource.map((item) => Number(item?.id ?? item?.messageId)).filter((id) => Number.isSafeInteger(id) && id > 0);
  const nextOffsetId = cursorIds.length ? Math.min(...cursorIds) : null;
  const hasMore = typeof hasMoreOverride === 'boolean' ? hasMoreOverride : rawMessages.length >= safeLimit;
  return { messages: normalized, nextOffsetId, hasMore };
}
