import { env } from "cloudflare:test";
import { describe, expect, it, vi } from "vitest";
import { serveMtprotoMediaFromR2 } from "../src/index.js";

const SOURCE_PEER_ID = "-1004407564857";
const ORIGIN = "https://test.example";

function makePolicyRow(overrides = {}) {
  return {
    id: 501,
    telegram_source_document_id: "987654321",
    telegram_source_file_size: 8,
    telegram_source_mime_type: "audio/mpeg",
    telegram_source_file_name: "episode-test.mp3",
    telegram_source_access_hash: "123456789",
    ...overrides,
  };
}

function makeResolver({ messageId = 910001, actualMessageId = messageId, fileSize = 8, documentId = "987654321", mimeType = "audio/mpeg" } = {}) {
  const bytes = Uint8Array.from([11, 22, 33, 44, 55, 66, 77, 88]);
  const iterDownload = vi.fn(async () => (async function* () {
    yield bytes;
  })());
  const resolver = vi.fn(async () => ({
    message: {
      id: actualMessageId,
      file: { size: fileSize },
      media: {
        document: {
          id: documentId,
          size: fileSize,
          mimeType,
          attributes: [{ className: "DocumentAttributeAudio" }],
        },
      },
    },
    client: { iterDownload },
    ownsClient: false,
  }));
  return { resolver, iterDownload, bytes };
}

function makeRequest(messageId, range = "bytes=0-7") {
  return new Request("https://hj-telegram-streaming.workers.dev/audio/message/" + messageId, {
    method: "GET",
    headers: {
      Origin: ORIGIN,
      Range: range,
    },
  });
}

describe("MTProto cold-cache playback", () => {
  it("streams a cold R2 miss directly from the pinned Telegram message", async () => {
    const messageId = 910001;
    const row = makePolicyRow();
    const { resolver, iterDownload, bytes } = makeResolver({ messageId });
    const response = await serveMtprotoMediaFromR2(
      makeRequest(messageId),
      env,
      "audio",
      messageId,
      SOURCE_PEER_ID,
      row,
      ORIGIN,
      resolver,
    );

    expect(response.status).toBe(206);
    expect(response.headers.get("X-HJ-Telegram-Source")).toBe("mtproto-channel");
    expect(response.headers.get("Content-Range")).toBe("bytes 0-7/8");
    expect(response.headers.get("Content-Length")).toBe("8");
    expect(response.headers.get("X-HJ-Request-ID")).toMatch(/^[0-9a-f-]{36}$/i);
    expect(response.headers.get("Server-Timing")).toContain(response.headers.get("X-HJ-Request-ID"));
    expect(resolver).toHaveBeenCalledWith(expect.objectContaining({
      sourcePeerId: SOURCE_PEER_ID,
      sourceAccessHash: row.telegram_source_access_hash,
      messageId,
    }));
    expect(iterDownload).toHaveBeenCalledTimes(1);
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(bytes);
  });

  it("rejects a Telegram message ID mismatch before starting media download", async () => {
    const messageId = 910002;
    const { resolver, iterDownload } = makeResolver({ messageId, actualMessageId: messageId + 1 });
    const response = await serveMtprotoMediaFromR2(
      makeRequest(messageId),
      env,
      "audio",
      messageId,
      SOURCE_PEER_ID,
      makePolicyRow(),
      ORIGIN,
      resolver,
    );

    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ error: "TELEGRAM_SOURCE_MESSAGE_MISMATCH" });
    expect(iterDownload).not.toHaveBeenCalled();
  });

  it("rejects stale document identity or size before streaming", async () => {
    const messageId = 910003;
    const { resolver, iterDownload } = makeResolver({ messageId, fileSize: 8, documentId: "987654321" });
    const response = await serveMtprotoMediaFromR2(
      makeRequest(messageId),
      env,
      "audio",
      messageId,
      SOURCE_PEER_ID,
      makePolicyRow({ telegram_source_file_size: 9 }),
      ORIGIN,
      resolver,
    );

    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ error: "TELEGRAM_SOURCE_METADATA_STALE" });
    expect(iterDownload).not.toHaveBeenCalled();
  });

  it("returns 416 for an invalid range without connecting to Telegram", async () => {
    const messageId = 910004;
    const { resolver, iterDownload } = makeResolver({ messageId });
    const response = await serveMtprotoMediaFromR2(
      makeRequest(messageId, "bytes=99-"),
      env,
      "audio",
      messageId,
      SOURCE_PEER_ID,
      makePolicyRow(),
      ORIGIN,
      resolver,
    );

    expect(response.status).toBe(416);
    expect(response.headers.get("Content-Range")).toBe("bytes */8");
    expect(resolver).not.toHaveBeenCalled();
    expect(iterDownload).not.toHaveBeenCalled();
  });
});
