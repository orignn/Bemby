import {
  db,
  getDefaultTgApiCredentials,
  getDefaultTimezone,
  FALLBACK_TIMEZONE,
} from "./db/database";
import { decryptSecret } from "./db/secretColumns";
import { runJob, type JobDetailLog } from "./jobs/runner";
import {
  notifyJobEvent,
  buildFailureMessage,
  buildSuccessMessage,
} from "./jobs/notify";
import type { Job, TgAccount } from "./types";
import { DateTime, IANAZone } from "luxon";
import {
  registerJob,
  unregisterJob,
  registerLiveDetail,
  clearLiveDetail,
  cancelJob,
} from "./jobs/cancellation";
import { toMinutes, pickNextRun } from "./scheduler-utils";
import { collectRunWarnings, completedMessage } from "./jobs/runWarnings";

type ScheduleEntry = {
  job: Job;
  account: TgAccount | null;
  /** Timezone the nextRun was computed in, after resolving the default. */
  timezone: string;
  nextRun: Date;
  timer: ReturnType<typeof setTimeout>;
};

const schedule = new Map<number, ScheduleEntry>();

/** Node's setTimeout delay is a 32-bit signed int; larger values overflow and
 * fire almost immediately (coerced to 1ms). See issue #25. */
const MAX_TIMEOUT_MS = 2_147_483_647;

/**
 * setTimeout for delays that may exceed Node's 32-bit limit (~24.8 days).
 * Chains timers, re-arming until the remaining delay fits. `onTimer` is called
 * with each armed timer handle so the caller can keep a clearable reference to
 * the currently-pending timer.
 */
function armLongTimeout(
  delayMs: number,
  callback: () => void,
  onTimer: (timer: ReturnType<typeof setTimeout>) => void,
): void {
  if (delayMs <= MAX_TIMEOUT_MS) {
    onTimer(setTimeout(callback, delayMs));
    return;
  }
  onTimer(
    setTimeout(
      () => armLongTimeout(delayMs - MAX_TIMEOUT_MS, callback, onTimer),
      MAX_TIMEOUT_MS,
    ),
  );
}

export const DEFAULT_SCHEDULE_GAP_MINUTES = 2;
const MAX_SCHEDULE_GAP_MINUTES = 30;

/** Minimum minutes between scheduled runs. 0 disables staggering. */
export function getScheduleGapMinutes(): number {
  const row = db
    .prepare("SELECT value FROM settings WHERE key = 'schedule_min_gap_minutes'")
    .get() as { value: string } | undefined;
  if (row?.value == null || row.value === "")
    return DEFAULT_SCHEDULE_GAP_MINUTES;
  const n = Number(row.value);
  if (!Number.isFinite(n)) return DEFAULT_SCHEDULE_GAP_MINUTES;
  return Math.min(MAX_SCHEDULE_GAP_MINUTES, Math.max(0, Math.floor(n)));
}

// Cap on simultaneous job executions -- colliding timers queue instead of
// thundering the Telegram client all at once.
const MAX_CONCURRENT_JOBS = 2;
let runningJobs = 0;

const DEFAULT_MAX_RUN_MINUTES = 120;
const MAX_RUN_MINUTES_CEILING = 1440;
/** How long a run that ignored the stop request may still hold its slot. */
const RUN_STOP_GRACE_MS = 20_000;
/** Grace period after an operator cancel before force-reclaiming a stuck run. */
const OPERATOR_CANCEL_GRACE_MS = 5_000;
/** A job waiting this long for a slot is worth saying out loud. */
const SLOT_WAIT_WARN_MS = 10 * 60_000;
/** How soon a run missed while the server was down is made up. */
const CATCH_UP_DELAY_MS = 15_000;

/**
 * Minutes one run may take before it is stopped and its slot taken back. A run
 * stuck in a driver or network call that ignores its abort signal used to hold a
 * slot for good: two of them filled the cap and every later run sat in the queue
 * in silence (a production machine lost a night to it). 0 or a non-number means
 * the default; the ceiling keeps a typo from disabling the limit in practice.
 */
export function getMaxRunMinutes(): number {
  const row = db
    .prepare("SELECT value FROM settings WHERE key = 'max_run_minutes'")
    .get() as { value: string } | undefined;
  const n = Number(row?.value);
  if (!Number.isFinite(n) || n <= 0) return DEFAULT_MAX_RUN_MINUTES;
  return Math.min(MAX_RUN_MINUTES_CEILING, Math.floor(n));
}

type Waiter = {
  jobId: number;
  jobName: string;
  jobType: Job["jobType"];
  since: number;
  resolve: () => void;
  reject: (error: Error) => void;
  warnTimer?: ReturnType<typeof setTimeout>;
  onAbort?: () => void;
};
const waitingJobs: Waiter[] = [];
type ActiveRun = { manual: boolean; deferredScheduled: boolean };
const activeJobIds = new Map<number, ActiveRun>();

type RunningRun = {
  logId: number;
  jobId: number;
  jobName: string;
  startedAt: number;
  forceStop?: () => void;
  armGraceStop?: (graceMs: number) => void;
};
const runningRuns = new Map<number, RunningRun>();

