let testDb!: InstanceType<typeof Database>;

vi.mock("../db/database", () => ({
  get db() {
    return testDb;
  },
}));
vi.mock("../jobs/runner", () => ({ runJob: vi.fn() }));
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
import { refreshScheduler, getSchedulerStatus, skipNextRun } from "../scheduler";

// 08:00 UTC, before the 10:00-12:00 window, so every job has a run coming today
const NOW = Date.parse("2024-06-15T08:00:00Z");
const TZ = "UTC";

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
    job_type              TEXT    NOT NULL DEFAULT 'embywatch',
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
    checkin_button        TEXT    NOT NULL DEFAULT '签到',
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

type Seed = {
  id: number;
  name: string;
  nextRunAt?: string | null;
  lastSuccessAt?: string | null;
};

/**
 * A restart as this scheduler sees one: nothing in memory, the jobs table exactly as
 * it was left. Emptying the table for one refresh drops the in-memory entries, then
 * the same rows go back and are picked up as new.
 */
function restartWith(seeds: Seed[]): void {
  testDb.exec("DELETE FROM jobs");
  refreshScheduler();
  for (const seed of seeds) {
    testDb
      .prepare(
        `INSERT INTO jobs (id, name, job_type, account_id, timezone, schedule_window_start,
                           schedule_window_end, next_run_at, last_success_at)
         VALUES (?, ?, 'embywatch', NULL, ?, 1000, 1200, ?, ?)`,
      )
      .run(
        seed.id,
        seed.name,
        TZ,
        seed.nextRunAt ?? null,
        seed.lastSuccessAt ?? null,
      );
  }
  refreshScheduler();
}

function storedNextRun(jobId: number): string | null {
  const row = testDb
    .prepare("SELECT next_run_at FROM jobs WHERE id = ?")
    .get(jobId) as { next_run_at: string | null };
  return row.next_run_at;
}

function scheduledNextRun(jobId: number): string {
  const entry = getSchedulerStatus().find((s) => s.jobId === jobId);
  if (!entry) throw new Error(`job ${jobId} is not scheduled`);
  return entry.nextRun;
}

beforeAll(() => {
  testDb = new Database(":memory:");
  testDb.pragma("foreign_keys = ON");
  testDb.exec(SCHEMA);
});

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(NOW));
  testDb.exec("DELETE FROM job_logs; DELETE FROM jobs; DELETE FROM settings;");
  testDb
    .prepare("INSERT INTO settings (key, value) VALUES ('check_daily_run', 'true')")
    .run();
  refreshScheduler(); // flush entries left by an earlier test
});

afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("next run persistence", () => {
  it("writes the picked moment onto the job", () => {
    restartWith([{ id: 1, name: "Daily" }]);

    const stored = storedNextRun(1);
    expect(stored).not.toBeNull();
    expect(scheduledNextRun(1)).toBe(new Date(stored!).toISOString());
    // Inside the job's window, on the day it was picked for
    expect(stored!.slice(0, 10)).toBe("2024-06-15");
  });

  it("resumes the stored moment after a restart instead of re-rolling it", () => {
    // A minute the window itself could not produce, so honouring it can only have
    // come from the row: this is what stops a restart bunching every job up
    const oddMoment = "2024-06-15T09:30:00.000Z";
    restartWith([{ id: 1, name: "Daily", nextRunAt: oddMoment }]);

    expect(scheduledNextRun(1)).toBe(oddMoment);
    expect(storedNextRun(1)).toBe(oddMoment);
  });

  it("makes up a run whose moment passed while the server was down", () => {
    restartWith([
      { id: 1, name: "Missed", nextRunAt: "2024-06-15T07:30:00.000Z" },
    ]);

    const at = Date.parse(scheduledNextRun(1));
    // Seconds away rather than pushed to tomorrow's window
    expect(at).toBeGreaterThanOrEqual(NOW);
    expect(at).toBeLessThanOrEqual(NOW + 25_000);
    expect(storedNextRun(1)).toBe(new Date(at).toISOString());
  });

  it("does not make up a run the job has already succeeded after", () => {
    restartWith([
      {
        id: 1,
        name: "Ran already",
        nextRunAt: "2024-06-15T07:30:00.000Z",
        lastSuccessAt: "2024-06-15T07:45:00.000Z",
      },
    ]);

    // Back to the ordinary schedule: today's window is still ahead
    expect(Date.parse(scheduledNextRun(1))).toBeGreaterThan(NOW + 60 * 60_000);
  });

  it("stops honouring a moment once the operator calls that run off", () => {
    restartWith([
      { id: 1, name: "Daily", nextRunAt: "2024-06-15T09:30:00.000Z" },
    ]);
    const before = scheduledNextRun(1);

    const result = skipNextRun(1);

    expect(result.ok).toBe(true);
    const after = scheduledNextRun(1);
    expect(after).not.toBe(before);
    expect(Date.parse(after)).toBeGreaterThan(Date.parse(before));
    // The stored row agrees with what is armed
    expect(storedNextRun(1)).toBe(after);
  });
});
