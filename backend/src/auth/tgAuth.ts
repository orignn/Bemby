import { randomUUID } from "node:crypto";
import { TelegramClient, Api, Logger } from "telegram";
import { LogLevel } from "telegram/extensions/Logger";
import { StringSession } from "telegram/sessions";
import type { TgProxy } from "../types";
import {
  invokeGetPasskeys,
  invokeDeletePasskey,
  invokeRegisterPasskey,
  invokeVerifyPasskeyLogin,
  invokePasskeyLogin,
  type Passkey,
  type RegisterPasskeyResult,
  type PasskeyLoginVerification,
} from "../tg/passkeys";
import type { PasskeySecret } from "../tg/passkeyStore";

export type TgDeviceParams = {
  deviceModel?: string;
  systemVersion?: string;
  appVersion?: string;
  langCode?: string;
  langPack?: string;
  systemLangCode?: string;
};

export type TgAccountStatus = {
  isActive: boolean;
  isDeleted: boolean;
  isRestricted: boolean;
  restrictions: Array<{ platform: string; reason: string; text: string }>;
  firstName: string;
  lastName?: string;
  username?: string;
  phone?: string;
};

type PendingAuth = {
  client: TelegramClient;
  phoneNumber: string;
  phoneCodeHash: string;
  step: "code" | "2fa";
  startedAt: number;
};

// In-memory pending auth sessions keyed by account ID
const pending = new Map<number, PendingAuth>();

// Each entry holds a connected TelegramClient, so an auth nobody finishes (the
// browser tab closed at the code prompt, a bulk add that moved on) would pin a
// live connection for the life of the process. Telegram expires login codes in
// minutes, so anything older than this is certainly dead.
const PENDING_AUTH_TTL_MS = 15 * 60_000;
const PENDING_SWEEP_INTERVAL_MS = 5 * 60_000;

export function sweepPendingAuth(now = Date.now()): number {
  let dropped = 0;
  for (const [accountId, entry] of pending) {
    if (now - entry.startedAt < PENDING_AUTH_TTL_MS) continue;
    pending.delete(accountId);
    entry.client.destroy().catch(() => undefined);
    dropped++;
  }
  if (dropped) console.log(`[tgAuth] Dropped ${dropped} abandoned auth session(s)`);
  return dropped;
}

// unref() so the sweep never keeps the process (or test runner) alive
setInterval(() => sweepPendingAuth(), PENDING_SWEEP_INTERVAL_MS).unref();

// Bound on the connect+sendCode round trip. GramJS's connectionRetries limits
// reconnect attempts but not total wall-clock time, so a dead/slow proxy or an
// unresponsive DC can leave the await pending forever -- which stalls the
// sequential bulk-add loop on that account. Turning the stall into a rejection
// lets callers fail the account and move on.
const REQUEST_CODE_TIMEOUT_MS = 180_000;

async function withTimeout<T>(
  promise: Promise<T>,
  ms: number,
  label: string,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(`${label} timed out after ${ms}ms`)),
      ms,
    );
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    clearTimeout(timer!);
  }
}

// A QR login owns its own client and attempt ID. It must not be able to
// consume another tab's login or the pending OTP/passkey password flow.
type QrLogin = {
  id: string;
  client: TelegramClient;
  request: Api.auth.ExportLoginToken;
  phoneNumber: string;
  timer?: ReturnType<typeof setTimeout>;
  scanned: boolean;
  needsPassword: boolean;
  busy: boolean;
};

const qrLogins = new Map<number, QrLogin>();
const QR_RPC_TIMEOUT_MS = 30_000;

export function cancelQrLogin(accountId: number, id?: string): void {
  const entry = qrLogins.get(accountId);
  if (!entry || (id !== undefined && entry.id !== id)) return;
  qrLogins.delete(accountId);
  clearTimeout(entry.timer);
  void entry.client.destroy().catch(() => undefined);
}

