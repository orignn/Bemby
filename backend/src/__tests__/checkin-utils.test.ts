// vi.mock calls are hoisted before imports, preventing the DB from opening
vi.mock("../db/database", () => ({
  db: {
    prepare: vi.fn().mockReturnValue({
      get: vi.fn(),
      all: vi.fn().mockReturnValue([]),
      run: vi.fn(),
    }),
  },
}));

import { describe, it, expect, vi } from "vitest";
import { Api } from "telegram";
import {
  expandCommand,
  isAiBtn,
  parseAiBtnHint,
  hasAiInput,
  parseAiInputLength,
  buildCaptchaPrompt,
  htmlToText,
  isCheckinFailureText,
  isCheckinResultText,
  isReplyKeyboardOutcome,
  normaliseAiBaseUrl,
  assertCheckinOutcome,
  parseMessages,
  waitForBotReply,
} from "../jobs/checkin";

// ---------------------------------------------------------------------------
// expandCommand
// ---------------------------------------------------------------------------

describe("expandCommand", () => {
  it("returns the template unchanged when there are no placeholders", () => {
    expect(expandCommand("/checkin")).toBe("/checkin");
    expect(expandCommand("/start")).toBe("/start");
  });

  it("{word} produces 6 lowercase letters by default", () => {
    const result = expandCommand("{word}");
    expect(result).toMatch(/^[a-z]{6}$/);
  });

  it("{word:N} respects the custom length", () => {
    expect(expandCommand("{word:4}")).toMatch(/^[a-z]{4}$/);
    expect(expandCommand("{word:10}")).toMatch(/^[a-z]{10}$/);
  });

  it("{WORD} produces 6 uppercase letters by default", () => {
    expect(expandCommand("{WORD}")).toMatch(/^[A-Z]{6}$/);
  });

  it("{WORD:N} respects the custom length", () => {
    expect(expandCommand("{WORD:3}")).toMatch(/^[A-Z]{3}$/);
  });

  it("{num} produces 6 digits by default", () => {
    expect(expandCommand("{num}")).toMatch(/^\d{6}$/);
  });

  it("{num:N} respects the custom length", () => {
    expect(expandCommand("{num:4}")).toMatch(/^\d{4}$/);
  });

  it("{alpha} produces 8 alphanumeric characters by default", () => {
    expect(expandCommand("{alpha}")).toMatch(/^[a-zA-Z0-9]{8}$/);
  });

  it("{alpha:N} respects the custom length", () => {
    expect(expandCommand("{alpha:5}")).toMatch(/^[a-zA-Z0-9]{5}$/);
  });

  it("{uuid} produces a valid RFC 4122 v4 UUID", () => {
    const uuid = expandCommand("{uuid}");
    expect(uuid).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
  });

  it("UUID version and variant bits are always correct across multiple calls", () => {
    for (let i = 0; i < 20; i++) {
      const uuid = expandCommand("{uuid}");
      // version nibble must be 4
      expect(uuid[14]).toBe("4");
      // variant nibble must be 8, 9, a, or b
      expect(["8", "9", "a", "b"]).toContain(uuid[19]);
    }
  });

  it("leaves unknown placeholders untouched", () => {
    expect(expandCommand("{foo}")).toBe("{foo}");
    expect(expandCommand("{bar:5}")).toBe("{bar:5}");
  });

  it("expands multiple placeholders in one string", () => {
    const result = expandCommand("/code {num:4}-{word:3}");
    expect(result).toMatch(/^\/code \d{4}-[a-z]{3}$/);
  });

  it("expands known placeholders while leaving unknown ones", () => {
    const result = expandCommand("{word} {unknown}");
    expect(result).toMatch(/^[a-z]{6} \{unknown\}$/);
  });
});

// ---------------------------------------------------------------------------
// isAiBtn
// ---------------------------------------------------------------------------

