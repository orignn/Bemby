import { Router } from 'express';
import { db } from '../db/database';
import { cancelJob, isJobRunning, getLiveDetail, unregisterJob, clearLiveDetail } from '../jobs/cancellation';
import { forceStopRun, scheduleGraceForceStop } from '../scheduler';
import { parsePaging, textParam, escapeLike } from './list-query';

const router = Router();

/** Parses a positive integer query param, clamped to [1, max]. */
function parsePositiveInt(value: string | undefined, fallback: number, max: number): number {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(1, Math.floor(parsed)));
}

function parseNonNegativeInt(value: string | undefined, fallback: number): number {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.max(0, Math.floor(parsed));
}

function safeParseDetail(raw: string | null | undefined): unknown {
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

router.get('/:id', (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) {
    res.status(400).json({ error: 'Invalid log id' });
    return;
  }
  const row = db.prepare(`
    SELECT l.id, l.job_id, l.ran_at, l.status, l.message, l.detail,
           j.name AS job_name, j.job_type,
           a.name AS account_name
    FROM job_logs l
    LEFT JOIN jobs j ON l.job_id = j.id
    LEFT JOIN tg_accounts a ON j.account_id = a.id
    WHERE l.id = ?
  `).get(id) as any;
  if (!row) { res.status(404).json({ error: 'Not found' }); return; }
  const liveDetail = getLiveDetail(id);
  res.json({
    id: row.id,
    jobId: row.job_id,
    jobName: row.job_name,
    jobType: row.job_type ?? null,
    accountName: row.account_name,
    ranAt: row.ran_at,
    status: row.status,
    message: row.message,
    detail: liveDetail ?? safeParseDetail(row.detail),
  });
});

router.get('/', (req, res) => {
  const { jobId, limit, offset, showRetired = '0' } = req.query as Record<string, string>;
  const query = req.query as Record<string, unknown>;
  const paging = parsePaging(query);
  const search = textParam(query.search);
  const status = textParam(query.status);
  const jobType = textParam(query.jobType);

  const baseConditions: string[] = [];
  const baseParams: (string | number)[] = [];

  if (jobId) {
    const parsedJobId = Number(jobId);
    if (!Number.isInteger(parsedJobId) || parsedJobId <= 0) {
      res.status(400).json({ error: 'Invalid jobId' });
      return;
    }
    baseConditions.push('l.job_id = ?');
    baseParams.push(parsedJobId);
  }
  if (showRetired === '1') {
    baseConditions.push('l.retired = 1');
  } else {
    baseConditions.push('l.retired = 0');
  }
  if (jobType) {
    baseConditions.push('j.job_type = ?');
    baseParams.push(jobType);
  }
  if (search) {
    baseConditions.push(`(
      COALESCE(j.name, '') LIKE ? ESCAPE '\\'
      OR COALESCE(a.name, '') LIKE ? ESCAPE '\\'
      OR COALESCE(l.message, '') LIKE ? ESCAPE '\\'
    )`);
    const like = `%${escapeLike(search)}%`;
    baseParams.push(like, like, like);
  }

  const conditions = [...baseConditions];
  const params = [...baseParams];
  if (status) {
    conditions.push('l.status = ?');
    params.push(status);
  }

  const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
  const summaryWhere = baseConditions.length ? `WHERE ${baseConditions.join(' AND ')}` : '';
  const baseSql = `
    FROM job_logs l
    LEFT JOIN jobs j ON l.job_id = j.id
    LEFT JOIN tg_accounts a ON j.account_id = a.id
    ${where}
  `;
  const summarySql = `
    SELECT
      COUNT(*) AS total,
      SUM(CASE WHEN l.status = 'success' THEN 1 ELSE 0 END) AS success,
      SUM(CASE WHEN l.status = 'failed' THEN 1 ELSE 0 END) AS failed,
      SUM(CASE WHEN l.status = 'running' THEN 1 ELSE 0 END) AS running
    FROM job_logs l
    LEFT JOIN jobs j ON l.job_id = j.id
    LEFT JOIN tg_accounts a ON j.account_id = a.id
    ${summaryWhere}
  `;
  const selectSql = `
    SELECT l.id, l.job_id, l.ran_at, l.status, l.message, l.retired,
           j.name AS job_name, j.job_type,
           a.name AS account_name
    ${baseSql}
    ORDER BY l.ran_at DESC
    LIMIT ? OFFSET ?
  `;
  const toJson = (r: any) => ({
    id: r.id,
    jobId: r.job_id,
    jobName: r.job_name,
    jobType: r.job_type ?? null,
    accountName: r.account_name,
    ranAt: r.ran_at,
    status: r.status,
    message: r.message,
    retired: r.retired === 1,
  });

  if (!paging) {
    // Legacy limit/offset shape
    const parsedLimit = parsePositiveInt(limit, 50, 200);
    const parsedOffset = parseNonNegativeInt(offset, 0);
    const rows = db.prepare(selectSql).all(...params, parsedLimit, parsedOffset) as any[];
    res.json(rows.map(toJson));
    return;
  }

  const totalRow = db.prepare(`SELECT COUNT(*) AS total ${baseSql}`).get(...params) as { total: number };
  const summaryRow = db.prepare(summarySql).get(...baseParams) as {
    total: number;
    success: number | null;
    failed: number | null;
    running: number | null;
  };
  const rows = db.prepare(selectSql).all(...params, paging.limit, paging.offset) as any[];

  res.json({
    items: rows.map(toJson),
    total: totalRow.total,
    page: paging.page,
    pageSize: paging.pageSize,
    summary: {
      total: summaryRow.total ?? 0,
      success: summaryRow.success ?? 0,
      failed: summaryRow.failed ?? 0,
      running: summaryRow.running ?? 0,
    },
  });
});

