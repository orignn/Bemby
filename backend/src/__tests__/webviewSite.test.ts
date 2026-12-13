// The viewer origin serves a framed page at its own root, which is the only arrangement a Mini
// App's router survives. These cover the claim handshake, what the cookie does and does not
// authorise, and the header rewriting in both directions.
//
// assertPublicUrl is stubbed because the upstream here is on loopback, which it exists to
// refuse; its own rules are covered by safeFetch.test.ts.
const { assertUpstreamUrl, fetchUpstream } = vi.hoisted(() => ({
  assertUpstreamUrl: vi.fn(),
  fetchUpstream: vi.fn(),
}));

vi.mock("../tg/safeFetch", async () => {
  const actual = await vi.importActual<typeof import("../tg/safeFetch")>("../tg/safeFetch");
  return {
    ...actual,
    assertPublicUrl: assertUpstreamUrl,
    ssrfSafeFetch: fetchUpstream,
  };
});

import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import { chromium } from "playwright-core";
import express from "express";
import http from "http";
import { AddressInfo } from "net";
import webviewSiteRouter from "../routes/webviewSite";
import { chromiumExecutable } from "../jobs/cfBrowser";
import {
  issueWebviewTicket,
  WEBVIEW_CLAIM_PATH,
  WEBVIEW_COOKIE,
  webviewClaimUrl,
} from "../tg/webviewTickets";

let upstream: http.Server;
let upstreamUrl = "";
let viewer: http.Server;
let viewerUrl = "";
let lastRequest: { url: string; method: string; headers: http.IncomingHttpHeaders } = {
  url: "",
  method: "",
  headers: {},
};