describe("isAiBtn", () => {
  it("recognises the bare placeholder", () => {
    expect(isAiBtn("{aiBtn}")).toBe(true);
  });

  it("recognises a placeholder with a hint", () => {
    expect(isAiBtn("{aiBtn:sign in}")).toBe(true);
    expect(isAiBtn("{aiBtn:click the check-in button}")).toBe(true);
  });

  it("rejects a placeholder with an empty hint", () => {
    expect(isAiBtn("{aiBtn:}")).toBe(false);
  });

  it("rejects plain button text", () => {
    expect(isAiBtn("签到")).toBe(false);
    expect(isAiBtn("Check In")).toBe(false);
  });

  it("rejects other placeholders", () => {
    expect(isAiBtn("{anyBtn}")).toBe(false);
    expect(isAiBtn("{word}")).toBe(false);
  });

  it("rejects an empty string", () => {
    expect(isAiBtn("")).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// parseAiBtnHint
// ---------------------------------------------------------------------------

describe("parseAiBtnHint", () => {
  it("returns undefined for the bare placeholder", () => {
    expect(parseAiBtnHint("{aiBtn}")).toBeUndefined();
  });

  it("returns the hint text", () => {
    expect(parseAiBtnHint("{aiBtn:sign in}")).toBe("sign in");
    expect(parseAiBtnHint("{aiBtn:click to check in}")).toBe("click to check in");
  });

  it("trims whitespace from the hint", () => {
    expect(parseAiBtnHint("{aiBtn:  trim me  }")).toBe("trim me");
  });
});

// ---------------------------------------------------------------------------
// hasAiInput
// ---------------------------------------------------------------------------

describe("hasAiInput", () => {
  it("returns false for commands with no placeholders", () => {
    expect(hasAiInput("/start")).toBe(false);
    expect(hasAiInput("/checkin")).toBe(false);
  });

  it("returns true for the bare {aiInput} placeholder", () => {
    expect(hasAiInput("{aiInput}")).toBe(true);
    expect(hasAiInput("/start {aiInput}")).toBe(true);
  });

  it("returns true for {aiInput:N} with a length", () => {
    expect(hasAiInput("{aiInput:6}")).toBe(true);
    expect(hasAiInput("/code {aiInput:4}")).toBe(true);
  });

  it("returns false for other placeholders", () => {
    expect(hasAiInput("{word}")).toBe(false);
    expect(hasAiInput("{aiBtn}")).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// parseAiInputLength
// ---------------------------------------------------------------------------

describe("parseAiInputLength", () => {
  it("returns undefined when there is no length suffix", () => {
    expect(parseAiInputLength("{aiInput}")).toBeUndefined();
    expect(parseAiInputLength("/start {aiInput}")).toBeUndefined();
    expect(parseAiInputLength("/start")).toBeUndefined();
  });

  it("parses the length from {aiInput:N}", () => {
    expect(parseAiInputLength("{aiInput:6}")).toBe(6);
    expect(parseAiInputLength("/start {aiInput:12}")).toBe(12);
  });
});

// ---------------------------------------------------------------------------
// buildCaptchaPrompt
// ---------------------------------------------------------------------------

describe("buildCaptchaPrompt", () => {
  it("builds a generic prompt when no length is given", () => {
    const prompt = buildCaptchaPrompt();
    expect(prompt).toBe(
      "Read this captcha image. Reply with ONLY the captcha characters, nothing else.",
    );
  });

  it("includes the exact length when provided", () => {
    expect(buildCaptchaPrompt(6)).toContain("exactly 6 characters");
    expect(buildCaptchaPrompt(4)).toContain("exactly 4 characters");
  });
});

// ---------------------------------------------------------------------------
// htmlToText
// ---------------------------------------------------------------------------

describe("htmlToText", () => {
  it("leaves plain text unchanged", () => {
    expect(htmlToText("Hello World")).toBe("Hello World");
  });

  it("strips simple HTML tags", () => {
    expect(htmlToText("<strong>bold</strong>")).toBe("bold");
    expect(htmlToText("<em>italic</em>")).toBe("italic");
  });

  it("replaces block/inline tags with a space and collapses whitespace", () => {
    expect(htmlToText("<p>Hello</p><p>World</p>")).toBe("Hello World");
    expect(htmlToText("Hello<br>World")).toBe("Hello World");
  });

  it("collapses multiple whitespace runs into a single space", () => {
    expect(htmlToText("<b>a</b>   <b>b</b>")).toBe("a b");
  });

  it("trims leading and trailing whitespace", () => {
    expect(htmlToText("  <b>hi</b>  ")).toBe("hi");
  });

  it("returns an empty string for an empty input", () => {
    expect(htmlToText("")).toBe("");
  });

  it("handles nested tags", () => {
    expect(htmlToText("<div><span>text</span></div>")).toBe("text");
  });
});

// ---------------------------------------------------------------------------
// isCheckinFailureText -- a bot that says the check-in failed must not pass
// ---------------------------------------------------------------------------

describe("isCheckinFailureText", () => {
  it("catches the emos reply that used to be filed as a success", () => {
    expect(
      isCheckinFailureText(
        '⚠️ <strong>签到失败</strong>: 您的授权已失效。<br><br>💡 请重新发送 <span style="color:#2563eb">/start</span> 绑定账号。',
      ),
    ).toBe(true);
    expect(isCheckinFailureText("⚠️ <strong>签到失败</strong>: error code: 1033")).toBe(true);
  });

  it("catches a bot that only explains why it failed", () => {
    expect(isCheckinFailureText("您的授权已失效，请重新发送 /start 绑定账号")).toBe(true);
    expect(isCheckinFailureText("登录已过期，请重新绑定 /start")).toBe(true);
  });

  it("leaves a real success alone", () => {
    expect(
      isCheckinFailureText(
        "🎉 签到成功<br><br>⌛️ 2026/10/26 00:43:44<br>🌟 258位 | +4 🥕 | 累计签到144天",
      ),
    ).toBe(false);
    expect(isCheckinFailureText("✅ 今日已经签过到了 | 累计签到129天")).toBe(false);
  });

  it("does not mistake a failure counter inside a success message for a failure", () => {
    expect(isCheckinFailureText("签到成功，连续签到失败次数已重置")).toBe(false);
    expect(isCheckinFailureText("🎉 签到成功；累计签到失败 3 次")).toBe(false);
  });

  it("ignores an expiry notice that is not a check-in failure", () => {
    expect(isCheckinFailureText("授权有效期至 2027-01-01")).toBe(false);
  });

  it("handles English wording and empty input", () => {
    expect(isCheckinFailureText("Check-in failed, please try again later")).toBe(true);
    expect(isCheckinFailureText("")).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// assertCheckinOutcome -- the verdict the run is filed with
// ---------------------------------------------------------------------------

describe("assertCheckinOutcome", () => {
  it("throws on a failure reply even when the job has no success/fail strings", () => {
    expect(() =>
      assertCheckinOutcome(["⚠️ <strong>签到失败</strong>: error code: 1033"]),
    ).toThrow(/indicates failure/);
  });

  it("passes a success reply", () => {
    expect(() => assertCheckinOutcome(["🎉 签到成功 | 累计签到144天"])).not.toThrow();
  });

  it("still honours the job's own failContains", () => {
    expect(() => assertCheckinOutcome(["今日名额已用完"], undefined, "名额已用完")).toThrow(
      /"名额已用完" detected/,
    );
  });

  it("still honours the job's own successContains", () => {
    expect(() => assertCheckinOutcome(["签到成功"], "签到成功")).not.toThrow();
    expect(() => assertCheckinOutcome(["处理完毕"], "签到成功")).toThrow(
      /Expected success indicator/,
    );
  });

  it("accepts an empty reply when the job expects nothing specific", () => {
    expect(() => assertCheckinOutcome(["", undefined as unknown as string])).not.toThrow();
  });
});

// ---------------------------------------------------------------------------
// parseMessages -- reply-keyboard menus are buttons too
// ---------------------------------------------------------------------------

describe("parseMessages", () => {
  it("lists reply-keyboard buttons such as the GeeTV 签到 menu", async () => {
    const menu = {
      message: "🤖 主菜单\n\n点击下方按钮使用。",
      replyMarkup: new Api.ReplyKeyboardMarkup({
        resize: true,
        rows: [
          new Api.KeyboardButtonRow({
            buttons: [
              new Api.KeyboardButton({ text: "📅 签到" }),
              new Api.KeyboardButton({ text: "💰 积分" }),
            ],
          }),
        ],
      }),
    } as any;
    const parsed = await parseMessages([menu], {} as any);
    expect(parsed.buttons).toEqual([["📅 签到", "💰 积分"]]);
  });

  it("still lists inline keyboard buttons", async () => {
    const inline = {
      message: "📖 不会用？看看站点教程。",
      replyMarkup: new Api.ReplyInlineMarkup({
        rows: [
          new Api.KeyboardButtonRow({
            buttons: [new Api.KeyboardButtonCallback({ text: "📖 教程", data: Buffer.from("tutorial") })],
          }),
        ],
      }),
    } as any;
    const parsed = await parseMessages([inline], {} as any);
    expect(parsed.buttons).toEqual([["📖 教程"]]);
  });
});

// ---------------------------------------------------------------------------
// isCheckinResultText -- the GeeTV reply to a tapped 签到 button
// ---------------------------------------------------------------------------

describe("isCheckinResultText", () => {
  it("recognises the GeeTV success reply", () => {
    expect(
      isCheckinResultText("✅ 签到成功，获得 8 G分\n连续签到 1 天\n当前余额：874 G分"),
    ).toBe(true);
  });

  it("rejects a menu that came back instead of a result", () => {
    expect(isCheckinResultText("🤖 主菜单\n\n点击下方按钮使用。")).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// isReplyKeyboardOutcome & waitForBotReply -- skip unrelated follow-up messages
// ---------------------------------------------------------------------------

describe("isReplyKeyboardOutcome", () => {
  it("skips a delayed tutorial or menu card when no custom matcher is set", () => {
    const tutorial = { id: 1, message: "📖 不会用？看看站点教程。" } as any;
    expect(isReplyKeyboardOutcome(tutorial)).toBe(false);
  });

  it("accepts a real check-in result or explicit failure immediately", () => {
    expect(isReplyKeyboardOutcome({ id: 2, message: "✅ 签到成功，获得 8 G分" } as any)).toBe(true);
    expect(isReplyKeyboardOutcome({ id: 3, message: "⚠️ 签到失败：授权已失效" } as any)).toBe(true);
  });

  it("accepts a follow-up URL / Mini App button for CF verification", () => {
    const verifyMsg = {
      id: 4,
      message: "请完成人机验证",
      replyMarkup: new Api.ReplyInlineMarkup({
        rows: [
          new Api.KeyboardButtonRow({
            buttons: [new Api.KeyboardButtonUrl({ text: "我不是机器人", url: "https://example.com/verify" })],
          }),
        ],
      }),
    } as any;
    expect(isReplyKeyboardOutcome(verifyMsg)).toBe(true);
  });

  it("respects custom successContains / failContains matchers", () => {
    const customMsg = { id: 5, message: "今日奖励已发放" } as any;
    expect(isReplyKeyboardOutcome(customMsg, "奖励已发放")).toBe(true);
    expect(isReplyKeyboardOutcome({ id: 6, message: "📖 教程" } as any, "奖励已发放")).toBe(false);
  });
});

describe("waitForBotReply with acceptMessage", () => {
  it("keeps waiting past an unrelated tutorial message until the check-in result arrives", async () => {
    const handlers: Array<(ev: any) => void> = [];
    const fakeClient = {
      addEventHandler: vi.fn((fn: any, event: any) => {
        if (event?.constructor?.name === "NewMessage") handlers.push(fn);
      }),
      removeEventHandler: vi.fn(),
      getPeerId: vi.fn().mockResolvedValue("12345"),
    } as any;

    const promise = waitForBotReply(
      fakeClient,
      "test_bot",
      2000,
      undefined,
      false,
      (msg) => isReplyKeyboardOutcome(msg),
    );

    // Bot first sends an unrelated tutorial card, then the real check-in reply
    handlers[0]({ message: { id: 10, message: "📖 不会用？看看站点教程。" } });
    handlers[0]({ message: { id: 11, message: "✅ 签到成功，获得 8 G分" } });

    const replies = await promise;
    expect(replies).toHaveLength(2);
    expect(replies[replies.length - 1].message).toContain("签到成功");
  });
});

describe("normaliseAiBaseUrl", () => {
  it("strips trailing slashes and accidental /chat/completions suffix", () => {
    expect(normaliseAiBaseUrl("https://api.openai.com/v1/")).toBe("https://api.openai.com/v1");
    expect(normaliseAiBaseUrl("https://api.openai.com/v1/chat/completions")).toBe("https://api.openai.com/v1");
    expect(normaliseAiBaseUrl("https://openrouter.ai/api/v1/chat/completions/")).toBe("https://openrouter.ai/api/v1");
  });
});
