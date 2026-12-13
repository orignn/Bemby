import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import bigInt from "big-integer";
import { Api } from "telegram";

const { clients, constructor } = vi.hoisted(() => {
  const clients: Array<{
    connect: ReturnType<typeof vi.fn>;
    invoke: ReturnType<typeof vi.fn>;
    destroy: ReturnType<typeof vi.fn>;
    _switchDC: ReturnType<typeof vi.fn>;
    session: { save: ReturnType<typeof vi.fn> };
    handler?: (event: unknown) => void;
  }> = [];
  const constructor = vi.fn().mockImplementation(function () {
    const client = {
      connect: vi.fn().mockResolvedValue(true),
      invoke: vi.fn(),
      destroy: vi.fn().mockResolvedValue(undefined),
      _switchDC: vi.fn().mockResolvedValue(true),
      session: { save: vi.fn().mockReturnValue("test-session") },
      handler: undefined as ((event: unknown) => void) | undefined,
      addEventHandler(handler: (event: unknown) => void) { this.handler = handler; },
    };
    clients.push(client);
    return client;
  });
  return { clients, constructor };
});
vi.mock("telegram", async (importOriginal) => ({
  ...await importOriginal<typeof import("telegram")>(),
  TelegramClient: constructor,
}));
vi.mock("telegram/Password", () => ({ computeCheck: vi.fn().mockResolvedValue({}) }));

import { advanceQrLogin, cancelQrLogin, startQrLogin } from "../auth/tgAuth";

const phone = "+1 555 010 0000";
const save = vi.fn().mockReturnValue(true);
function token() {
  return new Api.auth.LoginToken({ expires: Math.floor(Date.now() / 1000) + 40, token: Buffer.from([251, 255, 254]) });
}
function authorization(userPhone = "15550100000") {
  return new Api.auth.Authorization({ user: new Api.User({ id: bigInt(1), phone: userPhone }) });
}
function success(userPhone?: string) {
  return new Api.auth.LoginTokenSuccess({ authorization: authorization(userPhone) });
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => { resolve = r; });
  return { promise, resolve };
}
async function start() {
  const promise = startQrLogin(1, 123, "test-api-hash", phone);
  const client = clients.at(-1)!;
  client.invoke.mockResolvedValueOnce(token());
  const result = await promise;
  return { ...result, client };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-11-30T14:00:00Z"));
  vi.clearAllMocks();
  clients.length = 0;
  save.mockReturnValue(true);
});
afterEach(() => {
  cancelQrLogin(1);
  vi.useRealTimers();
});

