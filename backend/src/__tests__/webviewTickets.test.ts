// A ticket is the whole credential the viewer proxy runs on, so what it does and does not
// authorise is the boundary between a viewer and an open relay.

import { describe, it, expect } from "vitest";
import {
  issueWebviewTicket,
  registrableDomain,
  resolveWebviewTicket,
  sameParty,
  ticketAllowsUrl,
} from "../tg/webviewTickets";

describe("registrableDomain", () => {
  it("takes the last two labels under an ordinary TLD", () => {
    expect(registrableDomain("app.example.com")).toBe("example.com");
    expect(registrableDomain("example.com")).toBe("example.com");
    expect(registrableDomain("a.b.c.example.com")).toBe("example.com");
  });

  it("takes three labels under a country second-level suffix", () => {
    expect(registrableDomain("api.shop.com.au")).toBe("shop.com.au");
    expect(registrableDomain("www.bbc.co.uk")).toBe("bbc.co.uk");
    expect(registrableDomain("mail.dept.ac.nz")).toBe("dept.ac.nz");
    expect(registrableDomain("x.example.co.jp")).toBe("example.co.jp");
  });

  it("does not treat a public suffix as something anyone owns", () => {
    expect(registrableDomain("com.au")).toBe("com.au");
    expect(registrableDomain("co.uk")).toBe("co.uk");
  });

  it("is case and trailing-dot insensitive", () => {
    expect(registrableDomain("API.Shop.COM.AU.")).toBe("shop.com.au");
  });
});

describe("sameParty", () => {
  it("matches the domain itself and anything beneath it", () => {
    expect(sameParty("example.com", "example.com")).toBe(true);
    expect(sameParty("api.example.com", "example.com")).toBe(true);
  });

  it("does not match a name that merely ends the same way", () => {
    expect(sameParty("notexample.com", "example.com")).toBe(false);
    expect(sameParty("example.com.evil.test", "example.com")).toBe(false);
  });
});

describe("ticketAllowsUrl", () => {
  it("allows the exact origin it was issued for", () => {
    const ticket = issueWebviewTicket("https://app.example.com/start", "app");
    expect(ticketAllowsUrl(ticket, "https://app.example.com/anything?q=1")).toBe(true);
  });

  it("requires the exact origin, including scheme and port", () => {
    const ticket = issueWebviewTicket("https://app.example.com/start", "app");
    expect(ticketAllowsUrl(ticket, "https://app.example.com/v1/me")).toBe(true);
    expect(ticketAllowsUrl(ticket, "https://app.example.com:8443/v1/me")).toBe(false);
    expect(ticketAllowsUrl(ticket, "http://app.example.com/v1/me")).toBe(false);
    expect(ticketAllowsUrl(ticket, "https://api.example.com/v1/me")).toBe(false);
  });

  it("refuses sibling hosts under multi-label public suffixes", () => {
    const ticket = issueWebviewTicket("https://app.shop.com.au/start", "app");
    expect(ticketAllowsUrl(ticket, "https://app.shop.com.au/v1")).toBe(true);
    expect(ticketAllowsUrl(ticket, "https://app.shop.com.au:8443/v1")).toBe(false);
    expect(ticketAllowsUrl(ticket, "https://api.shop.com.au/v1")).toBe(false);
    expect(ticketAllowsUrl(ticket, "https://bank.com.au/login")).toBe(false);
    expect(ticketAllowsUrl(ticket, "https://anything.com.au/")).toBe(false);
  });

  it("refuses sibling tenants below country-code public suffixes", () => {
    const ticket = issueWebviewTicket("https://a.b.co.uk/start", "app");
    expect(ticketAllowsUrl(ticket, "https://a.b.co.uk/v1")).toBe(true);
    expect(ticketAllowsUrl(ticket, "https://a.b.co.uk:8443/v1")).toBe(false);
    expect(ticketAllowsUrl(ticket, "https://api.a.b.co.uk/v1")).toBe(false);
    expect(ticketAllowsUrl(ticket, "https://b.co.uk/")).toBe(false);
    expect(ticketAllowsUrl(ticket, "https://c.co.uk/login")).toBe(false);
  });

  it("refuses sibling tenants below shared-hosting suffixes", () => {
    const ticket = issueWebviewTicket("https://alice.github.io/start", "app");
    expect(ticketAllowsUrl(ticket, "https://alice.github.io/v1")).toBe(true);
    expect(ticketAllowsUrl(ticket, "https://api.alice.github.io/v1")).toBe(false);
    expect(ticketAllowsUrl(ticket, "https://bob.github.io/login")).toBe(false);
    expect(ticketAllowsUrl(ticket, "https://github.io/")).toBe(false);
  });

  it("requires IP literals to match exactly instead of treating them as domains", () => {
    const ipv4Ticket = issueWebviewTicket("https://203.0.113.8/start", "app");
    expect(ticketAllowsUrl(ipv4Ticket, "https://203.0.113.8/v1")).toBe(true);
    expect(ticketAllowsUrl(ipv4Ticket, "https://203.0.113.8:8443/v1")).toBe(false);
    expect(ticketAllowsUrl(ipv4Ticket, "https://203.0.113.9/v1")).toBe(false);

    const ipv6Ticket = issueWebviewTicket("https://[2001:db8::1]/start", "app");
    expect(ticketAllowsUrl(ipv6Ticket, "https://[2001:db8::1]/v1")).toBe(true);
    expect(ticketAllowsUrl(ipv6Ticket, "https://[2001:db8::1]:8443/v1")).toBe(false);
    expect(ticketAllowsUrl(ipv6Ticket, "https://[2001:db8::2]/v1")).toBe(false);
  });

  it("refuses an unrelated site and a non-http scheme", () => {
    const ticket = issueWebviewTicket("https://app.example.com/start", "app");
    expect(ticketAllowsUrl(ticket, "https://evil.test/")).toBe(false);
    expect(ticketAllowsUrl(ticket, "file:///etc/passwd")).toBe(false);
    expect(ticketAllowsUrl(ticket, "not a url")).toBe(false);
  });
});

describe("issueWebviewTicket", () => {
  it("refuses a scheme that cannot be proxied", () => {
    expect(() => issueWebviewTicket("file:///etc/passwd", "page")).toThrow(/http/i);
  });

  it("mints unguessable ids that resolve back to the ticket", () => {
    const a = issueWebviewTicket("https://example.com/", "page");
    const b = issueWebviewTicket("https://example.com/", "page");
    expect(a.id).not.toBe(b.id);
    expect(a.id.length).toBeGreaterThanOrEqual(32);
    expect(resolveWebviewTicket(a.id)?.origin).toBe("https://example.com");
    expect(resolveWebviewTicket("nope")).toBeUndefined();
  });
});