export async function startQrLogin(
  accountId: number,
  apiId: number,
  apiHash: string,
  phoneNumber: string,
  proxy?: TgProxy,
): Promise<{ id: string; url: string }> {
  cancelQrLogin(accountId);
  const client = makeTgClient("", apiId, apiHash, proxy);
  const entry: QrLogin = {
    id: randomUUID(), client, phoneNumber,
    request: new Api.auth.ExportLoginToken({ apiId, apiHash, exceptIds: [] }),
    scanned: false, needsPassword: false, busy: false,
  };
  qrLogins.set(accountId, entry);
  client.addEventHandler((update) => {
    if (update instanceof Api.UpdateLoginToken) entry.scanned = true;
  });

  try {
    await withTimeout(client.connect().finally(() => {
      // Promise.race cannot stop connect; also close a transport that completes late.
      if (qrLogins.get(accountId) !== entry) void client.destroy().catch(() => undefined);
    }), QR_RPC_TIMEOUT_MS, "QR connect");
    if (qrLogins.get(accountId) !== entry) {
      void client.destroy().catch(() => undefined);
      throw new Error("QR login cancelled");
    }
    const result = await withTimeout(client.invoke(entry.request), QR_RPC_TIMEOUT_MS, "QR export");
    if (!(result instanceof Api.auth.LoginToken) || qrLogins.get(accountId) !== entry)
      throw new Error("QR login unavailable");

    const ttl = result.expires * 1000 - Date.now();
    // Give the final status poll time to pick up a scan just before expiry.
    entry.timer = setTimeout(() => cancelQrLogin(accountId, entry.id), Math.max(0, ttl) + 5_000).unref();
    return { id: entry.id, url: "tg://login?token=" + result.token.toString("base64url") };
  } catch (err) {
    cancelQrLogin(accountId, entry.id);
    throw err;
  }
}

export async function advanceQrLogin(
  accountId: number,
  id: string,
  password: string | undefined,
  save: (session: string, phoneNumber: string) => boolean,
): Promise<"waiting" | "2fa" | "done" | "expired" | "phoneMismatch" | "wrongPassword" | "accountChanged"> {
  const entry = qrLogins.get(accountId);
  if (!entry || entry.id !== id) return "expired";
  if (entry.busy || (entry.needsPassword ? !password : !entry.scanned))
    return entry.needsPassword ? "2fa" : "waiting";

  const { client } = entry;
  entry.busy = true;
  if (!entry.needsPassword) clearTimeout(entry.timer);
  try {
    const authorization = await withTimeout((async () => {
      if (entry.needsPassword && password) return checkTelegramPassword(client, password);
      let result = await client.invoke(entry.request);
      if (result instanceof Api.auth.LoginTokenMigrateTo) {
        await client._switchDC(result.dcId).finally(() => {
          if (qrLogins.get(accountId) !== entry) void client.destroy().catch(() => undefined);
        });
        if (qrLogins.get(accountId) !== entry) {
          void client.destroy().catch(() => undefined);
          throw new Error("QR login cancelled");
        }
        result = await client.invoke(new Api.auth.ImportLoginToken({ token: result.token }));
      }
      return result instanceof Api.auth.LoginTokenSuccess ? result.authorization : undefined;
    })(), QR_RPC_TIMEOUT_MS, "QR verify");

    if (qrLogins.get(accountId) !== entry) return "expired";
    if (!(authorization instanceof Api.auth.Authorization)) {
      cancelQrLogin(accountId, id);
      return "expired";
    }
    const user = authorization.user;
    const phone = user instanceof Api.User ? user.phone?.replace(/\D/g, "") : undefined;
    const status = !phone || phone !== entry.phoneNumber.replace(/\D/g, "")
      ? "phoneMismatch"
      : save(client.session.save() as unknown as string, entry.phoneNumber) ? "done" : "accountChanged";
    if (status !== "done") {
      // This is the newly created authorization, not any existing Telegram session.
      await withTimeout(client.invoke(new Api.auth.LogOut()), 3_000, "QR logout").catch(() => undefined);
    }
    cancelQrLogin(accountId, id);
    return status;
  } catch (err) {
    if (qrLogins.get(accountId) !== entry) return "expired";
    const code = (err as { errorMessage?: string } | null)?.errorMessage;
    if (code === "SESSION_PASSWORD_NEEDED" && !entry.needsPassword) {
      entry.needsPassword = true;
      clearTimeout(entry.timer);
      entry.timer = setTimeout(() => cancelQrLogin(accountId, id), PENDING_AUTH_TTL_MS).unref();
      return "2fa";
    }
    if (code === "PASSWORD_HASH_INVALID" && entry.needsPassword) return "wrongPassword";
    cancelQrLogin(accountId, id);
    if (code === "AUTH_TOKEN_EXPIRED") return "expired";
    throw err;
  } finally {
    entry.busy = false;
  }
}

