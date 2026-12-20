import { describe, expect, it, vi } from "vitest";
import { buildTelegramScanPage, normalizeTelegramChannelSource, normalizeTelegramPeerId, normalizeTelegramScanMessage } from "../src/telegram-scan.js";
import { getAuthorizedMtprotoClient, scanTelegramChannel, resolveTelegramSourceMessage } from "../src/mtproto-channel.js";

describe("Telegram channel source mapping", () => {
  it("normalizes public usernames and links to a stable key", () => {
    expect(normalizeTelegramChannelSource("@HJStories")).toEqual({ kind: "username", value: "@hjstories" });
    expect(normalizeTelegramChannelSource("https://t.me/HJStories")).toEqual({ kind: "username", value: "@hjstories" });
  });

  it("supports private channel references and invite links without exposing invite data elsewhere", () => {
    expect(normalizeTelegramChannelSource("https://t.me/c/123456/42")).toEqual({ kind: "private_channel", value: "-100123456" });
    expect(normalizeTelegramChannelSource("https://t.me/+AbCd_123")).toEqual({ kind: "invite", value: "AbCd_123" });
  });

  it("normalizes canonical Telegram channel peer IDs and rejects mutable usernames as IDs", () => {
    expect(normalizeTelegramPeerId("-100123456")).toBe("-100123456");
    expect(normalizeTelegramPeerId("123456")).toBe("-100123456");
    expect(normalizeTelegramPeerId("@HJStories")).toBeNull();
  });

  it("rejects arbitrary hosts and malformed values", () => {
    expect(normalizeTelegramChannelSource("https://example.com/channel")).toBeNull();
    expect(normalizeTelegramChannelSource("")).toBeNull();
  });
});

describe("Telegram scan metadata", () => {
  it("normalizes message metadata and ignores invalid IDs", () => {
    expect(normalizeTelegramScanMessage({ id: 9, message: "Episode", date: 1, sourcePeerId: "-100123456", sourceAccessHash: "987654" })).toMatchObject({
      messageId: 9, caption: "Episode", date: new Date(1000).toISOString(), sourcePeerId: "-100123456", sourceAccessHash: "987654",
    });
    expect(normalizeTelegramScanMessage({ id: 0 })).toBeNull();
  });

  it("deduplicates pages and returns a stable cursor bounded to 100", () => {
    const page = buildTelegramScanPage([{ id: 12 }, { id: 11 }, { id: 12 }, { id: 10 }], 3);
    expect(page.messages.map((item) => item.messageId)).toEqual([12, 11, 10]);
    expect(page.nextOffsetId).toBe(10);
    expect(page.hasMore).toBe(true);
  });
});

describe("MTProto channel scan adapter", () => {
  it("resolves a public channel to an immutable peer ID and returns metadata only", async () => {
    const calls = [];
    const client = {
      async getEntity(source) {
        calls.push(["getEntity", source]);
        return { id: 123456, accessHash: 987654n };
      },
      async getMessages(entity, params) {
        calls.push(["getMessages", entity.id, params]);
        return [{
          id: 40,
          date: new Date("2026-12-08T10:00:00Z"),
          message: "Episode 40",
          media: {
            document: {
              id: 555n,
              mimeType: "audio/mpeg",
              size: 1024,
              attributes: [
                { className: "DocumentAttributeFilename", fileName: "episode-40.mp3" },
                { className: "DocumentAttributeAudio", duration: 60, title: "Episode 40", performer: "HJ" },
              ],
            },
          },
        }];
      },
    };

    const page = await scanTelegramChannel({
      source: "https://t.me/HJStories",
      type: "audio",
      limit: 50,
      offsetId: 0,
      clientOverride: client,
    });

    expect(calls[0]).toEqual(["getEntity", "@hjstories"]);
    expect(calls[1]).toEqual(["getMessages", 123456, { limit: 50 }]);
    expect(page.sourcePeerId).toBe("-100123456");
    expect(page.sourceAccessHash).toBe("987654");
    expect(page.messages).toHaveLength(1);
    expect(page.messages[0]).toMatchObject({
      messageId: 40,
      documentId: "555",
      sourcePeerId: "-100123456",
      sourceAccessHash: "987654",
      fileName: "episode-40.mp3",
      mimeType: "audio/mpeg",
      size: 1024,
      duration: 60,
      audioTitle: "Episode 40",
      performer: "HJ",
    });
    expect(JSON.stringify(page)).not.toContain("file_id");
  });

  it("continues pagination when a fetched Telegram page has no matching media", () => {
    const page = buildTelegramScanPage([], 100, true, [{ id: 27 }, { id: 26 }]);
    expect(page.messages).toEqual([]);
    expect(page.nextOffsetId).toBe(26);
    expect(page.hasMore).toBe(true);
  });

  it("resolves an invite link only when the authorized account is already a member, without joining", async () => {
    const calls = [];
    const client = {
      async invoke(request) {
        calls.push(["checkInvite", request]);
        return { chat: { id: 123456, accessHash: 987654n } };
      },
      async getEntity(source) {
        calls.push(["getEntity", source]);
        return { id: 123456, accessHash: 987654n };
      },
      async getMessages(entity, params) {
        calls.push(["getMessages", entity.id, params]);
        return [{
          id: 41,
          date: new Date("2026-12-08T10:00:00Z"),
          message: "Joined private channel episode",
          media: {
            document: {
              id: 556n,
              mimeType: "audio/mpeg",
              size: 2048,
              attributes: [{ className: "DocumentAttributeFilename", fileName: "private-episode.mp3" }],
            },
          },
        }];
      },
    };

    const page = await scanTelegramChannel({
      source: "https://t.me/+AbCd_123",
      type: "audio",
      clientOverride: client,
    });

    expect(calls[0][0]).toBe("checkInvite");
    expect(calls[0][1].hash).toBe("AbCd_123");
    expect(calls[1]).toEqual(["getEntity", { id: 123456, accessHash: 987654n }]);
    expect(calls[2]).toEqual(["getMessages", 123456, { limit: 100 }]);
    expect(page.sourcePeerId).toBe("-100123456");
    expect(page.source).toBe("-100123456");
    expect(page.messages[0]).toMatchObject({ messageId: 41, sourcePeerId: "-100123456" });
    expect(JSON.stringify(page)).not.toContain("AbCd_123");
    expect(calls.some(([name]) => name.toLowerCase().includes("join"))).toBe(false);
  });

  it("rejects an invite link when the authorized account has not joined, without joining it", async () => {
    const getMessages = vi.fn();
    const client = {
      async invoke() {
        return { title: "Private channel", participantsCount: 10 };
      },
      getMessages,
    };

    await expect(scanTelegramChannel({
      source: "https://t.me/+inviteHash",
      clientOverride: client,
    })).rejects.toMatchObject({ code: "TELEGRAM_INVITE_LINK_REQUIRES_JOINED_CHANNEL" });
    expect(getMessages).not.toHaveBeenCalled();
  });
});

  it("resolves a message using the stored channel peer and account-scoped access hash", async () => {
    const { resolveTelegramSourceMessage } = await import("../src/mtproto-channel.js");
    let requestedPeer;
    const message = { id: 77, file: { size: 32 }, media: { document: { size: 32 } } };
    const client = {
      async getMessages(peer, params) {
        requestedPeer = peer;
        expect(params).toEqual({ ids: [77] });
        return [message];
      },
    };
    const result = await resolveTelegramSourceMessage({
      sourcePeerId: "-100123456",
      sourceAccessHash: "987654",
      messageId: 77,
      clientOverride: client,
    });
    expect(String(requestedPeer.channelId)).toBe("123456");
    expect(String(requestedPeer.accessHash)).toBe("987654");
    expect(result.message).toBe(message);
  });


