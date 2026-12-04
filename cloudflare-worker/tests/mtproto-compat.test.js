import { describe, expect, it } from "vitest";
import { TelegramClient, sessions, extensions } from "teleproto";

describe("MTProto Cloudflare Workers compatibility probe", () => {
  it("exposes the Worker WebSocket runtime", () => {
    expect(typeof globalThis.WebSocket).toBe("function");
  });

  it("constructs the existing teleproto client with its WebSocket transport", async () => {
    const { StringSession } = sessions;
    const { PromisedWebSockets } = extensions;
    expect(typeof StringSession).toBe("function");
    expect(typeof PromisedWebSockets).toBe("function");
    expect(PromisedWebSockets.isWebSocket).toBe(true);

    const client = new TelegramClient(
      new StringSession(""),
      12345,
      "phase1-probe-api-hash",
      {
        networkSocket: PromisedWebSockets,
        connectionRetries: 1,
        reconnectRetries: 0,
        autoReconnect: false,
        channelPollInterval: 60000,
        deviceModel: "HJ GROUPS Worker probe",
        systemVersion: "Cloudflare Workers",
      }
    );

    expect(client.networkSocket).toBe(PromisedWebSockets);
    expect(client.disconnected).toBe(true);
    await client.destroy();
    expect(client.disconnected).toBe(true);
  });
});
