import Database from 'better-sqlite3';
import jwt from 'jsonwebtoken';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { getTestDb, setTestDb, refreshScheduler } = vi.hoisted(() => {
  let testDb: unknown;
  return {
    getTestDb: () => testDb,
    setTestDb: (db: unknown) => { testDb = db; },
    refreshScheduler: vi.fn(),
  };
});

vi.mock('../db/database', () => ({ get db() { return getTestDb(); } }));
vi.mock('../scheduler', () => ({ refreshScheduler }));

import dataRouter, { exportRequiresEncryption, type ExportPayload } from '../routes/data';
import { legacyHashPassword } from '../auth/credentials';
import { decryptPayload, encryptPayload } from '../db/exportCrypto';
import { TOKEN_EPOCH_KEY, verifySessionToken } from '../middleware/auth';

type TestDb = InstanceType<typeof Database>;

const SCHEMA = `
  CREATE TABLE tg_accounts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    phone_number TEXT NOT NULL,
    api_id INTEGER,
    api_hash TEXT,
    session_string TEXT,
    auth_status TEXT NOT NULL DEFAULT 'unauthenticated',
    proxy_id TEXT,
    app_client_id TEXT,
    disabled INTEGER NOT NULL DEFAULT 0,
    sort_order INTEGER NOT NULL DEFAULT 0,
    tg_display_name TEXT,
    tg_username TEXT,
    notes TEXT,
    passkey TEXT,
    additional_attributes TEXT
  );
  CREATE TABLE job_templates (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    job_type TEXT NOT NULL DEFAULT 'checkin',
    bot_username TEXT NOT NULL DEFAULT '',
    timezone TEXT NOT NULL DEFAULT '',
    reply_timeout_ms INTEGER NOT NULL DEFAULT 40000,
    retry_max INTEGER NOT NULL DEFAULT 5,
    enabled INTEGER NOT NULL DEFAULT 1,
    config TEXT,
    start_command TEXT NOT NULL DEFAULT '/start',
    checkin_button TEXT NOT NULL DEFAULT '签到',
    run_every_days INTEGER NOT NULL DEFAULT 1,
    run_every_days_max INTEGER
  );
  CREATE TABLE jobs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    account_id INTEGER REFERENCES tg_accounts(id) ON DELETE SET NULL,
    job_type TEXT NOT NULL DEFAULT 'checkin',
    bot_username TEXT NOT NULL DEFAULT '',
    schedule_window_start INTEGER NOT NULL DEFAULT 1400,
    schedule_window_end INTEGER NOT NULL DEFAULT 1600,
    timezone TEXT NOT NULL DEFAULT '',
    reply_timeout_ms INTEGER NOT NULL DEFAULT 40000,
    retry_max INTEGER NOT NULL DEFAULT 5,
    enabled INTEGER NOT NULL DEFAULT 1,
    config TEXT,
    start_command TEXT NOT NULL DEFAULT '/start',
    checkin_button TEXT NOT NULL DEFAULT '签到',
    template_id INTEGER REFERENCES job_templates(id) ON DELETE SET NULL,
    run_every_days INTEGER NOT NULL DEFAULT 1,
    run_every_days_max INTEGER,
    retired TEXT
  );
  CREATE TABLE ai_suppliers (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    base_url TEXT NOT NULL,
    api_key TEXT NOT NULL DEFAULT '',
    timeout_ms INTEGER NOT NULL DEFAULT 25000
  );
  CREATE TABLE ai_models (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    supplier_id INTEGER NOT NULL REFERENCES ai_suppliers(id) ON DELETE CASCADE,
    model_id TEXT NOT NULL,
    label TEXT
  );
  CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
`;

function makeDb(): TestDb {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  db.exec(SCHEMA);
  return db;
}

function routeHandler(method: string, path: string) {
  const layer = (dataRouter as any).stack.find(
    (entry: any) => entry.route?.path === path && entry.route.methods[method],
  );
  if (!layer) throw new Error(`No ${method.toUpperCase()} ${path} route registered`);
  return layer.route.stack[0].handle as (req: any, res: any) => unknown;
}

function makeRes() {
  const res: any = { statusCode: 200, body: undefined };
  res.status = (code: number) => { res.statusCode = code; return res; };
  res.json = (body: unknown) => { res.body = body; return res; };
  return res;
}

