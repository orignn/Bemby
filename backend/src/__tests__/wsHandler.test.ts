import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createServer } from "http";
import { once } from "events";
import jwt from "jsonwebtoken";
import { WebSocket } from "ws";

const { state, unsubscribe, getLiveClient } = vi.hoisted(() => ({
  state: { epoch: 0 },
  unsubscribe: {
    messages: vi.fn(),
    dialogs: vi.fn(),
    readOutbox: vi.fn(),
    typing: vi.fn(),
  },
  getLiveClient: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("../db/database", () => ({
  db: {
    prepare: vi.fn((sql: string) => ({
      get: vi.fn(() => ({ value: String(state.epoch) })),
      run: vi.fn((_key: string, value: string) => {
        state.epoch = Number(value);
      }),
    })),
  },
}));

vi.mock("../tg/liveClient", () => ({
  getLiveClient,
  subscribeToMessages: vi.fn(() => unsubscribe.messages),
  subscribeToDialogs: vi.fn(() => unsubscribe.dialogs),
  subscribeToReadOutbox: vi.fn(() => unsubscribe.readOutbox),
  subscribeToTyping: vi.fn(() => unsubscribe.typing),
  syncMessagesInBackground: vi.fn().mockResolvedValue(undefined),
}));

import { bumpTokenEpoch } from "../middleware/auth";
import { attachWebSocket } from "../tg/wsHandler";

const TEST_SECRET = "ws-test-secret";
let server: ReturnType<typeof createServer>;
let client: WebSocket | undefined;

function makeToken(expiresIn: jwt.SignOptions["expiresIn"] = "1h"): string {
  return jwt.sign({ sub: "admin", typ: "auth", ep: state.epoch }, TEST_SECRET, { expiresIn });
}

function waitForMessage(socket: WebSocket, type: string): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const onMessage = (raw: Buffer) => {
      const message = JSON.parse(raw.toString()) as Record<string, unknown>;
      if (message.type !== type) return;
      socket.off("message", onMessage);
      socket.off("error", onError);
      resolve(message);
    };
    const onError = (error: Error) => {
      socket.off("message", onMessage);
      reject(error);
    };
    socket.on("message", onMessage);
    socket.once("error", onError);
  });
}

async function connect(token: string): Promise<WebSocket> {
  server = createServer();
  attachWebSocket(server);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Expected TCP server address");

  client = new WebSocket(`ws://127.0.0.1:${address.port}/ws?accountId=1`);
  await once(client, "open");
  const authenticated = waitForMessage(client, "authenticated");
  client.send(JSON.stringify({ type: "auth", token }));
  await authenticated;
  return client;
}

async function closeServer(): Promise<void> {
  if (client && client.readyState !== WebSocket.CLOSED) {
    const closed = once(client, "close");
    client.close();
    await closed;
  }
  if (server?.listening) {
    const closed = once(server, "close");
    server.close();
    await closed;
  }
}

beforeEach(() => {
  process.env.JWT_SECRET = TEST_SECRET;
  state.epoch = 0;
  vi.clearAllMocks();
  getLiveClient.mockResolvedValue(undefined);
});

afterEach(async () => {
  await closeServer();
  client = undefined;
});

describe("authenticated WebSocket lifetime", () => {
  it("closes immediately and unsubscribes when the token epoch advances", async () => {
    const socket = await connect(makeToken());
    const closed = once(socket, "close");

    bumpTokenEpoch();

    const [code] = await closed;
    expect(code).toBe(1008);
    expect(unsubscribe.messages).toHaveBeenCalledOnce();
    expect(unsubscribe.dialogs).toHaveBeenCalledOnce();
    expect(unsubscribe.readOutbox).toHaveBeenCalledOnce();
    expect(unsubscribe.typing).toHaveBeenCalledOnce();
  });

  it("closes when the JWT expires", async () => {
    const socket = await connect(makeToken("2s"));
    const closed = once(socket, "close");

    const [code] = await closed;
    expect(code).toBe(1008);
    expect(unsubscribe.messages).toHaveBeenCalledOnce();
  });

  it("closes and skips subscriptions if the token is revoked during Telegram setup", async () => {
    let resolveClient!: () => void;
    getLiveClient.mockImplementationOnce(
      () => new Promise<void>((resolve) => { resolveClient = resolve; }),
    );

    server = createServer();
    attachWebSocket(server);
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Expected TCP server address");

    client = new WebSocket(`ws://127.0.0.1:${address.port}/ws?accountId=1`);
    await once(client, "open");
    client.send(JSON.stringify({ type: "auth", token: makeToken() }));
    await vi.waitFor(() => expect(getLiveClient).toHaveBeenCalledOnce());
    const closed = once(client, "close");
    bumpTokenEpoch();
    const [code] = await closed;
    expect(code).toBe(1008);
    resolveClient();
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(unsubscribe.messages).not.toHaveBeenCalled();
    expect(unsubscribe.dialogs).not.toHaveBeenCalled();
    expect(unsubscribe.readOutbox).not.toHaveBeenCalled();
    expect(unsubscribe.typing).not.toHaveBeenCalled();
  });

  it("does not subscribe if the socket closes while Telegram setup is pending", async () => {
    let resolveClient!: () => void;
    getLiveClient.mockImplementationOnce(
      () => new Promise<void>((resolve) => { resolveClient = resolve; }),
    );

    server = createServer();
    attachWebSocket(server);
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Expected TCP server address");

    client = new WebSocket(`ws://127.0.0.1:${address.port}/ws?accountId=1`);
    await once(client, "open");
    client.send(JSON.stringify({ type: "auth", token: makeToken() }));
    await new Promise((resolve) => setTimeout(resolve, 0));
    client.close();
    await once(client, "close");
    resolveClient();
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(unsubscribe.messages).not.toHaveBeenCalled();
    expect(unsubscribe.dialogs).not.toHaveBeenCalled();
    expect(unsubscribe.readOutbox).not.toHaveBeenCalled();
    expect(unsubscribe.typing).not.toHaveBeenCalled();
  });
});
