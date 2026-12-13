// Settings rows the module under test reads. Replaced per test via `settingRows`.
let settingRows: Array<{ key: string; value: string }> = [];

vi.mock("../db/database", () => ({
  db: {
    prepare: vi.fn().mockReturnValue({
      get: vi.fn(),
      all: vi.fn(() => settingRows),
      run: vi.fn(),
    }),
  },
}));

const undiciFetch = vi.fn();
vi.mock("undici", async (importOriginal) => ({
  ...(await importOriginal<typeof import("undici")>()),
  fetch: (...args: unknown[]) => undiciFetch(...args),
}));

import { ProxyAgent } from "undici";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  normaliseNotifyTarget,
  normaliseBotTarget,
  maskBotToken,
  getNotifyConfig,
  getBotInfo,
  notifyJobEvent,
  recentBotChats,
  sendBotNotify,
  buildFailureMessage,
  buildSuccessMessage,
} from "../jobs/notify";

/** A Bot API 200 with `ok: true` and the given result. */
function botOk(result: unknown) {
  return { status: 200, json: async () => ({ ok: true, result }) };
}

beforeEach(() => {
  vi.stubEnv("TELEGRAM_BOT_PROXY_URL", undefined);
  settingRows = [];
  undiciFetch.mockReset();
});
afterEach(() => vi.unstubAllEnvs());

// ---------------------------------------------------------------------------
// normaliseNotifyTarget
// ---------------------------------------------------------------------------

describe("normaliseNotifyTarget", () => {
  it("adds @ to a bare username", () => {
    expect(normaliseNotifyTarget("myuser")).toBe("@myuser");
  });

  it("keeps a single @ on an already-prefixed username", () => {
    expect(normaliseNotifyTarget("@myuser")).toBe("@myuser");
  });

  it("converts a full t.me URL", () => {
    expect(normaliseNotifyTarget("https://t.me/myuser")).toBe("@myuser");
  });

  it("converts a t.me URL without the scheme", () => {
    expect(normaliseNotifyTarget("t.me/myuser")).toBe("@myuser");
  });

  it("converts an http t.me URL", () => {
    expect(normaliseNotifyTarget("http://t.me/myuser")).toBe("@myuser");
  });

  it("trims surrounding whitespace before normalising", () => {
    expect(normaliseNotifyTarget("  @myuser  ")).toBe("@myuser");
  });
});

// ---------------------------------------------------------------------------
// normaliseBotTarget / maskBotToken
// ---------------------------------------------------------------------------

describe("normaliseBotTarget", () => {
  it("passes a numeric chat id through untouched", () => {
    expect(normaliseBotTarget("123456789")).toBe("123456789");
  });

  it("keeps the sign on a group chat id", () => {
    expect(normaliseBotTarget("-1001234567890")).toBe("-1001234567890");
  });

  it("treats anything else as a public @name", () => {
    expect(normaliseBotTarget("mychannel")).toBe("@mychannel");
    expect(normaliseBotTarget("https://t.me/mychannel")).toBe("@mychannel");
  });
});

// Deliberately shorter than a real token's 35-character secret: a fixture shaped like the
// real thing trips GitHub's secret scanner, and none of this depends on the length.
const FAKE_TOKEN = "123456789:test-token-not-a-secret";

describe("maskBotToken", () => {
  it("keeps the public bot id and the last 4 chars", () => {
    expect(maskBotToken(FAKE_TOKEN)).toBe("123456789:****cret");
  });

  it("returns an empty string for no token", () => {
    expect(maskBotToken("")).toBe("");
  });
});

// ---------------------------------------------------------------------------
// getNotifyConfig
// ---------------------------------------------------------------------------

describe("getNotifyConfig", () => {
  it("defaults to notifying on failure only, with nothing configured", () => {
    expect(getNotifyConfig()).toEqual({
      botToken: null,
      botTarget: null,
      events: ["failed"],
    });
  });

  it("reads the bot token and normalises the default target", () => {
    settingRows = [
      { key: "notify_bot_token", value: "  123:abc  " },
      { key: "notify_bot_target", value: " t.me/mychannel " },
      { key: "notify_tg_events", value: '["failed","success"]' },
    ];
    expect(getNotifyConfig()).toEqual({
      botToken: "123:abc",
      botTarget: "@mychannel",
      events: ["failed", "success"],
    });
  });
});

