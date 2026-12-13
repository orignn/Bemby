// The SSRF guard decides whether the server may be pointed at an address, so the ranges it
// refuses are a security boundary rather than a detail. Every case here is one that reaches
// something internal if it is let through.

const { fetchUpstream } = vi.hoisted(() => ({ fetchUpstream: vi.fn() }));

vi.mock("undici", async (importOriginal) => ({
  ...(await importOriginal<typeof import("undici")>()),
  fetch: fetchUpstream,
}));

import { beforeEach, describe, it, expect, vi } from "vitest";
import { isBlockedIp, assertPublicUrl, headersAllowFraming, ssrfSafeFetch } from "../tg/safeFetch";
import { issueWebviewTicket, ticketAllowsUrl } from "../tg/webviewTickets";

describe("isBlockedIp -- IPv4", () => {
  it("blocks loopback, RFC1918 and link-local", () => {
    for (const ip of [
      "0.0.0.0",
      "127.0.0.1",
      "127.1.2.3",
      "10.0.0.1",
      "172.16.0.1",
      "172.31.255.255",
      "192.168.1.1",
      "169.254.169.254", // cloud metadata
    ]) {
      expect(isBlockedIp(ip), ip).toBe(true);
    }
  });

  it("blocks carrier-grade NAT, benchmarking, documentation and multicast ranges", () => {
    for (const ip of [
      "100.64.0.1",
      "100.127.255.255",
      "192.0.0.1",
      "192.0.2.1",
      "198.18.0.1",
      "198.19.255.255",
      "198.51.100.1",
      "203.0.113.1",
      "224.0.0.1",
      "255.255.255.255",
    ]) {
      expect(isBlockedIp(ip), ip).toBe(true);
    }
  });

  it("allows ordinary public addresses", () => {
    for (const ip of ["1.1.1.1", "8.8.8.8", "100.63.255.255", "100.128.0.1", "172.15.0.1", "172.32.0.1"]) {
      expect(isBlockedIp(ip), ip).toBe(false);
    }
  });
});

describe("isBlockedIp -- IPv6", () => {
  it("blocks loopback, unspecified, unique-local, link-local and multicast", () => {
    for (const ip of ["::", "::1", "fc00::1", "fd12:3456::1", "fe80::1", "febf::1", "ff02::1"]) {
      expect(isBlockedIp(ip), ip).toBe(true);
    }
  });

  it("blocks an IPv4-mapped private address in either notation", () => {
    // The same address written two ways; a prefix-matching check sees only one of them
    for (const ip of [
      "::ffff:127.0.0.1",
      "::ffff:7f00:1",
      "::ffff:10.0.0.1",
      "::ffff:169.254.169.254",
      "0:0:0:0:0:ffff:127.0.0.1",
    ]) {
      expect(isBlockedIp(ip), ip).toBe(true);
    }
  });

  it("blocks a private destination behind the NAT64 prefix", () => {
    expect(isBlockedIp("64:ff9b::127.0.0.1")).toBe(true);
    expect(isBlockedIp("64:ff9b::192.168.0.1")).toBe(true);
  });

  it("allows ordinary public addresses, mapped ones included", () => {
    expect(isBlockedIp("2606:4700:4700::1111")).toBe(false);
    expect(isBlockedIp("::ffff:1.1.1.1")).toBe(false);
    expect(isBlockedIp("64:ff9b::8.8.8.8")).toBe(false);
  });

  it("rejects anything that is not an address at all", () => {
    for (const value of ["", "not-an-ip", "999.1.1.1", "::gggg"]) {
      expect(isBlockedIp(value), value).toBe(true);
    }
  });
});

