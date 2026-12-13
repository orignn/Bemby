const { runSignals } = vi.hoisted(() => ({
  runSignals: new Map<number, AbortController>(),
}));
let testDb!: InstanceType<typeof Database>;
let releaseRun: Array<() => void> = [];

vi.mock("../db/database", () => ({
  get db() {
    return testDb;
  },
  getDefaultTgApiCredentials: () => null,
}));
// Each runJob call blocks until its release function is invoked
vi.mock("../jobs/runner", () => ({
  runJob: vi.fn(
    () => new Promise<void>((resolve) => releaseRun.push(resolve)),
  ),
}));
vi.mock("../jobs/cancellation", () => ({
  registerJob: vi.fn((id: number) => {
    const controller = new AbortController();
    runSignals.set(id, controller);
    return controller.signal;
  }),
  unregisterJob: vi.fn((id: number) => runSignals.delete(id)),
  cancelJob: vi.fn((id: number) => {
    const controller = runSignals.get(id);
    controller?.abort();
    return Boolean(controller);
  }),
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
import {
  executeJob,
  getRunSlots,
  getSchedulerStatus,
  loadEligibleJobs,
  refreshScheduler,
} from "../scheduler";
import { runJob } from "../jobs/runner";
import type { Job } from "../types";

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS jobs (
    id                    INTEGER PRIMARY KEY AUTOINCREMENT,
    name                  TEXT    NOT NULL DEFAULT 'Job',
    account_id            INTEGER,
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
  CREATE TABLE IF NOT EXISTS tg_accounts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL DEFAULT 'Account',
    phone_number TEXT,
    api_id INTEGER,
    api_hash TEXT,
    session_string TEXT,
    auth_status TEXT,
    disabled INTEGER NOT NULL DEFAULT 0,
    proxy_id INTEGER,
    app_client_id INTEGER,
    created_at TEXT DEFAULT CURRENT_TIMESTAMP
  );
  CREATE TABLE IF NOT EXISTS job_logs (
    id      INTEGER PRIMARY KEY AUTOINCREMENT,
    job_id  INTEGER NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
    ran_at  TEXT    NOT NULL,
    status  TEXT    NOT NULL,
    message TEXT,
    detail  TEXT,
    source  TEXT
  );
  CREATE TABLE IF NOT EXISTS settings (
    key   TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );
`;

function insertJob(accountId: number | null = null): Job {
  const { lastInsertRowid } = testDb
    .prepare("INSERT INTO jobs (job_type, account_id) VALUES ('embywatch', ?)")
    .run(accountId);
  return { id: Number(lastInsertRowid) } as Job;
}

function insertAccount(disabled = false): number {
  const { lastInsertRowid } = testDb
    .prepare("INSERT INTO tg_accounts (disabled) VALUES (?)")
    .run(disabled ? 1 : 0);
  return Number(lastInsertRowid);
}

// Drain the microtask queue so pending awaits settle without advancing timers
async function drain() {
  for (let i = 0; i < 20; i++) await Promise.resolve();
}

beforeAll(() => {
  testDb = new Database(":memory:");
  testDb.pragma("foreign_keys = ON");
  testDb.exec(SCHEMA);
});

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2024-06-15T08:00:00Z"));
  releaseRun = [];
  runSignals.clear();
  vi.mocked(runJob).mockClear();
  testDb.exec("DELETE FROM job_logs; DELETE FROM jobs;");
  refreshScheduler();
});

afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
});

describe("job execution concurrency cap", () => {
  it("runs at most 2 jobs at once and queues the rest", async () => {
    const [j1, j2, j3] = [insertJob(), insertJob(), insertJob()];

    const p1 = executeJob(j1, null);
    const p2 = executeJob(j2, null);
    const p3 = executeJob(j3, null);
    await drain();

    // Third job waits for a free slot
    expect(runJob).toHaveBeenCalledTimes(2);

    releaseRun[0]();
    await drain();
    expect(runJob).toHaveBeenCalledTimes(3);

    releaseRun[1]();
    releaseRun[2]();
    await drain();
    await Promise.all([p1, p2, p3]);

    const statuses = testDb
      .prepare("SELECT status FROM job_logs ORDER BY id")
      .all() as Array<{ status: string }>;
    expect(statuses).toHaveLength(3);
    expect(statuses.every((s) => s.status === "success")).toBe(true);
  });

  it("does not create the run log until a slot is acquired", async () => {
    const [j1, j2, j3] = [insertJob(), insertJob(), insertJob()];

    const runs = [executeJob(j1, null), executeJob(j2, null), executeJob(j3, null)];
    await drain();

    // Only the two running jobs have log rows; the queued one has none yet
    const count = testDb
      .prepare("SELECT COUNT(*) AS n FROM job_logs")
      .get() as { n: number };
    expect(count.n).toBe(2);

    releaseRun.forEach((release) => release());
    await drain();
    releaseRun.forEach((release) => release()); // release the late starter too
    await drain();
    await Promise.all(runs);
  });

  it("shares the concurrency cap with manual runs", async () => {
    const [j1, j2, j3] = [insertJob(), insertJob(), insertJob()];
    const logId = testDb
      .prepare(
        "INSERT INTO job_logs (job_id, ran_at, status, message) VALUES (?, ?, 'running', 'Manual run')",
      )
      .run(j3.id, new Date().toISOString()).lastInsertRowid;

    const runs = [
      executeJob(j1, null),
      executeJob(j2, null),
      executeJob(j3, null, { source: "manual", logId }),
    ];
    await drain();

    expect(runJob).toHaveBeenCalledTimes(2);
    expect(getRunSlots().waiting.map((run) => run.jobId)).toEqual([j3.id]);

    releaseRun[0]();
    await drain();
    expect(runJob).toHaveBeenCalledTimes(3);
    releaseRun.slice(1).forEach((release) => release());
    await drain();
    await Promise.all(runs);
  });

  it("does not reschedule a completed manual run", async () => {
    const job = insertJob();
    testDb
      .prepare("UPDATE jobs SET next_run_at = ? WHERE id = ?")
      .run("2024-06-16T10:00:00.000Z", job.id);
    const logId = testDb
      .prepare(
        "INSERT INTO job_logs (job_id, ran_at, status, message) VALUES (?, ?, 'running', 'Manual run')",
      )
      .run(job.id, new Date().toISOString()).lastInsertRowid;

    vi.mocked(runJob).mockResolvedValueOnce(undefined);
    await executeJob(job, null, { source: "manual", logId });

    expect(
      (testDb.prepare("SELECT next_run_at FROM jobs WHERE id = ?").get(job.id) as { next_run_at: string }).next_run_at,
    ).toBe("2024-06-16T10:00:00.000Z");
  });

  it("cancels a queued manual run without consuming a slot", async () => {
    const [j1, j2, queued] = [insertJob(), insertJob(), insertJob()];
    const runs = [executeJob(j1, null), executeJob(j2, null)];
    await drain();
    const logId = testDb
      .prepare(
        "INSERT INTO job_logs (job_id, ran_at, status, message, source) VALUES (?, ?, 'running', 'Manual run', 'manual')",
      )
      .run(queued.id, new Date().toISOString()).lastInsertRowid;

    const queuedRun = executeJob(queued, null, { source: "manual", logId });
    await drain();
    expect(getRunSlots().waiting.map((run) => run.jobId)).toEqual([queued.id]);
    expect(vi.mocked(runJob)).toHaveBeenCalledTimes(2);

    const controller = runSignals.get(Number(logId));
    expect(controller).toBeDefined();
    controller!.abort();
    await queuedRun;
    expect(runSignals.has(Number(logId))).toBe(false);
    expect(
      testDb.prepare("SELECT status, message FROM job_logs WHERE id = ?").get(logId),
    ).toEqual({ status: "failed", message: "Cancelled" });
    expect(getRunSlots().waiting).toHaveLength(0);

    releaseRun.forEach((release) => release());
    await drain();
    await Promise.all(runs);
  });

  it("preserves a due occurrence when its queued manual run is cancelled before starting", async () => {
    const [j1, j2, queued] = [insertJob(), insertJob(), insertJob()];
    const dueAt = "2024-06-15T08:00:01.000Z";
    testDb
      .prepare("UPDATE jobs SET next_run_at = ?, run_every_days = 3 WHERE id = ?")
      .run(dueAt, queued.id);
    refreshScheduler();
    const { job } = loadEligibleJobs().find(({ job }) => job.id === queued.id)!;
    const runs = [executeJob(j1, null), executeJob(j2, null)];
    await drain();
    const logId = testDb
      .prepare(
        "INSERT INTO job_logs (job_id, ran_at, status, message, source) VALUES (?, ?, 'running', 'Manual run', 'manual')",
      )
      .run(job.id, new Date().toISOString()).lastInsertRowid;
    const manualRun = executeJob(job, null, { source: "manual", logId });
    await drain();

    // The scheduled timer fires while the manual request is still waiting.
    await vi.advanceTimersByTimeAsync(1_000);
    runSignals.get(Number(logId))!.abort();
    await manualRun;
    refreshScheduler();
    const waitingAfterCancel = getRunSlots().waiting.map((run) => run.jobId);
    const storedAfterCancel = testDb
      .prepare("SELECT next_run_at FROM jobs WHERE id = ?")
      .get(job.id);

    releaseRun[0]();
    await drain();
    const storedAfterStart = testDb
      .prepare("SELECT next_run_at FROM jobs WHERE id = ?")
      .get(job.id);
    releaseRun.forEach((release) => release());
    await drain();
    await Promise.all(runs);
    refreshScheduler();
    await vi.advanceTimersByTimeAsync(1_000);

    expect(waitingAfterCancel).toEqual([job.id]);
    expect(storedAfterCancel).toEqual({ next_run_at: dueAt });
    expect(storedAfterStart).toEqual({ next_run_at: null });
    expect(vi.mocked(runJob).mock.calls.filter(([ranJob]) => ranJob.id === job.id)).toHaveLength(1);
    expect(
      testDb.prepare("SELECT status, message FROM job_logs WHERE id = ?").get(logId),
    ).toEqual({ status: "failed", message: "Cancelled" });
    expect(
      testDb.prepare("SELECT status FROM job_logs WHERE job_id = ? ORDER BY id").all(job.id),
    ).toEqual([{ status: "failed" }, { status: "success" }]);
    expect(getSchedulerStatus().find((entry) => entry.jobId === job.id)?.nextRun.slice(0, 10)).toBe("2024-06-18");
  });

  it.each(["job", "account"] as const)(
    "recovers on the next scan after a due run skips a temporarily disabled %s",
    async (disabledTarget) => {
      const [j1, j2] = [insertJob(), insertJob()];
      const accountId = disabledTarget === "account" ? insertAccount() : null;
      const queued = insertJob(accountId);
      const dueAt = "2024-06-15T08:00:01.000Z";
      testDb
        .prepare("UPDATE jobs SET next_run_at = ?, run_every_days = 3 WHERE id = ?")
        .run(dueAt, queued.id);
      refreshScheduler();
      const runs = [executeJob(j1, null), executeJob(j2, null)];
      await drain();
      await vi.advanceTimersByTimeAsync(1_000);

      const disable = disabledTarget === "account"
        ? testDb.prepare("UPDATE tg_accounts SET disabled = ? WHERE id = ?")
        : testDb.prepare("UPDATE jobs SET enabled = ? WHERE id = ?");
      const targetId = accountId ?? queued.id;
      disable.run(disabledTarget === "account" ? 1 : 0, targetId);
      releaseRun[0]();
      await drain();
      const skippedEntry = getSchedulerStatus().find((entry) => entry.jobId === queued.id);
      const storedAfterSkip = testDb
        .prepare("SELECT next_run_at FROM jobs WHERE id = ?")
        .get(queued.id);
      const callsAfterSkip = vi.mocked(runJob).mock.calls.filter(([job]) => job.id === queued.id);

      // Re-enable before a scan ever observes the disablement: the fired entry
      // must not hide this still-owed occurrence from the next ordinary scan.
      disable.run(disabledTarget === "account" ? 0 : 1, targetId);
      refreshScheduler();
      const recoveredAt = getSchedulerStatus().find((entry) => entry.jobId === queued.id)?.nextRun;
      await vi.advanceTimersByTimeAsync(15_000);
      releaseRun.forEach((release) => release());
      await drain();
      await Promise.all(runs);
      refreshScheduler();
      await vi.advanceTimersByTimeAsync(1_000);

      expect(skippedEntry).toBeUndefined();
      expect(storedAfterSkip).toEqual({ next_run_at: dueAt });
      expect(callsAfterSkip).toHaveLength(0);
      expect(recoveredAt).toBe("2024-06-15T08:00:16.000Z");
      expect(vi.mocked(runJob).mock.calls.filter(([job]) => job.id === queued.id)).toHaveLength(1);
      expect(
        testDb.prepare("SELECT status FROM job_logs WHERE job_id = ?").all(queued.id),
      ).toEqual([{ status: "success" }]);
      expect(getSchedulerStatus().find((entry) => entry.jobId === queued.id)?.nextRun.slice(0, 10)).toBe("2024-06-18");
    },
  );

  it("skips a queued job retired before it gets a slot", async () => {
    const [j1, j2, queued] = [insertJob(), insertJob(), insertJob()];
    const runs = [executeJob(j1, null), executeJob(j2, null)];
    await drain();
    const queuedLogId = testDb
      .prepare(
        "INSERT INTO job_logs (job_id, ran_at, status, message, source) VALUES (?, ?, 'running', 'Manual run', 'manual')",
      )
      .run(queued.id, new Date().toISOString()).lastInsertRowid;
    const manualQueued = executeJob(queued, null, { source: "manual", logId: queuedLogId });
    await drain();
    testDb.prepare("UPDATE jobs SET retired = datetime('now') WHERE id = ?").run(queued.id);

    releaseRun[0]();
    await drain();
    expect(runJob).toHaveBeenCalledTimes(2);
    const row = testDb
      .prepare("SELECT status, message FROM job_logs WHERE id = ?")
      .get(queuedLogId) as { status: string; message: string };
    expect(row).toEqual({ status: "failed", message: "Job is disabled or retired" });

    releaseRun.slice(1).forEach((release) => release());
    await drain();
    await Promise.all([...runs, manualQueued]);
  });

  it("skips a queued scheduled job when its optional linked account is disabled", async () => {
    const [j1, j2] = [insertJob(), insertJob()];
    const accountId = insertAccount();
    const queued = insertJob(accountId);
    const runs = [executeJob(j1, null), executeJob(j2, null)];
    await drain();
    const scheduledRun = executeJob(queued, null);
    await drain();

    testDb.prepare("UPDATE tg_accounts SET disabled = 1 WHERE id = ?").run(accountId);
    releaseRun[0]();
    await drain();

    expect(runJob).toHaveBeenCalledTimes(2);
    expect(
      testDb.prepare("SELECT id FROM job_logs WHERE job_id = ?").get(queued.id),
    ).toBeUndefined();
    expect(getRunSlots().running.map((run) => run.jobId)).toEqual([j2.id]);

    releaseRun.slice(1).forEach((release) => release());
    await drain();
    await Promise.all([...runs, scheduledRun]);
  });

  it("frees the slot when a job fails", async () => {
    const [j1, j2, j3] = [insertJob(), insertJob(), insertJob()];
    vi.mocked(runJob).mockImplementation(
      () => new Promise<void>((resolve) => releaseRun.push(resolve)),
    );
    vi.mocked(runJob).mockRejectedValueOnce(new Error("boom"));

    const p1 = executeJob(j1, null);
    await drain();
    const p2 = executeJob(j2, null);
    const p3 = executeJob(j3, null);
    await drain();

    // j1 failed immediately, so its slot was released and all three have run
    expect(runJob).toHaveBeenCalledTimes(3);

    releaseRun.forEach((release) => release());
    await drain();
    await Promise.all([p1, p2, p3]);
  });
});