// ---------------------------------------------------------------------------
// sendBotNotify / recentBotChats
// ---------------------------------------------------------------------------

describe("sendBotNotify", () => {
  it("posts the target and text to the token's sendMessage endpoint", async () => {
    undiciFetch.mockResolvedValue(botOk({ message_id: 1 }));
    await sendBotNotify("123:abc", "t.me/mychannel", "hello");

    const [url, init] = undiciFetch.mock.calls[0];
    expect(url).toBe("https://api.telegram.org/bot123:abc/sendMessage");
    expect(init.dispatcher).toBeUndefined();
    expect(JSON.parse(init.body)).toMatchObject({
      chat_id: "@mychannel",
      text: "hello",
    });
  });

  it("rejects with the Bot API's own description", async () => {
    undiciFetch.mockResolvedValue({
      status: 400,
      json: async () => ({ ok: false, description: "chat not found" }),
    });
    await expect(sendBotNotify("123:abc", "999", "hello")).rejects.toThrow(
      "chat not found",
    );
  });

  it("reports a useful network error without echoing a sensitive URL", async () => {
    undiciFetch.mockRejectedValue(Object.assign(new TypeError(`fetch failed for ${FAKE_TOKEN}`), {
      cause: { code: "UND_ERR_CONNECT_TIMEOUT" },
    }));
    await expect(sendBotNotify(FAKE_TOKEN, "999", "hello")).rejects.toThrow(
      /^Telegram Bot API request failed \(UND_ERR_CONNECT_TIMEOUT\)\. Check the network or TELEGRAM_BOT_PROXY_URL\.$/,
    );
  });
});

describe("Bot API proxy", () => {
  it("reuses the configured proxy for bot identity, chat lookup and sending", async () => {
    vi.stubEnv("TELEGRAM_BOT_PROXY_URL", "http://proxy.example.test:7890");
    undiciFetch
      .mockResolvedValueOnce(botOk({ id: 7 }))
      .mockResolvedValueOnce(botOk([]))
      .mockResolvedValueOnce(botOk({ message_id: 1 }));

    expect((await getBotInfo(FAKE_TOKEN)).ok).toBe(true);
    expect((await recentBotChats(FAKE_TOKEN)).ok).toBe(true);
    await sendBotNotify(FAKE_TOKEN, "42", "hello");

    const [identity, chats, send] = undiciFetch.mock.calls.map(([, options]) => options.dispatcher);
    expect(identity).toBeInstanceOf(ProxyAgent);
    expect(chats).toBe(identity);
    expect(send).toBe(identity);
  });
});

describe("recentBotChats", () => {
  it("collects each distinct chat once, whichever update carried it", async () => {
    undiciFetch.mockResolvedValue(
      botOk([
        { update_id: 1, message: { chat: { id: 42, type: "private", first_name: "Sam", username: "sam" } } },
        { update_id: 2, message: { chat: { id: 42, type: "private", first_name: "Sam" } } },
        { update_id: 3, channel_post: { chat: { id: -100, type: "channel", title: "Alerts" } } },
      ]),
    );
    const res = await recentBotChats("123:abc");
    expect(res.ok).toBe(true);
    expect(res.ok && res.result).toEqual([
      { id: 42, type: "private", title: "Sam @sam" },
      { id: -100, type: "channel", title: "Alerts" },
    ]);
  });

  it("reports the failure rather than throwing", async () => {
    undiciFetch.mockResolvedValue({
      status: 401,
      json: async () => ({ ok: false, description: "Unauthorized" }),
    });
    expect(await recentBotChats("bad")).toEqual({ ok: false, error: "Unauthorized" });
  });
});

// ---------------------------------------------------------------------------
// notifyJobEvent -- the bot is the only sender, and when nothing goes out
// ---------------------------------------------------------------------------

