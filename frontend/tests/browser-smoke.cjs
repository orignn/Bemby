// Run after `npm run build`: node tests/browser-smoke.cjs
// Real built UI in a real browser; API/Telegram are deliberately fake, never production.
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { createRequire } = require('node:module');
const backendRequire = createRequire(path.resolve(__dirname, '../../backend/package.json'));
const { chromium } = backendRequire('playwright-core');
const dist = path.resolve(__dirname, '../dist');
const claimsToken = (forced) => `fixture.${Buffer.from(JSON.stringify({ sub: 'admin', requirePasswordChange: forced })).toString('base64url')}.fixture`;
const account = (id) => ({ id, name: `Account ${id}`, phoneNumber: `fixture-${id}`, authStatus: 'authenticated', disabled: false });
const dialog = (chatId) => ({ chatId, name: `Chat ${chatId}`, type: 'user', unreadCount: 0, pinned: false, lastMessage: null });
const message = (id, text, fromMe = false) => ({ id, text, date: 1700000000, fromId: 'fixture-user', fromName: 'Fixture sender', fromMe, hasPhoto: false, hasDocument: false, hasSticker: false, replyToId: null, buttons: [] });
const json = (route, data, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(data) });

async function forceChange(browser, base, password, expired = false) {
  const context = await browser.newContext();
  const page = await context.newPage();
  let unlocked = false;
  let prematureLoads = 0;
  let changed;
  let protectedLoads = 0;
  await context.route('**/api/**', async (route) => {
    const req = route.request();
    const pathname = new URL(req.url()).pathname;
    if (pathname === '/api/auth/captcha') return json(route, { svg: '<svg/>', captchaToken: 'fixture' });
    if (pathname === '/api/auth/login') return json(route, { token: claimsToken(true), requirePasswordChange: true });
    if (pathname === '/api/auth/credentials') {
      changed = req.postDataJSON();
      assert.equal(changed.currentPassword, password);
      assert.equal(changed.newPassword, 'replacement-fixture');
      if (expired) return json(route, { code: 'SESSION_EXPIRED', error: 'Invalid or expired token' }, 401);
      unlocked = true;
      return json(route, { token: claimsToken(false) });
    }
    protectedLoads++;
    if (!unlocked) prematureLoads++;
    if (pathname === '/api/accounts') return json(route, new URL(req.url()).search ? { items: [], total: 0, page: 1, pageSize: 20 } : []);
    if (pathname === '/api/settings') return json(route, {});
    return json(route, []);
  });
  try {
    await page.goto(`${base}/login`);
    await page.locator('[autocomplete="username"]').fill('admin');
    await page.locator('.login-card [autocomplete="current-password"]').fill(password);
    await page.locator('.captcha-row + input').fill('fixture');
    await page.locator('.login-card button[type="submit"]').click();
    await page.locator('.force-pwd-card').waitFor();
    assert.equal(prematureLoads, 0);
    assert.equal(await page.locator('.main > *').count(), 0);
    await page.locator('.force-pwd-card [autocomplete="current-password"]').fill(password);
    await page.locator('.force-pwd-card [autocomplete="new-password"]').nth(0).fill('replacement-fixture');
    await page.locator('.force-pwd-card [autocomplete="new-password"]').nth(1).fill('replacement-fixture');
    await page.locator('.force-pwd-card .btn-primary').click();
    await page.locator('.force-pwd-card').waitFor({ state: 'detached' });
    assert.ok(changed);
    if (expired) {
      await page.waitForURL('**/login');
      await page.waitForFunction(() => localStorage.getItem('token') === null);
      await page.locator('.login-card').waitFor();
      assert.equal(protectedLoads, 0);
    } else {
      await page.waitForFunction(() => document.querySelector('.main')?.childElementCount > 0);
      assert.ok(protectedLoads > 0);
      assert.equal(prematureLoads, 0);
      assert.equal(await page.evaluate(() => localStorage.getItem('bemby:requirePasswordChange')), null);
    }
    console.log(`PASS browser forced password: ${expired ? 'expired session returns to login' : password === 'changeme' ? 'built-in default' : 'custom default'}; no premature protected requests`);
  } finally { await context.close(); }
}

