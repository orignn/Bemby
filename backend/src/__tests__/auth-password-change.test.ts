import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import jwt from 'jsonwebtoken';

const state = vi.hoisted(() => ({ db: undefined as any }));
vi.mock('../db/database', () => ({ get db() { return state.db; } }));
vi.mock('../auth/captchaStore', () => ({ consumeCaptcha: () => true, issueCaptcha: () => 'test-captcha' }));

import router from '../routes/auth';
import { legacyHashPassword, verifyPassword } from '../auth/credentials';
import { getJwtSecret, getTokenEpoch, requireAuth, sessionClaims, verifySessionToken } from '../middleware/auth';

function response() {
  const res: any = { statusCode: 200, body: undefined };
  res.status = (code: number) => { res.statusCode = code; return res; };
  res.json = (body: unknown) => { res.body = body; return res; };
  return res;
}

function handler(method: string, path: string) {
  const layer = (router as any).stack.find((item: any) => item.route?.path === path && item.route.methods[method]);
  return layer.route.stack.at(-1).handle;
}

function token(forced = true, expiresIn = 60) {
  return jwt.sign(sessionClaims('admin', forced), getJwtSecret(), { expiresIn });
}

async function change(body: { currentPassword: string; username?: string; newPassword?: string }, sessionToken = token()) {
  const req: any = { body, headers: { authorization: `Bearer ${sessionToken}` }, method: 'PUT', originalUrl: '/api/auth/credentials' };
  const res = response();
  let allowed = false;
  requireAuth(req, res, () => { allowed = true; });
  if (allowed) await handler('put', '/credentials')(req, res);
  return res;
}

beforeEach(() => {
  vi.stubEnv('JWT_SECRET', 'fixture-jwt-secret-not-a-real-credential');
  vi.stubEnv('ADMIN_DEFAULT_PASSWORD', 'changeme');
  state.db = new Database(':memory:');
  state.db.exec('CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
  state.db.prepare('INSERT INTO settings VALUES (?, ?)').run('admin_password_hash', legacyHashPassword('changeme'));
  state.db.prepare('INSERT INTO settings VALUES (?, ?)').run('token_epoch', '42');
});

afterEach(() => {
  state.db.close();
  vi.unstubAllEnvs();
});

describe('forced password change route', () => {
  it.each(['changeme', 'custom-default-fixture'])('accepts the actual %s default and unlocks only after a real change', async (password) => {
    vi.stubEnv('ADMIN_DEFAULT_PASSWORD', password);
    state.db.prepare('UPDATE settings SET value = ? WHERE key = ?').run(legacyHashPassword(password), 'admin_password_hash');
    const login = response();
    await handler('post', '/login')({ body: { username: 'admin', password, captchaToken: 'fixture', captchaAnswer: 'fixture' } }, login);
    expect(login.statusCode).toBe(200);
    expect(login.body.requirePasswordChange).toBe(true);
    expect(verifySessionToken(login.body.token)?.requirePasswordChange).toBe(true);

    const changed = await change({ currentPassword: password, newPassword: 'new-fixture-password' }, login.body.token);
    expect(changed.statusCode).toBe(200);
    expect(verifySessionToken(login.body.token)).toBeNull();
    expect(verifySessionToken(changed.body.token)?.requirePasswordChange).toBeUndefined();
    expect(getTokenEpoch()).toBeGreaterThan(42);
    const stored = state.db.prepare("SELECT value FROM settings WHERE key = 'admin_password_hash'").get() as { value: string };
    expect(await verifyPassword('new-fixture-password', stored.value)).toBe(true);
    const next = vi.fn();
    requireAuth({ headers: { authorization: `Bearer ${changed.body.token}` }, method: 'GET', originalUrl: '/api/accounts' } as any, response(), next);
    expect(next).toHaveBeenCalledOnce();
  });

  it.each([
    { currentPassword: 'changeme', username: 'renamed' },
    { currentPassword: 'changeme', newPassword: 'changeme' },
  ])('does not unlock by renaming or keeping the default', async (body) => {
    const sessionToken = token();
    const res = await change(body, sessionToken);
    expect(res.statusCode).toBe(400);
    expect(res.body.code).toBe('PASSWORD_CHANGE_REQUIRED');
    expect(getTokenEpoch()).toBe(42);
    expect(verifySessionToken(sessionToken)?.requirePasswordChange).toBe(true);
    expect(state.db.prepare("SELECT value FROM settings WHERE key = 'admin_username'").get()).toBeUndefined();
  });

  it('keeps a wrong current password as a form error, not an expired session', async () => {
    const res = await change({ currentPassword: 'incorrect-fixture', newPassword: 'new-fixture-password' });
    expect(res.statusCode).toBe(401);
    expect(res.body.error).toBe('Current password is incorrect');
    expect(res.body.code).toBeUndefined();
    expect(getTokenEpoch()).toBe(42);
  });

  it('identifies an expired session without modifying credentials', async () => {
    const res = await change({ currentPassword: 'changeme', newPassword: 'new-fixture-password' }, token(true, -1));
    expect(res.statusCode).toBe(401);
    expect(res.body.code).toBe('SESSION_EXPIRED');
    expect(getTokenEpoch()).toBe(42);
  });

  it('still permits a username-only change for an unrestricted session', async () => {
    const res = await change({ currentPassword: 'changeme', username: 'renamed' }, token(false));
    expect(res.statusCode).toBe(200);
    expect(verifySessionToken(res.body.token)?.sub).toBe('renamed');
  });
});
