import net from "node:net";
import { TelegramClient, sessions } from "teleproto";

const TELEGRAM_DC2_IPV4 = "149.154.167.51";
const TELEGRAM_DC_PORT = 443;
const PROBE_API_ID = 1;
const PROBE_API_HASH = "phase2-build-probe-only";

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });
}

function createProbeClient() {
  const session = new sessions.StringSession("");
  const client = new TelegramClient(session, PROBE_API_ID, PROBE_API_HASH, {
    connectionRetries: 0,
    reconnectRetries: 0,
    autoReconnect: false,
    timeout: 8,
  });
  return { session, client };
}

function inspectTeleproto() {
  const { session, client } = createProbeClient();
  return {
    packageVersion: client.__version__,
    clientConstructed: client instanceof TelegramClient,
    stringSessionConstructed: session instanceof sessions.StringSession,
    socketFactory: client.networkSocket?.name || "anonymous",
    telegramLoginAttempted: false,
  };
}

async function probeMtprotoConnect() {
  const { session, client } = createProbeClient();
  const started = Date.now();
  let connected = false;
  try {
    await client.connect();
    connected = true;
    return {
      ok: true,
      connected: true,
      elapsedMs: Date.now() - started,
      sessionSaved: typeof session.save() === "string",
      sessionLength: session.save().length,
      loginAttempted: false,
      note: "MTProto transport/auth-key connection only; no account login",
    };
  } catch (error) {
    return {
      ok: false,
      connected,
      elapsedMs: Date.now() - started,
      stage: "mtproto-connect",
      errorName: error?.name || "Error",
      errorCode: typeof error?.code === "string" ? error.code : undefined,
      errorMessage: String(error?.message || "Unknown error").slice(0, 220),
      loginAttempted: false,
    };
  } finally {
    try { await client.disconnect(); } catch {}
    try { await client.destroy(); } catch {}
  }
}

function probeTelegramTcp() {
  return new Promise((resolve) => {
    const socket = new net.Socket();
    let settled = false;
    let timer;

    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      resolve(result);
    };

    socket.once("error", (error) => {
      finish({ connected: false, errorName: error?.name || "SocketError" });
    });

    timer = setTimeout(() => {
      finish({ connected: false, errorName: "ConnectTimeout" });
    }, 8000);

    try {
      socket.connect(TELEGRAM_DC_PORT, TELEGRAM_DC2_IPV4, () => {
        finish({ connected: true, host: TELEGRAM_DC2_IPV4, port: TELEGRAM_DC_PORT });
      });
    } catch (error) {
      finish({ connected: false, errorName: error?.name || "ConnectError" });
    }
  });
}

export default {
  async fetch(request) {
    const url = new URL(request.url);

    if (url.pathname === "/__phase2/status") {
      try {
        return json({ ok: true, ...inspectTeleproto() });
      } catch (error) {
        return json({ ok: false, stage: "teleproto-construction", errorName: error?.name || "Error" }, 500);
      }
    }

    if (url.pathname === "/__phase2/tcp-probe") {
      const result = await probeTelegramTcp();
      return json({ ok: result.connected, ...result }, result.connected ? 200 : 502);
    }

    if (url.pathname === "/__phase2/mtproto-connect") {
      return json(await probeMtprotoConnect());
    }

    return json({ error: "NOT_FOUND" }, 404);
  },
};