export type SendCodeResult = {
  isCodeViaApp: boolean; // false = another delivery channel selected by Telegram
};

export async function requestCode(
  accountId: number,
  apiId: number,
  apiHash: string,
  phoneNumber: string,
  proxy?: TgProxy,
  deviceParams?: TgDeviceParams,
): Promise<SendCodeResult> {
  const existing = pending.get(accountId);
  if (existing) {
    await existing.client.destroy().catch(() => undefined);
    pending.delete(accountId);
  }

  // Do not pass deviceParams during auth -- desktop profiles (PC 64bit / tdesktop)
  // cause Telegram to route the code to a non-existent desktop session.
  // GramJS defaults (Android-like) have reliable SMS/app fallback.
  // The configured device profile is applied only in the live session (getLiveClient).
  const client = new TelegramClient(new StringSession(""), apiId, apiHash, {
    connectionRetries: 3,
    baseLogger: new Logger(LogLevel.NONE),
    ...(proxy ? { proxy } : {}),
  });
  try {
    await withTimeout(client.connect(), REQUEST_CODE_TIMEOUT_MS, "connect");
    const sent = await withTimeout(
      // Accept Telegram's initial delivery choice; never force an SMS resend.
      client.sendCode({ apiId, apiHash }, phoneNumber, false),
      REQUEST_CODE_TIMEOUT_MS,
      "sendCode",
    );
    const isCodeViaApp = sent.isCodeViaApp;
    pending.set(accountId, {
      client,
      phoneNumber,
      phoneCodeHash: sent.phoneCodeHash,
      step: "code",
      startedAt: Date.now(),
    });
    return { isCodeViaApp };
  } catch (err) {
    // Nothing holds a reference to this client yet — destroy it so a failed
    // send (bad/blocked number, flood-wait) doesn't leak a connected session.
    await client.destroy().catch(() => undefined);
    throw err;
  }
}

export async function resendCodeAsSms(accountId: number): Promise<SendCodeResult> {
  const entry = pending.get(accountId);
  if (!entry || entry.step !== "code")
    throw new Error("No pending code auth for this account");
  const result = await entry.client.invoke(
    new Api.auth.ResendCode({
      phoneNumber: entry.phoneNumber,
      phoneCodeHash: entry.phoneCodeHash,
    }),
  );
  // Resending can still use the app; Telegram chooses the available channel.
  if (!(result instanceof Api.auth.SentCode)) return { isCodeViaApp: false };
  entry.phoneCodeHash = result.phoneCodeHash;
  return { isCodeViaApp: result.type instanceof Api.auth.SentCodeTypeApp };
}

// Destroy and drop a parked pending-auth client. Callers that abandon an
// auth flow mid-way (e.g. bulk-add moving on after a failure) must call this,
// or the connected client leaks -- nothing else evicts it unless requestCode
// is retried for the same account id.
export async function cancelPendingAuth(accountId: number): Promise<void> {
  const entry = pending.get(accountId);
  if (!entry) return;
  pending.delete(accountId);
  await entry.client.destroy().catch(() => undefined);
}