router.patch('/:id/retire', (req, res) => {
  const id = Number(req.params.id);
  const row = db.prepare('SELECT retired FROM job_logs WHERE id = ?').get(id) as { retired: number } | undefined;
  if (!row) { res.status(404).json({ error: 'Not found' }); return; }
  const newVal = row.retired ? 0 : 1;
  db.prepare('UPDATE job_logs SET retired = ? WHERE id = ?').run(newVal, id);
  res.json({ retired: newVal === 1 });
});

router.delete('/retired', (_req, res) => {
  const result = db.prepare("DELETE FROM job_logs WHERE retired = 1 AND status != 'running'").run();
  res.json({ deleted: result.changes });
});

router.delete('/:id', (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) {
    res.status(400).json({ error: 'Invalid log id' });
    return;
  }
  const row = db.prepare('SELECT status, retired FROM job_logs WHERE id = ?').get(id) as
    | { status: string; retired: number }
    | undefined;
  if (!row) { res.status(404).json({ error: 'Not found' }); return; }
  if (row.status === 'running') {
    res.status(409).json({ error: 'Cannot delete a running log' });
    return;
  }
  if (row.retired !== 1) {
    res.status(409).json({ error: 'Only retired logs can be permanently deleted' });
    return;
  }
  db.prepare('DELETE FROM job_logs WHERE id = ?').run(id);
  res.json({ deleted: true });
});

router.post('/:id/cancel', (req, res) => {
  const logId = Number(req.params.id);
  const force = req.query.force === '1' || Boolean((req.body as { force?: boolean } | undefined)?.force);

  if (force) {
    if (forceStopRun(logId)) {
      res.json({ message: 'Force stopped', status: 'failed' });
      return;
    }
    if (isJobRunning(logId)) {
      cancelJob(logId);
      unregisterJob(logId);
      clearLiveDetail(logId);
      db.prepare("UPDATE job_logs SET status = 'failed', message = 'Force stopped' WHERE id = ? AND status = 'running'").run(logId);
      res.json({ message: 'Force stopped', status: 'failed' });
      return;
    }
  } else if (isJobRunning(logId)) {
    cancelJob(logId);
    // Arm a short grace timer so a run stuck in I/O that ignores AbortSignal
    // is force-reclaimed automatically instead of staying 'running' forever.
    scheduleGraceForceStop(logId);
    res.json({ message: 'Cancel signal sent', status: 'running' });
    return;
  }

  // No live process: the row is likely orphaned after a restart. Force-mark a
  // stuck 'running' row as failed so it can be cleared from the UI. (issue #18)
  const row = db.prepare('SELECT status FROM job_logs WHERE id = ?').get(logId) as
    | { status: string }
    | undefined;
  if (!row) { res.status(404).json({ error: 'Not found' }); return; }
  if (row.status !== 'running') {
    res.status(404).json({ error: 'No running job found for this log entry' });
    return;
  }
  db.prepare("UPDATE job_logs SET status = 'failed', message = 'Force stopped' WHERE id = ?").run(logId);
  res.json({ message: 'Force stopped', status: 'failed' });
});

export default router;