describe("notifyJobEvent", () => {
  it("sends as the bot when a token is stored", async () => {
    settingRows = [
      { key: "notify_bot_token", value: "123:abc" },
      { key: "notify_bot_target", value: "42" },
    ];
    undiciFetch.mockResolvedValue(botOk({ message_id: 1 }));

    await notifyJobEvent("failed", "boom");

    expect(undiciFetch).toHaveBeenCalledTimes(1);
    expect(JSON.parse(undiciFetch.mock.calls[0][1].body)).toMatchObject({
      chat_id: "42",
      text: "boom",
    });
  });

  it("prefers a per-job target over the global default", async () => {
    settingRows = [
      { key: "notify_bot_token", value: "123:abc" },
      { key: "notify_bot_target", value: "42" },
    ];
    undiciFetch.mockResolvedValue(botOk({ message_id: 1 }));

    await notifyJobEvent("failed", "boom", " 777 ");

    expect(JSON.parse(undiciFetch.mock.calls[0][1].body)).toMatchObject({
      chat_id: "777",
    });
  });

  it("sends nothing when the event is not one of the configured ones", async () => {
    settingRows = [
      { key: "notify_bot_token", value: "123:abc" },
      { key: "notify_bot_target", value: "42" },
      { key: "notify_tg_events", value: '["failed"]' },
    ];

    await notifyJobEvent("success", "done");

    expect(undiciFetch).not.toHaveBeenCalled();
  });

  it("sends nothing when a token is stored but no target is", async () => {
    settingRows = [{ key: "notify_bot_token", value: "123:abc" }];

    await notifyJobEvent("failed", "boom");

    expect(undiciFetch).not.toHaveBeenCalled();
  });

  it("sends nothing at all without a token, and does not throw", async () => {
    settingRows = [{ key: "notify_tg_events", value: '["failed","success"]' }];

    await expect(notifyJobEvent("failed", "boom")).resolves.toBeUndefined();
    await expect(notifyJobEvent("success", "done", "777")).resolves.toBeUndefined();

    expect(undiciFetch).not.toHaveBeenCalled();
  });

  it("swallows a bot send failure so the run is not affected", async () => {
    settingRows = [
      { key: "notify_bot_token", value: "123:abc" },
      { key: "notify_bot_target", value: "42" },
    ];
    undiciFetch.mockRejectedValue(new Error("network down"));

    await expect(notifyJobEvent("failed", "boom")).resolves.toBeUndefined();
  });

  it("truncates messages exceeding Telegram's 4096-char limit", async () => {
    settingRows = [
      { key: "notify_bot_token", value: "123:abc" },
      { key: "notify_bot_target", value: "42" },
    ];
    undiciFetch.mockResolvedValue(botOk({ message_id: 1 }));

    await notifyJobEvent("failed", "x".repeat(5000));

    const sent = JSON.parse(undiciFetch.mock.calls[0][1].body).text as string;
    expect(sent.length).toBeLessThanOrEqual(4096);
    expect(sent).toContain("(truncated)");
  });

  it("retries once on transient transport failure", async () => {
    settingRows = [
      { key: "notify_bot_token", value: "123:abc" },
      { key: "notify_bot_target", value: "42" },
    ];
    undiciFetch
      .mockRejectedValueOnce(new Error("transient"))
      .mockResolvedValueOnce(botOk({ message_id: 2 }));

    await notifyJobEvent("failed", "boom");

    expect(undiciFetch).toHaveBeenCalledTimes(2);
  });
});

// ---------------------------------------------------------------------------
// buildFailureMessage
// ---------------------------------------------------------------------------

describe("buildFailureMessage", () => {
  it("includes the job name, type, and error message", () => {
    const msg = buildFailureMessage("Daily Checkin", "checkin", "Timeout");
    expect(msg).toContain("Daily Checkin");
    expect(msg).toContain("checkin");
    expect(msg).toContain("Timeout");
  });

  it("has the correct format", () => {
    const msg = buildFailureMessage("Job A", "custom", "Something went wrong");
    expect(msg).toBe(
      "❌ Bemby job failed\n\nJob: Job A\nType: custom\nError: Something went wrong",
    );
  });
});

// ---------------------------------------------------------------------------
// buildSuccessMessage
// ---------------------------------------------------------------------------

describe("buildSuccessMessage", () => {
  it("includes the job name and type", () => {
    const msg = buildSuccessMessage("Daily Checkin", "checkin");
    expect(msg).toContain("Daily Checkin");
    expect(msg).toContain("checkin");
  });

  it("has the correct format", () => {
    const msg = buildSuccessMessage("Job A", "custom");
    expect(msg).toBe("✅ Bemby job succeeded\n\nJob: Job A\nType: custom");
  });
});
