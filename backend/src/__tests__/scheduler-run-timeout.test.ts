let testDb!: InstanceType<typeof Database>;
// Each run ends either when its release function is invoked or when its signal is
// aborted -- the two ways a real run can end.
let releaseRun: Array<() => void> = [];

vi.mock("../db/database", () => ({
  get db() {
    return testDb;
  },
}));
vi.mock("../jobs/runner", () => ({ runJob: vi.fn() }));
// A real registry, so the run limit can actually abort the run it is stopping
vi.mock("../jobs/cancellation", () => {
  const registry = new Map<number, AbortController>();
  return {
    registerJob: vi.fn((logId: number) => {
      const ctrl = new AbortController();
      registry.set(logId, ctrl);
      return ctrl.signal;
    }),
    unregisterJob: vi.fn((logId: number) => registry.delete(logId)),
    cancelJob: vi.fn((logId: number) => {
      const ctrl = registry.get(logId);
      if (!ctrl) return false;
      ctrl.abort();
      return true;
    }),
    registerLiveDetail: vi.fn(),
    clearLiveDetail: vi.fn(),
  };
});
vi.mock("../jobs/notify", () => ({
  getNotifyConfig: vi.fn().mockReturnValue({ events: [], username: null }),
  notifyJobEvent: vi.fn(),
  buildSuccessMessage: vi.fn(),
  buildFailureMessage: vi.fn(),
}));

import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from "vitest";
import Database from "better-sqlite3";
import { executeJob, getRunSlots, getMaxRunMinutes } from "../scheduler";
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

const RUN_LIMIT_MS = 120 * 60_000;
const GRACE_MS = 20_000;

/** A run that stops when its signal is aborted, and hangs otherwise. */
function stoppingRun(
  _job: unknown,
  _account: unknown,
  _logs: unknown,
  signal?: AbortSignal,
): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => reject(new Error("Job cancelled"));
    signal?.addEventListener("abort", onAbort, { once: true });
    releaseRun.push(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    });
  });
}

/** A run that never notices it was asked to stop. */
function stuckRun(): Promise<void> {
  return new Promise<void>((resolve) => releaseRun.push(resolve));
}

function insertJob(name: string): Job {
  const { lastInsertRowid } = testDb
    .prepare(
      "INSERT INTO jobs (name, job_type, account_id) VALUES (?, 'embywatch', NULL)",
    )
    .run(name);
  return { id: Number(lastInsertRowid), name } as Job;
}

// Drain the microtask queue so pending awaits settle without advancing timers
async function drain() {
  for (let i = 0; i < 30; i++) await Promise.resolve();
}

function logRows() {
  return testDb
    .prepare("SELECT job_id, status, message FROM job_logs ORDER BY id")
    .all() as Array<{ job_id: number; status: string; message: string | null }>;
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
  vi.mocked(runJob).mockReset();
  vi.mocked(runJob).mockImplementation(stoppingRun as never);
  testDb.exec("DELETE FROM job_logs; DELETE FROM jobs; DELETE FROM settings;");
});

afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("run limit", () => {
  it("defaults to 120 minutes and reports it with the slot occupancy", () => {
    expect(getMaxRunMinutes()).toBe(120);

    testDb
      .prepare("INSERT INTO settings (key, value) VALUES ('max_run_minutes', ?)")
      .run("45");
    expect(getMaxRunMinutes()).toBe(45);

    // A value that cannot be a limit falls back rather than disabling the guard
    testDb
      .prepare("UPDATE settings SET value = ? WHERE key = 'max_run_minutes'")
      .run("0");
    expect(getMaxRunMinutes()).toBe(120);
  });

  it("takes the slot back from a run that ignores the stop request", async () => {
    const [a, b, c] = [insertJob("A"), insertJob("B"), insertJob("C")];
    vi.mocked(runJob).mockImplementationOnce(stuckRun as never);
    const runA = executeJob(a, null);
    const runB = executeJob(b, null);
    const runC = executeJob(c, null);
    await drain();

    // Two slots, two runs; the third waits
    expect(runJob).toHaveBeenCalledTimes(2);

    // Past the limit and the grace period
    await vi.advanceTimersByTimeAsync(RUN_LIMIT_MS + GRACE_MS);
    await drain();

    // A never returned, yet its slot went to C
    expect(runJob).toHaveBeenCalledTimes(3);

    const rows = logRows();
    const failed = rows.filter((r) => r.status === "failed");
    expect(failed.map((r) => r.job_id).sort()).toEqual([a.id, b.id]);
    for (const row of failed) {
      expect(row.message).toContain("Timed out after 120 min");
    }
    expect(rows.find((r) => r.status === "running")?.job_id).toBe(c.id);

    // Neither stalled job is left unscheduled
    const scheduled = testDb
      .prepare("SELECT COUNT(*) AS n FROM jobs WHERE next_run_at IS NOT NULL")
      .get() as { n: number };
    expect(scheduled.n).toBe(2);

    // A's own promise never settles, so only the runs that end are awaited
    releaseRun.forEach((release) => release());
    await drain();
    void runA;
    await Promise.all([runB, runC]);
  });

  it("allows a new scheduled run after reclaim while the old run is still stuck", async () => {
    const job = insertJob("Stuck");
    vi.mocked(runJob).mockImplementationOnce(stuckRun as never);
    const firstRun = executeJob(job, null);
    await drain();

    await vi.advanceTimersByTimeAsync(RUN_LIMIT_MS + GRACE_MS);
    await drain();
    expect(getRunSlots().running).toHaveLength(0);

    const nextRun = executeJob(job, null);
    await drain();
    expect(runJob).toHaveBeenCalledTimes(2);
    expect(getRunSlots().running).toHaveLength(1);

    // The late old promise must not release the new run's slot or log.
    releaseRun[0]();
    await drain();
    expect(getRunSlots().running).toHaveLength(1);
    expect(logRows().map((row) => row.status)).toEqual(["failed", "running"]);

    releaseRun[1]();
    await drain();
    await Promise.all([firstRun, nextRun]);
    expect(getRunSlots().running).toHaveLength(0);
  });

  it("closes a run that stops when asked out immediately, not at the grace deadline", async () => {
    const [a, b, c] = [insertJob("A"), insertJob("B"), insertJob("C")];
    const runs = [executeJob(a, null), executeJob(b, null), executeJob(c, null)];
    await drain();

    // Past the limit but well inside the grace window
    await vi.advanceTimersByTimeAsync(RUN_LIMIT_MS + 1_000);
    await drain();

    // The stop request was honoured, so the slot is free again
    expect(runJob).toHaveBeenCalledTimes(3);

    const rows = logRows();
    const failed = rows.filter((r) => r.status === "failed");
    expect(failed.map((r) => r.job_id).sort()).toEqual([a.id, b.id]);
    for (const row of failed) {
      expect(row.message).toContain("Timed out after 120 min");
    }
    // Not reported as a plain cancellation: the limit is why it ended
    expect(rows.some((r) => r.message === "Cancelled")).toBe(false);

    releaseRun.forEach((release) => release());
    await drain();
    await Promise.all(runs);
  });

  it("does not let a run that settles late rewrite its failed row", async () => {
    const job = insertJob("Slow");
    vi.mocked(runJob).mockImplementationOnce(stuckRun as never);
    const run = executeJob(job, null);
    await drain();

    await vi.advanceTimersByTimeAsync(RUN_LIMIT_MS + GRACE_MS);
    await drain();

    // The stuck call finally returns, long after its row was closed as failed
    releaseRun.forEach((release) => release());
    await drain();
    await run;

    const rows = logRows();
    expect(rows).toHaveLength(1);
    expect(rows[0].status).toBe("failed");
    expect(rows[0].message).toContain("Timed out after 120 min");
  });
});

describe("run slots", () => {
  it("reports what holds the slots and what is queued behind them", async () => {
    const [a, b, c] = [insertJob("A"), insertJob("B"), insertJob("C")];
    const runs = [executeJob(a, null), executeJob(b, null), executeJob(c, null)];
    await drain();

    const slots = getRunSlots();
    expect(slots.maxConcurrentJobs).toBe(2);
    expect(slots.maxRunMinutes).toBe(120);
    expect(slots.running.map((r) => r.jobName).sort()).toEqual(["A", "B"]);
    expect(slots.waiting.map((w) => w.jobName)).toEqual(["C"]);
    expect(slots.waiting[0].waitingMs).toBe(0);

    releaseRun.forEach((release) => release());
    await drain();
    releaseRun.forEach((release) => release()); // the queued job started in between
    await drain();
    await Promise.all(runs);

    expect(getRunSlots().running).toHaveLength(0);
    expect(getRunSlots().waiting).toHaveLength(0);
  });

  it("clears the pending moment as soon as a run starts using it", async () => {
    const job = insertJob("Claimed");
    testDb
      .prepare("UPDATE jobs SET next_run_at = ? WHERE id = ?")
      .run("2024-06-15T09:30:00.000Z", job.id);

    const run = executeJob(job, null);
    await drain();

    const row = testDb
      .prepare("SELECT next_run_at FROM jobs WHERE id = ?")
      .get(job.id) as { next_run_at: string | null };
    expect(row.next_run_at).toBeNull();

    releaseRun.forEach((release) => release());
    await drain();
    await run;
  });

  // Last in the file: these runs are deliberately left hanging, so the module keeps
  // their slots and its queue. Nothing after this test may depend on either.
  it("says so when a job has waited over ten minutes for a slot", async () => {
    const [a, b, c] = [insertJob("A"), insertJob("B"), insertJob("C")];
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    vi.mocked(runJob).mockImplementation(stuckRun as never);
    void executeJob(a, null);
    void executeJob(b, null);
    void executeJob(c, null);
    await drain();

    // A quietly queued job is what an idle-looking panel actually looks like
    await vi.advanceTimersByTimeAsync(10 * 60_000 + 1_000);
    await drain();

    const lines = warn.mock.calls.map((call) => String(call[0]));
    expect(
      lines.some((line) =>
        line.includes('"C" has waited over 10 min for a run slot'),
      ),
    ).toBe(true);
    // Naming what holds them is the point of the warning
    expect(lines.some((line) => line.includes('"A"') && line.includes('"B"'))).toBe(
      true,
    );
  });
});
