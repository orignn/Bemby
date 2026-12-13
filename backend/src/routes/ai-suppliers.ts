import { Router } from 'express';
import { db } from '../db/database';
import { aiFetch, normaliseAiBaseUrl } from '../jobs/checkin';

const router = Router();

// Minimal valid 1x1 transparent PNG used to verify vision/multimodal support.
const VISION_TEST_PNG =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';

type SupplierRow = { id: number; name: string; base_url: string; api_key: string; timeout_ms: number; proxy_id?: string | null };
type ModelRow    = { id: number; supplier_id: number; model_id: string; label: string | null };

function extractErrorDetail(raw: string): string {
  try {
    const j = JSON.parse(raw) as {
      error?: { message?: string } | string;
      message?: string;
      msg?: string;
      displayMsg?: { zh?: string; en?: string };
    };
    if (typeof j?.error === 'string' && j.error) return j.error.slice(0, 300);
    if (typeof j?.error === 'object' && j.error?.message) return j.error.message.slice(0, 300);
    if (typeof j?.message === 'string' && j.message) return j.message.slice(0, 300);
    if (j?.displayMsg?.zh && j?.msg) return `${j.displayMsg.zh} (${j.msg})`.slice(0, 300);
    if (j?.displayMsg?.zh) return j.displayMsg.zh.slice(0, 300);
    if (typeof j?.msg === 'string' && j.msg) return j.msg.slice(0, 300);
  } catch { /* keep raw slice */ }
  return raw.slice(0, 300);
}

/** Removes the pinned-default setting when its ai_models row no longer exists. */
function clearDanglingDefaultModel() {
  const pinned = db.prepare("SELECT value FROM settings WHERE key = 'ai_default_model_id'").get() as { value: string } | undefined;
  if (!pinned) return;
  if (!db.prepare('SELECT id FROM ai_models WHERE id = ?').get(Number(pinned.value))) {
    db.prepare("DELETE FROM settings WHERE key = 'ai_default_model_id'").run();
  }
}

const maskKey = (key: string) => {
  if (!key) return '';
  if (key.length <= 8) return '*'.repeat(key.length);
  return key.slice(0, 4) + '*'.repeat(key.length - 8) + key.slice(-4);
};

function listAll() {
  const suppliers = db.prepare('SELECT * FROM ai_suppliers ORDER BY id').all() as SupplierRow[];
  const models    = db.prepare('SELECT * FROM ai_models ORDER BY id').all() as ModelRow[];
  return suppliers.map(s => ({ ...s, api_key: maskKey(s.api_key), models: models.filter(m => m.supplier_id === s.id) }));
}

function getSupplier(id?: number): SupplierRow | undefined {
  if (!id || Number.isNaN(id)) return undefined;
  return db.prepare('SELECT * FROM ai_suppliers WHERE id = ?').get(id) as SupplierRow | undefined;
}

function getFirstSupplierModel(supplierId?: number): string {
  if (!supplierId || Number.isNaN(supplierId)) return '';
  return (db.prepare('SELECT model_id FROM ai_models WHERE supplier_id = ? ORDER BY id LIMIT 1').get(supplierId) as { model_id: string } | undefined)?.model_id ?? '';
}

function modelIds(payload: any): string[] {
  const data = Array.isArray(payload?.data) ? payload.data : [];
  return data
    .map((model: any) => typeof model?.id === 'string' ? model.id : '')
    .filter(Boolean);
}

router.get('/', (_req, res) => {
  res.json(listAll());
});

router.post('/', (req, res) => {
  const { name, base_url, api_key = '', timeout_ms = 25000, proxy_id } = req.body as Partial<SupplierRow>;
  if (!name?.trim() || !base_url?.trim()) {
    res.status(400).json({ error: 'name and base_url are required' });
    return;
  }
  const { lastInsertRowid } = db.prepare(
    'INSERT INTO ai_suppliers (name, base_url, api_key, timeout_ms, proxy_id) VALUES (?, ?, ?, ?, ?)'
  ).run(name.trim(), normaliseAiBaseUrl(base_url), (api_key ?? '').trim(), Number(timeout_ms), proxy_id?.trim() || null);
  const created = db.prepare('SELECT * FROM ai_suppliers WHERE id = ?').get(lastInsertRowid) as SupplierRow;
  res.json({ ...created, api_key: maskKey(created.api_key) });
});