describe("assertPublicUrl", () => {
  it("refuses a non-http scheme", async () => {
    await expect(assertPublicUrl("file:///etc/passwd")).rejects.toThrow(/http/i);
    await expect(assertPublicUrl("gopher://example.com/")).rejects.toThrow(/http/i);
  });

  it("refuses a private IP literal", async () => {
    await expect(assertPublicUrl("http://127.0.0.1:3000/")).rejects.toThrow(/private/i);
    await expect(assertPublicUrl("http://169.254.169.254/latest/meta-data/")).rejects.toThrow(/private/i);
  });

  it("refuses a bracketed IPv6 literal that maps to loopback", async () => {
    await expect(assertPublicUrl("http://[::ffff:127.0.0.1]:3000/")).rejects.toThrow(/private/i);
    await expect(assertPublicUrl("http://[::1]:3000/")).rejects.toThrow(/private/i);
  });

  it("accepts a public IP literal", async () => {
    await expect(assertPublicUrl("https://1.1.1.1/")).resolves.toBeUndefined();
  });

  it("refuses a name that resolves to loopback", async () => {
    // localhost resolves to 127.0.0.1 and/or ::1 on every platform this runs on
    await expect(assertPublicUrl("http://localhost:3000/")).rejects.toThrow(/private/i);
  });
});

