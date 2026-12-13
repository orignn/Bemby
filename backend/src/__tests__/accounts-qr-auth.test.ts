import Database from "better-sqlite3";
import express from "express";
import type { Server } from "node:http";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  advanceQrLogin,
  cancelQrLogin,
  requestCode,
  resendCodeAsSms,
  startQrLogin,
  submitCode,
  submitPassword,
} from "../auth/tgAuth";
import { decryptSecret, encryptSecret, isEncryptedSecret, resetSecretKeyCache } from "../db/secretColumns";
import { parseTgProxy } from "../jobs/runner";
import type { AuthStatus, TgProxy } from "../types";

let testDb: InstanceType<typeof Database>;
vi.mock("../db/database", () => ({
  get db() {
    return testDb;
  },
  getDefaultTgApiCredentials: () => null,
}));
vi.mock("../auth/tgAuth", async (importOriginal) => {
  const original = await importOriginal<typeof import("../auth/tgAuth")>();
  return {
    ...original,
    startQrLogin: vi.fn(),
    advanceQrLogin: vi.fn(),
    cancelQrLogin: vi.fn(),
    requestCode: vi.fn(),
    resendCodeAsSms: vi.fn(),
    submitCode: vi.fn(),
    submitPassword: vi.fn(),
    startPasskeyLogin: vi.fn(),
  };
});
vi.mock("../jobs/runner", () => ({ parseTgProxy: vi.fn() }));
vi.mock("../jobs/checkin", () => ({ checkSpamStatus: vi.fn() }));
vi.mock("../jobs/profileGen", () => ({}));
vi.mock("../jobs/bulkAdd", () => ({}));
vi.mock("../jobs/bulkProfile", () => ({}));
vi.mock("../jobs/bulkLoginEmail", () => ({}));
vi.mock("../scheduler", () => ({ refreshScheduler: vi.fn() }));
vi.mock("../tg/liveClient", () => ({ isAuthError: vi.fn(), markSessionExpired: vi.fn() }));

const phone = "+15550100101";
const changedPhone = "+15550100102";
const apiId = 12345;
const apiHash = "fixture-api-hash";
const attempt = { id: "scan-attempt", url: "tg://login?token=fixture-token" };
const qrSession = "fixture-qr-session";
const existingSession = "fixture-existing-session";
const otpSession = "fixture-otp-session";

let server: Server;
let baseUrl: string;

beforeAll(async () => {
  testDb = new Database(":memory:");
  testDb.exec(
    "CREATE TABLE tg_accounts (id INTEGER PRIMARY KEY, phone_number TEXT NOT NULL, " +
      "api_id INTEGER, api_hash TEXT, auth_status TEXT NOT NULL, session_string TEXT, " +
      "proxy_id TEXT, app_client_id TEXT, passkey TEXT); " +
      "CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);",
  );
  const { default: accountsRouter } = await import("../routes/accounts");
  const app = express();
  app.use(express.json());
  app.use("/accounts", accountsRouter);
  await new Promise<void>((resolve) => {
    server = app.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Missing test server port");
  baseUrl = "http://127.0.0.1:" + address.port + "/accounts";
});

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubEnv("BEMBY_DATA_KEY", "fixture-data-key-for-qr-tests");
  resetSecretKeyCache();
  testDb.exec("DELETE FROM tg_accounts; DELETE FROM settings;");
  vi.mocked(startQrLogin).mockResolvedValue(attempt);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  resetSecretKeyCache();
});

afterAll(async () => {
  if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  testDb?.close();
});

function insertAccount(status: AuthStatus = "unauthenticated", proxyId: string | null = null) {
  const { lastInsertRowid } = testDb.prepare(
    "INSERT INTO tg_accounts (phone_number, api_id, api_hash, auth_status, proxy_id) VALUES (?, ?, ?, ?, ?)",
  ).run(phone, apiId, apiHash, status, proxyId);
  return Number(lastInsertRowid);
}

function readAccount(id: number) {
  return testDb.prepare(
    "SELECT phone_number, auth_status, session_string FROM tg_accounts WHERE id = ?",
  ).get(id) as { phone_number: string; auth_status: AuthStatus; session_string: string | null } | undefined;
}

function authRequest(accountId: number, action: string, body?: object, method = "POST") {
  return fetch(baseUrl + "/" + accountId + "/auth/" + action, {
    method,
    ...(body && { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }),
    signal: AbortSignal.timeout(4_000),
  });
}