router.put('/:id', (req, res) => {
  const id = Number(req.params.id);
  const existing = db.prepare('SELECT * FROM ai_suppliers WHERE id = ?').get(id) as SupplierRow | undefined;
  if (!existing) { res.status(404).json({ error: 'Supplier not found' }); return; }

  const { name, base_url, api_key, timeout_ms, proxy_id } = req.body as Partial<SupplierRow>;
  const keepExistingKey =
    api_key === undefined ||
    api_key.trim() === '' ||
    api_key.trim() === maskKey(existing.api_key);
  db.prepare('UPDATE ai_suppliers SET name = ?, base_url = ?, api_key = ?, timeout_ms = ?, proxy_id = ? WHERE id = ?').run(
    name?.trim() ?? existing.name,
    base_url?.trim() ? normaliseAiBaseUrl(base_url) : existing.base_url,
    keepExistingKey ? existing.api_key : api_key.trim(),
    timeout_ms !== undefined ? Number(timeout_ms) : existing.timeout_ms,
    proxy_id !== undefined ? (proxy_id?.trim() || null) : (existing.proxy_id ?? null),
    id,
  );
  const updated = db.prepare('SELECT * FROM ai_suppliers WHERE id = ?').get(id) as SupplierRow;
  res.json({ ...updated, api_key: maskKey(updated.api_key) });
});

router.delete('/:id', (req, res) => {
  db.prepare('DELETE FROM ai_suppliers WHERE id = ?').run(Number(req.params.id));
  clearDanglingDefaultModel();
  res.json({ ok: true });
});

router.post('/:id/models', (req, res) => {
  const supplierId = Number(req.params.id);
  const { model_id, label } = req.body as { model_id?: string; label?: string };
  if (!model_id?.trim()) { res.status(400).json({ error: 'model_id is required' }); return; }
  if (!db.prepare('SELECT id FROM ai_suppliers WHERE id = ?').get(supplierId)) {
    res.status(404).json({ error: 'Supplier not found' }); return;
  }
  const { lastInsertRowid } = db.prepare(
    'INSERT INTO ai_models (supplier_id, model_id, label) VALUES (?, ?, ?)'
  ).run(supplierId, model_id.trim(), label?.trim() || null);
  res.json(db.prepare('SELECT * FROM ai_models WHERE id = ?').get(lastInsertRowid));
});

router.delete('/:id/models/:modelId', (req, res) => {
  db.prepare('DELETE FROM ai_models WHERE id = ?').run(Number(req.params.modelId));
  clearDanglingDefaultModel();
  res.json({ ok: true });
});


