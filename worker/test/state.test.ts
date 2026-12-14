import { describe, expect, it } from "vitest";
import { DEFAULT_FAIL_AFTER_MINUTES, DEFAULT_RECOVER_AFTER_MINUTES, DEFAULT_THRESHOLDS, effectiveMode, initialState, step } from "../src/state";
import { FAKE_ORIGIN_URL, TEST_HOST, originForHost, siteForHost } from "../src/sites";
import type { SiteState } from "../src/types";

const T = DEFAULT_THRESHOLDS;
const failover = (since = 0): SiteState => ({ mode: "failover", since, bad: 0, good: 0 });

describe("state machine", () => {
  it("the defaults are Tom's rules (60 minutes since the DNS swap, 2026-11-02): down for more than 60 minutes to fail over, up for more than 10 to recover", () => {
    expect(DEFAULT_FAIL_AFTER_MINUTES).toBe(60);
    expect(DEFAULT_RECOVER_AFTER_MINUTES).toBe(10);
    expect(DEFAULT_THRESHOLDS).toEqual({ failAfter: 60, recoverAfter: 10 });
  });
  it("fails over on the 61st consecutive unhealthy check, 60 full minutes after the first one, and not before", () => {
    let s = initialState(0);
    for (let m = 0; m < 60; m++) {                    // checks at minutes 0..59: 60 checks, which span only 59 minutes
      const r = step(s, false, m * 60, T);
      expect(r.changed).toBe(false);
      s = r.next;
    }
    expect(s.mode).toBe("normal");
    expect(s.bad).toBe(60);
    const r = step(s, false, 60 * 60, T);             // the 61st check, exactly 60 minutes after the first
    expect(r.next.mode).toBe("failover");
    expect(r.next.since).toBe(60 * 60);
    expect(r.changed).toBe(true);
    expect(r.reason).toBe("61 unhealthy checks over 60 minutes");
  });
  it("60 unhealthy checks in a row (59 minutes) and three unhealthy minutes don't switch", () => {
    let s = initialState(0);
    for (let m = 0; m < 3; m++) s = step(s, false, m * 60, T).next;
    expect(s.mode).toBe("normal");
    for (let m = 3; m < 60; m++) s = step(s, false, m * 60, T).next;
    expect(s.mode).toBe("normal");
  });
  it("one healthy check resets the bad count", () => {
    let s = initialState(0);
    let now = 0;
    for (let m = 1; m <= 60; m++) s = step(s, false, (now += 60), T).next;
    expect(s.mode).toBe("normal");
    s = step(s, true, (now += 60), T).next;
    expect(s.bad).toBe(0);
    for (let m = 1; m <= 60; m++) s = step(s, false, (now += 60), T).next;
    expect(s.mode).toBe("normal");                   // 60 again, not 120
    expect(step(s, false, (now += 60), T).next.mode).toBe("failover");
  });
  it("recovers on the 11th consecutive healthy check, 10 full minutes after the first, even right after the switch: there is no minimum time in failover", () => {
    let s = failover(0);
    for (let m = 0; m < 10; m++) {                    // checks at minutes 0..9: 10 checks span 9 minutes
      const r = step(s, true, m * 60, T);
      expect(r.changed).toBe(false);
      s = r.next;
    }
    expect(s.mode).toBe("failover");
    expect(s.good).toBe(10);
    const r = step(s, true, 10 * 60, T);              // the 11th check, exactly 10 minutes after the first (the old rule held it to 15)
    expect(r.next.mode).toBe("normal");
    expect(r.changed).toBe(true);
    expect(r.next.since).toBe(10 * 60);
    expect(r.reason).toBe("11 healthy checks over 10 minutes");
  });
  it("recovers on the 11th healthy check however long the site was down", () => {
    let s = failover(0);
    for (let m = 0; m < 10; m++) s = step(s, true, 86400 + m * 60, T).next;
    expect(s.mode).toBe("failover");
    expect(step(s, true, 86400 + 10 * 60, T).next.mode).toBe("normal");
  });
  it("keeps counting unhealthy checks in failover without changing mode", () => {
    let s = failover(0);
    for (let m = 1; m <= 40; m++) {
      const r = step(s, false, m * 60, T);
      expect(r.changed).toBe(false);
      s = r.next;
    }
    expect(s).toEqual({ mode: "failover", since: 0, bad: 40, good: 0 });
  });
  it("the thresholds are a parameter: 3 and 2 switch on the 4th bad check and recover on the 3rd good check", () => {
    const fast = { failAfter: 3, recoverAfter: 2 };
    let s = initialState(0);
    for (let m = 1; m <= 3; m++) s = step(s, false, m * 60, fast).next;
    expect(s.mode).toBe("normal");
    const r = step(s, false, 240, fast);
    expect(r.next.mode).toBe("failover");
    expect(r.reason).toBe("4 unhealthy checks over 3 minutes");
    s = step(r.next, true, 300, fast).next;
    s = step(s, true, 360, fast).next;
    expect(s.mode).toBe("failover");
    const back = step(s, true, 420, fast);
    expect(back.next.mode).toBe("normal");
    expect(back.reason).toBe("3 healthy checks over 2 minutes");
  });
  it("a threshold of 1 acts on the second check", () => {
    const one = { failAfter: 1, recoverAfter: 1 };
    const down = step(initialState(0), false, 0, one).next;
    expect(down.mode).toBe("normal");
    expect(step(down, false, 60, one).next.mode).toBe("failover");
    const up = step(failover(0), true, 0, one).next;
    expect(up.mode).toBe("failover");
    expect(step(up, true, 60, one).next.mode).toBe("normal");
  });
  it("two sites stepped side by side never affect each other", () => {
    // learn is down for 61 checks, degrees is down for 60 and then healthy. Each state only ever sees its own checks.
    let learn = initialState(0), degrees = initialState(0);
    for (let m = 0; m < 60; m++) { learn = step(learn, false, m * 60, T).next; degrees = step(degrees, false, m * 60, T).next; }
    expect(learn.mode).toBe("normal");
    expect(degrees.mode).toBe("normal");
    learn = step(learn, false, 60 * 60, T).next;
    degrees = step(degrees, true, 60 * 60, T).next;
    expect(learn.mode).toBe("failover");
    expect(degrees).toEqual({ mode: "normal", since: 0, bad: 0, good: 1 });
  });
  it("overrides and drills win over state", () => {
    const n = initialState(0), f = { mode: "failover" as const, since: 0, bad: 0, good: 0 };
    expect(effectiveMode(n, "force-static", null, 10)).toBe("failover");
    expect(effectiveMode(f, "force-origin", null, 10)).toBe("normal");
    expect(effectiveMode(n, "auto", { warn_from: 0, switch_at: 100, switch_until: 400 }, 200)).toBe("failover");
    expect(effectiveMode(n, "auto", { warn_from: 0, switch_at: 100, switch_until: 400 }, 50)).toBe("normal");
  });
  it("one unhealthy minute in failover resets the healthy streak", () => {
    let s = failover(0);
    let now = 3600;
    for (let m = 1; m <= 5; m++) s = step(s, true, (now += 60), T).next;
    expect(s.good).toBe(5);
    s = step(s, false, (now += 60), T).next;
    expect(s.good).toBe(0);
    expect(s.mode).toBe("failover");
    for (let m = 1; m <= 10; m++) s = step(s, true, (now += 60), T).next;
    expect(s.mode).toBe("failover");                 // 10 healthy checks in a row are not yet more than 10 minutes
    expect(step(s, true, (now += 60), T).next.mode).toBe("normal");
  });
  it("a drill ends exactly at switch_until, and force-origin beats an active drill", () => {
    const n = initialState(0);
    const drill = { warn_from: 0, switch_at: 100, switch_until: 400 };
    expect(effectiveMode(n, "auto", drill, 99)).toBe("normal");
    expect(effectiveMode(n, "auto", drill, 100)).toBe("failover");   // switch_at is inclusive
    expect(effectiveMode(n, "auto", drill, 399)).toBe("failover");
    expect(effectiveMode(n, "auto", drill, 400)).toBe("normal");     // switch_until is exclusive
    expect(effectiveMode(n, "auto", drill, 401)).toBe("normal");
    expect(effectiveMode(n, "force-origin", drill, 200)).toBe("normal");
  });
  it("does not treat inherited object keys as hostnames", () => {
    for (const h of ["constructor", "__proto__", "toString", "hasOwnProperty", "valueOf"]) {
      expect(siteForHost(h)).toBeNull();
      expect(originForHost(h)).toBeNull();
    }
  });
  it("looks hosts up case-insensitively and finds the test origin", () => {
    expect(siteForHost("LEARN.Saylor.org")).toBe("learn");
    expect(originForHost(TEST_HOST)).toBe(FAKE_ORIGIN_URL);
    expect(originForHost("learn.saylor.org")).toBeNull();
  });
  it("the fake origin URL is an https URL with no trailing slash (route.ts appends the path to it)", () => {
    const u = new URL(FAKE_ORIGIN_URL);
    expect(u.protocol).toBe("https:");
    expect(FAKE_ORIGIN_URL.endsWith("/")).toBe(false);
  });
  it("maps hostnames", () => {
    expect(siteForHost("learn.saylor.org")).toBe("learn");
    expect(siteForHost("degrees.saylor.org")).toBe("degrees");
    expect(siteForHost("failover-test.saylor.org")).toBe("learn");
    expect(siteForHost("example.com")).toBeNull();
  });
});