function mockScannedQr() {
  vi.mocked(advanceQrLogin).mockImplementationOnce(async (_accountId, _id, _password, save) =>
    save(qrSession, phone) ? "done" : "accountChanged",
  );
}

function holdOtp<T>(result: T) {
  let entered!: () => void;
  let release!: () => void;
  const started = new Promise<void>((resolve) => { entered = resolve; });
  const ready = new Promise<T>((resolve) => { release = () => resolve(result); });
  return { started, release, run: () => { entered(); return ready; } };
}

describe("Telegram code delivery routes", () => {
  it.each([true, false])("returns the actual delivery channel (app=%s) on request and resend", async (isCodeViaApp) => {
    const id = insertAccount();
    vi.mocked(requestCode).mockResolvedValueOnce({ isCodeViaApp });
    const initial = await authRequest(id, "request");
    expect(initial.status).toBe(200);
    expect(await initial.json()).toMatchObject({ method: "code", isCodeViaApp });
    expect(readAccount(id)?.auth_status).toBe("pending_code");

    vi.mocked(resendCodeAsSms).mockResolvedValueOnce({ isCodeViaApp });
    const resent = await authRequest(id, "resend");
    expect(resent.status).toBe(200);
    expect(await resent.json()).toEqual({ ok: true, isCodeViaApp });
    expect(resendCodeAsSms).toHaveBeenCalledWith(id);
  });
});

const poll = "qr/" + attempt.id;