export async function submitCode(
  accountId: number,
  code: string,
): Promise<{ needsPassword: boolean; session?: string }> {
  const entry = pending.get(accountId);
  if (!entry || entry.step !== "code")
    throw new Error("No pending code auth for this account");

  try {
    await entry.client.invoke(
      new Api.auth.SignIn({
        phoneNumber: entry.phoneNumber,
        phoneCodeHash: entry.phoneCodeHash,
        phoneCode: code,
      }),
    );

    const session = entry.client.session.save() as unknown as string;
    await entry.client.destroy().catch(() => undefined);
    pending.delete(accountId);
    return { needsPassword: false, session };
  } catch (err: any) {
    if (err?.errorMessage === "SESSION_PASSWORD_NEEDED") {
      entry.step = "2fa";
      // Reaching the password prompt restarts the clock, so a slow 2FA entry
      // isn't swept out from under the user
      entry.startedAt = Date.now();
      return { needsPassword: true };
    }
    throw err;
  }
}

// Telegram error codes that indicate a permanently banned / deactivated account
const BANNED_CODES = [
  "USER_DEACTIVATED",
  "USER_DEACTIVATED_BAN",
  "PHONE_NUMBER_BANNED",
];

// Telegram error codes that indicate a frozen or revoked session
const FROZEN_CODES = [
  "ACCOUNT_FROZEN",
  "AUTH_KEY_UNREGISTERED",
  "SESSION_REVOKED",
  "AUTH_KEY_DUPLICATED",
];

const FROZEN_TEXT: Record<string, string> = {
  ACCOUNT_FROZEN: "Account is frozen by Telegram",
  AUTH_KEY_UNREGISTERED:
    "Session revoked — account may have been banned or logged out everywhere",
  SESSION_REVOKED: "Session was explicitly revoked",
  AUTH_KEY_DUPLICATED: "Auth key duplicated — session is no longer valid",
};

export async function checkAccountStatus(
  apiId: number,
  apiHash: string,
  sessionString: string,
  proxy?: TgProxy,
  deviceParams?: TgDeviceParams,
): Promise<TgAccountStatus> {
  const client = new TelegramClient(
    new StringSession(sessionString),
    apiId,
    apiHash,
    {
      connectionRetries: 3,
      baseLogger: new Logger(LogLevel.NONE),
      ...(proxy ? { proxy } : {}),
      ...(deviceParams ?? {}),
    },
  );

  try {
    await client.connect();
    const me = await client.getMe();

    // UserEmpty or null — account deleted / inaccessible
    if (!me || (me as any).className === "UserEmpty") {
      return {
        isActive: false,
        isDeleted: true,
        isRestricted: false,
        restrictions: [],
        firstName: "",
      };
    }

    const user = me as Api.User;
    const isDeleted = Boolean(user.deleted);
    const isRestricted = Boolean(user.restricted);

    return {
      isActive: !isDeleted && !isRestricted,
      isDeleted,
      isRestricted,
      restrictions: (user.restrictionReason ?? []).map((r) => ({
        platform: r.platform,
        reason: r.reason,
        text: r.text,
      })),
      firstName: user.firstName ?? "",
      lastName: user.lastName,
      username: user.username,
      phone: user.phone,
    };
  } catch (err: any) {
    const code: string = err?.errorMessage ?? "";

    if (BANNED_CODES.includes(code)) {
      return {
        isActive: false,
        isDeleted: true,
        isRestricted: false,
        restrictions: [
          {
            platform: "all",
            reason: "banned",
            text: `Account banned by Telegram (${code})`,
          },
        ],
        firstName: "",
      };
    }

    if (FROZEN_CODES.includes(code)) {
      return {
        isActive: false,
        isDeleted: false,
        isRestricted: true,
        restrictions: [
          {
            platform: "all",
            reason: code.toLowerCase(),
            text: FROZEN_TEXT[code] ?? code,
          },
        ],
        firstName: "",
      };
    }

    throw err;
  } finally {
    await client.destroy().catch(() => undefined);
  }
}