describe("ssrfSafeFetch redirect cleanup", () => {
  beforeEach(() => fetchUpstream.mockReset());

  it("cancels a followed redirect before fetching the next hop and returns the final body", async () => {
    let canceled = false;
    fetchUpstream
      .mockImplementationOnce(async () => new Response(new ReadableStream({
        cancel() { canceled = true; },
      }), { status: 302, headers: { location: "https://1.1.1.1/final" } }))
      .mockImplementationOnce(async () => {
        expect(canceled).toBe(true);
        return new Response("final body");
      });

    const response = await ssrfSafeFetch("https://1.1.1.1/start", {});
    expect(await response.text()).toBe("final body");
    expect(fetchUpstream).toHaveBeenCalledTimes(2);
  });

  it("cancels a redirect body before reporting an invalid Location", async () => {
    let canceled = false;
    fetchUpstream.mockResolvedValueOnce(new Response(new ReadableStream({
      cancel() { canceled = true; },
    }), { status: 302, headers: { location: "http://[invalid" } }));

    await expect(ssrfSafeFetch("https://1.1.1.1/start", {})).rejects.toThrow();
    expect(canceled).toBe(true);
    expect(fetchUpstream).toHaveBeenCalledTimes(1);
  });

  it("does not forward the original body or entity headers after a cross-origin redirect", async () => {
    const requestBody = "placeholder request body";
    fetchUpstream
      .mockImplementationOnce(async (_url: string, init: RequestInit) => {
        expect(init.body).toBe(requestBody);
        return new Response(null, { status: 307, headers: { location: "https://8.8.8.8/next" } });
      })
      .mockImplementationOnce(async (_url: string, init: RequestInit) => {
        expect(init.method).toBe("GET");
        expect(init.body).toBeUndefined();
        const headers = new Headers(init.headers);
        for (const name of ["content-length", "content-type", "content-encoding", "transfer-encoding"]) {
          expect(headers.has(name), name).toBe(false);
        }
        return new Response("final response body");
      });

    const response = await ssrfSafeFetch("https://1.1.1.1/start", {
      method: "POST",
      body: requestBody,
      headers: {
        "content-length": String(requestBody.length),
        "content-type": "text/plain",
        "content-encoding": "identity",
        "transfer-encoding": "chunked",
      },
    });
    expect(await response.text()).toBe("final response body");
    expect(fetchUpstream).toHaveBeenCalledTimes(2);
  });

  it("preserves the request body through a same-origin redirect", async () => {
    fetchUpstream
      .mockImplementationOnce(async () => new Response(null, {
        status: 307,
        headers: { location: "https://1.1.1.1/same-origin" },
      }))
      .mockImplementationOnce(async (_url: string, init: RequestInit) => {
        expect(init.body).toBe("same-origin request body");
        return new Response("done");
      });

    const response = await ssrfSafeFetch("https://1.1.1.1/start", {
      method: "POST",
      body: "same-origin request body",
    });
    expect(await response.text()).toBe("done");
  });

  it("rejects ticket redirects that change port or scheme before fetching them", async () => {
    const ticket = issueWebviewTicket("https://1.1.1.1/start", "app");
    fetchUpstream.mockResolvedValueOnce(new Response(null, {
      status: 302,
      headers: { location: "http://1.1.1.1:8443/next" },
    }));

    await expect(ssrfSafeFetch("https://1.1.1.1/start", {}, {
      authorizeRedirect: (target) => ticketAllowsUrl(ticket, target),
    })).rejects.toThrow("Redirect target is outside this viewer session");
    expect(fetchUpstream).toHaveBeenCalledTimes(1);
  });

  it("converts a cross-origin POST redirect to an empty GET", async () => {
    fetchUpstream
      .mockImplementationOnce(async () => new Response(null, {
        status: 307,
        headers: { location: "https://8.8.8.8/next" },
      }))
      .mockImplementationOnce(async (_url: string, init: RequestInit) => {
        expect(init.method).toBe("GET");
        expect(init.body).toBeUndefined();
        return new Response("done");
      });

    const response = await ssrfSafeFetch("https://1.1.1.1/start", {
      method: "POST",
      body: "placeholder request body",
    });
    expect(await response.text()).toBe("done");
  });

  it("authorizes every redirect and never forwards credentials after a cross-origin hop", async () => {
    const credentials = new Headers({
      authorization: "Bearer placeholder",
      cookie: "session=placeholder",
      origin: "https://source.example",
      referer: "https://source.example/page",
      "x-api-key": "placeholder",
      "x-session-token": "placeholder",
    });
    const targets: string[] = [];
    fetchUpstream
      .mockImplementationOnce(async (_url: string, init: RequestInit) => {
        expect(new Headers(init.headers).get("authorization")).toBe("Bearer placeholder");
        return new Response(null, { status: 302, headers: { location: "/same-origin" } });
      })
      .mockImplementationOnce(async (_url: string, init: RequestInit) => {
        expect(new Headers(init.headers).get("authorization")).toBe("Bearer placeholder");
        return new Response(null, { status: 302, headers: { location: "https://8.8.8.8/cross-origin" } });
      })
      .mockImplementationOnce(async (_url: string, init: RequestInit) => {
        const headers = new Headers(init.headers);
        for (const name of credentials.keys()) expect(headers.has(name), name).toBe(false);
        return new Response(null, { status: 302, headers: { location: "https://9.9.9.9/second-cross-origin" } });
      })
      .mockImplementationOnce(async (_url: string, init: RequestInit) => {
        const headers = new Headers(init.headers);
        for (const name of credentials.keys()) expect(headers.has(name), name).toBe(false);
        return new Response(null, { status: 302, headers: { location: "https://1.1.1.1/rejected" } });
      });

    await expect(ssrfSafeFetch("https://1.1.1.1/start", { headers: credentials }, {
      authorizeRedirect: (target) => {
        targets.push(target);
        return target !== "https://1.1.1.1/rejected";
      },
    })).rejects.toThrow("Redirect target is outside this viewer session");

    expect(targets).toEqual([
      "https://1.1.1.1/same-origin",
      "https://8.8.8.8/cross-origin",
      "https://9.9.9.9/second-cross-origin",
      "https://1.1.1.1/rejected",
    ]);
    expect(fetchUpstream).toHaveBeenCalledTimes(4);
  });

  it("leaves a relayed redirect body untouched", async () => {
    const body = new ReadableStream({
      start(controller) {
        controller.enqueue(new Uint8Array([1]));
        controller.close();
      },
    });
    fetchUpstream.mockResolvedValueOnce(new Response(body, {
      status: 302,
      headers: { location: "https://1.1.1.1/final" },
    }));

    const response = await ssrfSafeFetch("https://1.1.1.1/start", {}, { followRedirects: false });
    expect(response.status).toBe(302);
    expect(await response.arrayBuffer()).toEqual(new Uint8Array([1]).buffer);
    expect(fetchUpstream).toHaveBeenCalledTimes(1);
  });
});

describe("headersAllowFraming", () => {
  it("refuses on X-Frame-Options", () => {
    expect(headersAllowFraming(new Headers({ "x-frame-options": "DENY" }))).toBe(false);
    expect(headersAllowFraming(new Headers({ "x-frame-options": "SAMEORIGIN" }))).toBe(false);
  });

  it("refuses on a frame-ancestors that is not a wildcard", () => {
    expect(
      headersAllowFraming(new Headers({ "content-security-policy": "frame-ancestors 'self'" })),
    ).toBe(false);
  });

  it("allows a wildcard frame-ancestors, and headers that say nothing", () => {
    expect(
      headersAllowFraming(new Headers({ "content-security-policy": "frame-ancestors *" })),
    ).toBe(true);
    expect(headersAllowFraming(new Headers())).toBe(true);
  });
});