/**
 * Immediately force-stops a tracked run, releasing its slot and marking its log
 * failed with 'Force stopped'. Returns true when the scheduler owned this run.
 */
export function forceStopRun(logId: number): boolean {
  const run = runningRuns.get(logId);
  if (!run?.forceStop) return false;
  run.forceStop();
  return true;
}

/**
 * Arms a short grace timer after an operator cancel so a run stuck in I/O that
 * ignores its AbortSignal is force-reclaimed automatically.
 */
export function scheduleGraceForceStop(
  logId: number,
  graceMs = OPERATOR_CANCEL_GRACE_MS,
): boolean {
  const run = runningRuns.get(logId);
  if (!run?.armGraceStop) return false;
  run.armGraceStop(graceMs);
  return true;
}

// Keep Emby watch jobs serialised (at most 1 at a time) so two long playback
// sessions do not contend on the same relay/CDN or hit single-stream limits,
// while still allowing a check-in job to run alongside an active watch.
const MAX_CONCURRENT_EMBYWATCH = 1;
let runningEmbywatch = 0;

function canAcquireSlot(jobType: Job["jobType"]): boolean {
  if (runningJobs >= MAX_CONCURRENT_JOBS) return false;
  if (jobType === "embywatch" && runningEmbywatch >= MAX_CONCURRENT_EMBYWATCH) return false;
  return true;
}

async function acquireRunSlot(job: Job, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) throw new Error("Job cancelled");
  if (canAcquireSlot(job.jobType)) {
    runningJobs++;
    if (job.jobType === "embywatch") runningEmbywatch++;
    return;
  }

  await new Promise<void>((resolve, reject) => {
    const waiter: Waiter = {
      jobId: job.id,
      jobName: job.name,
      jobType: job.jobType,
      since: Date.now(),
      resolve: () => {
        if (waiter.warnTimer) clearTimeout(waiter.warnTimer);
        if (waiter.onAbort) signal?.removeEventListener("abort", waiter.onAbort);
        resolve();
      },
      reject: (error: Error) => {
        if (waiter.warnTimer) clearTimeout(waiter.warnTimer);
        if (waiter.onAbort) signal?.removeEventListener("abort", waiter.onAbort);
        reject(error);
      },
      onAbort: undefined,
      warnTimer: undefined,
    };

    waiter.onAbort = () => {
      const index = waitingJobs.indexOf(waiter);
      if (index === -1) return;
      waitingJobs.splice(index, 1);
      waiter.reject(new Error("Job cancelled"));
    };
    waitingJobs.push(waiter);
    if (signal) {
      signal.addEventListener("abort", waiter.onAbort, { once: true });
      if (signal.aborted) waiter.onAbort();
    }
    if (!waitingJobs.includes(waiter)) return;
    waiter.warnTimer = setTimeout(() => {
      const holders = [...runningRuns.values()]
        .map(
          (run) =>
            `#${run.logId} "${run.jobName}" (${Math.round((Date.now() - run.startedAt) / 60_000)} min)`,
        )
        .join(", ");
      console.warn(
        `[scheduler] "${job.name}" has waited over 10 min for a run slot; still running: ${holders || "none"}`,
      );
    }, SLOT_WAIT_WARN_MS);
  });
}

function releaseRunSlot(jobType: Job["jobType"]): void {
  runningJobs = Math.max(0, runningJobs - 1);
  if (jobType === "embywatch") {
    runningEmbywatch = Math.max(0, runningEmbywatch - 1);
  }
  const idx = waitingJobs.findIndex((w) => canAcquireSlot(w.jobType));
  if (idx !== -1) {
    const [next] = waitingJobs.splice(idx, 1);
    runningJobs++;
    if (next.jobType === "embywatch") runningEmbywatch++;
    next.resolve();
  }
}

/** Slot occupancy, so a stalled queue can be told apart from an idle one. */
export function getRunSlots(): {
  maxConcurrentJobs: number;
  maxRunMinutes: number;
  running: Array<RunningRun & { runningMs: number }>;
  waiting: Array<{ jobId: number; jobName: string; waitingMs: number }>;
} {
  return {
    maxConcurrentJobs: MAX_CONCURRENT_JOBS,
    maxRunMinutes: getMaxRunMinutes(),
    running: [...runningRuns.values()].map((run) => ({
      ...run,
      runningMs: Date.now() - run.startedAt,
    })),
    waiting: waitingJobs.map(({ jobId, jobName, since }) => ({
      jobId,
      jobName,
      waitingMs: Date.now() - since,
    })),
  };
}

/**
 * Resolves a job's timezone for scheduling. Empty means "follow the
 * default_timezone setting"; invalid zones fall back rather than producing
 * NaN timers.
 */
export function resolveJobTimezone(jobTimezone: string | null | undefined): string {
  const tz = jobTimezone || getDefaultTimezone();
  if (IANAZone.isValidZone(tz)) return tz;
  const fallback = getDefaultTimezone();
  return IANAZone.isValidZone(fallback) ? fallback : FALLBACK_TIMEZONE;
}

function checkDailyRunEnabled(): boolean {
  const row = db
    .prepare("SELECT value FROM settings WHERE key = 'check_daily_run'")
    .get() as { value: string } | undefined;
  return row?.value !== "false";
}