beforeAll(async () => {
  assertUpstreamUrl.mockResolvedValue(undefined);
  fetchUpstream.mockImplementation((
    url: string,
    init: RequestInit,
    options?: { followRedirects?: boolean },
  ) => fetch(url, {
    ...init,
    redirect: options?.followRedirects === false ? "manual" : "follow",
  }));
  upstream = http.createServer((req, res) => {
    lastRequest = { url: req.url ?? "", method: req.method ?? "", headers: req.headers };
    if (req.url === "/oversized-header") {
      res.writeHead(200, {
        "content-type": "application/octet-stream",
        "content-length": String(10 * 1024 * 1024 + 1),
      });
      res.end(Buffer.from([1]));
      return;
    }
    if (req.url === "/known-size") {
      res.writeHead(200, { "content-type": "application/octet-stream", "content-length": "4" });
      res.end("data");
      return;
    }
    if (req.url === "/without-length") {
      res.writeHead(200, { "content-type": "application/octet-stream" });
      res.end();
      return;
    }
    if (req.url === "/encoded") {
      res.writeHead(200, {
        "content-type": "application/octet-stream",
        "content-encoding": "gzip",
        "content-length": "123",
      });
      res.end();
      return;
    }
    if (req.url === "/html-length") {
      const html = "<html><body>Original</body></html>";
      res.writeHead(200, { "content-type": "text/html", "content-length": Buffer.byteLength(html) });
      res.end(html);
      return;
    }
    if (req.url === "/oversized-stream") {
      res.writeHead(200, { "content-type": "text/html" });
      res.write(Buffer.alloc(10 * 1024 * 1024));
      setImmediate(() => res.end(Buffer.from([1])));
      return;
    }
    if (req.url === "/at-body-limit") {
      res.writeHead(200, { "content-type": "application/octet-stream" });
      res.end(Buffer.alloc(10 * 1024 * 1024, "x"));
      return;
    }
    if (req.url?.startsWith("/api/")) {
      res.writeHead(200, {
        "content-type": "application/json",
        "set-cookie": "sid=abc; Domain=bot.example.com; Path=/; Secure; SameSite=None",
      });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    if (req.url === "/go") {
      res.writeHead(302, { location: `${upstreamUrl}/landed` });
      res.end();
      return;
    }
    res.writeHead(200, {
      "content-type": "text/html",
      "x-frame-options": "SAMEORIGIN",
      "content-security-policy": "frame-ancestors 'self'",
    });
    res.end(
      `<!doctype html><html><head><base href="https://elsewhere.example/">` +
        `<script type="module" src="/assets/app.js"></script>` +
        `<script src="${upstreamUrl}/assets/two.js"></script>` +
        `<script src="https://telegram.org/js/telegram-web-app.js"></script>` +
        `</head><body>hello</body></html>`,
    );
  });
  await new Promise<void>((r) => upstream.listen(0, "127.0.0.1", r));
  upstreamUrl = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`;

  const app = express();
  app.use(webviewSiteRouter);
  viewer = app.listen(0, "127.0.0.1");
  await new Promise<void>((r) => viewer.once("listening", () => r()));
  viewerUrl = `http://127.0.0.1:${(viewer.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise<void>((r) => upstream.close(() => r()));
  await new Promise<void>((r) => viewer.close(() => r()));
});

/** Walks the claim handshake and returns the cookie a browser would then hold. */
async function claim(target: string): Promise<{ cookie: string; location: string }> {
  const ticket = issueWebviewTicket(target, "app");
  const claimUrl = webviewClaimUrl(ticket.id, target, viewerUrl);
  const resp = await fetch(claimUrl, { redirect: "manual" });
  expect(resp.status).toBe(302);
  const setCookie = resp.headers.get("set-cookie") ?? "";
  expect(setCookie).toContain(WEBVIEW_COOKIE);
  // HttpOnly is the point: the page must not be able to read its own ticket
  expect(setCookie).toContain("HttpOnly");
  return {
    cookie: setCookie.split(";")[0],
    location: resp.headers.get("location") ?? "",
  };
}

describe("the claim handshake", () => {
  it("puts the ticket in an HttpOnly cookie and sends the page to its own path", async () => {
    const { location } = await claim(`${upstreamUrl}/?tgWebAppStartParam=xyz`);
    // The app's own path, not the proxy's -- which is what lets its router match
    expect(location).toBe("/?tgWebAppStartParam=xyz");
  });

  it("keeps the fragment out of the address it is given", async () => {
    const ticket = issueWebviewTicket(`${upstreamUrl}/`, "app");
    const url = webviewClaimUrl(ticket.id, `${upstreamUrl}/?a=1#tgWebAppData=secret`, viewerUrl);
    // A fragment is never sent to a server; the browser carries it across the redirect
    expect(url).toContain("#tgWebAppData=secret");
    expect(url.split("#")[0]).not.toContain("secret");
  });

  it("refuses a made-up ticket", async () => {
    const resp = await fetch(`${viewerUrl}${WEBVIEW_CLAIM_PATH}?t=nope&to=/`, {
      redirect: "manual",
    });
    expect(resp.status).toBe(401);
  });

  it("serves nothing without the cookie", async () => {
    const resp = await fetch(`${viewerUrl}/`);
    expect(resp.status).toBe(401);
  });
});

describe("serving the page at the root", () => {
  it("maps the path straight onto the site", async () => {
    const { cookie } = await claim(`${upstreamUrl}/`);
    const resp = await fetch(`${viewerUrl}/some/deep/path?q=1`, { headers: { cookie } });
    expect(resp.status).toBe(200);
    expect(lastRequest.url).toBe("/some/deep/path?q=1");
  });

  it("drops the framing headers and lets only the panel's domain frame it", async () => {
    const { cookie } = await claim(`${upstreamUrl}/`);
    const resp = await fetch(`${viewerUrl}/`, { headers: { cookie } });
    // X-Frame-Options cannot express "a sibling host", and SAMEORIGIN would refuse the panel
    expect(resp.headers.get("x-frame-options")).toBeNull();
    expect(resp.headers.get("content-security-policy")).toContain("frame-ancestors");
    expect(resp.headers.get("content-security-policy")).not.toContain("'none'");
  });

  it("folds the site's absolute URLs onto this origin and leaves a third party's alone", async () => {
    const { cookie } = await claim(`${upstreamUrl}/`);
    const html = await fetch(`${viewerUrl}/`, { headers: { cookie } }).then((r) => r.text());
    expect(html).not.toMatch(/<base\b/i);
    // Its own absolute URL would leave this origin and be refused by CORS
    expect(html).toContain('src="/assets/two.js"');
    // A relative one already points here, so it is untouched
    expect(html).toContain('src="/assets/app.js"');
    // Telegram's SDK must stay where it is, or the ticket refuses it and the app has no WebApp
    expect(html).toContain('src="https://telegram.org/js/telegram-web-app.js"');
    expect(html).toContain("TelegramWebviewProxy");
  });

  it("keeps a redirect to the site inside the viewer", async () => {
    const { cookie } = await claim(`${upstreamUrl}/`);
    const resp = await fetch(`${viewerUrl}/go`, { headers: { cookie }, redirect: "manual" });
    expect(resp.headers.get("location")).toBe("/landed");
  });
});

describe("bounded upstream responses", () => {
  it("does not forward a synthetic 204 content length for HEAD", async () => {
    fetchUpstream.mockResolvedValueOnce(new Response(null, {
      status: 204,
      headers: { "content-type": "application/octet-stream", "content-length": "17" },
    }));
    const { cookie } = await claim(`${upstreamUrl}/`);
    const response = await fetch(`${viewerUrl}/no-content`, { method: "HEAD", headers: { cookie } });
    expect(response.status).toBe(204);
    expect(response.headers.has("content-length")).toBe(false);
    expect(await response.text()).toBe("");
  });

  it("accepts a bodyless HEAD even when its representation exceeds the body limit", async () => {
    const { cookie } = await claim(`${upstreamUrl}/`);
    const response = await fetch(`${viewerUrl}/oversized-header`, {
      method: "HEAD",
      headers: { cookie },
    });

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("application/octet-stream");
    expect(response.headers.get("content-length")).toBe(String(10 * 1024 * 1024 + 1));
    expect(await response.text()).toBe("");
    expect(lastRequest.method).toBe("HEAD");
    const known = await fetch(`${viewerUrl}/known-size`, { method: "HEAD", headers: { cookie } });
    expect(known.headers.get("content-length")).toBe("4");
    expect(await known.text()).toBe("");
  });

  it("does not invent a HEAD length for unknown, encoded, or rewritten content", async () => {
    const { cookie } = await claim(`${upstreamUrl}/`);
    for (const path of ["/without-length", "/encoded", "/html-length"]) {
      const response = await fetch(`${viewerUrl}${path}`, {
        method: "HEAD",
        headers: { cookie },
      });
      expect(response.status).toBe(200);
      expect(response.headers.has("content-length")).toBe(false);
      expect(await response.text()).toBe("");
    }
  });

  it("accepts a response of exactly 10 MiB", async () => {
    const { cookie } = await claim(`${upstreamUrl}/`);
    const response = await fetch(`${viewerUrl}/at-body-limit`, { headers: { cookie } });

    expect(response.status).toBe(200);
    expect((await response.arrayBuffer()).byteLength).toBe(10 * 1024 * 1024);
  });

  it("rejects an oversized response from its declared length", async () => {
    const { cookie } = await claim(`${upstreamUrl}/`);
    const response = await fetch(`${viewerUrl}/oversized-header`, { headers: { cookie } });

    expect(response.status).toBe(502);
    expect(await response.json()).toEqual({ error: "Upstream response too large" });
  });

  it("stops reading oversized chunked HTML before rewriting or sending it", async () => {
    const { cookie } = await claim(`${upstreamUrl}/`);
    const response = await fetch(`${viewerUrl}/oversized-stream`, { headers: { cookie } });

    expect(response.status).toBe(502);
    expect(response.headers.get("content-type")).toContain("application/json");
    expect(await response.json()).toEqual({ error: "Upstream response too large" });
  });

  it("still refuses a disallowed URL with 400", async () => {
    const { cookie } = await claim(`${upstreamUrl}/`);
    assertUpstreamUrl.mockRejectedValueOnce(new Error("Private IP not allowed"));
    const response = await fetch(`${viewerUrl}/`, { headers: { cookie } });

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "URL not allowed" });
  });

  it.each(["URL validation", "response headers", "response body"])(
    "enforces the 30-second deadline while waiting for %s",
    async (phase) => {
      const { cookie } = await claim(`${upstreamUrl}/`);
      const fetchCallsBefore = fetchUpstream.mock.calls.length;
      const stalled = new Promise<never>(() => {});
      let signal: AbortSignal | null | undefined;
      if (phase === "URL validation") {
        assertUpstreamUrl.mockReturnValueOnce(stalled);
      } else {
        fetchUpstream.mockImplementationOnce((_url: string, init: RequestInit) => {
          signal = init.signal;
          if (phase === "response headers") return stalled;
          return Promise.resolve(new Response(new ReadableStream({
            start(controller) {
              controller.enqueue(new Uint8Array([1]));
              signal?.addEventListener("abort", () => {
                controller.error(new DOMException("Aborted", "AbortError"));
              }, { once: true });
            },
          }), { headers: { "content-type": "text/html" } }));
        });
      }
      const realSetTimeout = globalThis.setTimeout;
      const timeoutSpy = vi.spyOn(globalThis, "setTimeout").mockImplementation(
        (callback, delay, ...args) => realSetTimeout(callback, delay === 30_000 ? 1 : delay, ...args),
      );
      try {
        const response = await fetch(`${viewerUrl}/stall`, { headers: { cookie } });

        expect(response.status).toBe(504);
        expect(await response.json()).toEqual({ error: "upstream request timed out" });
        expect(timeoutSpy).toHaveBeenCalledWith(expect.any(Function), 30_000);
        if (phase === "URL validation") {
          expect(fetchUpstream).toHaveBeenCalledTimes(fetchCallsBefore);
        } else {
          expect(signal?.aborted).toBe(true);
        }
      } finally {
        timeoutSpy.mockRestore();
      }
    },
  );
});

