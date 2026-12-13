import { Router } from 'express';
import { getSchedulerStatus, skipNextRun, getRunSlots } from '../scheduler';
import { memoryReport } from '../monitor/memory';

const router = Router();

router.get('/', (req, res) => {
  res.json(getSchedulerStatus());
});

// Which runs hold the two slots and which are queued behind them. An idle-looking
// panel with every job silent is this list, and it says which run is the reason.
router.get('/slots', (req, res) => {
  res.json(getRunSlots());
});

// POST /skip/:jobId -- give up the pending run and arm the one after it. The job keeps its
// schedule; this is calling off one occurrence, not disabling anything.
router.post('/skip/:jobId', (req, res) => {
  const jobId = Number(req.params.jobId);
  if (!Number.isInteger(jobId) || jobId <= 0) {
    res.status(400).json({ error: 'Invalid job id' });
    return;
  }
  const result = skipNextRun(jobId);
  if (!result.ok) {
    res.status(404).json({ error: 'That job has no scheduled run' });
    return;
  }
  res.json(result);
});

// Separate path so the schedule list above keeps returning a bare array
router.get('/memory', (req, res) => {
  res.json(memoryReport());
});

export default router;
