import { describe, expect, it } from "vitest";
import { buildTelegramScanPage, normalizeTelegramChannelSource, normalizeTelegramPeerId, normalizeTelegramScanMessage } from "../src/telegram-scan.js";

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
    expect(normalizeTelegramPeerId("123456")).toBeNull();
  });

  it("rejects arbitrary hosts and malformed values", () => {
    expect(normalizeTelegramChannelSource("https://example.com/channel")).toBeNull();
    expect(normalizeTelegramChannelSource("")).toBeNull();
  });
});

describe("Telegram scan metadata", () => {
  it("normalizes message metadata and ignores invalid IDs", () => {
    expect(normalizeTelegramScanMessage({ id: 9, message: "Episode", date: 1, sourcePeerId: "-100123456" })).toMatchObject({
      messageId: 9, caption: "Episode", date: new Date(1000).toISOString(), sourcePeerId: "-100123456",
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
