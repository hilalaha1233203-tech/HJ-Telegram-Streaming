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

function makeRequest(messageId, range = "bytes=0-7", traceId = null) {
  const url = new URL("https://hj-telegram-streaming.workers.dev/audio/message/" + messageId);
  if (traceId) url.searchParams.set("hj_trace_id", traceId);
  return new Request(url.toString(), {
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
      requestId: response.headers.get("X-HJ-Request-ID"),
      playbackTraceId: null,
    }));
    expect(iterDownload).toHaveBeenCalledTimes(1);
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(bytes);
  });

  it("echoes the validated client playback trace ID on a cold direct stream", async () => {
    const messageId = 910005;
    const traceId = "hj-playback-trace-1234567890";
    const { resolver, bytes } = makeResolver({ messageId });
    const response = await serveMtprotoMediaFromR2(
      makeRequest(messageId, "bytes=0-7", traceId),
      env,
      "audio",
      messageId,
      SOURCE_PEER_ID,
      makePolicyRow(),
      ORIGIN,
      resolver,
    );

    expect(response.status).toBe(206);
    expect(response.headers.get("X-HJ-Playback-Trace-ID")).toBe(traceId);
    expect(response.headers.get("Access-Control-Expose-Headers")).toContain("X-HJ-Playback-Trace-ID");
    expect(resolver).toHaveBeenCalledWith(expect.objectContaining({
      requestId: response.headers.get("X-HJ-Request-ID"),
      playbackTraceId: traceId,
    }));
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(bytes);
  });



  it("treats an in-flight MTProto pull cancelled by the media client as cancellation", async () => {
    const messageId = 910006;
    let resolveNext;
    const nextResult = new Promise((resolve) => { resolveNext = resolve; });
    const iterator = {
      next: vi.fn(() => nextResult),
      return: vi.fn(async () => ({ done: true, value: undefined })),
    };
    const resolver = vi.fn(async () => ({
      message: {
        id: messageId,
        file: { size: 8 },
        media: {
          document: {
            id: "987654321",
            size: 8,
            mimeType: "audio/mpeg",
            attributes: [{ className: "DocumentAttributeAudio" }],
          },
        },
      },
      client: {
        iterDownload: vi.fn(async () => ({ [Symbol.asyncIterator]: () => iterator })),
      },
      ownsClient: false,
    }));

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
    const reader = response.body.getReader();
    const pendingRead = reader.read();
    await vi.waitFor(() => expect(iterator.next).toHaveBeenCalledTimes(1));

    await reader.cancel("media element replaced the request");
    resolveNext({ done: false, value: Uint8Array.from([11, 22, 33, 44]) });
    await pendingRead;

    expect(iterator.return).toHaveBeenCalledTimes(1);
  });

  it("aligns non-zero byte ranges to the MTProto chunk boundary and returns the exact requested bytes", async () => {
    const messageId = 910008;
    const rangeStart = 1024 * 1024 + 2;
    const fileSize = rangeStart + 4;
    const iteratorBytes = Uint8Array.from([1, 2, 3, 4, 5, 6, 7, 8]);
    const iterDownload = vi.fn(async () => (async function* () {
      yield iteratorBytes;
    })());
    const resolver = vi.fn(async () => ({
      message: {
        id: messageId,
        file: { size: fileSize },
        media: {
          document: {
            id: "987654321",
            size: fileSize,
            mimeType: "audio/mpeg",
            attributes: [{ className: "DocumentAttributeAudio" }],
          },
        },
      },
      client: { iterDownload },
      ownsClient: false,
    }));
    const row = makePolicyRow({ telegram_source_file_size: fileSize });

    const response = await serveMtprotoMediaFromR2(
      makeRequest(messageId, "bytes=" + rangeStart + "-" + (rangeStart + 3)),
      env,
      "audio",
      messageId,
      SOURCE_PEER_ID,
      row,
      ORIGIN,
      resolver,
    );

    expect(response.status).toBe(206);
    expect(response.headers.get("Content-Range")).toBe(
      "bytes " + rangeStart + "-" + (rangeStart + 3) + "/" + fileSize,
    );
    expect(iterDownload).toHaveBeenCalledWith(
      expect.anything(),
      { offset: 1024 * 1024 },
    );
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(
      Uint8Array.from([3, 4, 5, 6]),
    );
  });

  it("fails a direct MTProto range when Telegram ends before all requested bytes arrive", async () => {
    const messageId = 910007;
    const { resolver, iterDownload } = makeResolver({ messageId });
    iterDownload.mockImplementation(async () => (async function* () {
      yield Uint8Array.from([11, 22, 33, 44]);
    })());

    const response = await serveMtprotoMediaFromR2(
      makeRequest(messageId, "bytes=0-7"),
      env,
      "audio",
      messageId,
      SOURCE_PEER_ID,
      makePolicyRow(),
      ORIGIN,
      resolver,
    );

    expect(response.status).toBe(206);
    const reader = response.body.getReader();
    const first = await reader.read();
    expect(first.done).toBe(false);
    expect(first.value).toEqual(Uint8Array.from([11, 22, 33, 44]));
    await expect(reader.read()).rejects.toThrow("Telegram source ended before the requested media range was complete.");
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