describe("MTProto request-scoped client lifecycle", () => {
  const credentials = {
    TELEGRAM_API_ID: "12345",
    TELEGRAM_API_HASH: "test-api-hash",
    TELEGRAM_SESSION: "test-session",
  };

  function makeAuthorizedClient(overrides = {}) {
    return {
      connect: vi.fn(async () => {}),
      isUserAuthorized: vi.fn(async () => true),
      disconnect: vi.fn(async () => {}),
      getEntity: vi.fn(async () => ({ id: 123456, accessHash: 987654n })),
      getMessages: vi.fn(async () => [{
        id: 40,
        date: new Date("2026-12-08T10:00:00Z"),
        media: { document: { mimeType: "audio/mpeg", size: 1024, attributes: [] } },
      }]),
      ...overrides,
    };
  }

  it("creates a fresh authorized client instead of reusing isolate-global state", async () => {
    const clients = [];
    const factory = vi.fn(() => {
      const client = makeAuthorizedClient();
      clients.push(client);
      return client;
    });

    const first = await getAuthorizedMtprotoClient(credentials, factory, (value) => value);
    const second = await getAuthorizedMtprotoClient(credentials, factory, (value) => value);

    expect(factory).toHaveBeenCalledTimes(2);
    expect(first).toBe(clients[0]);
    expect(second).toBe(clients[1]);
    expect(second).not.toBe(first);
    expect(clients.every((client) => client.connect.mock.calls.length === 1)).toBe(true);
  });

  it("disconnects a request-owned client after a channel scan completes", async () => {
    const client = makeAuthorizedClient();
    const page = await scanTelegramChannel({
      env: credentials,
      source: "@HJStories",
      type: "audio",
      clientFactory: () => client,
      sessionFactory: (value) => value,
    });

    expect(page.messages).toHaveLength(1);
    expect(client.disconnect).toHaveBeenCalledTimes(1);
  });

  it("disconnects a request-owned client when source-message lookup fails", async () => {
    const client = makeAuthorizedClient({
      getMessages: vi.fn(async () => { throw new Error("simulated Telegram lookup failure"); }),
    });

    await expect(resolveTelegramSourceMessage({
      env: credentials,
      sourcePeerId: "-100123456",
      sourceAccessHash: "987654",
      messageId: 77,
      clientFactory: () => client,
      sessionFactory: (value) => value,
    })).rejects.toThrow("simulated Telegram lookup failure");

    expect(client.disconnect).toHaveBeenCalledTimes(1);
  });

  it("disconnects an unauthorized client before returning the authorization error", async () => {
    const client = makeAuthorizedClient({
      isUserAuthorized: vi.fn(async () => false),
    });

    await expect(getAuthorizedMtprotoClient(credentials, () => client, (value) => value))
      .rejects.toMatchObject({ code: "MTPROTO_SESSION_NOT_AUTHORIZED" });

    expect(client.disconnect).toHaveBeenCalledTimes(1);
  });
});
