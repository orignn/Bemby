let testDb!: InstanceType<typeof Database>;

const mockCancelJob = vi.fn();
const mockIsJobRunning = vi.fn().mockReturnValue(false);
const mockUnregisterJob = vi.fn();
const mockClearLiveDetail = vi.fn();
const mockForceStopRun = vi.fn().mockReturnValue(false);
const mockScheduleGraceForceStop = vi.fn().mockReturnValue(false);

vi.mock("../db/database", () => ({
  get db() {
    return testDb;
  },
}));
vi.mock("../jobs/cancellation", () => ({
  cancelJob: (...args: unknown[]) => mockCancelJob(...args),
  isJobRunning: (...args: unknown[]) => mockIsJobRunning(...args),
  getLiveDetail: vi.fn().mockReturnValue(null),
  unregisterJob: (...args: unknown[]) => mockUnregisterJob(...args),
  clearLiveDetail: (...args: unknown[]) => mockClearLiveDetail(...args),
}));
vi.mock("../scheduler", () => ({
  forceStopRun: (...args: unknown[]) => mockForceStopRun(...args),
  scheduleGraceForceStop: (...args: unknown[]) => mockScheduleGraceForceStop(...args),
}));

import { describe, it, expect, vi, beforeEach } from "vitest";
import Database from "better-sqlite3";
import logsRouter from "../routes/logs";

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS tg_accounts (
    id   INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL DEFAULT ''
  );
  CREATE TABLE IF NOT EXISTS jobs (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    name       TEXT NOT NULL DEFAULT 'Job',
    job_type   TEXT NOT NULL DEFAULT 'checkin',
    account_id INTEGER
  );
  CREATE TABLE IF NOT EXISTS job_logs (
    id      INTEGER PRIMARY KEY AUTOINCREMENT,
    job_id  INTEGER NOT NULL,
    ran_at  TEXT    NOT NULL,
    status  TEXT    NOT NULL,
    message TEXT,
    detail  TEXT,
    retired INTEGER NOT NULL DEFAULT 0
  );