const exportBackup = routeHandler('post', '/export');
const importBackup = routeHandler('post', '/import');

function emptyBackup(overrides: Partial<ExportPayload> = {}): ExportPayload {
  return { version: '1', exportedAt: '2024-01-01T00:00:00.000Z', accounts: [], jobs: [], settings: {}, ...overrides };
}

function setSetting(db: TestDb, key: string, value: string) {
  db.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)').run(key, value);
}

function getSetting(db: TestDb, key: string): string | undefined {
  return (db.prepare('SELECT value FROM settings WHERE key = ?').get(key) as { value: string } | undefined)?.value;
}

beforeEach(() => {
  setTestDb(makeDb());
  refreshScheduler.mockClear();
});

afterEach(() => vi.unstubAllEnvs());

describe('full backup route round-trip', () => {
  it('preserves disabled account settings, template/job intervals, and retired state', async () => {
    const source = getTestDb() as TestDb;
    const accountId = Number(source.prepare(
      `INSERT INTO tg_accounts
         (name, phone_number, api_id, api_hash, app_client_id, disabled, sort_order, tg_display_name, tg_username, notes)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run('Bot account', '+10000000000', 123, '', 'client-custom', 1, 4, 'Bot Name', 'botname', 'primary').lastInsertRowid);
    const templateId = Number(source.prepare(
      `INSERT INTO job_templates (name, bot_username, enabled, run_every_days, run_every_days_max)
       VALUES (?, ?, ?, ?, ?)`,
    ).run('Weekly template', '@bot', 0, 3, 5).lastInsertRowid);
    source.prepare(
      `INSERT INTO jobs (name, account_id, template_id, bot_username, run_every_days,
         run_every_days_max, retired)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run('Retired weekly job', accountId, templateId, '@bot', 7, 11, '2026-11-20 12:00:00');

    const exported = makeRes();
    exportBackup({ body: {} }, exported);
    expect(exported.statusCode).toBe(200);
    const payload = exported.body;
    expect(payload.accounts[0]).toMatchObject({
      appClientId: 'client-custom', disabled: true, sortOrder: 4,
      tgDisplayName: 'Bot Name', tgUsername: 'botname', notes: 'primary',
    });
    expect(payload.templates[0]).toMatchObject({ enabled: false, runEveryDays: 3, runEveryDaysMax: 5 });
    expect(payload.jobs[0]).toMatchObject({
      retired: '2026-11-20 12:00:00',
      runEveryDays: 7,
      runEveryDaysMax: 11,
    });

    const destination = makeDb();
    setTestDb(destination);
    const imported = makeRes();
    await importBackup({ body: { data: payload, mode: 'merge' } }, imported);
    expect(imported.statusCode).toBe(200);
    expect(destination.prepare(
      'SELECT app_client_id, disabled, sort_order, tg_display_name, tg_username, notes FROM tg_accounts',
    ).get()).toEqual({
      app_client_id: 'client-custom', disabled: 1, sort_order: 4,
      tg_display_name: 'Bot Name', tg_username: 'botname', notes: 'primary',
    });
    expect(destination.prepare('SELECT enabled, run_every_days, run_every_days_max FROM job_templates').get()).toEqual({
      enabled: 0, run_every_days: 3, run_every_days_max: 5,
    });
    expect(destination.prepare(
      'SELECT run_every_days, run_every_days_max, retired FROM jobs',
    ).get()).toEqual({
      run_every_days: 7,
      run_every_days_max: 11,
      retired: '2026-11-20 12:00:00',
    });
    expect(refreshScheduler).toHaveBeenCalledOnce();
  });

  it('imports legacy v1 backups with current defaults for fields they did not contain', async () => {
    const destination = getTestDb() as TestDb;
    const legacy = {
      version: '1',
      exportedAt: '2024-01-01T00:00:00.000Z',
      accounts: [{ name: 'Legacy', phoneNumber: '+10000000001', apiId: 1, apiHash: '', sessionString: null, authStatus: 'unauthenticated' }],
      templates: [{ name: 'Legacy template', jobType: 'checkin', botUsername: '@old', timezone: '', replyTimeoutMs: 40000, retryMax: 5, config: null, startCommand: '/start', checkinButton: '签到' }],
      jobs: [{ accountIndex: 0, templateIndex: 0, name: 'Legacy job', jobType: 'checkin', botUsername: '@old', scheduleWindowStart: 1400, scheduleWindowEnd: 1600, timezone: '', replyTimeoutMs: 40000, retryMax: 5, enabled: true, config: null, startCommand: '/start', checkinButton: '签到' }],
      settings: {},
    };

    const imported = makeRes();
    await importBackup({ body: { data: legacy, mode: 'merge' } }, imported);

    expect(imported.statusCode).toBe(200);
    expect(destination.prepare(
      'SELECT app_client_id, disabled, sort_order, tg_display_name, tg_username, notes FROM tg_accounts',
    ).get()).toEqual({
      app_client_id: null, disabled: 0, sort_order: 0,
      tg_display_name: null, tg_username: null, notes: null,
    });
    expect(destination.prepare('SELECT enabled, run_every_days, run_every_days_max FROM job_templates').get()).toEqual({
      enabled: 1, run_every_days: 1, run_every_days_max: null,
    });
    expect(destination.prepare('SELECT run_every_days, run_every_days_max, retired FROM jobs').get()).toEqual({
      run_every_days: 1,
      run_every_days_max: null,
      retired: null,
    });
  });
});

describe('instance-local backup auth state', () => {
  it('excludes token_epoch from exports without requiring encryption', () => {
    setSetting(getTestDb() as TestDb, 'token_epoch', '17');
    const res = makeRes();
    exportBackup({ body: {} }, res);
    expect(res.statusCode).toBe(200);
    expect(res.body.settings).not.toHaveProperty('token_epoch');
  });

  it.each([
    ['merge', false], ['merge', true], ['replace', false], ['replace', true],
  ] as const)('preserves the current epoch and revoked tokens after legacy %s restore (encrypted: %s)', async (mode, encrypted) => {
    const db = getTestDb() as TestDb;
    vi.stubEnv('JWT_SECRET', 'backup-test-signing-key');
    setSetting(db, TOKEN_EPOCH_KEY, '17');
    setSetting(db, 'admin_password_hash', legacyHashPassword('restore-password'));
    const revoked = jwt.sign({ sub: 'admin', typ: 'auth', ep: 1 }, process.env.JWT_SECRET!, { expiresIn: '1h' });
    const current = jwt.sign({ sub: 'admin', typ: 'auth', ep: 17 }, process.env.JWT_SECRET!, { expiresIn: '1h' });
    expect(verifySessionToken(revoked)).toBeNull();
    expect(verifySessionToken(current)).toMatchObject({ ep: 17 });
    const legacy = emptyBackup({ settings: { [TOKEN_EPOCH_KEY]: '1', default_timezone: 'UTC' } });
    const data = encrypted ? encryptPayload(JSON.stringify(legacy), 'backup-secret') : legacy;
    const res = makeRes();
    await importBackup({ body: { data, mode, secret: 'backup-secret', confirmPassword: 'restore-password' } }, res);
    expect(res.statusCode).toBe(200);
    expect(getSetting(db, TOKEN_EPOCH_KEY)).toBe('17');
    expect(getSetting(db, 'default_timezone')).toBe('UTC');
    expect(res.body.settingsUpdated).toBe(1);
    expect(verifySessionToken(revoked)).toBeNull();
    expect(verifySessionToken(current)).toMatchObject({ ep: 17 });
  });

  it.each(['merge', 'replace'] as const)('does not create token_epoch from a plaintext legacy backup in %s mode', async (mode) => {
    const db = getTestDb() as TestDb;
    setSetting(db, 'admin_password_hash', legacyHashPassword('restore-password'));
    const res = makeRes();
    await importBackup({ body: { data: emptyBackup({ settings: { token_epoch: '99' } }), mode, confirmPassword: 'restore-password' } }, res);
    expect(res.statusCode).toBe(200);
    expect(getSetting(db, 'token_epoch')).toBeUndefined();
    expect(res.body.settingsUpdated).toBe(0);
  });
});

describe('backup credential encryption guards', () => {
  it.each([
    ['cf_cloak_keys', JSON.stringify([{ label: 'license', key: 'license-key' }])],
    ['ai_api_key', 'legacy-ai-key'],
  ])('requires encryption for the %s setting and includes it only in the encrypted payload', (key, value) => {
    setSetting(getTestDb() as TestDb, key, value);
    const plaintext = makeRes();
    exportBackup({ body: {} }, plaintext);
    expect(plaintext.statusCode).toBe(400);
    expect(plaintext.body.code).toBe('SECRET_REQUIRED');

    const encrypted = makeRes();
    exportBackup({ body: { secret: 'backup-secret' } }, encrypted);
    expect(encrypted.statusCode).toBe(200);
    expect(encrypted.body.encrypted).toBe(true);
    expect(JSON.parse(decryptPayload(encrypted.body, 'backup-secret')).settings[key]).toBe(value);
  });

  it.each([
    ['jobs', 'username'], ['jobs', 'password'],
    ['job_templates', 'username'], ['job_templates', 'password'],
  ])('requires encryption for double-encoded %s config containing %s', (table, field) => {
    const config = JSON.stringify(JSON.stringify({ [field]: 'credential' }));
    (getTestDb() as TestDb).prepare(`INSERT INTO ${table} (name, config) VALUES (?, ?)`).run('Emby', config);
    const res = makeRes();
    exportBackup({ body: {} }, res);
    expect(res.statusCode).toBe(400);
    expect(res.body.code).toBe('SECRET_REQUIRED');
  });

  it.each([
    JSON.stringify(JSON.stringify({ markWatched: true })),
    JSON.stringify('not json'), 'null', '[]',
  ])('does not classify credential-free or malformed config %s as secret', (config) => {
    expect(exportRequiresEncryption(emptyBackup({ jobs: [{ config }] as ExportPayload['jobs'] }))).toBe(false);
  });
});

const DEVICE_SETTING_KEYS = ['tg_client_assignments', 'tg_client_device_names'] as const;

function deviceEntry(key: typeof DEVICE_SETTING_KEYS[number], label: string) {
  return key === 'tg_client_assignments' ? label : { sig: `signature-${label}`, deviceModel: `device-${label}` };
}

describe('Telegram device mapping restore', () => {
  it('remaps source ids for new accounts while preserving skipped and unrelated accounts on merge', async () => {
    const source = getTestDb() as TestDb;
    source.prepare('INSERT INTO tg_accounts (id, name, phone_number) VALUES (?, ?, ?)').run(7, 'New account', '+100');
    source.prepare('INSERT INTO tg_accounts (id, name, phone_number) VALUES (?, ?, ?)').run(11, 'Existing account', '+200');
    for (const key of DEVICE_SETTING_KEYS) {
      setSetting(source, key, JSON.stringify({ 7: deviceEntry(key, 'imported'), 11: deviceEntry(key, 'skipped'), 404: deviceEntry(key, 'orphan') }));
    }
    const exported = makeRes();
    exportBackup({ body: {} }, exported);
    expect(exported.statusCode).toBe(200);
    expect(exported.body.accounts.map((account: { id: number }) => account.id)).toEqual([7, 11]);

    const destination = makeDb();
    destination.prepare('INSERT INTO tg_accounts (id, name, phone_number) VALUES (?, ?, ?)').run(7, 'Unrelated', '+300');
    destination.prepare('INSERT INTO tg_accounts (id, name, phone_number) VALUES (?, ?, ?)').run(8, 'Existing local account', '+200');
    for (const key of DEVICE_SETTING_KEYS) {
      setSetting(destination, key, JSON.stringify({ 7: deviceEntry(key, 'local-unrelated'), 8: deviceEntry(key, 'local-skipped') }));
    }
    setTestDb(destination);
    const res = makeRes();
    await importBackup({ body: { data: exported.body, mode: 'merge' } }, res);
    expect(res.statusCode).toBe(200);
    expect(res.body).toMatchObject({ accountsImported: 1, accountsSkipped: 1 });
    const restored = destination.prepare('SELECT id FROM tg_accounts WHERE phone_number = ?').get('+100') as { id: number };
    expect(restored.id).toBe(9);
    for (const key of DEVICE_SETTING_KEYS) {
      expect(JSON.parse(getSetting(destination, key)!)).toEqual({
        7: deviceEntry(key, 'local-unrelated'),
        8: deviceEntry(key, 'local-skipped'),
        [restored.id]: deviceEntry(key, 'imported'),
      });
    }
  });

  it('replaces stale device maps and remaps only restored account ids in replace mode', async () => {
    const db = getTestDb() as TestDb;
    db.prepare('INSERT INTO tg_accounts (id, name, phone_number) VALUES (?, ?, ?)').run(20, 'Old', '+300');
    setSetting(db, 'admin_password_hash', legacyHashPassword('restore-password'));
    const settings: Record<string, string> = {};
    for (const key of DEVICE_SETTING_KEYS) {
      setSetting(db, key, JSON.stringify({ 20: deviceEntry(key, 'old') }));
      settings[key] = JSON.stringify({ 7: deviceEntry(key, 'imported'), 404: deviceEntry(key, 'orphan') });
    }
    const data = emptyBackup({
      accounts: [{ id: 7, name: 'Restored', phoneNumber: '+100', apiId: null, apiHash: null, sessionString: null, authStatus: 'unauthenticated' }],
      settings,
    });
    const res = makeRes();
    await importBackup({ body: { data, mode: 'replace', confirmPassword: 'restore-password' } }, res);
    expect(res.statusCode).toBe(200);
    const restored = db.prepare('SELECT id FROM tg_accounts').get() as { id: number };
    expect(restored.id).toBe(21);
    for (const key of DEVICE_SETTING_KEYS) {
      expect(JSON.parse(getSetting(db, key)!)).toEqual({ [restored.id]: deviceEntry(key, 'imported') });
    }
  });

  it.each(['merge', 'replace'] as const)('does not guess source ids for legacy device maps in %s mode', async (mode) => {
    const db = getTestDb() as TestDb;
    db.prepare('INSERT INTO tg_accounts (name, phone_number) VALUES (?, ?)').run('Local', '+300');
    setSetting(db, 'admin_password_hash', legacyHashPassword('restore-password'));
    const settings: Record<string, string> = {};
    for (const key of DEVICE_SETTING_KEYS) {
      setSetting(db, key, JSON.stringify({ 1: deviceEntry(key, 'local') }));
      settings[key] = JSON.stringify({ 1: deviceEntry(key, 'wrong-account') });
    }
    const data = emptyBackup({
      accounts: [{ name: 'Legacy', phoneNumber: '+100', apiId: null, apiHash: null, sessionString: null, authStatus: 'unauthenticated' }],
      settings,
    });
    const res = makeRes();
    await importBackup({ body: { data, mode, confirmPassword: 'restore-password' } }, res);
    expect(res.statusCode).toBe(200);
    for (const key of DEVICE_SETTING_KEYS) {
      expect(getSetting(db, key)).toBe(mode === 'merge' ? JSON.stringify({ 1: deviceEntry(key, 'local') }) : undefined);
    }
  });

  it('clears deleted accounts device maps in replace mode when the backup omits them', async () => {
    const db = getTestDb() as TestDb;
    setSetting(db, 'admin_password_hash', legacyHashPassword('restore-password'));
    for (const key of DEVICE_SETTING_KEYS) setSetting(db, key, JSON.stringify({ 1: deviceEntry(key, 'old') }));
    const res = makeRes();
    await importBackup({ body: { data: emptyBackup(), mode: 'replace', confirmPassword: 'restore-password' } }, res);
    expect(res.statusCode).toBe(200);
    for (const key of DEVICE_SETTING_KEYS) expect(getSetting(db, key)).toBeUndefined();
  });

  it.each(['not json', 'null', '[]'])('ignores malformed device mapping %s without overwriting current mappings', async (value) => {
    const db = getTestDb() as TestDb;
    db.prepare('INSERT INTO tg_accounts (name, phone_number) VALUES (?, ?)').run('Local', '+300');
    const settings: Record<string, string> = {};
    for (const key of DEVICE_SETTING_KEYS) {
      setSetting(db, key, JSON.stringify({ 1: deviceEntry(key, 'local') }));
      settings[key] = value;
    }
    const res = makeRes();
    await importBackup({ body: { data: emptyBackup({
      accounts: [{ id: 7, name: 'Restored', phoneNumber: '+100', apiId: null, apiHash: null, sessionString: null, authStatus: 'unauthenticated' }],
      settings,
    }), mode: 'merge' } }, res);
    expect(res.statusCode).toBe(200);
    for (const key of DEVICE_SETTING_KEYS) expect(JSON.parse(getSetting(db, key)!)).toEqual({ 1: deviceEntry(key, 'local') });
  });
});