describe("Telegram QR account routes", () => {
  it("returns 404 when starting for a missing account without calling Telegram", async () => {
    const res = await authRequest(999, "qr");
    expect(res.status).toBe(404);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(await res.json()).toEqual({ error: "Not found" });
    expect(startQrLogin).not.toHaveBeenCalled();
  });

  it("returns 409 instead of restarting an authenticated account", async () => {
    const res = await authRequest(insertAccount("authenticated"), "qr");
    expect(res.status).toBe(409);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(await res.json()).toEqual({ error: "accountChanged" });
    expect(startQrLogin).not.toHaveBeenCalled();
  });

  it("starts a non-cacheable QR attempt with the account's selected proxy", async () => {
    const proxyId = "selected-proxy";
    const url = "socks5://proxy.invalid:1081";
    const proxy: TgProxy = { ip: "proxy.invalid", port: 1081, socksType: 5 };
    const id = insertAccount("unauthenticated", proxyId);
    testDb.prepare("INSERT INTO settings (key, value) VALUES (?, ?)").run("proxies", JSON.stringify([
      { id: "other", url: "socks5://other.invalid:1080" },
      { id: proxyId, url },
    ]));
    vi.mocked(parseTgProxy).mockReturnValueOnce(proxy);

    const res = await authRequest(id, "qr");
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(await res.json()).toEqual(attempt);
    expect(parseTgProxy).toHaveBeenCalledWith(url);
    expect(startQrLogin).toHaveBeenCalledWith(id, apiId, apiHash, phone, proxy);
  });

  it("polls with only a step in the non-cacheable response", async () => {
    const id = insertAccount();
    vi.mocked(advanceQrLogin).mockResolvedValueOnce("waiting");

    const res = await authRequest(id, poll);
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(await res.json()).toEqual({ step: "waiting" });
    expect(advanceQrLogin).toHaveBeenCalledWith(id, attempt.id, undefined, expect.any(Function));
    expect(readAccount(id)?.auth_status).toBe("unauthenticated");
  });

  it("forwards the QR password and saves the session encrypted without returning it", async () => {
    const id = insertAccount();
    mockScannedQr();

    const res = await authRequest(id, poll, { password: "fixture-password" });
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(await res.json()).toEqual({ step: "done" });
    expect(advanceQrLogin).toHaveBeenCalledWith(id, attempt.id, "fixture-password", expect.any(Function));
    const row = readAccount(id);
    expect(row?.auth_status).toBe("authenticated");
    expect(isEncryptedSecret(row?.session_string)).toBe(true);
    expect(decryptSecret(row?.session_string)).toBe(qrSession);
  });

  it.each(["changed phone", "deleted", "authenticated"] as const)(
    "rejects a QR save after this account change: %s",
    async (change) => {
      const id = insertAccount();
      const started = await authRequest(id, "qr");
      expect(started.status).toBe(200);
      expect(await started.json()).toEqual(attempt);
      if (change === "deleted") {
        testDb.prepare("DELETE FROM tg_accounts WHERE id = ?").run(id);
      } else {
        testDb.prepare("UPDATE tg_accounts SET phone_number = ?, auth_status = ?, session_string = ? WHERE id = ?")
          .run(change === "changed phone" ? changedPhone : phone,
            change === "authenticated" ? "authenticated" : "unauthenticated", encryptSecret(existingSession), id);
      }
      const before = readAccount(id);
      mockScannedQr();

      const res = await authRequest(id, poll);
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ step: "accountChanged" });
      expect(readAccount(id)).toEqual(before);
    },
  );

  it("cancels only the requested account and attempt", async () => {
    const id = insertAccount();
    const res = await authRequest(id, "qr/old-attempt", undefined, "DELETE");
    expect(res.status).toBe(204);
    expect(await res.text()).toBe("");
    expect(cancelQrLogin).toHaveBeenCalledTimes(1);
    expect(cancelQrLogin).toHaveBeenCalledWith(id, "old-attempt");
  });

  it.each(["start", "poll"] as const)("does not leak RPC details or secrets when QR %s fails", async (action) => {
    const id = insertAccount();
    const error = Object.assign(new Error("fixture-secret-session"), {
      code: 400,
      errorMessage: "AUTH_TOKEN_INVALID",
      request: { password: "fixture-secret-password", token: "fixture-secret-token" },
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const logError = vi.spyOn(console, "error").mockImplementation(() => {});
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    if (action === "start") vi.mocked(startQrLogin).mockRejectedValueOnce(error);
    else vi.mocked(advanceQrLogin).mockRejectedValueOnce(error);

    const res = await authRequest(id, action === "start" ? "qr" : poll);
    expect(res.status).toBe(502);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(await res.json()).toEqual({ error: "qrUnavailable" });
    expect(warn).not.toHaveBeenCalled();
    expect(logError).not.toHaveBeenCalled();
    expect(log).not.toHaveBeenCalled();
  });

  it.each([
    { name: "request", status: "unauthenticated", action: "request", body: {}, hold() {
      const otp = holdOtp({ isCodeViaApp: true });
      vi.mocked(requestCode).mockImplementationOnce(otp.run);
      return otp;
    } },
    { name: "verify code", status: "pending_code", action: "verify", body: { code: "12345" }, hold() {
      const otp = holdOtp({ needsPassword: false, session: otpSession });
      vi.mocked(submitCode).mockImplementationOnce(otp.run);
      return otp;
    } },
    { name: "verify code requiring 2FA", status: "pending_code", action: "verify", body: { code: "12345" }, hold() {
      const otp = holdOtp({ needsPassword: true });
      vi.mocked(submitCode).mockImplementationOnce(otp.run);
      return otp;
    } },
    { name: "verify password", status: "pending_2fa", action: "verify", body: { password: "fixture-otp-password" }, hold() {
      const otp = holdOtp(otpSession);
      vi.mocked(submitPassword).mockImplementationOnce(otp.run);
      return otp;
    } },
  ] as const)("rejects an in-flight OTP $name after QR saves the session", async ({ status, action, body, hold }) => {
    const id = insertAccount(status);
    const started = await authRequest(id, "qr");
    expect(started.status).toBe(200);
    expect(await started.json()).toEqual(attempt);
    const otp = hold();
    const pendingResponse = authRequest(id, action, body);
    let qrRow: ReturnType<typeof readAccount>;

    try {
      // Wait for OTP to load the old row and reach the Telegram call.
      await Promise.race([
        otp.started,
        pendingResponse.then((res) => {
          throw new Error("OTP exited before waiting for Telegram: HTTP " + res.status);
        }),
      ]);
      mockScannedQr();
      const res = await authRequest(id, poll);
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ step: "done" });
      qrRow = readAccount(id);
      expect(qrRow?.auth_status).toBe("authenticated");
      expect(decryptSecret(qrRow?.session_string)).toBe(qrSession);
    } finally {
      otp.release();
      await pendingResponse.catch(() => undefined);
    }

    const res = await pendingResponse;
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: "accountChanged" });
    expect(readAccount(id)).toEqual(qrRow);
  });
});