// Small deterministic PRNG (FNV-1a hash seed -> mulberry32 step) so a run-every
// range resolves to a value that is stable for a given seed, not re-rolled on
// every scheduler refresh.
function seededRandom(seed: string): number {
  let h = 2166136261 >>> 0;
  for (let i = 0; i < seed.length; i++) {
    h ^= seed.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  let a = (h + 0x6d2b79f5) | 0;
  let t = Math.imul(a ^ (a >>> 15), 1 | a);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
}

// Resolve the effective interval from a [min, max] range for a given seed. A
// null/absent max (or max <= min) yields the fixed min, preserving the old
// single-value behaviour exactly.
function intervalFromSeed(
  min: number,
  max: number | null | undefined,
  seed: string,
): number {
  const lo = Math.max(1, Math.floor(min));
  const hi = max != null ? Math.floor(max) : lo;
  if (hi <= lo) return lo;
  return lo + Math.floor(seededRandom(seed) * (hi - lo + 1));
}

/**
 * The interval to defer by after a run, resolved from the range. Seeded by the
 * job's last successful run so the value stays stable across refreshes/restarts
 * within a cycle and re-rolls only once a new successful run is recorded.
 */
export function resolveRunEveryDays(
  jobId: number,
  min: number,
  max?: number | null,
): number {
  const row = db
    .prepare(
      "SELECT ran_at FROM job_logs WHERE job_id = ? AND status = 'success' ORDER BY ran_at DESC LIMIT 1",
    )
    .get(jobId) as { ran_at: string } | undefined;
  return intervalFromSeed(min, max, `${jobId}:${row?.ran_at ?? "first"}`);
}

export function daysUntilNextRun(
  jobId: number,
  tz: string,
  runEveryDays: number,
  runEveryDaysMax?: number | null,
): number {
  const row = db
    .prepare(
      "SELECT ran_at FROM job_logs WHERE job_id = ? AND status = 'success' ORDER BY ran_at DESC LIMIT 1",
    )
    .get(jobId) as { ran_at: string } | undefined;
  if (!row) return 0;
  // Same seed as resolveRunEveryDays so the scheduled date is consistent whether
  // it was set after a run or recomputed on restart.
  const runEvery = intervalFromSeed(
    runEveryDays,
    runEveryDaysMax,
    `${jobId}:${row.ran_at}`,
  );
  const lastRun = DateTime.fromISO(row.ran_at, { zone: "utc" })
    .setZone(tz)
    .startOf("day");
  const today = DateTime.now().setZone(tz).startOf("day");
  const daysSince = Math.floor(today.diff(lastRun, "days").days);
  return daysSince >= runEvery ? 0 : runEvery - daysSince;
}

export function loadEligibleJobs(): Array<{
  job: Job;
  account: TgAccount | null;
}> {
  const rows = db
    .prepare(
      `
    SELECT j.*,
           a.api_id, a.api_hash, a.session_string, a.auth_status, a.proxy_id AS account_proxy_id,
           a.name AS account_name, a.phone_number, a.created_at AS account_created_at, a.disabled AS account_disabled,
           a.app_client_id AS account_app_client_id
    FROM jobs j
    LEFT JOIN tg_accounts a ON j.account_id = a.id
    WHERE j.enabled = 1
      AND j.retired IS NULL
      AND (j.account_id IS NULL OR (a.id IS NOT NULL AND a.disabled = 0))
      AND (
        (j.job_type NOT IN ('checkin', 'custom', 'autoreg'))
        OR (a.auth_status = 'authenticated' AND a.session_string IS NOT NULL)
      )
  `,
    )
    .all() as any[];

  return rows.map((row) => ({
    job: {
      id: row.id,
      name: row.name,
      accountId: row.account_id ?? null,
      jobType: row.job_type,
      botUsername: row.bot_username,
      scheduleWindowStart: row.schedule_window_start,
      scheduleWindowEnd: row.schedule_window_end,
      timezone: row.timezone,
      replyTimeoutMs: row.reply_timeout_ms,
      retryMax: row.retry_max,
      enabled: Boolean(row.enabled),
      createdAt: row.created_at,
      config: row.config ?? null,
      startCommand: row.start_command || "/start",
      // An empty button means "send the command and click nothing" (see runCheckin),
      // so it must survive here: `||` would turn it into "签到" and the run would go
      // hunting for a button containing that text -- a bot with a "⚙️ 签到设置" button
      // gets its settings menu clicked instead.
      checkinButton: row.checkin_button ?? "签到",
      runEveryDays: row.run_every_days ?? 1,
      runEveryDaysMax: row.run_every_days_max ?? null,
    } as Job,
    account:
      row.account_id != null
        ? (() => {
            // Credentials resolve as a pair: the account's own if complete, else global defaults
            const ownApiHash = decryptSecret(row.api_hash as string | null);
            const ownCredentials =
              row.api_id && ownApiHash
                ? { apiId: row.api_id, apiHash: ownApiHash }
                : null;
            const credentials =
              ownCredentials ?? getDefaultTgApiCredentials();
            return {
              id: row.account_id,
              name: row.account_name,
              phoneNumber: row.phone_number,
              apiId: credentials?.apiId ?? null,
              apiHash: credentials?.apiHash ?? null,
              sessionString: decryptSecret(row.session_string),
              authStatus: row.auth_status,
              proxyId: row.account_proxy_id ?? null,
              disabled: Boolean(row.account_disabled),
              appClientId: row.account_app_client_id ?? null,
              createdAt: row.account_created_at,
            } as TgAccount;
          })()
        : null,
  }));
}

type ExecuteOptions = {
  source?: "scheduled" | "manual";
  logId?: number | bigint;
};

const accountRequiredJobTypes = new Set(["checkin", "custom", "autoreg"]);

function loadRunAccount(
  job: Job,
  isManual: boolean,
): { account: TgAccount | null; error?: string } {
  const accountRequired = accountRequiredJobTypes.has(job.jobType);
  if (job.accountId == null) {
    return accountRequired
      ? { account: null, error: "No account linked to this job" }
      : { account: null };
  }

  const row = db
    .prepare("SELECT * FROM tg_accounts WHERE id = ?")
    .get(job.accountId) as any;
  if (!row) {
    return accountRequired || !isManual
      ? { account: null, error: "Linked account no longer exists" }
      : { account: null };
  }
  if (row.disabled) {
    return accountRequired || !isManual
      ? { account: null, error: "Linked account is disabled" }
      : { account: null };
  }

  const sessionString = decryptSecret(row.session_string);
  if (
    accountRequired &&
    (row.auth_status !== "authenticated" || !sessionString)
  ) {
    return { account: null, error: "Account is not authenticated" };
  }

  const ownApiHash = decryptSecret(row.api_hash);
  const ownCredentials = row.api_id && ownApiHash
    ? { apiId: row.api_id, apiHash: ownApiHash }
    : null;
  const credentials = ownCredentials ?? getDefaultTgApiCredentials();

  return {
    account: {
      id: row.id,
      name: row.name,
      phoneNumber: row.phone_number,
      apiId: credentials?.apiId ?? null,
      apiHash: credentials?.apiHash ?? null,
      sessionString,
      authStatus: row.auth_status,
      proxyId: row.proxy_id ?? null,
      disabled: Boolean(row.disabled),
      appClientId: row.app_client_id ?? null,
      createdAt: row.created_at,
    } as TgAccount,
  };
}

export async function executeJob(
  job: Job,
  account: TgAccount | null,
  options: ExecuteOptions = {},
): Promise<void> {
  const source = options.source ?? "scheduled";
  const isManual = source === "manual";
  const requestedLogId = options.logId;
  const activeRun = activeJobIds.get(job.id);

  if (activeRun) {
    if (!isManual && activeRun.manual) activeRun.deferredScheduled = true;
    if (requestedLogId !== undefined) {
      db.prepare(
        "UPDATE job_logs SET status = 'failed', message = 'Job is already queued or running' WHERE id = ? AND status = 'running'",
      ).run(requestedLogId);
    }
    return;
  }
  const runState: ActiveRun = {
    manual: isManual,
    deferredScheduled: false,
  };
  activeJobIds.set(job.id, runState);
  let runStarted = false;
  const scheduleNextRun = () =>
    scheduleOne(job, account, {
      daysAhead: resolveRunEveryDays(job.id, job.runEveryDays ?? 1, job.runEveryDaysMax),
    });
  const rearmDeferredRun = () => {
    if (activeJobIds.get(job.id) !== runState) return;
    activeJobIds.delete(job.id);
    if (!runState.deferredScheduled) return;
    // A manual request that never started cannot consume the due occurrence.
    if (!runStarted) void executeJob(job, account);
    else if (jobEnabled(job.id)) scheduleNextRun();
  };

  let signal: AbortSignal | undefined;
  if (isManual && requestedLogId !== undefined) signal = registerJob(Number(requestedLogId));
  try {
    await acquireRunSlot(job, signal);
  } catch (err: unknown) {
    if (requestedLogId !== undefined) {
      const message = err instanceof Error ? err.message : String(err);
      db.prepare(
        "UPDATE job_logs SET status = 'failed', message = ? WHERE id = ? AND status = 'running'",
      ).run(message === "Job cancelled" ? "Cancelled" : message, requestedLogId);
      unregisterJob(Number(requestedLogId));
    }
    rearmDeferredRun();
    return;
  }

  let slotReleased = false;
  const releaseSlotOnce = () => {
    if (slotReleased) return;
    slotReleased = true;
    releaseRunSlot(job.jobType);
  };

  const detailLogs: JobDetailLog[] = [];
  const maxRunMinutes = getMaxRunMinutes();
  let logId = requestedLogId;
  let shouldReschedule = !isManual;
  let runTimer: ReturnType<typeof setTimeout> | undefined;
  let reclaimTimer: ReturnType<typeof setTimeout> | undefined;
  let operatorGraceTimer: ReturnType<typeof setTimeout> | undefined;
  // Set once the limit expired and the run was asked to stop. A run hung in a call
  // that ignores its signal may still settle later, and that must not rewrite a row
  // which has already been closed nor re-arm a schedule already re-armed.
  let reclaimed = false;
  let reclaimHandled = false;

  /**
   * Closes out a run that outlived the limit or was force-stopped: the row is
   * failed with the reason, resources are released, and the next run is armed
   * here rather than in the run's own finally -- a run hung in a call that
   * never returns never reaches that finally.
   */
  const closeReclaimedRun = (
    note: string,
    logMessage = `Timed out after ${maxRunMinutes} min; its run slot was taken back`,
    notify = true,
  ) => {
    if (reclaimHandled) return;
    reclaimHandled = true;
    console.warn(`[scheduler] "${job.name}" ${note}`);
    if (logId !== undefined) {
      db.prepare(
        "UPDATE job_logs SET status = 'failed', message = ?, detail = ? WHERE id = ? AND status = 'running'",
      ).run(
        logMessage,
        detailLogs.length ? JSON.stringify(detailLogs) : null,
        logId,
      );
      unregisterJob(Number(logId));
      clearLiveDetail(Number(logId));
      runningRuns.delete(Number(logId));
    }
    if (notify) {
      void notifyJobEvent(
        "failed",
        buildFailureMessage(
          job.name,
          job.jobType,
          `Run exceeded ${maxRunMinutes} min and was stopped`,
        ),
      );
    }
    const needsNextRun = !isManual || runState.deferredScheduled;
    if (activeJobIds.get(job.id) === runState) activeJobIds.delete(job.id);
    runState.deferredScheduled = false;
    if (needsNextRun && jobEnabled(job.id)) scheduleNextRun();
    releaseSlotOnce();
  };

  try {
    if (signal?.aborted) throw new Error("Job cancelled");
    // Re-fetch eligibility after waiting so disabled, retired, or unlinked jobs
    // cannot run from a stale timer or manual request.
    const freshJob = db
      .prepare("SELECT * FROM jobs WHERE id = ?")
      .get(job.id) as any;
    if (!freshJob || freshJob.retired || (!isManual && !freshJob.enabled)) {
      shouldReschedule = false;
      if (logId !== undefined) {
        db.prepare(
          "UPDATE job_logs SET status = 'failed', message = ? WHERE id = ? AND status = 'running'",
        ).run(
          !freshJob ? "Job no longer exists" : "Job is disabled or retired",
          logId,
        );
      }
      return;
    }

    job = {
      id: freshJob.id,
      name: freshJob.name,
      accountId: freshJob.account_id ?? null,
      jobType: freshJob.job_type,
      botUsername: freshJob.bot_username,
      scheduleWindowStart: freshJob.schedule_window_start,
      scheduleWindowEnd: freshJob.schedule_window_end,
      timezone: freshJob.timezone,
      replyTimeoutMs: freshJob.reply_timeout_ms,
      retryMax: freshJob.retry_max,
      enabled: Boolean(freshJob.enabled),
      createdAt: freshJob.created_at,
      config: freshJob.config ?? null,
      startCommand: freshJob.start_command || "/start",
      checkinButton: freshJob.checkin_button ?? "签到",
      templateId: freshJob.template_id ?? null,
      runEveryDays: freshJob.run_every_days ?? 1,
      runEveryDaysMax: freshJob.run_every_days_max ?? null,
    };

    if (accountRequiredJobTypes.has(job.jobType) && job.accountId == null) {
      shouldReschedule = false;
      if (logId !== undefined) {
        db.prepare(
          "UPDATE job_logs SET status = 'failed', message = ? WHERE id = ? AND status = 'running'",
        ).run("No account linked to this job", logId);
      }
      return;
    }
    if (job.accountId != null) {
      const runAccount = loadRunAccount(job, isManual);
      if (runAccount.error) {
        shouldReschedule = false;
        if (logId !== undefined) {
          db.prepare(
            "UPDATE job_logs SET status = 'failed', message = ? WHERE id = ? AND status = 'running'",
          ).run(runAccount.error, logId);
        }
        return;
      }
      account = runAccount.account;
    }

    const ranAt = new Date().toISOString();
    if (logId === undefined) {
      logId = db
        .prepare(
          "INSERT INTO job_logs (job_id, ran_at, status, message) VALUES (?, ?, 'running', 'Scheduled')",
        )
        .run(job.id, ranAt).lastInsertRowid;
    } else {
      db.prepare(
        "UPDATE job_logs SET message = 'Manual run' WHERE id = ? AND status = 'running'",
      ).run(logId);
    }

    // A manual run leaves the already-armed schedule alone.
    if (!isManual) {
      db.prepare("UPDATE jobs SET next_run_at = NULL WHERE id = ?").run(job.id);
    }

    const runSignal = signal ?? registerJob(Number(logId));
    registerLiveDetail(Number(logId), detailLogs);
    const forceStopByOperator = (note = "was force-stopped by operator") => {
      reclaimed = true;
      clearTimeout(runTimer);
      clearTimeout(reclaimTimer);
      clearTimeout(operatorGraceTimer);
      cancelJob(Number(logId));
      closeReclaimedRun(note, "Force stopped", false);
    };
    runningRuns.set(Number(logId), {
      logId: Number(logId),
      jobId: job.id,
      jobName: job.name,
      startedAt: Date.now(),
      forceStop: () => forceStopByOperator(),
      armGraceStop: (graceMs: number) => {
        if (operatorGraceTimer) return;
        operatorGraceTimer = setTimeout(
          () => forceStopByOperator(`did not stop within ${graceMs / 1000}s after cancel; force-stopped`),
          graceMs,
        );
      },
    });

    runTimer = setTimeout(() => {
      reclaimed = true;
      console.warn(
        `[scheduler] "${job.name}" has run for over ${maxRunMinutes} min; asking it to stop`,
      );
      cancelJob(Number(logId));
      reclaimTimer = setTimeout(
        () =>
          closeReclaimedRun(
            `did not stop within ${RUN_STOP_GRACE_MS / 1000}s; taking its run slot back`,
          ),
        RUN_STOP_GRACE_MS,
      );
    }, maxRunMinutes * 60_000);

    runStarted = true;
    await runJob(job, account, detailLogs, runSignal);
    if (reclaimed) {
      console.warn(
        `[scheduler] "${job.name}" settled after its run slot was taken back; its log stays failed`,
      );
      return;
    }
    const detail = detailLogs.length ? JSON.stringify(detailLogs) : null;
    // Warnings ride along with a successful run: the job completed, so failing it
    // would be wrong, but the log should say what didn't work.
    const warnings = collectRunWarnings(job.jobType, detailLogs);
    db.prepare(
      "UPDATE job_logs SET status = 'success', message = ?, detail = ? WHERE id = ?",
    ).run(completedMessage(warnings), detail, logId);
    if (warnings.length) console.warn(`[scheduler] "${job.name}" completed with warnings: ${warnings.join('; ')}`);
    // Durable stamp; job_logs is pruned by log_retention_days. Only moves
    // forward so a slow run finishing after a later one can't rewind it.
    // Isolated: a failure here must not demote an otherwise successful run.
    try {
      db.prepare(
        `UPDATE jobs SET last_success_at = ?
         WHERE id = ? AND (last_success_at IS NULL OR last_success_at < ?)`,
      ).run(ranAt, job.id, ranAt);
    } catch (e) {
      console.warn(`[scheduler] "${job.name}" last_success_at stamp failed:`, e);
    }
    console.log(`[scheduler] "${job.name}" completed`);
    void notifyJobEvent(
      "success",
      buildSuccessMessage(job.name, job.jobType),
    );
  } catch (err: unknown) {
    // The reclaim path already closed this run out and told the operator.
    if (reclaimed) return;
    const message = err instanceof Error ? err.message : String(err);
    const isCancelled = message === "Job cancelled";
    if (logId !== undefined) {
      const detail = detailLogs.length ? JSON.stringify(detailLogs) : null;
      db.prepare(
        "UPDATE job_logs SET status = 'failed', message = ?, detail = ? WHERE id = ?",
      ).run(isCancelled ? "Cancelled" : message, detail, logId);
    }
    console.error(`[scheduler] "${job.name}" failed:`, message);
    if (!isCancelled) {
      void notifyJobEvent(
        "failed",
        buildFailureMessage(job.name, job.jobType, message),
      );
    }
  } finally {
    clearTimeout(runTimer);
    clearTimeout(reclaimTimer);
    clearTimeout(operatorGraceTimer);
    if (!isManual && !shouldReschedule) {
      const entry = schedule.get(job.id);
      if (entry && entry.nextRun.getTime() <= Date.now()) {
        // Keep next_run_at owed, but let the next eligible scan replace this
        // fired timer even if it never observed the temporary disablement.
        clearTimeout(entry.timer);
        schedule.delete(job.id);
      }
    }
    // A run that ended after the limit expired still owes a verdict, a slot and a
    // re-arm; if it settled early, this happens now instead of at the grace deadline.
    if (reclaimed) closeReclaimedRun(`was stopped after ${maxRunMinutes} min`);
    releaseSlotOnce();
    rearmDeferredRun();
    if (logId !== undefined) {
      unregisterJob(Number(logId));
      clearLiveDetail(Number(logId));
      runningRuns.delete(Number(logId));
    }
    // Only re-arm the timer if the job still exists and is enabled — a job
    // disabled or deleted mid-run must not reschedule itself (refreshJobs is
    // the authority and would otherwise not catch it before the next fire).
    // A reclaimed run already armed the next one; arming again would move it.
    if (shouldReschedule && !reclaimed && jobEnabled(job.id)) {
      scheduleOne(job, account, {
        daysAhead: resolveRunEveryDays(
          job.id,
          job.runEveryDays ?? 1,
          job.runEveryDaysMax,
        ),
      });
    }
  }
}

/** Whether the job still exists and is switched on. */
function jobEnabled(jobId: number): boolean {
  const row = db
    .prepare("SELECT enabled, retired FROM jobs WHERE id = ?")
    .get(jobId) as { enabled: number; retired: string | null } | undefined;
  return Boolean(row?.enabled && !row.retired);
}

type ScheduleOptions = {
  /** Days to push a freshly picked run out by. */
  daysAhead?: number;
  /** An exact moment to run at, used for a run owed from before a restart. */
  at?: DateTime;
  /** Honour a time already stored on the job. Off when the schedule changed. */
  useStored?: boolean;
};

/**
 * The run this job was already given, provided that moment has not passed. Writing
 * the picked time back to the job is what keeps a restart from re-rolling the whole
 * schedule: without it a job that has not succeeded yet has nothing to recompute
 * from, so every job lands on the same day.
 */
function pendingStoredRun(jobId: number): DateTime | null {
  const row = db
    .prepare("SELECT next_run_at FROM jobs WHERE id = ?")
    .get(jobId) as { next_run_at: string | null } | undefined;
  if (!row?.next_run_at) return null;
  const at = DateTime.fromISO(row.next_run_at, { zone: "utc" });
  return at.isValid && at > DateTime.now() ? at : null;
}

/** Arms the timer for one job and records the moment it will fire. */
function armRun(
  job: Job,
  account: TgAccount | null,
  timezone: string,
  nextRun: DateTime,
): void {
  const delayMs = Math.max(0, nextRun.toMillis() - Date.now());

  let timer!: ReturnType<typeof setTimeout>;
  armLongTimeout(
    delayMs,
    () => executeJob(job, account),
    (t) => {
      timer = t;
      const entry = schedule.get(job.id);
      if (entry) entry.timer = t;
    },
  );
  schedule.set(job.id, {
    job,
    account,
    timezone,
    nextRun: nextRun.toJSDate(),
    timer,
  });
  db.prepare("UPDATE jobs SET next_run_at = ? WHERE id = ?").run(
    nextRun.toUTC().toISO(),
    job.id,
  );

  console.log(
    `[scheduler] "${job.name}" next run: ${nextRun.toISO()} (in ${Math.round(delayMs / 60_000)} min)`,
  );
}

function scheduleOne(
  job: Job,
  account: TgAccount | null,
  options: ScheduleOptions = {},
): void {
  const { daysAhead = 0, at, useStored = true } = options;
  const existing = schedule.get(job.id);
  if (existing) clearTimeout(existing.timer);

  // Stagger away from every other job's slot so runs don't pile into the
  // same minute (issue #10)
  const occupied = Array.from(schedule.values())
    .filter((entry) => entry.job.id !== job.id)
    .map((entry) => entry.nextRun.getTime());

  const timezone = resolveJobTimezone(job.timezone);
  const nextRun =
    at ??
    (useStored ? pendingStoredRun(job.id) : null) ??
    pickNextRun(
      job.scheduleWindowStart,
      job.scheduleWindowEnd,
      timezone,
      daysAhead,
      { occupied, gapMinutes: getScheduleGapMinutes() },
    );
  armRun(job, account, timezone, nextRun);
}

/**
 * A run whose moment passed while the process was down is owed rather than lost:
 * it is armed a few seconds out, staggered clear of the other jobs, instead of
 * being pushed to the next window. Nothing is made up for a job that has already
 * succeeded since that moment.
 */
function catchUpMissedRun(
  job: Job,
  account: TgAccount | null,
  timezone: string,
): boolean {
  const row = db
    .prepare("SELECT next_run_at, last_success_at FROM jobs WHERE id = ?")
    .get(job.id) as
    | { next_run_at: string | null; last_success_at: string | null }
    | undefined;
  if (!row?.next_run_at) return false;
  const stored = DateTime.fromISO(row.next_run_at, { zone: "utc" });
  if (!stored.isValid || stored > DateTime.now()) return false;
  if (row.last_success_at && Date.parse(row.last_success_at) >= stored.toMillis())
    return false;

  armRun(job, account, timezone, catchUpTime());
  console.log(
    `[scheduler] "${job.name}" missed its ${stored.toISO()} run while the server was down; running it now`,
  );
  return true;
}

/** A moment a few seconds out that does not crowd another job's run. */
function catchUpTime(): DateTime {
  const gapMinutes = getScheduleGapMinutes();
  const gapMs = gapMinutes * 60_000;
  const occupied = Array.from(schedule.values()).map((entry) =>
    entry.nextRun.getTime(),
  );
  let at = DateTime.now().plus({ milliseconds: CATCH_UP_DELAY_MS });
  for (let i = 0; i < 20; i++) {
    if (gapMs <= 0 || occupied.every((slot) => Math.abs(slot - at.toMillis()) >= gapMs))
      return at;
    at = at.plus({ minutes: gapMinutes });
  }
  return at;
}

function refreshJobs(): void {
  const eligible = loadEligibleJobs();
  const eligibleIds = new Set(eligible.map((e) => e.job.id));

  // Remove jobs no longer eligible
  for (const [id, entry] of schedule) {
    if (!eligibleIds.has(id)) {
      clearTimeout(entry.timer);
      schedule.delete(id);
      console.log(`[scheduler] Unscheduled job ${id}`);
    }
  }

  const dailyCheckOn = checkDailyRunEnabled();

  // Add newly eligible jobs, or re-schedule if config changed
  for (const { job, account } of eligible) {
    const existing = schedule.get(job.id);
    const resolvedTz = resolveJobTimezone(job.timezone);
    if (!existing) {
      // A run owed from before a restart takes precedence over picking a new time
      if (catchUpMissedRun(job, account, resolvedTz)) continue;
      const daysAhead = dailyCheckOn
        ? daysUntilNextRun(job.id, resolvedTz, job.runEveryDays ?? 1, job.runEveryDaysMax)
        : 0;
      scheduleOne(job, account, { daysAhead });
    } else {
      // Compare resolved timezones so a default_timezone change reschedules
      // jobs that follow the default
      const scheduleChanged =
        existing.job.scheduleWindowStart !== job.scheduleWindowStart ||
        existing.job.scheduleWindowEnd !== job.scheduleWindowEnd ||
        existing.timezone !== resolvedTz ||
        existing.job.botUsername !== job.botUsername ||
        existing.job.accountId !== job.accountId ||
        existing.job.runEveryDays !== job.runEveryDays ||
        existing.job.runEveryDaysMax !== job.runEveryDaysMax;
      if (scheduleChanged) {
        const daysAhead = dailyCheckOn
          ? daysUntilNextRun(job.id, resolvedTz, job.runEveryDays ?? 1, job.runEveryDaysMax)
          : 0;
        // The window, timezone or interval moved, so the stored moment was picked
        // against the old settings and has to be recomputed
        scheduleOne(job, account, { daysAhead, useStored: false });
      } else {
        // Keep the timer but update the stored snapshot so status reflects current settings
        schedule.set(job.id, { ...existing, job, account });
      }
    }
  }
}

export function refreshScheduler(): void {
  refreshJobs();
}

/** Deletes job logs older than the configured retention window. 0 keeps everything. */
export function purgeOldLogs(): void {
  const row = db
    .prepare("SELECT value FROM settings WHERE key = 'log_retention_days'")
    .get() as { value: string } | undefined;
  const days = Number(row?.value ?? 0);
  if (!Number.isFinite(days) || days <= 0) return;

  const cutoff = new Date(Date.now() - days * 86_400_000).toISOString();
  const { changes } = db
    .prepare("DELETE FROM job_logs WHERE ran_at < ? AND status != 'running'")
    .run(cutoff);
  if (changes > 0) {
    console.log(
      `[scheduler] Purged ${changes} job log(s) older than ${days} day(s)`,
    );
  }
}

/**
 * Mark any job_logs still in 'running' state as failed. On a fresh process
 * start nothing is actually running, so a leftover 'running' row means the
 * previous process was killed mid-run (e.g. during an upgrade), leaving the
 * log stuck and un-stoppable. (issue #18)
 */
export function reconcileOrphanedRuns(): void {
  const { changes } = db
    .prepare(
      "UPDATE job_logs SET status = 'failed', message = 'Interrupted by server restart' WHERE status = 'running'",
    )
    .run();
  if (changes > 0) {
    console.log(`[scheduler] Marked ${changes} interrupted run(s) as failed`);
  }
}

export function startScheduler(): void {
  console.log("[scheduler] Starting");
  reconcileOrphanedRuns();
  refreshJobs();
  // Re-check every 5 minutes to pick up new/changed jobs
  setInterval(refreshJobs, 5 * 60 * 1000);
  purgeOldLogs();
  // Retention sweep is cheap, so hourly keeps the table tidy without load
  setInterval(purgeOldLogs, 60 * 60 * 1000);
}

export function getSchedulerStatus(): Array<{
  jobId: number;
  jobName: string;
  jobType: string;
  nextRun: string;
}> {
  return Array.from(schedule.values()).map(({ job, nextRun }) => ({
    jobId: job.id,
    jobName: job.name,
    jobType: job.jobType,
    nextRun: nextRun.toISOString(),
  }));
}

/**
 * Drops a job's pending run and arms the one after it, which is how an operator calls off a
 * run they can see coming without disabling the job. The job keeps its schedule; only this
 * occurrence is given up, so the list shows it again on its next eligible day.
 */
export function skipNextRun(jobId: number): { ok: boolean; nextRun?: string } {
  const entry = schedule.get(jobId);
  if (!entry) return { ok: false };

  // Counted from the pending run's own day, not from today: that run may already be days out
  // (its window has passed today), and a day counted from today would land on or before it --
  // rescheduling the very run being called off, sometimes to an earlier minute.
  const pendingDay = DateTime.fromJSDate(entry.nextRun)
    .setZone(entry.timezone)
    .startOf("day");
  const today = DateTime.now().setZone(entry.timezone).startOf("day");
  const daysUntilPending = Math.max(0, Math.round(pendingDay.diff(today, "days").days));

  // Past that day, the next opportunity is one interval on -- one day for a daily job
  const interval = checkDailyRunEnabled()
    ? Math.max(
        1,
        resolveRunEveryDays(jobId, entry.job.runEveryDays ?? 1, entry.job.runEveryDaysMax),
      )
    : 1;
  const daysAhead = daysUntilPending + interval;

  // The stored moment is the run being called off, so it must not be honoured here
  scheduleOne(entry.job, entry.account, { daysAhead, useStored: false });
  const nextRun = schedule.get(jobId)?.nextRun.toISOString();
  console.log(`[scheduler] "${entry.job.name}" run skipped by operator; next run: ${nextRun}`);
  return { ok: true, nextRun };
}
