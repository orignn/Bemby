let testDb!: InstanceType<typeof Database>;

vi.mock("../db/database", () => ({
  get db() {
    return testDb;
  },
}));
vi.mock("../jobs/runner", () => ({
  runJob: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("../jobs/cancellation", () => ({
  registerJob: vi.fn().mockReturnValue(new AbortController().signal),
  unregisterJob: vi.fn(),
  cancelJob: vi.fn(),
  registerLiveDetail: vi.fn(),
  clearLiveDetail: vi.fn(),
}));
vi.mock("../jobs/notify", () => ({
  getNotifyConfig: vi.fn().mockReturnValue({ events: [], username: null }),
  notifyJobEvent: vi.fn(),
  buildSuccessMessage: vi.fn(),
  buildFailureMessage: vi.fn(),
}));

import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from "vitest";
import Database from "better-sqlite3";
import { executeJob, loadEligibleJobs } from "../scheduler";
import { runJob } from "../jobs/runner";
import type { Job } from "../types";

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS tg_accounts (
    id             INTEGER PRIMARY KEY AUTOINCREMENT,
    name           TEXT    NOT NULL DEFAULT '',
    phone_number   TEXT    NOT NULL DEFAULT '',
    api_id         INTEGER NOT NULL DEFAULT 0,
    api_hash       TEXT    NOT NULL DEFAULT '',
    session_string TEXT,
    auth_status    TEXT    NOT NULL DEFAULT 'unauthenticated',
    created_at     DATETIME DEFAULT CURRENT_TIMESTAMP,
    disabled       INTEGER NOT NULL DEFAULT 0,
    proxy_id       TEXT,
    app_client_id  TEXT
  );
  CREATE TABLE IF NOT EXISTS jobs (
    id                    INTEGER PRIMARY KEY AUTOINCREMENT,
    name                  TEXT    NOT NULL DEFAULT 'Job',
    account_id            INTEGER REFERENCES tg_accounts(id) ON DELETE SET NULL,
    job_type              TEXT    NOT NULL DEFAULT 'checkin',
    bot_username          TEXT    NOT NULL DEFAULT '',
    schedule_window_start INTEGER NOT NULL DEFAULT 1000,
    schedule_window_end   INTEGER NOT NULL DEFAULT 1200,
    timezone              TEXT    NOT NULL DEFAULT 'UTC',
    reply_timeout_ms      INTEGER NOT NULL DEFAULT 40000,
    retry_max             INTEGER NOT NULL DEFAULT 5,
    enabled               INTEGER NOT NULL DEFAULT 1,
    created_at            DATETIME DEFAULT CURRENT_TIMESTAMP,
    config                TEXT,
    start_command         TEXT    NOT NULL DEFAULT '/start',
    checkin_button        TEXT,
    template_id           INTEGER,
    run_every_days        INTEGER NOT NULL DEFAULT 1,
    retired               TEXT,
    last_success_at       TEXT,
    next_run_at           TEXT
  );
  CREATE TABLE IF NOT EXISTS job_logs (
    id      INTEGER PRIMARY KEY AUTOINCREMENT,
    job_id  INTEGER NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
    ran_at  TEXT    NOT NULL,
    status  TEXT    NOT NULL,
    message TEXT,
    detail  TEXT
  );
  CREATE TABLE IF NOT EXISTS settings (
    key   TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );
`;

/** Check-in jobs are only eligible with an authenticated account behind them. */
function insertAccount(): number {
  const { lastInsertRowid } = testDb
    .prepare(
      `INSERT INTO tg_accounts (name, api_id, api_hash, session_string, auth_status)
       VALUES ('acct', 1, 'hash', 'session', 'authenticated')`,
    )
    .run();
  return Number(lastInsertRowid);
}

function insertJob(
  name: string,
  checkinButton: string | null,
  accountId: number,
): number {
  const { lastInsertRowid } = testDb
    .prepare(
      `INSERT INTO jobs (name, job_type, account_id, bot_username, checkin_button, next_run_at)
       VALUES (?, 'checkin', ?, 'bot', ?, '2024-06-15T09:00:00.000Z')`,
    )
    .run(name, accountId, checkinButton);
  return Number(lastInsertRowid);
}

let accountId = 0;

beforeAll(() => {
  testDb = new Database(":memory:");
  testDb.pragma("foreign_keys = ON");
  testDb.exec(SCHEMA);
});

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2024-06-15T08:00:00Z"));
  vi.mocked(runJob).mockClear();
  testDb.exec(
    "DELETE FROM job_logs; DELETE FROM jobs; DELETE FROM tg_accounts; DELETE FROM settings;",
  );
  testDb
    .prepare("INSERT INTO settings (key, value) VALUES ('check_daily_run', 'true')")
    .run();
  accountId = insertAccount();
});

afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("the check-in button a scheduled run uses", () => {
  it("leaves an empty button empty, so the job only sends its command", () => {
    insertJob("Command only", "", accountId);

    const [entry] = loadEligibleJobs();

    expect(entry.job.checkinButton).toBe("");
  });

  it("falls back to 签到 only when the row carries no button at all", () => {
    insertJob("No button set", null, accountId);

    const [entry] = loadEligibleJobs();

    expect(entry.job.checkinButton).toBe("签到");
  });

  it("hands the empty button through to the run", async () => {
    const id = insertJob("Command only", "", accountId);
    const job = { id, name: "Command only" } as Job;

    await executeJob(job, null);

    const [passed] = vi.mocked(runJob).mock.calls[0];
    expect((passed as Job).checkinButton).toBe("");
    expect(vi.mocked(runJob)).toHaveBeenCalledTimes(1);
  });
});