export async function updateTwoFa(
  apiId: number,
  apiHash: string,
  sessionString: string,
  opts: { currentPassword?: string; newPassword?: string; hint?: string },
  proxy?: TgProxy,
  deviceParams?: TgDeviceParams,
): Promise<void> {
  const client = new TelegramClient(
    new StringSession(sessionString),
    apiId,
    apiHash,
    {
      connectionRetries: 3,
      baseLogger: new Logger(LogLevel.NONE),
      ...(proxy ? { proxy } : {}),
      ...(deviceParams ?? {}),
    },
  );
  try {
    await client.connect();
    await client.updateTwoFaSettings({
      currentPassword: opts.currentPassword || undefined,
      newPassword: opts.newPassword || undefined,
      hint: opts.hint ?? "",
    });
  } finally {
    await client.destroy().catch(() => undefined);
  }
}

export type TgOwnProfile = {
  firstName: string;
  lastName: string;
  about: string;
};

// Read the account's own Telegram profile (first/last name + bio).
export async function getProfile(
  apiId: number,
  apiHash: string,
  sessionString: string,
  proxy?: TgProxy,
  deviceParams?: TgDeviceParams,
): Promise<TgOwnProfile> {
  const client = makeTgClient(sessionString, apiId, apiHash, proxy, deviceParams);
  try {
    await client.connect();
    const me = (await client.getMe()) as Api.User;
    const full = await client.invoke(
      new Api.users.GetFullUser({ id: new Api.InputUserSelf() }),
    );
    return {
      firstName: me?.firstName ?? "",
      lastName: me?.lastName ?? "",
      about: full.fullUser.about ?? "",
    };
  } finally {
    await client.destroy().catch(() => undefined);
  }
}

// Update the account's own Telegram profile. Empty strings clear the field.
export async function updateProfile(
  apiId: number,
  apiHash: string,
  sessionString: string,
  opts: { firstName: string; lastName?: string; about?: string },
  proxy?: TgProxy,
  deviceParams?: TgDeviceParams,
): Promise<TgOwnProfile> {
  const client = makeTgClient(sessionString, apiId, apiHash, proxy, deviceParams);
  try {
    await client.connect();
    await client.invoke(
      new Api.account.UpdateProfile({
        firstName: opts.firstName,
        lastName: opts.lastName ?? "",
        about: opts.about ?? "",
      }),
    );
    const me = (await client.getMe()) as Api.User;
    return {
      firstName: me?.firstName ?? "",
      lastName: me?.lastName ?? "",
      about: opts.about ?? "",
    };
  } finally {
    await client.destroy().catch(() => undefined);
  }
}

export type SessionInfo = {
  hash: string;
  current: boolean;
  deviceModel: string;
  platform: string;
  systemVersion: string;
  appName: string;
  appVersion: string;
  dateCreated: number;
  dateActive: number;
  ip: string;
  country: string;
  region: string;
};

export async function getSessions(
  apiId: number,
  apiHash: string,
  sessionString: string,
  proxy?: TgProxy,
  deviceParams?: TgDeviceParams,
): Promise<SessionInfo[]> {
  const client = new TelegramClient(
    new StringSession(sessionString),
    apiId,
    apiHash,
    {
      connectionRetries: 3,
      baseLogger: new Logger(LogLevel.NONE),
      ...(proxy ? { proxy } : {}),
      ...(deviceParams ?? {}),
    },
  );
  try {
    await client.connect();
    const result = await client.invoke(new Api.account.GetAuthorizations());
    return result.authorizations.map((a) => ({
      hash: a.hash.toString(),
      current: Boolean(a.current),
      deviceModel: a.deviceModel,
      platform: a.platform,
      systemVersion: a.systemVersion,
      appName: a.appName,
      appVersion: a.appVersion,
      dateCreated: a.dateCreated,
      dateActive: a.dateActive,
      ip: a.ip,
      country: a.country,
      region: a.region,
    }));
  } finally {
    await client.destroy().catch(() => undefined);
  }
}

