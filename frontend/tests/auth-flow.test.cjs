const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { test } = require('node:test');
const ts = require('typescript');
const { parse } = require('@vue/compiler-sfc');
const Vue = require('vue');

function storage(initial = {}) {
  const values = new Map(Object.entries(initial));
  return {
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => values.set(key, String(value)),
    removeItem: (key) => values.delete(key),
  };
}

function evaluate(source, modules, globals = {}) {
  const module = { exports: {} };
  const compiled = ts.transpileModule(source.replaceAll('import.meta.env.DEV', 'false'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, esModuleInterop: true },
  }).outputText;
  vm.runInNewContext(compiled, { module, exports: module.exports, require: (id) => {
    if (!(id in modules)) throw new Error(`Unexpected import: ${id}`);
    return modules[id];
  }, ...globals });
  return module.exports;
}

function setupComponent(filename, modules, globals, exposed) {
  const { descriptor } = parse(fs.readFileSync(path.join(__dirname, '../src', filename), 'utf8'));
  return evaluate(`${descriptor.scriptSetup.content}\nexport const state = { ${exposed} };`, modules, globals).state;
}

function appHarness(t, { forced = true, isPublic = false, changeCredentials } = {}) {
  const localStorage = storage({ token: 'fixture-token', 'bemby:requirePasswordChange': '1' });
  const requiresChange = Vue.ref(forced);
  const route = Vue.reactive({ meta: { public: isPublic } });
  const routes = [];
  const router = {
    push: async (target) => { routes.push(target); route.meta.public = target === '/login'; },
    replace: async (target) => { routes.push(target); route.meta.public = target === '/login'; },
  };
  let loads = 0;
  const clearAuthSession = () => {
    localStorage.removeItem('token');
    localStorage.removeItem('bemby:requirePasswordChange');
    requiresChange.value = false;
  };
  const scope = Vue.effectScope();
  const state = scope.run(() => setupComponent('App.vue', {
    vue: Vue,
    'vue-router': { useRoute: () => route, useRouter: () => router },
    '../package.json': { version: 'test' },
    './i18n': { t: (key) => key, locale: Vue.ref('en'), setLocale() {} },
    './api/client': { authApi: { changeCredentials }, clearAuthSession, requirePasswordChangeSignal: requiresChange },
    './composables/schedulePage': { loadSchedulePageSetting: async () => { loads++; }, scheduleSeparatePage: Vue.ref(false) },
  }, { localStorage }, 'showForceChangePassword, canLoadProtectedContent, forcePwdCurrent, forcePwdNew, forcePwdConfirm, forcePwdError, submitForcePwdChange, logout'));
  t.after(() => scope.stop());
  return { state, localStorage, requiresChange, route, routes, loads: () => loads };
}

test('forced password form sends the actual password and loads protected content only after success', async (t) => {
  let received;
  const h = appHarness(t, { changeCredentials: async (...args) => { received = args; return { token: 'fresh-token' }; } });
  assert.equal(h.state.showForceChangePassword.value, true);
  assert.equal(h.state.canLoadProtectedContent.value, false);
  assert.equal(h.loads(), 0);
  h.state.forcePwdCurrent.value = 'custom-default-fixture';
  h.state.forcePwdNew.value = 'replacement-fixture';
  h.state.forcePwdConfirm.value = 'replacement-fixture';
  await h.state.submitForcePwdChange();
  await Vue.nextTick();
  assert.deepEqual(Array.from(received), ['custom-default-fixture', undefined, 'replacement-fixture']);
  assert.equal(h.localStorage.getItem('token'), 'fresh-token');
  assert.equal(h.localStorage.getItem('bemby:requirePasswordChange'), null);
  assert.equal(h.state.showForceChangePassword.value, false);
  assert.equal(h.state.canLoadProtectedContent.value, true);
  assert.equal(h.loads(), 1);
  assert.equal(h.state.forcePwdCurrent.value, '');
});

test('expired forced session clears token, modal and passwords without mounting protected content', async (t) => {
  const h = appHarness(t, { changeCredentials: async () => { throw { response: { data: { code: 'SESSION_EXPIRED' } } }; } });
  h.state.forcePwdCurrent.value = 'fixture-current';
  h.state.forcePwdNew.value = 'fixture-new';
  h.state.forcePwdConfirm.value = 'fixture-new';
  await h.state.submitForcePwdChange();
  await Vue.nextTick();
  assert.equal(h.localStorage.getItem('token'), null);
  assert.equal(h.requiresChange.value, false);
  assert.equal(h.state.showForceChangePassword.value, false);
  assert.equal(h.state.canLoadProtectedContent.value, false);
  assert.equal(h.state.forcePwdCurrent.value, '');
  assert.deepEqual(h.routes, ['/login']);
  assert.equal(h.loads(), 0);
});