describe("Telegram QR login", () => {
  it("exports a base64url link and forwards the selected proxy", async () => {
    const proxy = { ip: "127.0.0.1", port: 1080, socksType: 5 as const };
    const promise = startQrLogin(1, 123, "test-api-hash", phone, proxy);
    clients[0].invoke.mockResolvedValueOnce(token());
    const result = await promise;
    expect(result.url).toBe("tg://login?token=-__-");
    expect(result.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(constructor.mock.calls[0][3]).toMatchObject({ proxy });
    expect(clients[0].invoke.mock.calls[0][0]).toBeInstanceOf(Api.auth.ExportLoginToken);
    expect(result).not.toHaveProperty("session");
  });

  it("polls locally without exporting/rotating the token until Telegram confirms a scan", async () => {
    const { id, client } = await start();
    expect(await advanceQrLogin(1, id, undefined, save)).toBe("waiting");
    expect(client.invoke).toHaveBeenCalledTimes(1);
    expect(save).not.toHaveBeenCalled();
  });

  it("saves only the matching phone and disposes the temporary client", async () => {
    const { id, client } = await start();
    client.handler!(new Api.UpdateLoginToken());
    client.invoke.mockResolvedValueOnce(success());
    expect(await advanceQrLogin(1, id, undefined, save)).toBe("done");
    expect(save).toHaveBeenCalledWith("test-session", phone);
    expect(client.destroy).toHaveBeenCalledTimes(1);
    expect(await advanceQrLogin(1, id, undefined, save)).toBe("expired");
  });

  it("follows a cross-DC migration using ImportLoginToken", async () => {
    const { id, client } = await start();
    client.handler!(new Api.UpdateLoginToken());
    client.invoke.mockResolvedValueOnce(new Api.auth.LoginTokenMigrateTo({ dcId: 2, token: Buffer.from("migration") }))
      .mockResolvedValueOnce(success());
    expect(await advanceQrLogin(1, id, undefined, save)).toBe("done");
    expect(client._switchDC).toHaveBeenCalledWith(2);
    expect(client.invoke.mock.calls[2][0]).toBeInstanceOf(Api.auth.ImportLoginToken);
  });

  it("keeps 2FA in the same QR attempt and permits a wrong-password retry", async () => {
    const { id, client } = await start();
    client.handler!(new Api.UpdateLoginToken());
    client.invoke.mockRejectedValueOnce({ errorMessage: "SESSION_PASSWORD_NEEDED" });
    expect(await advanceQrLogin(1, id, undefined, save)).toBe("2fa");
    expect(await advanceQrLogin(1, id, undefined, save)).toBe("2fa");
    client.invoke.mockResolvedValueOnce({}).mockRejectedValueOnce({ errorMessage: "PASSWORD_HASH_INVALID" });
    expect(await advanceQrLogin(1, id, "wrong", save)).toBe("wrongPassword");
    client.invoke.mockResolvedValueOnce({}).mockResolvedValueOnce(authorization());
    expect(await advanceQrLogin(1, id, "correct", save)).toBe("done");
    expect(save).toHaveBeenCalledTimes(1);
    expect(client.invoke.mock.calls.at(-1)![0]).toBeInstanceOf(Api.auth.CheckPassword);
  });

  it("expires an unscanned code and reclaims its connection", async () => {
    const { id, client } = await start();
    await vi.advanceTimersByTimeAsync(45_001);
    expect(await advanceQrLogin(1, id, undefined, save)).toBe("expired");
    expect(client.destroy).toHaveBeenCalledTimes(1);
  });

  it("expires an abandoned 2FA attempt", async () => {
    const { id, client } = await start();
    client.handler!(new Api.UpdateLoginToken());
    client.invoke.mockRejectedValueOnce({ errorMessage: "SESSION_PASSWORD_NEEDED" });
    expect(await advanceQrLogin(1, id, undefined, save)).toBe("2fa");
    await vi.advanceTimersByTimeAsync(15 * 60_000 + 1);
    expect(await advanceQrLogin(1, id, "late", save)).toBe("expired");
    expect(save).not.toHaveBeenCalled();
  });

  it("does not let a superseded tab cancel or consume the new attempt", async () => {
    const first = await start();
    const second = await start();
    cancelQrLogin(1, first.id);
    expect(await advanceQrLogin(1, first.id, undefined, save)).toBe("expired");
    expect(await advanceQrLogin(1, second.id, undefined, save)).toBe("waiting");
    expect(first.client.destroy).toHaveBeenCalledTimes(1);
    expect(second.client.destroy).not.toHaveBeenCalled();
  });

  it("closes a connect that completes after cancellation", async () => {
    const connect = deferred<boolean>();
    const promise = startQrLogin(1, 123, "test-api-hash", phone);
    const client = clients[0];
    // The synchronous connect call has already returned; replace via a fresh constructor below.
    cancelQrLogin(1);
    await expect(promise).rejects.toThrow();
    constructor.mockImplementationOnce(function () {
      return Object.assign(Object.create(Object.getPrototypeOf(client)), client, {
        connect: () => connect.promise,
        addEventHandler: (handler: (event: unknown) => void) => { client.handler = handler; },
      });
    });
    const late = startQrLogin(1, 123, "test-api-hash", phone);
    cancelQrLogin(1);
    client.destroy.mockClear();
    connect.resolve(true);
    await expect(late).rejects.toThrow("QR login cancelled");
    expect(client.destroy).toHaveBeenCalled();
  });

  it("closes a connect even when it succeeds after the RPC deadline", async () => {
    const connect = deferred<boolean>();
    const promise = start();
    await promise;
    const client = clients[0];
    constructor.mockImplementationOnce(function () {
      return Object.assign(Object.create(Object.getPrototypeOf(client)), client, {
        connect: () => connect.promise,
        addEventHandler: (handler: (event: unknown) => void) => { client.handler = handler; },
      });
    });
    const late = startQrLogin(1, 123, "test-api-hash", phone);
    const rejected = expect(late).rejects.toThrow("QR connect timed out");
    await vi.advanceTimersByTimeAsync(30_001);
    await rejected;
    client.destroy.mockClear();
    connect.resolve(true);
    await Promise.resolve();
    await Promise.resolve();
    expect(client.destroy).toHaveBeenCalledTimes(1);
  });

  it("never saves a cancelled in-flight successful authorization", async () => {
    const { id, client } = await start();
    const result = deferred<Api.auth.LoginTokenSuccess>();
    client.handler!(new Api.UpdateLoginToken());
    client.invoke.mockReturnValueOnce(result.promise);
    const pending = advanceQrLogin(1, id, undefined, save);
    cancelQrLogin(1, id);
    result.resolve(success());
    expect(await pending).toBe("expired");
    expect(save).not.toHaveBeenCalled();
  });

  it("does not run concurrent verification RPCs", async () => {
    const { id, client } = await start();
    const result = deferred<Api.auth.LoginTokenSuccess>();
    client.handler!(new Api.UpdateLoginToken());
    client.invoke.mockReturnValueOnce(result.promise);
    const pending = advanceQrLogin(1, id, undefined, save);
    expect(await advanceQrLogin(1, id, undefined, save)).toBe("waiting");
    result.resolve(success());
    expect(await pending).toBe("done");
    expect(client.invoke).toHaveBeenCalledTimes(2);
  });

  it("refuses a different phone and logs out only the new QR authorization", async () => {
    const { id, client } = await start();
    client.handler!(new Api.UpdateLoginToken());
    client.invoke.mockResolvedValueOnce(success("15550109999")).mockResolvedValueOnce(undefined);
    expect(await advanceQrLogin(1, id, undefined, save)).toBe("phoneMismatch");
    expect(save).not.toHaveBeenCalled();
    expect(client.invoke.mock.calls.at(-1)![0]).toBeInstanceOf(Api.auth.LogOut);
  });

  it("does not retain authorization when the account changed before persistence", async () => {
    const { id, client } = await start();
    client.handler!(new Api.UpdateLoginToken());
    client.invoke.mockResolvedValueOnce(success()).mockResolvedValueOnce(undefined);
    save.mockReturnValueOnce(false);
    expect(await advanceQrLogin(1, id, undefined, save)).toBe("accountChanged");
    expect(client.invoke.mock.calls.at(-1)![0]).toBeInstanceOf(Api.auth.LogOut);
  });

  it("reports Telegram token expiry without retaining a client", async () => {
    const { id, client } = await start();
    client.handler!(new Api.UpdateLoginToken());
    client.invoke.mockRejectedValueOnce({ errorMessage: "AUTH_TOKEN_EXPIRED" });
    expect(await advanceQrLogin(1, id, undefined, save)).toBe("expired");
    expect(client.destroy).toHaveBeenCalledTimes(1);
  });

  it("disposes the client on export failure", async () => {
    const promise = startQrLogin(1, 123, "test-api-hash", phone);
    clients[0].invoke.mockRejectedValueOnce(new Error("export failed"));
    await expect(promise).rejects.toThrow("export failed");
    expect(clients[0].destroy).toHaveBeenCalledTimes(1);
  });
});
