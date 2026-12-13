const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const { test } = require("node:test");
const vm = require("node:vm");
const { File } = require("node:buffer");
const { parse } = require("@vue/compiler-sfc");
const ts = require("typescript");
const Vue = require("vue");

// Exercise the real SFC setup/watchers without adding a browser or test dependency.
const source = readFileSync(join(__dirname, "../src/views/MessengerView.vue"), "utf8");
const setup = parse(source).descriptor.scriptSetup.content;
const exported = [
  "selectedAccountId", "activeChatId", "activeChat", "messages", "inputText",
  "replyingTo", "pendingFile", "pendingPreviewUrl", "sendAsDocument", "editingMsg",
  "failedSends", "visibleFailedSends", "sending", "copyToast", "loadingMessages",
  "loadingOlder", "canLoadMore", "messagesEl", "loadOlderMessages", "onMsgScroll",
  "refreshMessages", "catchUpActiveChatMessages", "jumpToMessage", "clearChatCache",
  "threadRootMsg", "threadInputText", "threadMessages", "sendingThread", "loadingThread",
  "visibleFailedThreadSends", "threadEl", "openChat", "closeChat", "onAccountChange",
  "sendMessage", "sendFileMessage", "restoreFailedSend", "refreshHistory",
  "openThread", "sendThreadMessage", "restoreFailedThreadSend", "refreshThreadHistory",
];
const compiled = ts.transpileModule(`${setup}\nexport const state = { ${exported.join(",")} };`, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
}).outputText;

function harness(t, overrides = {}) {
  const cleanup = [];
  const scope = Vue.effectScope();
  const revoked = [];
  let objectUrlId = 0;
  let timeoutId = 0;
  const timeouts = new Map();
  const api = {
    ensureMediaTicket: async () => {},
    dialogs: async () => [],
    folders: async () => [],
    messages: async () => [],
    pinnedMessage: async () => null,
    markRead: async () => {},
    threadMessages: async () => [],
    send: async () => ({ id: 100, date: 1 }),
    ...overrides,
  };
  const modules = {
    vue: { ...Vue, onMounted: () => {}, onBeforeUnmount: (fn) => cleanup.push(fn) },
    "../api/client": { accountsApi: {}, tgClientApi: api },
    "../i18n": { t: (key) => key },
    "../composables/avatarCache": {
      avatarCache: Vue.reactive(new Map()), avatarQueue: [], avatarQueued: new Set(),
      avatarFetching: new Set(), avatarConcurrencyState: { active: 0 }, persistAvatarCache: () => {},
    },
    "../composables/accountDisplay": { formatAccountLabel: () => "", loadAccountDisplaySetting: () => {} },
    "../utils/peerId": { displayPeerId: (id) => id },
  };
  const module = { exports: {} };
  scope.run(() => vm.runInNewContext(compiled, {
    module, exports: module.exports,
    require: (name) => {
      assert.ok(name in modules, `Unexpected import: ${name}`);
      return modules[name];
    },
    console, AbortController,
    URL: {
      createObjectURL: () => `blob:messenger-${++objectUrlId}`,
      revokeObjectURL: (url) => revoked.push(url),
    },
    localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
    location: { protocol: "http:", host: "localhost" },
    window: { removeEventListener: () => {} },
    WebSocket: class { static OPEN = 1; close() {} },
    setTimeout: (fn, delay) => { const id = ++timeoutId; timeouts.set(id, { fn, delay }); return id; },
    clearTimeout: (id) => timeouts.delete(id),
    setInterval: () => 1, clearInterval: () => {},
  }));
  t.after(() => { cleanup.forEach((fn) => fn()); scope.stop(); });
  return { ...module.exports.state, api, revoked, timeouts };
}