test('return-to-login clears a forced password session without submitting', async (t) => {
  const h = appHarness(t);
  h.state.forcePwdCurrent.value = 'fixture-current';
  h.state.forcePwdNew.value = 'fixture-new';
  h.state.forcePwdConfirm.value = 'fixture-new';
  h.state.logout();
  await Vue.nextTick();
  assert.equal(h.localStorage.getItem('token'), null);
  assert.equal(h.localStorage.getItem('bemby:requirePasswordChange'), null);
  assert.equal(h.requiresChange.value, false);
  assert.equal(h.state.showForceChangePassword.value, false);
  assert.deepEqual(h.routes, ['/login']);
  assert.equal(h.loads(), 0);
});

test('expired restricted token is cleared by the startup route guard', () => {
  const expired = `fixture.${Buffer.from(JSON.stringify({ exp: 1, requirePasswordChange: true })).toString('base64url')}.fixture`;
  const localStorage = storage({ token: expired, 'bemby:requirePasswordChange': '1' });
  const client = evaluate(fs.readFileSync(path.join(__dirname, '../src/api/client.ts'), 'utf8'), {
    axios: { create: () => ({ interceptors: { request: { use() {} }, response: { use() {} } } }) }, vue: Vue,
  }, { localStorage, atob: (value) => Buffer.from(value, 'base64').toString('utf8') });
  let guard;
  evaluate(fs.readFileSync(path.join(__dirname, '../src/router/index.ts'), 'utf8'), {
    'vue-router': {
      createWebHistory: () => ({}),
      createRouter: () => ({ beforeEach: (callback) => { guard = callback; } }),
    },
    '../views/LoginView.vue': {},
    '../api/client': client,
  }, { localStorage });
  const redirects = [];
  guard({ meta: { public: false } }, {}, (target) => redirects.push(target));
  assert.deepEqual(redirects, ['/login']);
  assert.equal(localStorage.getItem('token'), null);
  assert.equal(localStorage.getItem('bemby:requirePasswordChange'), null);
  assert.equal(client.requirePasswordChangeSignal.value, false);
});

test('wrong current password remains a form error and keeps the restriction', async (t) => {
  const h = appHarness(t, { changeCredentials: async () => { throw { response: { data: { error: 'Current password is incorrect' } } }; } });
  h.state.forcePwdCurrent.value = 'fixture-wrong';
  h.state.forcePwdNew.value = 'fixture-new';
  h.state.forcePwdConfirm.value = 'fixture-new';
  await h.state.submitForcePwdChange();
  assert.equal(h.state.forcePwdError.value, 'Current password is incorrect');
  assert.equal(h.state.showForceChangePassword.value, true);
  assert.equal(h.loads(), 0);
  assert.deepEqual(h.routes, []);
});

test('normal sign-in clears stale force-change state', async () => {
  const requiresChange = Vue.ref(true);
  const localStorage = storage({ 'bemby:requirePasswordChange': '1' });
  const routes = [];
  const state = setupComponent('views/LoginView.vue', {
    vue: { ...Vue, onMounted() {} },
    'vue-router': { useRouter: () => ({ push: async (target) => routes.push(target) }) },
    '../api/client': { authApi: { login: async () => ({ token: 'normal-token' }) }, requirePasswordChangeSignal: requiresChange },
    '../i18n': { t: (key) => key, locale: Vue.ref('en'), setLocale() {} },
  }, { localStorage }, 'submit');
  await state.submit();
  assert.equal(requiresChange.value, false);
  assert.equal(localStorage.getItem('bemby:requirePasswordChange'), null);
  assert.equal(localStorage.getItem('token'), 'normal-token');
  assert.deepEqual(routes, ['/']);
});

test('credential 401 only signs out on an invalid session, not a mistyped password', async () => {
  const localStorage = storage({ token: 'fixture-token', 'bemby:requirePasswordChange': '1' });
  const window = { location: { pathname: '/', href: '/' } };
  let intercept;
  const api = { interceptors: { request: { use() {} }, response: { use(_ok, fail) { intercept = fail; } } } };
  const client = evaluate(fs.readFileSync(path.join(__dirname, '../src/api/client.ts'), 'utf8'), {
    axios: { create: () => api }, vue: Vue,
  }, { localStorage, window, atob: (value) => Buffer.from(value, 'base64').toString('utf8') });
  const wrong = { config: { url: '/auth/credentials' }, response: { status: 401, data: { error: 'Current password is incorrect' } } };
  await assert.rejects(intercept(wrong));
  assert.equal(localStorage.getItem('token'), 'fixture-token');
  assert.equal(window.location.href, '/');
  client.requirePasswordChangeSignal.value = true;
  const expired = { config: { url: '/auth/credentials' }, response: { status: 401, data: { code: 'SESSION_EXPIRED' } } };
  await assert.rejects(intercept(expired));
  assert.equal(localStorage.getItem('token'), null);
  assert.equal(localStorage.getItem('bemby:requirePasswordChange'), null);
  assert.equal(client.requirePasswordChangeSignal.value, false);
  assert.equal(window.location.href, '/login');
});
