// The env report is what tells an operator whether a browser install is really usable, so a
// report that never came back must not look like a browser without WebGL: the probe reads
// its fingerprint off an https page, a redirect there kills the context mid-call, and the
// resulting empty report used to be reported as "No WebGL" next to the page-not-readable
// warning. WebGL itself was fine -- measured: "WebGL 1.0 (OpenGL ES 2.0 Chromium)".

import { describe, it, expect } from "vitest";
import { envReview } from "../jobs/cloudflare";

const PAGE_UNREADABLE = /could not be read/i;
const NO_WEBGL = /^No WebGL\./;
const NO_WEBGL2 = /^No WebGL2/;

describe("envReview", () => {
  it("does not claim a missing WebGL stack when the probe never answered", () => {
    const { warnings, notes } = envReview({
      probeError: "page.evaluate: Execution context was destroyed, most likely because of a navigation",
    });

    expect(warnings.some((w) => PAGE_UNREADABLE.test(w))).toBe(true);
    expect(notes.filter((n) => NO_WEBGL.test(n) || NO_WEBGL2.test(n))).toEqual([]);
  });

  it("reports a browser that answered without a GL stack", () => {
    const { notes } = envReview({ webgl: "unavailable", webgl2: false });

    expect(notes.filter((n) => NO_WEBGL.test(n))).toHaveLength(1);
    expect(notes.filter((n) => NO_WEBGL2.test(n))).toHaveLength(1);
  });

  it("says nothing about WebGL when the stack is there", () => {
    const { notes } = envReview({ webgl: "Google Inc. / SwiftShader", webgl2: true });

    expect(notes.filter((n) => NO_WEBGL.test(n) || NO_WEBGL2.test(n))).toEqual([]);
  });
});