async function messenger(browser, base) {
  const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
  await context.addInitScript((token) => {
    localStorage.setItem('token', token);
    localStorage.setItem('bemby:lastView', 'messenger');
  }, claimsToken(false));
  const page = await context.newPage();
  let sendCount = 0;
  const delivered = message(99, 'delivered despite lost response', true);
  await context.route('**/api/**', async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    const pathname = url.pathname;
    if (pathname === '/api/accounts') return json(route, [account(1), account(2)]);
    if (pathname === '/api/settings') return json(route, {});
    if (pathname === '/api/tg-client/media-ticket') return json(route, { ticket: 'fixture', expiresAt: Date.now() + 3600000 });
    if (/\/dialogs$/.test(pathname)) return json(route, [dialog('A'), dialog('B')]);
    if (/\/folders$/.test(pathname)) return json(route, []);
    if (/\/avatars$/.test(pathname)) return json(route, {});
    if (/\/pinned$/.test(pathname)) return json(route, null);
    if (/\/messages\/A\/file$/.test(pathname) && req.method() === 'POST') {
      sendCount++;
      return json(route, { error: 'fixture response lost; message may have arrived' }, 504);
    }
    if (/\/messages\/[AB]$/.test(pathname) && req.method() === 'GET') {
      if (url.searchParams.has('offsetId')) {
        return json(route, Array.from({ length: 50 }, (_, index) => {
          const id = 70 - index;
          return message(id, id === 50 ? 'original reply target' : `fixture ${id}`);
        }));
      }
      if (url.searchParams.get('fresh') === '1') {
        await new Promise((resolve) => setTimeout(resolve, 250));
        return json(route, [message(101, 'new latest message'), message(100, 'fixture 100'), delivered,
          ...Array.from({ length: 27 }, (_, index) => message(98 - index,
            index === 27 ? 'original reply target' : `fixture ${98 - index}`))]);
      }
      return json(route, Array.from({ length: 30 }, (_, index) => message(100 - index,
        index === 29 ? 'original reply target' : `fixture ${100 - index}`)));
    }
    return json(route, { ok: true });
  });
  try {
    await page.goto(base);
    await page.locator('.tgc-dialog-item').filter({ hasText: 'Chat A' }).click();
    await page.locator('.tgc-msg-bubble').first().waitFor();
    await page.evaluate(() => {
      const list = document.querySelector('.tgc-messages');
      list.scrollTop = 0;
      list.dispatchEvent(new Event('scroll'));
    });
    await page.locator('[data-msg-id="21"]').waitFor();
    const anchor = page.locator('[data-msg-id="50"]');
    await anchor.scrollIntoViewIfNeeded();
    await page.evaluate(() => {
      const list = document.querySelector('.tgc-messages');
      const row = document.querySelector('[data-msg-id="50"]');
      list.scrollTop += row.getBoundingClientRect().top - list.getBoundingClientRect().top;
    });
    const anchorPosition = await page.evaluate(() => {
      const list = document.querySelector('.tgc-messages');
      const row = document.querySelector('[data-msg-id="50"]');
      return row.getBoundingClientRect().top - list.getBoundingClientRect().top;
    });
    await page.locator('[data-msg-id="50"] .tgc-msg-wrap').hover();
    await page.locator('[data-msg-id="50"] .tgc-msg-actions [title="Reply"]').click();
    await page.locator('.tgc-input').fill('A caption fixture');
    await page.locator('.tgc-compose input[type="file"]').setInputFiles({ name: 'draft-fixture.txt', mimeType: 'text/plain', buffer: Buffer.from('fixture attachment') });
    await page.locator('.tgc-compose .tgc-send-btn').click();
    await page.locator('.tgc-send-failure').waitFor();
    assert.equal(sendCount, 1);
    // Check history before deciding whether to resend. It must not issue another POST.
    await page.locator('.tgc-send-failure-action').nth(0).click();
    await page.locator('.tgc-history-refreshing').waitFor();
    assert.equal(await page.locator('[data-msg-id="50"]').count(), 1,
      'the visible history row stays mounted during refresh');
    await page.getByText('new latest message', { exact: true }).waitFor();
    const refreshedAnchor = await page.evaluate(() => {
      const list = document.querySelector('.tgc-messages');
      const row = document.querySelector('[data-msg-id="50"]');
      return row.getBoundingClientRect().top - list.getBoundingClientRect().top;
    });
    assert.ok(Math.abs(refreshedAnchor - anchorPosition) <= 2,
      `visible message anchor moved from ${anchorPosition}px to ${refreshedAnchor}px`);
    assert.equal(sendCount, 1);
    await page.locator('.tgc-send-failure-action').nth(1).click();
    assert.equal(await page.locator('.tgc-input').inputValue(), 'A caption fixture');
    assert.equal(await page.locator('.tgc-attach-name').innerText(), 'draft-fixture.txt');
    assert.match(await page.locator('.tgc-reply-strip-text').innerText(), /original reply target/);
    await page.locator('.tgc-dialog-item').filter({ hasText: 'Chat B' }).click();
    assert.equal(await page.locator('.tgc-input').inputValue(), '');
    assert.equal(await page.locator('.tgc-attach-strip').count(), 0);
    assert.equal(await page.locator('.tgc-reply-strip').count(), 0);
    await page.locator('.tgc-account-select').selectOption('2');
    await page.locator('.tgc-dialog-item').filter({ hasText: 'Chat A' }).click();
    assert.equal(await page.locator('.tgc-input').inputValue(), '');
    assert.equal(await page.locator('.tgc-attach-strip').count(), 0);
    assert.equal(await page.locator('.tgc-reply-strip').count(), 0);
    await page.locator('.tgc-account-select').selectOption('1');
    await page.locator('.tgc-dialog-item').filter({ hasText: 'Chat A' }).click();
    assert.equal(await page.locator('.tgc-input').inputValue(), 'A caption fixture');
    assert.equal(await page.locator('.tgc-attach-name').innerText(), 'draft-fixture.txt');
    assert.match(await page.locator('.tgc-reply-strip-text').innerText(), /original reply target/);
    assert.equal(sendCount, 1);
    console.log('PASS browser Messenger: lost response -> fresh history without resend -> restore text/file/reply -> chat B -> account 2 -> account 1/chat A preserves only A draft');
  } finally { await context.close(); }
}

