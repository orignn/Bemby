// Tests login-code delivery, proxy forwarding, and abandoned auth cleanup.
// vi.hoisted ensures mock values are available inside the vi.mock() factory
// (which is hoisted to the top of the file before const declarations run).

const { mockConnect, mockSendCode, mockInvoke, mockDestroy, MockTelegramClient } = vi.hoisted(() => {
  const mockConnect    = vi.fn().mockResolvedValue(undefined);
  const mockSendCode   = vi.fn().mockResolvedValue({ phoneCodeHash: 'hash123', isCodeViaApp: true });
  const mockInvoke     = vi.fn().mockResolvedValue(undefined);
  const mockDestroy    = vi.fn().mockResolvedValue(undefined);
  const MockTelegramClient = vi.fn().mockImplementation(function () {
    return {
      connect: mockConnect,
      sendCode: mockSendCode,
      invoke: mockInvoke,
      destroy: mockDestroy,
      session: { save: vi.fn().mockReturnValue('') },
    };
  });
  return { mockConnect, mockSendCode, mockInvoke, mockDestroy, MockTelegramClient };
});

vi.mock('telegram', async (importOriginal) => ({
  ...await importOriginal<typeof import('telegram')>(),
  TelegramClient: MockTelegramClient,
  Logger: class {},
}));

vi.mock('telegram/sessions', () => ({
  StringSession: class {},
}));

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { Api, TelegramClient } from 'telegram';
import { requestCode, resendCodeAsSms, submitCode, sweepPendingAuth } from '../auth/tgAuth';
import type { TgProxy } from '../types';

beforeEach(() => vi.clearAllMocks());

// Each test uses a unique account ID to avoid state leakage from the module-level
// pending Map (vi.clearAllMocks does not reset module variables between tests).

describe('requestCode', () => {
  it.each([true, false])('reports app delivery %s without automatically requesting SMS', async (isCodeViaApp) => {
    mockSendCode.mockResolvedValueOnce({ phoneCodeHash: 'initial-hash', isCodeViaApp });
    expect(await requestCode(isCodeViaApp ? 106 : 107, 12345, 'apihash', '+61400000001'))
      .toEqual({ isCodeViaApp });
    expect(mockSendCode).toHaveBeenCalledWith({ apiId: 12345, apiHash: 'apihash' }, '+61400000001', false);
    expect(mockSendCode).toHaveBeenCalledTimes(1);
    expect(mockInvoke).not.toHaveBeenCalled();
  });

  it('does not set proxy option when proxy is undefined', async () => {
    await requestCode(101, 12345, 'apihash', '+61400000001');

    const opts = vi.mocked(TelegramClient).mock.calls[0][3] as Record<string, unknown>;
    expect(opts).not.toHaveProperty('proxy');
  });

  it('passes proxy option to TelegramClient when TgProxy is provided', async () => {
    const proxy: TgProxy = { ip: '10.0.0.1', port: 1080, socksType: 5 };
    await requestCode(102, 12345, 'apihash', '+61400000001', proxy);

    const opts = vi.mocked(TelegramClient).mock.calls[0][3] as Record<string, unknown>;
    expect(opts).toHaveProperty('proxy', proxy);
  });

  it('sets socksType correctly for SOCKS4', async () => {
    const proxy: TgProxy = { ip: '10.0.0.2', port: 1081, socksType: 4 };
    await requestCode(103, 12345, 'apihash', '+61400000001', proxy);

    const opts = vi.mocked(TelegramClient).mock.calls[0][3] as Record<string, unknown>;
    expect((opts.proxy as TgProxy).socksType).toBe(4);
  });

  it('destroys an existing pending session before reconnecting for the same account', async () => {
    await requestCode(104, 12345, 'apihash', '+61400000001');
    vi.clearAllMocks();
    await requestCode(104, 12345, 'apihash', '+61400000001');

    // Second call must destroy the prior session and create a fresh client
    expect(mockDestroy).toHaveBeenCalledTimes(1);
    expect(MockTelegramClient).toHaveBeenCalledTimes(1);
  });

  it('applies the new proxy when reconnecting with a different proxy', async () => {
    await requestCode(105, 12345, 'apihash', '+61400000001');
    vi.clearAllMocks();

    const proxy: TgProxy = { ip: '10.0.0.3', port: 1080, socksType: 5 };
    await requestCode(105, 12345, 'apihash', '+61400000001', proxy);

    const opts = vi.mocked(TelegramClient).mock.calls[0][3] as Record<string, unknown>;
    expect(opts).toHaveProperty('proxy', proxy);
  });
});

describe('resendCodeAsSms', () => {
  it.each([true, false])('reports the actual resend channel (app=%s) and uses the new code hash', async (isCodeViaApp) => {
    const accountId = isCodeViaApp ? 108 : 109;
    await requestCode(accountId, 12345, 'apihash', '+61400000001');
    mockInvoke.mockResolvedValueOnce(new Api.auth.SentCode({
      phoneCodeHash: 'resent-hash',
      type: isCodeViaApp ? new Api.auth.SentCodeTypeApp({ length: 5 }) : new Api.auth.SentCodeTypeSms({ length: 5 }),
    }));
    expect(await resendCodeAsSms(accountId)).toEqual({ isCodeViaApp });
    expect(mockInvoke.mock.calls[0][0]).toBeInstanceOf(Api.auth.ResendCode);
    expect(mockInvoke.mock.calls[0][0]).toMatchObject({ phoneNumber: '+61400000001', phoneCodeHash: 'hash123' });
    await submitCode(accountId, '12345');
    expect(mockInvoke.mock.calls[1][0]).toBeInstanceOf(Api.auth.SignIn);
    expect(mockInvoke.mock.calls[1][0]).toMatchObject({ phoneCodeHash: 'resent-hash', phoneCode: '12345' });
  });

  it('requires a pending code login before sending another request', async () => {
    await expect(resendCodeAsSms(110)).rejects.toThrow('No pending code auth for this account');
    expect(mockInvoke).not.toHaveBeenCalled();
  });
});

// ---- abandoned session sweep -----------------------------------------------

// A pending entry holds a connected TelegramClient. An auth nobody finishes (tab
// closed at the code prompt, bulk add moved on) would otherwise pin that
// connection for the life of the process.
describe('sweepPendingAuth', () => {
  const TTL_MS = 15 * 60_000;

  // pending is module-level, so the sessions the tests above abandoned are still in
  // it. Clear them first so these assertions count only their own entry.
  beforeEach(() => {
    sweepPendingAuth(Date.now() + TTL_MS * 1000);
    mockDestroy.mockClear();
  });

  it('leaves a session that is still within its TTL', async () => {
    await requestCode(201, 12345, 'apihash', '+61400000001');

    expect(sweepPendingAuth(Date.now() + TTL_MS - 1_000)).toBe(0);
    expect(mockDestroy).not.toHaveBeenCalled();
  });

  it('destroys and drops a session left past its TTL', async () => {
    await requestCode(202, 12345, 'apihash', '+61400000001');

    expect(sweepPendingAuth(Date.now() + TTL_MS + 1)).toBe(1);
    expect(mockDestroy).toHaveBeenCalledTimes(1);

    // Already gone, so a second sweep has nothing to do
    expect(sweepPendingAuth(Date.now() + TTL_MS * 10)).toBe(0);
  });
});