// Test connectivity to an AI provider. Without a model, it validates /models;
// with a model (or vision=true), it sends a tiny chat completion request for end-to-end latency.
router.post('/test', async (req, res) => {
  const { supplier_id, base_url, api_key, timeout_ms, model, proxy_id, vision } = req.body as {
    supplier_id?: number; base_url?: string; api_key?: string; timeout_ms?: number; model?: string; proxy_id?: string | null; vision?: boolean;
  };
  const supplier = getSupplier(Number(supplier_id));
  const resolvedBaseUrl = normaliseAiBaseUrl(base_url?.trim() || supplier?.base_url || '');
  const useStoredKey =
    api_key === undefined ||
    api_key.trim() === '' ||
    (supplier != null && api_key.trim() === maskKey(supplier.api_key));
  const resolvedKey = useStoredKey ? (supplier?.api_key || '') : api_key.trim();
  const resolvedTimeout = Number(timeout_ms ?? supplier?.timeout_ms ?? 25000);
  const resolvedProxyId = proxy_id !== undefined ? (proxy_id?.trim() || null) : (supplier?.proxy_id ?? null);
  const explicitModel = model?.trim();
  const resolvedModel = explicitModel || getFirstSupplierModel(supplier?.id);

  if (!resolvedBaseUrl) { res.status(400).json({ ok: false, error: 'base_url is required' }); return; }
  if (!resolvedKey) { res.status(400).json({ ok: false, error: 'api_key is required' }); return; }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), resolvedTimeout);
  const startedAt = Date.now();
  try {
    if (!explicitModel && !vision) {
      const r = await aiFetch(`${resolvedBaseUrl}/models`, {
        headers: { Authorization: `Bearer ${resolvedKey}` },
        signal: controller.signal,
      }, resolvedProxyId);
      const body = await r.text();
      const latencyMs = Date.now() - startedAt;
      res.status(r.ok ? 200 : 502).json({
        ok: r.ok,
        status: r.status,
        latencyMs,
        ...(r.ok ? { body: body.slice(0, 300) } : { error: extractErrorDetail(body), body: body.slice(0, 300) }),
      });
      return;
    }

    if (!resolvedModel) { res.status(400).json({ ok: false, error: 'model is required' }); return; }
    const content = vision
      ? [
          { type: 'image_url', image_url: { url: VISION_TEST_PNG } },
          { type: 'text', text: 'Reply with OK' },
        ]
      : 'ping';
    const r = await aiFetch(`${resolvedBaseUrl}/chat/completions`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${resolvedKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: resolvedModel, messages: [{ role: 'user', content }], max_tokens: 16 }),
      signal: controller.signal,
    }, resolvedProxyId);
    const body = await r.text();
    const latencyMs = Date.now() - startedAt;
    res.status(r.ok ? 200 : 502).json({
      ok: r.ok,
      status: r.status,
      latencyMs,
      ...(r.ok ? { body: body.slice(0, 300) } : { error: extractErrorDetail(body), body: body.slice(0, 300) }),
    });
  } catch (err: any) {
    res.status(502).json({
      ok: false,
      latencyMs: Date.now() - startedAt,
      error: err?.name === 'AbortError' ? 'Request timed out' : (err?.message ?? String(err)),
    });
  } finally {
    clearTimeout(timer);
  }
});

router.get('/:id/available-models', async (req, res) => {
  const supplier = getSupplier(Number(req.params.id));
  if (!supplier) { res.status(404).json({ error: 'Supplier not found' }); return; }
  if (!supplier.api_key) { res.status(400).json({ error: 'api_key is required' }); return; }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), supplier.timeout_ms);
  try {
    const r = await aiFetch(`${normaliseAiBaseUrl(supplier.base_url)}/models`, {
      headers: { Authorization: `Bearer ${supplier.api_key}` },
      signal: controller.signal,
    }, supplier.proxy_id);
    if (!r.ok) { res.status(502).json({ error: `Provider returned HTTP ${r.status}` }); return; }
    res.json({ models: modelIds(await r.json()) });
  } catch (err: any) {
    res.status(502).json({ error: err?.name === 'AbortError' ? 'Request timed out' : (err?.message ?? String(err)) });
  } finally {
    clearTimeout(timer);
  }
});

router.post('/models', async (req, res) => {
  const { base_url, api_key, timeout_ms, proxy_id } = req.body as {
    base_url?: string; api_key?: string; timeout_ms?: number; proxy_id?: string | null;
  };
  if (!base_url?.trim()) { res.status(400).json({ error: 'base_url is required' }); return; }
  if (!api_key?.trim()) { res.status(400).json({ error: 'api_key is required' }); return; }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Number(timeout_ms ?? 25000));
  try {
    const r = await aiFetch(`${normaliseAiBaseUrl(base_url)}/models`, {
      headers: { Authorization: `Bearer ${api_key}` },
      signal: controller.signal,
    }, proxy_id);
    if (!r.ok) { res.status(502).json({ error: `Provider returned HTTP ${r.status}` }); return; }
    res.json({ models: modelIds(await r.json()) });
  } catch (err: any) {
    res.status(502).json({ error: err?.name === 'AbortError' ? 'Request timed out' : (err?.message ?? String(err)) });
  } finally {
    clearTimeout(timer);
  }
});

export default router;
