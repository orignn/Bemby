import { WebSocketServer, WebSocket } from "ws";
import type { Server } from "http";
import type { IncomingMessage } from "http";
import { onTokenEpochChange, verifySessionToken } from "../middleware/auth";
import {
  getLiveClient,
  subscribeToMessages,
  subscribeToDialogs,
  subscribeToReadOutbox,
  subscribeToTyping,
  syncMessagesInBackground,
} from "./liveClient";

// How often (ms) to poll for new messages in the active chat as a GramJS event fallback
const SYNC_INTERVAL_MS = 4_000;
const AUTH_CHECK_INTERVAL_MS = 5_000;

export function attachWebSocket(server: Server): void {
  const wss = new WebSocketServer({ server, path: "/ws" });

  wss.on("connection", (ws: WebSocket, req: IncomingMessage) => {
    const url = new URL(req.url ?? "/", `http://${req.headers.host}`);
    const accountId = Number(url.searchParams.get("accountId") ?? "0");

    if (!accountId) {
      ws.close(1008, "Missing accountId");
      return;
    }

    // Authenticate via the first message (not the URL) so tokens never appear in access logs
    const authTimeout = setTimeout(() => {
      ws.close(1008, "Auth timeout");
    }, 5_000);
    ws.once("close", () => clearTimeout(authTimeout));
    ws.once("error", () => clearTimeout(authTimeout));

    ws.once("message", async (rawData: Buffer) => {
      clearTimeout(authTimeout);
      let msg: { type: string; token?: string };
      try {
        msg = JSON.parse(rawData.toString()) as { type: string; token?: string };
      } catch {
        ws.close(1008, "Invalid auth message");
        return;
      }

      if (msg.type !== "auth" || !msg.token) {
        ws.close(1008, "Expected auth message");
        return;
      }

      // Same validation as the HTTP guard: reject captcha/non-session tokens,
      // and block access while a default-password change is still pending
      const decoded = verifySessionToken(msg.token);
      if (!decoded || decoded.requirePasswordChange) {
        ws.close(1008, "Unauthorised");
        return;
      }

      await setupConnection(ws, accountId, msg.token, decoded.exp);
    });
  });
}

async function setupConnection(
  ws: WebSocket,
  accountId: number,
  token: string,
  expiresAt: number | undefined,
): Promise<void> {
  let cleaned = false;
  let syncInterval: NodeJS.Timeout | undefined;
  let pingInterval: NodeJS.Timeout | undefined;
  let authInterval: NodeJS.Timeout | undefined;
  let expiryTimeout: NodeJS.Timeout | undefined;
  let unsubscribeEpoch = () => {};
  let unsubscribeMsgs: () => void = () => {};
  let unsubscribeDialogs: () => void = () => {};
  let unsubscribeReadOutbox: () => void = () => {};
  let unsubscribeTyping: () => void = () => {};

  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    clearInterval(authInterval);
    clearTimeout(expiryTimeout);
    clearInterval(pingInterval);
    clearInterval(syncInterval);
    unsubscribeEpoch();
    unsubscribeMsgs();
    unsubscribeDialogs();
    unsubscribeReadOutbox();
    unsubscribeTyping();
  };
  const closeUnauthorized = () => {
    cleanup();
    if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
      ws.close(1008, "Unauthorised");
    }
  };

  ws.once("close", cleanup);
  ws.once("error", cleanup);
  unsubscribeEpoch = onTokenEpochChange(() => closeUnauthorized());

  try {
    await getLiveClient(accountId);
  } catch {
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ type: "error", error: "Failed to connect to Telegram" }));
      ws.close();
    }
    return;
  }

  if (cleaned || ws.readyState !== WebSocket.OPEN || !verifySessionToken(token)) {
    closeUnauthorized();
    return;
  }

  ws.send(JSON.stringify({ type: "authenticated" }));
  if (cleaned || ws.readyState !== WebSocket.OPEN) return;
  authInterval = setInterval(() => {
    if (!verifySessionToken(token)) closeUnauthorized();
  }, AUTH_CHECK_INTERVAL_MS);
  if (expiresAt !== undefined) {
    expiryTimeout = setTimeout(closeUnauthorized, Math.max(0, expiresAt * 1000 - Date.now()));
  }

  unsubscribeMsgs = subscribeToMessages(accountId, (msg) => {
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ type: "message", ...msg }));
    }
  });

  unsubscribeDialogs = subscribeToDialogs(accountId, (dialogs) => {
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ type: "dialogs", dialogs }));
    }
  });

  unsubscribeReadOutbox = subscribeToReadOutbox(accountId, (chatId, maxId) => {
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ type: "readOutbox", chatId, maxId }));
    }
  });

  unsubscribeTyping = subscribeToTyping(accountId, (event) => {
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ type: "typing", ...event }));
    }
  });

  // Track which chat the frontend currently has open
  let activeChatId: string | null = null;

  // Periodic sync -- fallback for when GramJS NewMessage events don't fire
  syncInterval = setInterval(() => {
    if (activeChatId && ws.readyState === WebSocket.OPEN) {
      syncMessagesInBackground(accountId, activeChatId).catch(() => {});
    }
  }, SYNC_INTERVAL_MS);

  ws.on("message", (rawData: Buffer) => {
    try {
      const data = JSON.parse(rawData.toString()) as {
        type: string;
        chatId?: string;
      };
      if (data.type === "activateChat" && typeof data.chatId === "string") {
        activeChatId = data.chatId;
      }
    } catch {
      /* ignore malformed messages */
    }
  });

  // Native ping/pong keepalive -- terminate if the client stops responding
  let isAlive = true;
  pingInterval = setInterval(() => {
    if (!isAlive) {
      ws.terminate();
      return;
    }
    isAlive = false;
    ws.ping();
  }, 25_000);

  ws.on("pong", () => {
    isAlive = true;
  });

}
