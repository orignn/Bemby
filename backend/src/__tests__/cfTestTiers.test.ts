// The self-test walks the builds on disk, and only those. Asking chromiumExecutable() for a
// tier instead answers with whatever is installed, so a free-only install was tested as
// "keyed" and came back "No licence key is configured, so there is no keyed build to test"
// -- a red failure for a build the operator does not have.

import { describe, it, expect, beforeEach, afterAll, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

vi.mock("../db/database", () => ({
  db: { prepare: () => ({ get: () => undefined, run: () => {}, all: () => [] }) },
}));

import { cfTestTiers } from "../jobs/cfBrowser";

const root = mkdtempSync(path.join(os.tmpdir(), "cftiers-"));
// dataDir() follows DB_PATH on every call, so each test points the cache somewhere new
const cache = () => path.join(root, "cloakbrowser");

beforeEach(() => {
  process.env.DB_PATH = path.join(root, "bemby.db");
  rmSync(cache(), { recursive: true, force: true });
  mkdirSync(cache(), { recursive: true });
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
  delete process.env.DB_PATH;
});

/** A build directory as CloakBrowser unpacks it; `-pro` is the keyed one. */
function makeBuild(version: string, keyed = false) {
  const dir = path.join(cache(), `chromium-${version}${keyed ? "-pro" : ""}`);
  // Same executable name the code looks for, so the fixture counts on any host
  const exe =
    process.platform === "darwin"
      ? "Chromium.app/Contents/MacOS/Chromium"
      : process.platform === "win32"
        ? "chrome.exe"
        : "chrome";
  mkdirSync(path.dirname(path.join(dir, exe)), { recursive: true });
  writeFileSync(path.join(dir, exe), "");
}

describe("cfTestTiers", () => {
  it("tests the free build alone when that is all there is", () => {
    makeBuild("146.0.7680.177.5");

    expect(cfTestTiers()).toEqual(["free"]);
  });

  it("tests both when both are unpacked, the keyed one first", () => {
    makeBuild("146.0.7680.177.5");
    makeBuild("146.0.7680.177.5", true);

    expect(cfTestTiers()).toEqual(["keyed", "free"]);
  });

  it("tests only the keyed build when the free one was never downloaded", () => {
    makeBuild("146.0.7680.177.5", true);

    expect(cfTestTiers()).toEqual(["keyed"]);
  });

  it("ignores a directory a download left half unpacked", () => {
    makeBuild("146.0.7680.177.5");
    mkdirSync(path.join(cache(), "chromium-147.0.0.1"), { recursive: true });

    expect(cfTestTiers()).toEqual(["free"]);
  });

  it("tests nothing when no build is installed", () => {
    expect(cfTestTiers()).toEqual([]);
  });
});