describe("cookies", () => {
  it("re-scopes the site's cookie for this origin", async () => {
    const { cookie } = await claim(`${upstreamUrl}/`);
    const resp = await fetch(`${viewerUrl}/api/v1/me`, { headers: { cookie } });
    const setCookie = resp.headers.get("set-cookie") ?? "";
    expect(setCookie).toContain("sid=abc");
    // The site's Domain is not ours, and Secure/SameSite=None would be dropped over http
    expect(setCookie).not.toMatch(/domain=/i);
    expect(setCookie).not.toMatch(/samesite=none/i);
    expect(setCookie).toContain("SameSite=Lax");
  });

  it("forwards the site's own cookies but never the viewer ticket", async () => {
    const { cookie } = await claim(`${upstreamUrl}/`);
    await fetch(`${viewerUrl}/api/v1/me`, { headers: { cookie: `${cookie}; sid=abc` } });
    expect(lastRequest.headers.cookie).toBe("sid=abc");
    expect(lastRequest.headers.cookie).not.toContain(WEBVIEW_COOKIE);
  });
});

// A Mini App's signed account data rides in the fragment, and the whole handshake rests on
// the browser carrying it across the claim redirect -- something no amount of checking the
// URL we build can show. A real one has to walk it.
describe.skipIf(!chromiumExecutable("free"))("the fragment a Mini App reads its account from", () => {
  it("survives the claim redirect, so the app can still find its initData", async () => {
    const browser = await chromium.launch({
      executablePath: chromiumExecutable("free"),
      headless: true,
    });
    try {
      const signed = `${upstreamUrl}/#tgWebAppData=query_id%3DTEST%26user%3D%257B%2522id%2522%253A1%257D&tgWebAppVersion=7.0`;
      const ticket = issueWebviewTicket(`${upstreamUrl}/`, "app");
      const page = await browser.newPage();
      await page.goto(webviewClaimUrl(ticket.id, signed, viewerUrl), {
        waitUntil: "domcontentloaded",
      });

      expect(page.url()).toContain("#tgWebAppData=");
      expect(await page.evaluate(() => location.hash)).toContain("query_id%3DTEST");
      // On the app's own path, which is what its router needs
      expect(await page.evaluate(() => location.pathname)).toBe("/");
    } finally {
      await browser.close();
    }
  }, 60_000);
});