function deferred() {
  let resolve, reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function message(id, text = `message ${id}`) {
  return { id, text, replyCount: 0, date: 1, fromMe: false };
}

function dialog(chatId) {
  return { chatId, name: chatId, type: "user", unreadCount: 0 };
}

async function selectChat(state, chatId = "A", accountId = 1) {
  if (state.selectedAccountId.value !== accountId) {
    state.selectedAccountId.value = accountId;
    await state.onAccountChange();
  }
  await state.openChat(dialog(chatId));
}

function assertEmptyComposer(state) {
  assert.equal(state.inputText.value, "");
  assert.equal(state.pendingFile.value, null);
  assert.equal(state.pendingPreviewUrl.value, null);
  assert.equal(state.replyingTo.value, null);
  assert.equal(state.sendAsDocument.value, false);
}

test("restored file/reply draft stays with its account and chat across switch/close/reopen", async (t) => {
  const send = deferred();
  const state = harness(t, { sendFile: () => send.promise });
  await selectChat(state);
  const file = new File(["image"], "draft.png", { type: "image/png" });
  const reply = message(7, "original reply");
  state.inputText.value = "caption";
  state.pendingFile.value = file;
  state.sendAsDocument.value = true;
  state.replyingTo.value = reply;
  const sending = state.sendFileMessage();
  await selectChat(state, "B");
  send.reject(new Error("connection interrupted"));
  await sending;
  assertEmptyComposer(state);
  assert.equal(state.visibleFailedSends.value.length, 0);
  state.inputText.value = "B draft";

  await selectChat(state, "A");
  assert.equal(state.visibleFailedSends.value.length, 1);
  state.restoreFailedSend(state.visibleFailedSends.value[0]);
  assert.equal(state.inputText.value, "caption");
  assert.equal(state.pendingFile.value, file);
  assert.equal(state.replyingTo.value.id, reply.id);
  assert.equal(state.sendAsDocument.value, true);
  const firstPreview = state.pendingPreviewUrl.value;
  assert.ok(firstPreview);

  await selectChat(state, "B");
  assert.equal(state.inputText.value, "B draft");
  assert.equal(state.pendingFile.value, null);
  assert.equal(state.replyingTo.value, null);
  assert.ok(state.revoked.includes(firstPreview));
  await selectChat(state, "A", 2); // Identical chat ID on another account must be empty.
  assertEmptyComposer(state);
  state.inputText.value = "account 2 draft";
  await selectChat(state, "A", 1);
  assert.equal(state.inputText.value, "caption");
  assert.equal(state.pendingFile.value, file);
  assert.equal(state.replyingTo.value.id, reply.id);
  assert.equal(state.sendAsDocument.value, true);
  assert.notEqual(state.pendingPreviewUrl.value, firstPreview);

  state.closeChat();
  assertEmptyComposer(state);
  await selectChat(state, "A");
  assert.equal(state.inputText.value, "caption");
  assert.equal(state.pendingFile.value, file);
  assert.equal(state.replyingTo.value.id, reply.id);
  await selectChat(state, "A", 2);
  assert.equal(state.inputText.value, "account 2 draft");
});

test("history refresh does not resend or discard failed sends or a newer composer draft", async (t) => {
  let sends = 0;
  const requests = [];
  const state = harness(t, {
    send: async () => { sends++; throw new Error("delivery unknown"); },
    messages: async (...args) => { requests.push(args); return [message(10, "landed")]; },
  });
  await selectChat(state);
  state.inputText.value = "uncertain send";
  state.replyingTo.value = message(7);
  await state.sendMessage();
  const failure = state.visibleFailedSends.value[0];
  assert.equal(failure.text, "uncertain send");
  const file = new File(["draft"], "draft.txt");
  state.inputText.value = "new draft";
  state.pendingFile.value = file;
  state.replyingTo.value = message(8);
  await state.refreshHistory();
  assert.equal(requests.at(-1)[2].fresh, 1);
  assert.equal(sends, 1);
  assert.equal(state.visibleFailedSends.value[0].id, failure.id);
  assert.equal(state.inputText.value, "new draft");
  assert.equal(state.pendingFile.value, file);
  assert.equal(state.replyingTo.value.id, 8);
  assert.equal(state.messages.value[0].text, "landed");

  state.api.messages = async () => { throw new Error("refresh unavailable"); };
  await state.refreshHistory();
  assert.equal(state.copyToast.value, "refresh unavailable");
  assert.equal(state.visibleFailedSends.value.length, 1);
  assert.equal(state.pendingFile.value, file);
  assert.equal(state.inputText.value, "new draft");
});

test("history refresh response is account-bound even when chat IDs match", async (t) => {
  const response = deferred();
  const state = harness(t);
  await selectChat(state);
  state.api.messages = () => response.promise;
  const refresh = state.refreshHistory();
  state.selectedAccountId.value = 2;
  state.messages.value = [message(2, "account 2 history")];
  response.resolve([message(1, "account 1 history")]);
  await refresh;
  assert.equal(state.messages.value[0].text, "account 2 history");
});

test("older history response is discarded after switching chats", async (t) => {
  const older = deferred();
  const state = harness(t, {
    messages: async (_accountId, chatId, options) => options?.offsetId
      ? older.promise
      : [message(chatId === "B" ? 200 : 100, `chat ${chatId}`)],
  });
  await selectChat(state, "A");
  state.messages.value = Array.from({ length: 30 }, (_, index) => message(index + 31));
  const loading = state.loadOlderMessages();
  await selectChat(state, "B");
  older.resolve([message(1, "stale chat A")]);
  await loading;
  assert.equal(state.messages.value.length, 1);
  assert.equal(state.messages.value[0].text, "chat B");
});

test("older history response is discarded after switching accounts", async (t) => {
  const older = deferred();
  const state = harness(t, {
    messages: async (accountId, _chatId, options) => options?.offsetId
      ? older.promise
      : [message(accountId === 2 ? 200 : 100, `account ${accountId}`)],
  });
  await selectChat(state, "A", 1);
  state.messages.value = Array.from({ length: 30 }, (_, index) => message(index + 31));
  const loading = state.loadOlderMessages();
  state.selectedAccountId.value = 2;
  await state.onAccountChange();
  await selectChat(state, "A", 2);
  older.resolve([message(1, "stale account 1")]);
  await loading;
  assert.equal(state.messages.value[0].text, "account 2");
});

test("refresh invalidates an in-flight older page without losing loaded history", async (t) => {
  const older = deferred();
  const refresh = deferred();
  const state = harness(t, {
    messages: async (_accountId, _chatId, options) => options?.offsetId
      ? older.promise
      : options?.fresh ? refresh.promise : Array.from({ length: 30 }, (_, index) => message(index + 31)),
  });
  await selectChat(state, "A");
  state.messages.value = Array.from({ length: 60 }, (_, index) => message(index + 1));
  const loading = state.loadOlderMessages();
  const refreshing = state.refreshHistory();
  refresh.resolve(Array.from({ length: 30 }, (_, index) => message(index + 31, `new ${index + 31}`)));
  await refreshing;
  older.resolve([message(0, "stale page")]);
  await loading;
  assert.equal(state.messages.value.length, 60);
  assert.equal(state.messages.value[0].id, 1);
  assert.equal(state.messages.value[30].text, "new 31");
  assert.equal(state.canLoadMore.value, true);
});

test("pagination begun during refresh is fenced out when refresh commits a new window", async (t) => {
  const oldPage = deferred();
  let refreshPage;
  const calls = [];
  const state = harness(t, {
    messages: async (_account, _chat, options) => {
      calls.push(options);
      if (options?.limit === 50) {
        if (options.offsetId === 1) return oldPage.promise;
        if (options.offsetId === 100) return [message(99, "new-window older")];
      }
      if (options?.fresh) return refreshPage.promise;
      return [];
    },
  });
  refreshPage = deferred();
  await selectChat(state, "A");
  state.messages.value = Array.from({ length: 60 }, (_, index) => message(index + 1));
  const refreshing = state.refreshHistory();
  const loadingOldWindow = state.loadOlderMessages();
  refreshPage.resolve(Array.from({ length: 30 }, (_, index) => message(129 - index, `new ${129 - index}`)));
  await refreshing;
  oldPage.resolve([message(0, "stale older")]);
  await loadingOldWindow;
  assert.equal(state.messages.value[0].id, 100);
  assert.equal(state.messages.value.some((item) => item.id === 0), false);
  await state.loadOlderMessages();
  assert.equal(calls.at(-1).offsetId, 100);
  assert.equal(state.messages.value[0].id, 99);
});

test("pagination begun during jump is fenced out when jump commits a new window", async (t) => {
  const oldPage = deferred();
  const jumpPage = deferred();
  const calls = [];
  const state = harness(t, {
    messages: async (_account, _chat, options) => {
      calls.push(options);
      if (options?.limit === 50) return oldPage.promise;
      if (options?.offsetId === 401) return jumpPage.promise;
      if (options?.fresh) return [message(200, "latest")];
      return [];
    },
  });
  await selectChat(state, "A");
  state.messages.value = Array.from({ length: 30 }, (_, index) => message(index + 1));
  const jumping = state.jumpToMessage(400);
  const loadingOldWindow = state.loadOlderMessages();
  jumpPage.resolve([message(400, "jump target"), message(399, "jump context")]);
  await jumping;
  oldPage.resolve([message(0, "stale older")]);
  await loadingOldWindow;
  assert.equal(state.messages.value.some((item) => item.id === 0), false);
  assert.ok(state.messages.value.some((item) => item.id === 400));
});

test("refresh merges the latest page and retains access to older history", async (t) => {
  const calls = [];
  const state = harness(t, {
    messages: async (_accountId, _chatId, options) => {
      calls.push(options);
      if (options?.offsetId) return [];
      if (options?.fresh) return Array.from({ length: 30 }, (_, index) => message(index + 31, `refreshed ${index + 31}`));
      return [];
    },
  });
  await selectChat(state, "A");
  state.messages.value = Array.from({ length: 60 }, (_, index) => message(index + 1));
  await state.refreshHistory();
  assert.equal(state.messages.value.length, 60);
  assert.equal(state.messages.value[0].id, 1);
  assert.equal(state.messages.value[30].text, "refreshed 31");
  await state.loadOlderMessages();
  assert.equal(calls.at(-1).offsetId, 1);
  assert.equal(state.messages.value[0].id, 1);
});

test("background message requests ignore stale chat, account, and away-back results", async (t) => {
  for (const kind of ["refresh", "catch-up", "jump"]) {
    const pending = deferred();
    let state;
    state = harness(t, {
      messages: async (accountId, chatId, options) => {
        if ((kind === "refresh" && options?.fresh && options?.limit === 20) ||
          (kind === "catch-up" && options?.limit === 50) ||
          (kind === "jump" && options?.offsetId)) return pending.promise;
        return [message(100, `${kind} current`), message(99, `${kind} current older`)];
      },
    });
    await selectChat(state, "A", 1);
    state.messages.value = [message(100, `${kind} original`), message(99, `${kind} original older`)];
    const request = state[kind === "refresh" ? "refreshMessages" :
      kind === "catch-up" ? "catchUpActiveChatMessages" : "jumpToMessage"](kind === "jump" ? 42 : undefined);

    await selectChat(state, "B", 1);
    await selectChat(state, "A", 1);
    state.messages.value = [message(200, `${kind} returned current`), message(199, "keep")];
    pending.resolve([message(42, `${kind} stale`)]);
    await request;
    assert.equal(state.messages.value[0].text, `${kind} returned current`);
  }
});

test("same-context background refresh, reconnect catch-up, and jump update the current history", async (t) => {
  for (const kind of ["refresh", "catch-up", "jump"]) {
    const state = harness(t, {
      messages: async (_account, _chat, options) => options?.offsetId
        ? [message(42, "jump target")]
        : [message(101, "new current"), message(100, "current")],
    });
    await selectChat(state);
    state.messages.value = [message(100), message(99)];
    await state[kind === "refresh" ? "refreshMessages" :
      kind === "catch-up" ? "catchUpActiveChatMessages" : "jumpToMessage"](kind === "jump" ? 42 : undefined);
    if (kind === "jump") {
      assert.ok(state.messages.value.some((item) => item.id === 42));
    } else {
      assert.ok(state.messages.value.some((item) => item.id === 101));
      if (kind === "catch-up") assert.ok(state.messages.value.some((item) => item.id === 99));
    }
  }
});

test("reconnect catch-up rebuilds a discontinuous latest page instead of appending across a gap", async (t) => {
  const state = harness(t, {
    messages: async () => Array.from({ length: 50 }, (_, index) => message(500 - index)),
  });
  await selectChat(state);
  state.messages.value = [message(100), message(99)];
  let scrollTop = 0;
  state.messagesEl.value = {
    get scrollTop() { return scrollTop; },
    set scrollTop(value) { scrollTop = value; },
    clientHeight: 100, scrollHeight: 2000,
    querySelectorAll: () => [],
    getBoundingClientRect: () => ({ top: 0 }),
  };
  await state.catchUpActiveChatMessages();
  assert.equal(state.messages.value.length, 50);
  assert.equal(state.messages.value[0].id, 451);
  assert.equal(state.messages.value.at(-1).id, 500);
  assert.equal(scrollTop, 2000);
});

test("history refresh preserves the visible message anchor after overlapping rows update", async (t) => {
  const state = harness(t, {
    messages: async () => Array.from({ length: 30 }, (_, index) => message(40 - index)),
  });
  await selectChat(state);
  state.messages.value = Array.from({ length: 40 }, (_, index) => message(index + 1));
  let rowTop = 120;
  const row = {
    dataset: { msgId: "20" },
    getBoundingClientRect: () => ({ top: rowTop, bottom: rowTop + 30 }),
  };
  const container = {
    scrollTop: 500,
    scrollHeight: 1200,
    getBoundingClientRect: () => ({ top: 20 }),
    querySelectorAll: () => [row],
    querySelector: () => row,
  };
  state.messagesEl.value = container;
  state.api.messages = async () => {
    rowTop = 180;
    return Array.from({ length: 30 }, (_, index) => message(40 - index));
  };
  await state.refreshHistory();
  assert.equal(container.scrollTop, 560);
});

test("short cache survives fresh confirmation failure and actual scroll retries before pagination", async (t) => {
  const calls = [];
  let confirmationAttempts = 0;
  const older = deferred();
  const state = harness(t, {
    messages: async (_account, _chat, options) => {
      calls.push(options);
      if (options?.offsetId) return older.promise;
      if (options?.fresh) {
        confirmationAttempts++;
        if (confirmationAttempts === 1) throw new Error("fresh unavailable");
        return Array.from({ length: 30 }, (_, index) => message(60 - index));
      }
      return [message(30, "cached"), message(29, "cached older")];
    },
  });
  await selectChat(state);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(calls[0].fresh, undefined);
  assert.equal(calls[1].fresh, 1);
  assert.equal(state.copyToast.value, "fresh unavailable");
  assert.equal(state.canLoadMore.value, true);
  assert.equal(state.messages.value.length, 2);

  let scrollTop = 0;
  state.messagesEl.value = {
    get scrollTop() { return scrollTop; },
    set scrollTop(value) { scrollTop = value; },
    clientHeight: 100, scrollHeight: 500,
    querySelectorAll: () => [],
    getBoundingClientRect: () => ({ top: 0 }),
  };
  // The actual scroll event retries the failed fresh confirmation first.
  state.onMsgScroll();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(calls[2].fresh, 1);
  assert.equal(state.messages.value[0].id, 31);
  assert.equal(state.canLoadMore.value, true);

  // Scroll back to the top; the successful confirmation left the view at latest.
  scrollTop = 0;
  state.onMsgScroll();
  assert.equal(state.loadingOlder.value, true);
  older.resolve([message(1, "older page")]);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(calls.at(-1).offsetId, 31);
  assert.equal(state.messages.value[0].id, 1);
});

test("same-window confirmed history end survives refresh without reopening pagination", async (t) => {
  const state = harness(t, { messages: async () => [message(2), message(1)] });
  await selectChat(state);
  assert.equal(state.canLoadMore.value, false);
  await state.refreshHistory();
  assert.equal(state.canLoadMore.value, false);
});

test("short older page confirms the end and refresh does not reopen pagination", async (t) => {
  const state = harness(t, {
    messages: async (_account, _chat, options) => options?.offsetId
      ? Array.from({ length: 5 }, (_, index) => message(35 - index))
      : Array.from({ length: 30 }, (_, index) => message(100 - index)),
  });
  await selectChat(state);
  await state.loadOlderMessages();
  assert.equal(state.canLoadMore.value, false);
  await state.refreshHistory();
  assert.equal(state.canLoadMore.value, false);
});

test("silent refresh preserves a discontinuous user-selected jump window", async (t) => {
  const state = harness(t, {
    messages: async (_account, _chat, options) => options?.offsetId
      ? [message(10, "around")]
      : [message(100, "recent")],
  });
  await selectChat(state);
  await state.jumpToMessage(10);
  let scrollTop = 250;
  state.messagesEl.value = {
    get scrollTop() { return scrollTop; },
    set scrollTop(value) { scrollTop = value; },
    scrollHeight: 1200,
    querySelectorAll: () => [],
    getBoundingClientRect: () => ({ top: 0 }),
  };
  state.api.messages = async (_account, _chat, options) => options?.fresh
    ? [] : [message(100, "initial")];
  await state.refreshMessages();
  assert.deepEqual(Array.from(state.messages.value, (item) => item.id), [10, 100]);
  assert.equal(scrollTop, 250);
});

test("clear-cache replaces the current window and ignores a result after switching chats", async (t) => {
  const state = harness(t);
  await selectChat(state);
  state.messages.value = [message(100, "old")];
  state.api.clearCache = async () => {};
  state.api.messages = async (_account, _chat, options) => options?.fresh ? [] : [message(100, "initial")];
  await state.clearChatCache();
  assert.deepEqual(state.messages.value, []);

  const clear = deferred();
  const freshCalls = [];
  state.api.clearCache = () => clear.promise;
  state.api.messages = async (_account, _chat, options) => {
    freshCalls.push(options?.fresh === 1);
    return options?.fresh ? [] : [message(200, "new chat")];
  };
  await selectChat(state, "A");
  const reloading = state.clearChatCache();
  await selectChat(state, "B");
  const freshCallsAfterSwitch = freshCalls.filter(Boolean).length;
  clear.resolve();
  await reloading;
  assert.equal(freshCalls.filter(Boolean).length, freshCallsAfterSwitch);
  assert.equal(state.activeChatId.value, "B");
});

test("failed thread reply retains original topic and never overwrites a newer draft", async (t) => {
  const send = deferred();
  const calls = [];
  const state = harness(t, { send: (...args) => { calls.push(args); return send.promise; } });
  await selectChat(state);
  const rootA = message(11, "topic A");
  const rootB = message(12, "topic B");
  await state.openThread(rootA);
  state.threadInputText.value = "failed A reply";
  const sending = state.sendThreadMessage();
  await state.openThread(rootB);
  state.threadInputText.value = "B draft";
  send.reject(new Error("reply delivery unknown"));
  await sending;
  assert.equal(calls[0][3], rootA.id);
  assert.equal(state.threadInputText.value, "B draft");
  assert.equal(state.visibleFailedThreadSends.value.length, 0);
  assert.equal(state.visibleFailedSends.value.length, 0);

  await state.openThread(rootA);
  assert.equal(state.visibleFailedThreadSends.value.length, 1);
  const failure = state.visibleFailedThreadSends.value[0];
  assert.equal(failure.replyMsg.id, rootA.id);
  state.threadInputText.value = "new A draft";
  await state.refreshThreadHistory();
  assert.equal(state.threadInputText.value, "new A draft");
  assert.equal(state.visibleFailedThreadSends.value.length, 1);
  state.restoreFailedThreadSend(failure);
  assert.equal(state.threadInputText.value, "new A draft");
  state.threadInputText.value = "";
  state.restoreFailedThreadSend(failure);
  assert.equal(state.threadInputText.value, "failed A reply");
  assert.equal(state.visibleFailedThreadSends.value.length, 0);
  await state.openThread(rootB);
  assert.equal(state.threadInputText.value, "B draft");
  await state.openThread(rootA);
  assert.equal(state.threadInputText.value, "failed A reply");
  await selectChat(state, "A", 2);
  await state.openThread(rootA);
  assert.equal(state.threadInputText.value, "");
  await selectChat(state, "A", 1);
  await state.openThread(rootA);
  assert.equal(state.threadInputText.value, "failed A reply");
});

test("thread success and pending state remain attached to original topic during concurrent sends", async (t) => {
  const sendA = deferred(), sendB = deferred();
  const state = harness(t, { send: (_account, _chat, _text, root) => root === 11 ? sendA.promise : sendB.promise });
  await selectChat(state);
  state.messages.value = [message(11, "topic A"), message(12, "topic B")];
  await state.openThread(state.messages.value[0]);
  state.threadInputText.value = "reply A";
  const sendingA = state.sendThreadMessage();
  assert.equal(state.sendingThread.value, true);
  await state.openThread(state.messages.value[1]);
  assert.equal(state.sendingThread.value, false);
  state.threadInputText.value = "reply B";
  const sendingB = state.sendThreadMessage();
  sendA.resolve({ id: 101, date: 1 });
  await sendingA;
  assert.equal(state.threadMessages.value.length, 0);
  assert.equal(state.messages.value[0].replyCount, 1);
  assert.equal(state.messages.value[1].replyCount, 0);
  assert.equal(state.sendingThread.value, true); // A's finally must not unlock B.
  sendB.resolve({ id: 102, date: 1 });
  await sendingB;
  assert.equal(state.threadMessages.value[0].text, "reply B");
  assert.equal(state.threadMessages.value[0].replyToId, 12);
  assert.equal(state.messages.value[1].replyCount, 1);
  assert.equal(state.sendingThread.value, false);
});

test("thread loads ignore stale results/spinners and use the newest request when returning to a topic", async (t) => {
  const loadA1 = deferred(), loadB = deferred(), loadA2 = deferred();
  let aLoads = 0;
  const state = harness(t, { threadMessages: (_account, _chat, root) => root === 11
    ? (++aLoads === 1 ? loadA1.promise : loadA2.promise) : loadB.promise });
  await selectChat(state);
  const openingA1 = state.openThread(message(11));
  const openingB = state.openThread(message(12));
  loadA1.resolve([message(111, "old A")]);
  await openingA1;
  assert.equal(state.loadingThread.value, true);
  assert.equal(state.threadMessages.value.length, 0);
  const openingA2 = state.openThread(message(11));
  loadB.resolve([message(121, "old B")]);
  await openingB;
  assert.equal(state.loadingThread.value, true);
  loadA2.resolve([message(112, "latest A")]);
  await openingA2;
  assert.equal(state.loadingThread.value, false);
  assert.equal(state.threadMessages.value[0].text, "latest A");
});

test("same-topic out-of-order history refresh and cross-account thread sends cannot update new context", async (t) => {
  const send = deferred(), oldLoad = deferred(), newLoad = deferred();
  const state = harness(t, { send: () => send.promise });
  await selectChat(state);
  await state.openThread(message(11));
  state.api.threadMessages = () => oldLoad.promise;
  const oldRefresh = state.refreshThreadHistory();
  state.api.threadMessages = () => newLoad.promise;
  const newRefresh = state.refreshThreadHistory();
  newLoad.resolve([message(112, "new history")]);
  await newRefresh;
  oldLoad.resolve([message(111, "stale history")]);
  await oldRefresh;
  assert.equal(state.threadMessages.value[0].text, "new history");

  state.threadInputText.value = "account 1 reply";
  const sending = state.sendThreadMessage();
  state.selectedAccountId.value = 2;
  state.messages.value = [message(11, "account 2 root")];
  state.threadMessages.value = [message(211, "account 2 reply")];
  send.resolve({ id: 113, date: 1 });
  await sending;
  assert.equal(state.messages.value[0].replyCount, 0);
  assert.equal(state.threadMessages.value[0].text, "account 2 reply");
});