export async function terminateSession(
  apiId: number,
  apiHash: string,
  sessionString: string,
  hash: string,
  proxy?: TgProxy,
  deviceParams?: TgDeviceParams,
): Promise<void> {
  const client = new TelegramClient(
    new StringSession(sessionString),
    apiId,
    apiHash,
    {
      connectionRetries: 3,
      baseLogger: new Logger(LogLevel.NONE),
      ...(proxy ? { proxy } : {}),
      ...(deviceParams ?? {}),
    },
  );
  try {
    await client.connect();
    await client.invoke(new Api.account.ResetAuthorization({ hash: BigInt(hash) as any }));
  } finally {
    await client.destroy().catch(() => undefined);
  }
}

export async function terminateOtherSessions(
  apiId: number,
  apiHash: string,
  sessionString: string,
  proxy?: TgProxy,
  deviceParams?: TgDeviceParams,
): Promise<void> {
  const client = new TelegramClient(
    new StringSession(sessionString),
    apiId,
    apiHash,
    {
      connectionRetries: 3,
      baseLogger: new Logger(LogLevel.NONE),
      ...(proxy ? { proxy } : {}),
      ...(deviceParams ?? {}),
    },
  );
  try {
    await client.connect();
    await client.invoke(new Api.auth.ResetAuthorizations());
  } finally {
    await client.destroy().catch(() => undefined);
  }
}

export async function submitPassword(
  accountId: number,
  password: string,
): Promise<string> {
  const entry = pending.get(accountId);
  if (!entry || entry.step !== "2fa")
    throw new Error("No pending 2FA for this account");

  await checkTelegramPassword(entry.client, password);

  const session = entry.client.session.save() as unknown as string;
  await entry.client.destroy().catch(() => undefined);
  pending.delete(accountId);
  return session;
}

async function checkTelegramPassword(client: TelegramClient, password: string) {
  const { computeCheck } = await import("telegram/Password");
  const passwordInfo = await client.invoke(new Api.account.GetPassword());
  const passwordSrp = await computeCheck(passwordInfo, password);
  return client.invoke(new Api.auth.CheckPassword({ password: passwordSrp }));
}

// ── Recovery email management ─────────────────────────────────────────────────

export type PasswordInfo = {
  hasPassword: boolean;
  hasRecovery: boolean;
  hint: string | null;
  emailUnconfirmedPattern: string | null;
  loginEmailPattern: string | null;
};

function makeTgClient(
  sessionString: string,
  apiId: number,
  apiHash: string,
  proxy?: TgProxy,
  deviceParams?: TgDeviceParams,
) {
  return new TelegramClient(new StringSession(sessionString), apiId, apiHash, {
    connectionRetries: 3,
    baseLogger: new Logger(LogLevel.NONE),
    ...(proxy ? { proxy } : {}),
    ...(deviceParams ?? {}),
  });
}

/** Returns the account's own Telegram numeric user id as a string. */
export async function getSelfId(
  apiId: number,
  apiHash: string,
  sessionString: string,
  proxy?: TgProxy,
  deviceParams?: TgDeviceParams,
): Promise<string> {
  const client = makeTgClient(sessionString, apiId, apiHash, proxy, deviceParams);
  try {
    await client.connect();
    const me = await client.getMe();
    const id = (me as { id?: unknown } | null)?.id;
    if (id === undefined || id === null)
      throw new Error("Could not resolve Telegram user id");
    return String(id);
  } finally {
    await client.destroy().catch(() => undefined);
  }
}

export async function getPasswordInfo(
  apiId: number,
  apiHash: string,
  sessionString: string,
  proxy?: TgProxy,
  deviceParams?: TgDeviceParams,
): Promise<PasswordInfo> {
  const client = makeTgClient(sessionString, apiId, apiHash, proxy, deviceParams);
  try {
    await client.connect();
    const pwd = await client.invoke(new Api.account.GetPassword());
    return {
      hasPassword: Boolean(pwd.hasPassword),
      hasRecovery: Boolean(pwd.hasRecovery),
      hint: pwd.hint ?? null,
      emailUnconfirmedPattern: pwd.emailUnconfirmedPattern ?? null,
      loginEmailPattern: pwd.loginEmailPattern ?? null,
    };
  } finally {
    await client.destroy().catch(() => undefined);
  }
}

