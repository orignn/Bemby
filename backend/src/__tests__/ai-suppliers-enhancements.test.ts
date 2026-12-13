import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import express from 'express';
import http from 'node:http';
import { db } from '../db/database';
import aiSuppliersRouter from '../routes/ai-suppliers';

function createApp() {
  const app = express();
  app.use(express.json());
  app.use('/api/ai-suppliers', aiSuppliersRouter);
  return app;
}

async function reqJson(
  server: http.Server,
  method: string,
  path: string,
  body?: unknown,
): Promise<{ status: number; data: any }> {
  const addr = server.address() as { port: number };
  const res = await fetch(`http://127.0.0.1:${addr.port}${path}`, {
    method,
    headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, data: await res.json() };
}

describe('ai-suppliers enhancements', () => {
  let server: http.Server;

  beforeEach(async () => {
    db.prepare('DELETE FROM ai_models').run();
    db.prepare('DELETE FROM ai_suppliers').run();
    server = await new Promise<http.Server>((resolve) => {
      const s = createApp().listen(0, '127.0.0.1', () => resolve(s));
    });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it('normalises base_url, persists proxy_id, and allows keys containing asterisks', async () => {
    const created = await reqJson(server, 'POST', '/api/ai-suppliers', {
      name: 'MyAI',
      base_url: 'https://api.example.com/v1/chat/completions/',
      api_key: 'sk-orig-12345678',
      timeout_ms: 15000,
      proxy_id: 'px-1',
    });
    expect(created.status).toBe(200);
    expect(created.data.base_url).toBe('https://api.example.com/v1');
    expect(created.data.proxy_id).toBe('px-1');

    // Sending back the exact masked key keeps the stored key
    const kept = await reqJson(server, 'PUT', `/api/ai-suppliers/${created.data.id}`, {
      api_key: created.data.api_key,
      proxy_id: '',
    });
    expect(kept.status).toBe(200);
    expect(kept.data.proxy_id).toBeNull();
    const rowAfterKeep = db
      .prepare('SELECT api_key FROM ai_suppliers WHERE id = ?')
      .get(created.data.id) as { api_key: string };
    expect(rowAfterKeep.api_key).toBe('sk-orig-12345678');

    // Sending a genuinely new key that contains '*' updates the stored key
    await reqJson(server, 'PUT', `/api/ai-suppliers/${created.data.id}`, {
      api_key: 'sk-new*key-9999',
    });
    const rowAfterNew = db
      .prepare('SELECT api_key FROM ai_suppliers WHERE id = ?')
      .get(created.data.id) as { api_key: string };
    expect(rowAfterNew.api_key).toBe('sk-new*key-9999');
  });

  it('supports vision test payload, returns latencyMs, and extracts upstream error message', async () => {
    const origFetch = globalThis.fetch;
    let capturedBody: any;
    let capturedUrl = '';
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input: any, init?: any) => {
      const url = typeof input === 'string' ? input : input.url;
      if (url.startsWith('http://127.0.0.1:')) return origFetch(input, init);
      capturedUrl = url;
      capturedBody = JSON.parse(init.body);
      return new Response(JSON.stringify({ choices: [{ message: { content: 'OK' } }] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    });

    const okRes = await reqJson(server, 'POST', '/api/ai-suppliers/test', {
      base_url: 'https://api.example.com/v1/chat/completions',
      api_key: 'sk-test-key',
      model: 'gpt-4o-mini',
      vision: true,
    });
    expect(okRes.status).toBe(200);
    expect(okRes.data.ok).toBe(true);
    expect(typeof okRes.data.latencyMs).toBe('number');
    expect(capturedUrl).toBe('https://api.example.com/v1/chat/completions');
    expect(capturedBody.max_tokens).toBe(16);
    expect(capturedBody.messages[0].content[0].type).toBe('image_url');

    // Error extraction
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input: any, init?: any) => {
      const url = typeof input === 'string' ? input : input.url;
      if (url.startsWith('http://127.0.0.1:')) return origFetch(input, init);
      return new Response(JSON.stringify({ error: { message: 'Model does not support images' } }), {
        status: 400,
        headers: { 'Content-Type': 'application/json' },
      });
    });
    const errRes = await reqJson(server, 'POST', '/api/ai-suppliers/test', {
      base_url: 'https://api.example.com/v1',
      api_key: 'sk-test-key',
      model: 'text-only',
      vision: true,
    });
    expect(errRes.status).toBe(502);
    expect(errRes.data.ok).toBe(false);
    expect(errRes.data.error).toBe('Model does not support images');
  });
});