async function notificationChats(browser, base) {
  const context = await browser.newContext();
  await context.addInitScript((token) => {
    localStorage.setItem('token', token);
    localStorage.setItem('bemby:lastView', 'settings');
    localStorage.setItem('bemby-locale', 'zh');
  }, claimsToken(false));
  const page = await context.newPage();
  const draft = '123456789:unsaved-test-token';
  const lookups = [];
  let saves = 0;
  await context.route('**/api/**', (route) => {
    const req = route.request();
    const { pathname, search } = new URL(req.url());
    if (pathname === '/api/settings') {
      if (req.method() === 'PUT') saves++;
      return json(route, {});
    }
    if (pathname === '/api/settings/notify/bot/chats') {
      lookups.push({ method: req.method(), search, body: req.postDataJSON() });
      return json(route, { ok: true, chats: [{ id: 42, type: 'private', title: 'Fixture chat' }] });
    }
    if (pathname === '/api/status/memory') return json(route, { current: { rssMb: 32, externalMb: 2, heapUsedMb: 8 } });
    if (pathname === '/api/ai-suppliers') return json(route, []);
    if (pathname === '/api/settings/proxy-providers') return json(route, { providers: [] });
    return json(route, {});
  });
  try {
    await page.goto(base);
    const find = page.getByRole('button', { name: '查找会话' });
    await find.click();
    await page.getByText('请先填写机器人 Token，无需先保存。', { exact: true }).waitFor();
    assert.equal(lookups.length, 0);
    await page.getByPlaceholder('123456789:AAH...').fill(draft);
    await find.click();
    await page.getByRole('button', { name: /Fixture chat/ }).click();
    assert.equal(await page.getByPlaceholder('123456789 或 @频道名').inputValue(), '42');
    assert.deepEqual(lookups, [{ method: 'POST', search: '', body: { token: draft } }]);
    assert.equal(saves, 0);
    console.log('PASS browser notification chats: missing token hint, unsaved token only in POST body, select chat without saving');
  } finally { await context.close(); }
}

async function main() {
  assert.ok(fs.existsSync(path.join(dist, 'index.html')), 'Build frontend before smoke test');
  const server = http.createServer((req, res) => {
    const requested = new URL(req.url, 'http://localhost').pathname;
    const filename = requested.startsWith('/assets/') ? path.join(dist, 'assets', path.basename(requested)) : requested === '/logo.png' ? path.join(dist, 'logo.png') : path.join(dist, 'index.html');
    const ext = path.extname(filename);
    res.setHeader('Content-Type', ({ '.html': 'text/html', '.js': 'application/javascript', '.css': 'text/css', '.png': 'image/png', '.woff2': 'font/woff2' })[ext] ?? 'application/octet-stream');
    fs.createReadStream(filename).on('error', () => { res.statusCode = 404; res.end(); }).pipe(res);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  let browser;
  try {
    browser = await chromium.launch({ headless: true, ...(process.env.BEMBY_TEST_BROWSER ? { executablePath: process.env.BEMBY_TEST_BROWSER } : { channel: 'msedge' }) });
    await forceChange(browser, base, 'changeme');
    await forceChange(browser, base, 'custom-default-fixture');
    await forceChange(browser, base, 'custom-default-fixture', true);
    await notificationChats(browser, base);
    await messenger(browser, base);
  } finally {
    if (browser) await browser.close();
    await new Promise((resolve) => server.close(resolve));
  }
}
main().catch((error) => { console.error(error); process.exitCode = 1; });