// ── Login email management ────────────────────────────────────────────────────
// The masked pattern comes from account.getPassword (loginEmailPattern).
// Setting or replacing uses SendVerifyEmailCode + VerifyEmail with the
// emailVerifyPurposeLoginChange purpose. Telegram provides no method to remove
// a login email from an authorised session -- it can only be replaced.

/** Send a verification code to a new login email address. */
export async function sendLoginEmailCode(
  apiId: number,
  apiHash: string,
  sessionString: string,
  email: string,
  proxy?: TgProxy,
  deviceParams?: TgDeviceParams,
): Promise<{ emailPattern: string; codeLength: number }> {
  const client = makeTgClient(sessionString, apiId, apiHash, proxy, deviceParams);
  try {
    await client.connect();
    // GramJS bug: EntityCache.add treats any response with a numeric `length`
    // field as array-like, and account.SentEmailCode has one (the code length),
    // so invoke() crashes with "entities is not iterable" after a successful RPC.
    // The response carries no entities, so disable caching on this throwaway client.
    (client as unknown as { _entityCache: { add: (e: unknown) => void } })
      ._entityCache.add = () => undefined;
    const sent = await client.invoke(
      new Api.account.SendVerifyEmailCode({
        purpose: new Api.EmailVerifyPurposeLoginChange(),
        email,
      }),
    );
    return { emailPattern: sent.emailPattern, codeLength: sent.length };
  } finally {
    await client.destroy().catch(() => undefined);
  }
}

/** Verify the code sent by sendLoginEmailCode, committing the new login email. */
export async function verifyLoginEmail(
  apiId: number,
  apiHash: string,
  sessionString: string,
  code: string,
  proxy?: TgProxy,
  deviceParams?: TgDeviceParams,
): Promise<{ email: string | null }> {
  const client = makeTgClient(sessionString, apiId, apiHash, proxy, deviceParams);
  try {
    await client.connect();
    const verified = await client.invoke(
      new Api.account.VerifyEmail({
        purpose: new Api.EmailVerifyPurposeLoginChange(),
        verification: new Api.EmailVerificationCode({ code }),
      }),
    );
    return { email: "email" in verified ? (verified.email ?? null) : null };
  } finally {
    await client.destroy().catch(() => undefined);
  }
}

// ── Passkeys ──────────────────────────────────────────────────────────────────
// Uses raw TL requests (see tg/passkeys.ts) since GramJS lacks passkey types.

export async function getPasskeys(
  apiId: number,
  apiHash: string,
  sessionString: string,
  proxy?: TgProxy,
  deviceParams?: TgDeviceParams,
): Promise<Passkey[]> {
  const client = makeTgClient(sessionString, apiId, apiHash, proxy, deviceParams);
  try {
    await client.connect();
    return await invokeGetPasskeys(client);
  } finally {
    await client.destroy().catch(() => undefined);
  }
}

export async function deletePasskey(
  apiId: number,
  apiHash: string,
  sessionString: string,
  passkeyId: string,
  proxy?: TgProxy,
  deviceParams?: TgDeviceParams,
): Promise<boolean> {
  const client = makeTgClient(sessionString, apiId, apiHash, proxy, deviceParams);
  try {
    await client.connect();
    return await invokeDeletePasskey(client, passkeyId);
  } finally {
    await client.destroy().catch(() => undefined);
  }
}

