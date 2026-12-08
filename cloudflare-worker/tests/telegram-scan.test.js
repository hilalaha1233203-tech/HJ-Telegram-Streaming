import { describe, expect, it } from "vitest";
import { buildTelegramScanPage, normalizeTelegramChannelSource, normalizeTelegramPeerId, normalizeTelegramScanMessage } from "../src/telegram-scan.js";
import { scanTelegramChannel } from "../src/mtproto-channel.js";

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

  it("rejects invite links until the authorized account has joined and resolved the channel", async () => {
    await expect(scanTelegramChannel({
      source: "https://t.me/+inviteHash",
      clientOverride: {},
    })).rejects.toMatchObject({ code: "TELEGRAM_INVITE_LINK_REQUIRES_JOINED_CHANNEL" });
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