`;

function routeHandler(method: string, path: string) {
  const layer = (logsRouter as any).stack.find(
    (l: any) => l.route?.path === path && l.route.methods[method],
  );
  if (!layer) throw new Error(`No ${method.toUpperCase()} ${path} route registered`);
  return layer.route.stack[0].handle as (req: any, res: any) => void;
}

function makeRes() {
  const res: any = { statusCode: 200, body: undefined };
  res.status = (code: number) => {
    res.statusCode = code;
    return res;
  };
  res.json = (body: any) => {
    res.body = body;
    return res;
  };
  return res;
}

function insertLog(status: string, retired = 0): number {
  const res = testDb
    .prepare(
      "INSERT INTO job_logs (job_id, ran_at, status, message, retired) VALUES (1, '2026-12-14T00:00:00Z', ?, 'msg', ?)",
    )
    .run(status, retired);
  return Number(res.lastInsertRowid);
}

beforeEach(() => {
  vi.clearAllMocks();
  mockIsJobRunning.mockReturnValue(false);
  mockForceStopRun.mockReturnValue(false);
  mockScheduleGraceForceStop.mockReturnValue(false);
  testDb = new Database(":memory:");
  testDb.exec(SCHEMA);
  testDb.prepare("INSERT INTO jobs (id, name) VALUES (1, 'Job A')").run();
});

describe("DELETE /logs/:id and DELETE /logs/retired", () => {
  it("refuses to permanently delete a non-retired log", () => {
    const id = insertLog("failed", 0);
    const res = makeRes();
    routeHandler("delete", "/:id")({ params: { id: String(id) } }, res);
    expect(res.statusCode).toBe(409);
    const exists = testDb.prepare("SELECT id FROM job_logs WHERE id = ?").get(id);
    expect(exists).toBeTruthy();
  });

  it("refuses to permanently delete a running log even if marked retired", () => {
    const id = insertLog("running", 1);
    const res = makeRes();
    routeHandler("delete", "/:id")({ params: { id: String(id) } }, res);
    expect(res.statusCode).toBe(409);
  });

  it("permanently deletes a retired non-running log", () => {
    const id = insertLog("failed", 1);
    const res = makeRes();
    routeHandler("delete", "/:id")({ params: { id: String(id) } }, res);
    expect(res.statusCode).toBe(200);
    expect(res.body).toEqual({ deleted: true });
    const exists = testDb.prepare("SELECT id FROM job_logs WHERE id = ?").get(id);
    expect(exists).toBeUndefined();
  });

  it("clears all retired non-running logs while preserving active and running logs", () => {
    const keepActive = insertLog("success", 0);
    const keepRunning = insertLog("running", 1);
    insertLog("failed", 1);
    insertLog("success", 1);

    const res = makeRes();
    routeHandler("delete", "/retired")({}, res);
    expect(res.statusCode).toBe(200);
    expect(res.body).toEqual({ deleted: 2 });

    const remaining = testDb.prepare("SELECT id FROM job_logs ORDER BY id").all() as Array<{ id: number }>;
    expect(remaining.map((r) => r.id)).toEqual([keepActive, keepRunning]);
  });

  it("GET /logs with showRetired=1 returns only retired logs", () => {
    insertLog("success", 0);
    const retiredId = insertLog("failed", 1);

    const activeRes = makeRes();
    routeHandler("get", "/")({ query: { page: "1", pageSize: "50", showRetired: "0" } }, activeRes);
    expect(activeRes.statusCode).toBe(200);
    expect(activeRes.body.items).toHaveLength(1);
    expect(activeRes.body.items[0].retired).toBe(false);

    const retiredRes = makeRes();
    routeHandler("get", "/")({ query: { page: "1", pageSize: "50", showRetired: "1" } }, retiredRes);
    expect(retiredRes.statusCode).toBe(200);
    expect(retiredRes.body.items).toHaveLength(1);
    expect(retiredRes.body.items[0].id).toBe(retiredId);
    expect(retiredRes.body.items[0].retired).toBe(true);
  });
});

describe("POST /logs/:id/cancel force-stop and grace fallback", () => {
  it("sends cancel signal and arms grace force-stop for a live running job", () => {
    const id = insertLog("running", 0);
    mockIsJobRunning.mockReturnValue(true);
    mockScheduleGraceForceStop.mockReturnValue(true);

    const res = makeRes();
    routeHandler("post", "/:id/cancel")({ params: { id: String(id) }, query: {}, body: {} }, res);
    expect(res.statusCode).toBe(200);
    expect(res.body).toEqual({ message: "Cancel signal sent", status: "running" });
    expect(mockCancelJob).toHaveBeenCalledWith(id);
    expect(mockScheduleGraceForceStop).toHaveBeenCalledWith(id);
  });

  it("immediately invokes forceStopRun when force=true is requested", () => {
    const id = insertLog("running", 0);
    mockForceStopRun.mockReturnValue(true);

    const res = makeRes();
    routeHandler("post", "/:id/cancel")({ params: { id: String(id) }, query: {}, body: { force: true } }, res);
    expect(res.statusCode).toBe(200);
    expect(res.body).toEqual({ message: "Force stopped", status: "failed" });
    expect(mockForceStopRun).toHaveBeenCalledWith(id);
  });

  it("falls back to unregistering and marking DB row failed when force=true on an untracked live job", () => {
    const id = insertLog("running", 0);
    mockIsJobRunning.mockReturnValue(true);
    mockForceStopRun.mockReturnValue(false);

    const res = makeRes();
    routeHandler("post", "/:id/cancel")({ params: { id: String(id) }, query: { force: "1" }, body: {} }, res);
    expect(res.statusCode).toBe(200);
    expect(res.body).toEqual({ message: "Force stopped", status: "failed" });
    expect(mockCancelJob).toHaveBeenCalledWith(id);
    expect(mockUnregisterJob).toHaveBeenCalledWith(id);
    expect(mockClearLiveDetail).toHaveBeenCalledWith(id);

    const row = testDb.prepare("SELECT status, message FROM job_logs WHERE id = ?").get(id) as {
      status: string;
      message: string;
    };
    expect(row).toEqual({ status: "failed", message: "Force stopped" });
  });

  it("marks orphaned running DB rows as Force stopped", () => {
    const id = insertLog("running", 0);
    mockIsJobRunning.mockReturnValue(false);

    const res = makeRes();
    routeHandler("post", "/:id/cancel")({ params: { id: String(id) }, query: {}, body: {} }, res);
    expect(res.statusCode).toBe(200);
    expect(res.body).toEqual({ message: "Force stopped", status: "failed" });
    const row = testDb.prepare("SELECT status, message FROM job_logs WHERE id = ?").get(id) as {
      status: string;
      message: string;
    };
    expect(row).toEqual({ status: "failed", message: "Force stopped" });
  });
});