// Experimental: registers a new passkey by running the WebAuthn ceremony in Node
// (no browser). Returns the private key material for a possible future login.
export async function registerPasskey(
  apiId: number,
  apiHash: string,
  sessionString: string,
  originOverride?: string,
  proxy?: TgProxy,
  deviceParams?: TgDeviceParams,
): Promise<RegisterPasskeyResult> {
  const client = makeTgClient(sessionString, apiId, apiHash, proxy, deviceParams);
  try {
    await client.connect();
    return await invokeRegisterPasskey(client, originOverride);
  } finally {
    await client.destroy().catch(() => undefined);
  }
}

// Verifies a stored passkey by logging in with it on a fresh (empty) session.
// Passkey login is DC-specific: it must run on the DC where the account lives, so
// we pin the fresh session to the authorised session's DC (avoids the cross-DC
// finishPasskeyLogin path, which otherwise fails as PASSKEY_CHALLENGE_EXPIRED).
export async function verifyPasskeyLogin(
  apiId: number,
  apiHash: string,
  accountSessionString: string,
  secret: PasskeySecret,
  originOverride?: string,
  proxy?: TgProxy,
  deviceParams?: TgDeviceParams,
): Promise<PasskeyLoginVerification> {
  const authed = new StringSession(accountSessionString);
  const fresh = new StringSession("");
  fresh.setDC(authed.dcId, authed.serverAddress, authed.port);
  const client = new TelegramClient(fresh, apiId, apiHash, {
    connectionRetries: 3,
    baseLogger: new Logger(LogLevel.NONE),
    ...(proxy ? { proxy } : {}),
    ...(deviceParams ?? {}),
  });
  try {
    await client.connect();
    return await invokeVerifyPasskeyLogin(
      client,
      apiId,
      apiHash,
      secret,
      originOverride,
    );
  } finally {
    await client.destroy().catch(() => undefined);
  }
}

// Reads the account's home DC out of an authorised session string.
export function getSessionDc(
  sessionString: string,
): { dcId: number; serverAddress: string; port: number } | null {
  if (!sessionString) return null;
  try {
    const s = new StringSession(sessionString);
    if (s.dcId == null || !s.serverAddress || s.port == null) return null;
    return { dcId: s.dcId, serverAddress: s.serverAddress, port: s.port };
  } catch {
    return null;
  }
}

// Logs in using a stored passkey as the first factor. On success without 2FA the
// session is returned; when the account has a cloud password, the connected client
// is parked in `pending` (step "2fa") so submitPassword() finishes it exactly like
// the code flow. Throws (caller falls back to code login) if the passkey is rejected.
export async function startPasskeyLogin(
  accountId: number,
  apiId: number,
  apiHash: string,
  secret: PasskeySecret,
  originOverride?: string,
  proxy?: TgProxy,
): Promise<{ needsPassword: boolean; session?: string }> {
  const existing = pending.get(accountId);
  if (existing) {
    await existing.client.destroy().catch(() => undefined);
    pending.delete(accountId);
  }

  const fresh = new StringSession("");
  if (secret.dcId != null && secret.serverAddress && secret.port != null) {
    fresh.setDC(secret.dcId, secret.serverAddress, secret.port);
  }
  // No deviceParams during auth (same rationale as requestCode).
  const client = new TelegramClient(fresh, apiId, apiHash, {
    connectionRetries: 3,
    baseLogger: new Logger(LogLevel.NONE),
    ...(proxy ? { proxy } : {}),
  });

  try {
    await client.connect();
    try {
      await invokePasskeyLogin(client, apiId, apiHash, secret, originOverride);
    } catch (err: any) {
      const msg = err?.errorMessage ?? err?.message ?? "";
      if (msg.includes("SESSION_PASSWORD_NEEDED")) {
        // Keep the client alive for the 2FA step.
        pending.set(accountId, {
          client,
          phoneNumber: "",
          phoneCodeHash: "",
          step: "2fa",
          startedAt: Date.now(),
        });
        return { needsPassword: true };
      }
      throw err;
    }
    const session = client.session.save() as unknown as string;
    await client.destroy().catch(() => undefined);
    return { needsPassword: false, session };
  } catch (err) {
    await client.destroy().catch(() => undefined);
    throw err;
  }
}
