import { env, runInDurableObject } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import worker from "../src/index";
import { PROBE_HEADER, probeToken } from "../src/bypass";
import { LIVE_FAIL_FLOOR, ORIGIN_PROBE_URL, defaultProbe, invalidThresholdVars, probeHealthy, probeUrl, runTick, thresholdsFromEnv } from "../src/health";
import { recordFailure, recordOk } from "../src/route";
import { DEFAULT_THRESHOLDS } from "../src/state";
import { FAKE_ORIGIN_URL, TEST_HOST } from "../src/sites";
import wranglerToml from "../wrangler.toml?raw";

const healthy = async () => ({ status: 200, body: '<input name="logintoken">', ms: 300 });
const down = async () => ({ status: 503, body: "", ms: 300 });
const noAlert = async () => {};

// The committed defaults make a switch take more than 60 unhealthy minutes (the 61st failed check). Tests that only need "a switch happens" use this env with a
// 3-minute threshold (the way the end-to-end drills do, the internal runbook (not in this public copy)); the ones about the real rule use `env` itself.
const fast = { ...env, FAIL_AFTER_MINUTES: "3" } as typeof env;

// Runs `n` ticks of one site, one minute apart starting at minute `from` (1-based), and returns the alerts it raised.
async function ticks(e: typeof env, site: "learn" | "degrees", probe: typeof healthy, from: number, n: number): Promise<any[]> {
  const alerts: any[] = [];
  for (let m = from; m < from + n; m++) await runTick(e, site, { probe, now: m * 60, alert: async (a) => { alerts.push(a); } });
  return alerts;
}
const stateOf = async (site: string) => JSON.parse((await env.STATE.get(`${site}:state`))!);

// Seeds the counter's last full minute. FailureCounter reads minute-1 by the clock at read time, so the same numbers go
// on the minute before now and on this minute: a clock tick between seeding and reading can't change what the tick sees.
async function seedCounter(site: string, fail: number, ok: number) {
  const stub = env.COUNTER.get(env.COUNTER.idFromName(site));
  const minute = Math.floor(Date.now() / 60000);
  await runInDurableObject(stub, async (_i, state) => {
    await state.storage.deleteAll();
    for (const m of [minute - 1, minute]) { await state.storage.put(`fail:${m}`, fail); await state.storage.put(`ok:${m}`, ok); }
  });
}
async function clearCounter(site: string) {
  await runInDurableObject(env.COUNTER.get(env.COUNTER.idFromName(site)), async (_i, state) => { await state.storage.deleteAll(); });
}

// isolatedStorage is off (vitest.config.ts), so KV and the counter persist across tests: reset every key a test uses.
beforeEach(async () => {
  for (const site of ["learn", "degrees"]) {
    for (const k of ["state", "history", "current", "stale_alerted", "override", "drill"]) await env.STATE.delete(`${site}:${k}`);
    await clearCounter(site);
  }
});

describe("probe rules", () => {
  it("a healthy login page is healthy", () => {
    expect(probeHealthy(200, '<input name="logintoken">', 300)).toEqual({ healthy: true, why: "ok" });
  });
  it("maintenance page with 200 is unhealthy", () => {   // Review Focus 5
    expect(probeHealthy(200, "<title>Site is in maintenance mode | Saylor University</title>", 300)).toEqual({ healthy: false, why: "maintenance" });
  });
  it("a 200 login page that mentions maintenance mode is still healthy: the form wins", () => {
    const body = '<div class="alert">Scheduled maintenance mode on Sunday</div><input name="logintoken" value="x">';
    expect(probeHealthy(200, body, 300)).toEqual({ healthy: true, why: "ok" });
  });
  it("maintenance text counts when the form is absent, or on a 503", () => {
    expect(probeHealthy(503, '<p>Site is in maintenance mode</p><input name="logintoken">', 300)).toEqual({ healthy: false, why: "maintenance" });
    expect(probeHealthy(200, "<p>Site is in maintenance mode</p>", 300)).toEqual({ healthy: false, why: "maintenance" });
  });
  it("timeouts and network errors are unhealthy", () => {
    expect(probeHealthy(200, '<input name="logintoken">', 11000).healthy).toBe(false);
    expect(probeHealthy(null, "", 10000).healthy).toBe(false);
  });
  it("5xx, a missing login form and other statuses are unhealthy", () => {
    expect(probeHealthy(503, "", 300)).toEqual({ healthy: false, why: "http 503" });
    expect(probeHealthy(200, "<html>hi</html>", 300)).toEqual({ healthy: false, why: "no login form" });
    expect(probeHealthy(404, "<html>hi</html>", 300)).toEqual({ healthy: false, why: "http 404" });
  });
});

describe("tick", () => {
  it("the 61st bad tick fails over, records history and alerts once", async () => {
    const alerts = await ticks(env, "learn", down, 1, 61);
    const st = await stateOf("learn");
    expect(st.mode).toBe("failover");
    expect(st.since).toBe(61 * 60);
    expect(alerts.length).toBe(1);
    expect(alerts[0]).toMatchObject({ event: "switch", site: "learn", from: "normal", to: "failover", reason: "61 unhealthy checks over 60 minutes (http 503)" });
    const hist = JSON.parse((await env.STATE.get("learn:history"))!);
    expect(hist.length).toBe(1);
    expect(hist[0]).toMatchObject({ at: 61 * 60, reason: "61 unhealthy checks over 60 minutes (http 503)" });
  });
  it("60 bad ticks (59 minutes) don't switch and don't alert", async () => {
    const alerts = await ticks(env, "learn", down, 1, 60);
    const st = await stateOf("learn");
    expect(st.mode).toBe("normal");
    expect(st.bad).toBe(60);
    expect(alerts.length).toBe(0);
    expect(await env.STATE.get("learn:history")).toBeNull();
  });
  it("one healthy tick in the middle restarts the count", async () => {
    await ticks(env, "learn", down, 1, 40);
    await ticks(env, "learn", healthy, 41, 1);
    await ticks(env, "learn", down, 42, 60);
    expect((await stateOf("learn")).mode).toBe("normal");
    await ticks(env, "learn", down, 102, 1);
    expect((await stateOf("learn")).mode).toBe("failover");
  });
  it("recovers on the 11th healthy tick after the switch, with no minimum time in failover", async () => {
    await ticks(env, "learn", down, 1, 61);
    const alerts = await ticks(env, "learn", healthy, 62, 10);
    expect((await stateOf("learn")).mode).toBe("failover");
    expect(alerts.length).toBe(0);
    const last = await ticks(env, "learn", healthy, 72, 1);
    expect((await stateOf("learn")).mode).toBe("normal");
    expect(last).toEqual([expect.objectContaining({ event: "switch", site: "learn", from: "failover", to: "normal", reason: "11 healthy checks over 10 minutes" })]);
    expect(JSON.parse((await env.STATE.get("learn:history"))!).length).toBe(2);
  });
  it("healthy ticks keep normal and don't alert", async () => {
    const alerts: object[] = [];
    await runTick(env, "degrees", { probe: healthy, now: 60, alert: async (e) => { alerts.push(e); } });
    expect(JSON.parse((await env.STATE.get("degrees:state"))!).mode).toBe("normal");
    expect(alerts.length).toBe(0);
  });
  it("FAIL_AFTER_MINUTES in the env is what the tick uses: 3 switches on the 4th bad tick", async () => {
    await ticks(fast, "learn", down, 1, 3);
    expect((await stateOf("learn")).mode).toBe("normal");
    await ticks(fast, "learn", down, 4, 1);
    expect((await stateOf("learn")).mode).toBe("failover");
    expect(JSON.parse((await env.STATE.get("learn:history"))!)[0].reason).toBe("4 unhealthy checks over 3 minutes (http 503)");
  });
  it("RECOVER_AFTER_MINUTES in the env is what the tick uses: 4 recovers on the 5th healthy tick", async () => {
    const quick = { ...env, FAIL_AFTER_MINUTES: "2", RECOVER_AFTER_MINUTES: "4" } as typeof env;
    await ticks(quick, "learn", down, 1, 3);
    expect((await stateOf("learn")).mode).toBe("failover");
    await ticks(quick, "learn", healthy, 4, 4);
    expect((await stateOf("learn")).mode).toBe("failover");
    await ticks(quick, "learn", healthy, 8, 1);
    expect((await stateOf("learn")).mode).toBe("normal");
  });
  it("an invalid value in the env falls back to the defaults (60 and 10) at tick time", async () => {
    const bad = { ...env, FAIL_AFTER_MINUTES: "soon", RECOVER_AFTER_MINUTES: "0" } as typeof env;
    await ticks(bad, "learn", down, 1, 60);
    expect((await stateOf("learn")).mode).toBe("normal");
    await ticks(bad, "learn", down, 61, 1);
    expect((await stateOf("learn")).mode).toBe("failover");
    await ticks(bad, "learn", healthy, 62, 10);
    expect((await stateOf("learn")).mode).toBe("failover");
    await ticks(bad, "learn", healthy, 72, 1);
    expect((await stateOf("learn")).mode).toBe("normal");
  });
});

describe("thresholds from the env", () => {
  it("the Worker's own env has the committed defaults", () => {
    expect(env.FAIL_AFTER_MINUTES).toBe("60");
    expect(env.RECOVER_AFTER_MINUTES).toBe("10");
    expect(thresholdsFromEnv(env)).toEqual({ failAfter: 60, recoverAfter: 10 });
  });
  it("missing values use the defaults", () => {
    expect(thresholdsFromEnv({})).toEqual(DEFAULT_THRESHOLDS);
    expect(thresholdsFromEnv({ FAIL_AFTER_MINUTES: undefined, RECOVER_AFTER_MINUTES: undefined })).toEqual({ failAfter: 60, recoverAfter: 10 });
  });
  it("whole numbers of 1 or more override, each on its own", () => {
    expect(thresholdsFromEnv({ FAIL_AFTER_MINUTES: "3" })).toEqual({ failAfter: 3, recoverAfter: 10 });
    expect(thresholdsFromEnv({ RECOVER_AFTER_MINUTES: "5" })).toEqual({ failAfter: 60, recoverAfter: 5 });
    expect(thresholdsFromEnv({ FAIL_AFTER_MINUTES: "45", RECOVER_AFTER_MINUTES: "20" })).toEqual({ failAfter: 45, recoverAfter: 20 });
    expect(thresholdsFromEnv({ FAIL_AFTER_MINUTES: "1", RECOVER_AFTER_MINUTES: "1" })).toEqual({ failAfter: 1, recoverAfter: 1 });
    expect(thresholdsFromEnv({ FAIL_AFTER_MINUTES: " 7 " })).toEqual({ failAfter: 7, recoverAfter: 10 });   // stray spaces are fine
  });
  it("anything that isn't a whole number of at least 1 falls back to that variable's default", () => {
    for (const v of ["0", "-1", "-30", "3.5", "1e2", "0x10", "abc", "30 minutes", "3m", "", "   ", "NaN", "Infinity", "+5", "99999999999999999999", "٣"]) {
      expect(thresholdsFromEnv({ FAIL_AFTER_MINUTES: v, RECOVER_AFTER_MINUTES: v }), `value ${JSON.stringify(v)}`).toEqual({ failAfter: 60, recoverAfter: 10 });
    }
  });
  it("a bare TOML number (FAIL_AFTER_MINUTES = 45, no quotes) arrives as a number and counts the same way", () => {
    const n = (v: number) => v as unknown as string;
    expect(thresholdsFromEnv({ FAIL_AFTER_MINUTES: n(45), RECOVER_AFTER_MINUTES: n(5) })).toEqual({ failAfter: 45, recoverAfter: 5 });
    for (const v of [0, -3, 3.5, NaN, Infinity, 1e21]) {
      expect(thresholdsFromEnv({ FAIL_AFTER_MINUTES: n(v), RECOVER_AFTER_MINUTES: n(v) }), `number ${v}`).toEqual({ failAfter: 60, recoverAfter: 10 });
    }
    for (const v of [null, true, {}, []]) {   // never a crash, whatever a var holds
      expect(thresholdsFromEnv({ FAIL_AFTER_MINUTES: v as unknown as string })).toEqual({ failAfter: 60, recoverAfter: 10 });
    }
  });
  it("a bad value in one variable leaves the other's override alone", () => {
    expect(thresholdsFromEnv({ FAIL_AFTER_MINUTES: "oops", RECOVER_AFTER_MINUTES: "4" })).toEqual({ failAfter: 60, recoverAfter: 4 });
    expect(thresholdsFromEnv({ FAIL_AFTER_MINUTES: "3", RECOVER_AFTER_MINUTES: "0" })).toEqual({ failAfter: 3, recoverAfter: 10 });
  });
});

describe("warning for an invalid switching var", () => {
  afterEach(() => { vi.restoreAllMocks(); });
  it("invalidThresholdVars names the vars that are set but unusable, and nothing for missing or good values", () => {
    expect(invalidThresholdVars({})).toEqual([]);
    expect(invalidThresholdVars({ FAIL_AFTER_MINUTES: undefined, RECOVER_AFTER_MINUTES: undefined })).toEqual([]);
    expect(invalidThresholdVars({ FAIL_AFTER_MINUTES: "60", RECOVER_AFTER_MINUTES: "10" })).toEqual([]);
    expect(invalidThresholdVars({ FAIL_AFTER_MINUTES: "3", RECOVER_AFTER_MINUTES: " 5 " })).toEqual([]);
    expect(invalidThresholdVars({ FAIL_AFTER_MINUTES: "soon" })).toEqual(["FAIL_AFTER_MINUTES"]);
    expect(invalidThresholdVars({ RECOVER_AFTER_MINUTES: "0" })).toEqual(["RECOVER_AFTER_MINUTES"]);
    expect(invalidThresholdVars({ FAIL_AFTER_MINUTES: "", RECOVER_AFTER_MINUTES: "3.5" })).toEqual(["FAIL_AFTER_MINUTES", "RECOVER_AFTER_MINUTES"]);
  });
  async function cron(e: typeof env) {
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response('<input name="logintoken">', { status: 200 }));
    const pending: Promise<unknown>[] = [];
    const ctx = { waitUntil(p: Promise<unknown>) { pending.push(p); }, passThroughOnException() {} } as unknown as ExecutionContext;
    await worker.scheduled({} as ScheduledController, e, ctx);
    await Promise.all(pending);
  }
  it("the cron logs one fixed warning per invalid var, with the var's name and never its value", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    await cron({ ...env, FAIL_AFTER_MINUTES: "s3cret-typo", RECOVER_AFTER_MINUTES: "0.5" } as typeof env);
    const lines = log.mock.calls.map((c) => c.join(" "));
    expect(lines).toEqual([
      "FAIL_AFTER_MINUTES is set but is not a whole number of 1 or more: using the default",
      "RECOVER_AFTER_MINUTES is set but is not a whole number of 1 or more: using the default",
    ]);
    for (const l of lines) { expect(l).not.toContain("s3cret-typo"); expect(l).not.toContain("0.5"); }
  });
  it("the cron logs nothing about the switching vars when they are valid or missing", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    await cron(env);
    await cron({ ...env, FAIL_AFTER_MINUTES: undefined, RECOVER_AFTER_MINUTES: undefined } as typeof env);
    await cron({ ...env, FAIL_AFTER_MINUTES: "3", RECOVER_AFTER_MINUTES: "2" } as typeof env);
    expect(log.mock.calls.map((c) => c.join(" ")).filter((l) => l.includes("_AFTER_MINUTES"))).toEqual([]);
  });
});

describe("the two sites are independent", () => {
  it("a switch on learn (61 unhealthy checks) leaves degrees' state, history and alerts untouched", async () => {
    const [la, da] = [await ticks(env, "learn", down, 1, 61), await ticks(env, "degrees", healthy, 1, 61)];
    expect((await stateOf("learn")).mode).toBe("failover");
    expect(await stateOf("degrees")).toEqual({ mode: "normal", since: 60, bad: 0, good: 61 });
    expect(la.length).toBe(1);
    expect(da.length).toBe(0);
    expect(await env.STATE.get("degrees:history")).toBeNull();
  });
  it("a switch on degrees (61 unhealthy checks) leaves learn in normal mode", async () => {
    await ticks(env, "learn", healthy, 1, 61);
    const da = await ticks(env, "degrees", down, 1, 61);
    expect((await stateOf("degrees")).mode).toBe("failover");
    expect(da).toEqual([expect.objectContaining({ event: "switch", site: "degrees", to: "failover" })]);
    expect(await stateOf("learn")).toEqual({ mode: "normal", since: 60, bad: 0, good: 61 });
    expect(await env.STATE.get("learn:history")).toBeNull();
  });
  it("interleaved minute by minute: each site counts only its own unhealthy minutes", async () => {
    // learn is down from minute 1 on. degrees is down for minutes 1-30, healthy for 31-40, then down again for 41-90.
    const alerts: any[] = [];
    const alert = async (a: object) => { alerts.push(a); };
    const degreesDown = (m: number) => (m <= 30 || m >= 41);
    for (let m = 1; m <= 90; m++) {
      await runTick(env, "learn", { probe: down, now: m * 60, alert });
      await runTick(env, "degrees", { probe: degreesDown(m) ? down : healthy, now: m * 60, alert });
      if (m === 60) {
        expect(await stateOf("learn")).toMatchObject({ mode: "normal", bad: 60 });
        expect(await stateOf("degrees")).toMatchObject({ mode: "normal", bad: 20 });   // minutes 41-60
      }
      if (m === 61) {
        expect((await stateOf("learn")).mode).toBe("failover");
        expect((await stateOf("degrees")).mode).toBe("normal");
      }
    }
    expect((await stateOf("learn")).mode).toBe("failover");
    // degrees' second streak (minutes 41-90) would reach 61 only at minute 101, so it never switched in this run.
    expect(await stateOf("degrees")).toMatchObject({ mode: "normal", bad: 50 });
    expect(alerts.map((a) => `${a.site}:${a.to}`)).toEqual(["learn:failover"]);
  });
  it("a switch on one site leaves the other site's mode normal even once the other has had 60 unhealthy checks", async () => {
    await ticks(env, "degrees", down, 1, 60);
    await ticks(env, "learn", down, 1, 61);
    expect((await stateOf("learn")).mode).toBe("failover");
    expect(await stateOf("degrees")).toMatchObject({ mode: "normal", bad: 60 });
    await ticks(env, "degrees", down, 61, 1);
    expect((await stateOf("degrees")).mode).toBe("failover");
  });
  it("each site recovers on its own healthy streak", async () => {
    await ticks(env, "learn", down, 1, 61);
    await ticks(env, "degrees", down, 1, 61);
    // learn is healthy again from minute 62. degrees stays down.
    await ticks(env, "learn", healthy, 62, 11);
    await ticks(env, "degrees", down, 62, 11);
    expect((await stateOf("learn")).mode).toBe("normal");
    expect(await stateOf("degrees")).toMatchObject({ mode: "failover", bad: 72, good: 0 });
    // then degrees recovers on its own 11 healthy checks, with learn's history untouched
    await ticks(env, "degrees", healthy, 73, 11);
    expect((await stateOf("degrees")).mode).toBe("normal");
    expect(JSON.parse((await env.STATE.get("learn:history"))!).map((h: any) => h.to)).toEqual(["failover", "normal"]);
    expect(JSON.parse((await env.STATE.get("degrees:history"))!).map((h: any) => h.to)).toEqual(["failover", "normal"]);
  });
  it("live-traffic failures counted for one site never make the other site's minute unhealthy", async () => {
    await seedCounter("learn", 400, 0);      // learn's page views are failing; degrees has no failures
    await seedCounter("degrees", 0, 0);
    await ticks(fast, "learn", healthy, 1, 4);
    await ticks(fast, "degrees", healthy, 1, 4);
    expect((await stateOf("learn")).mode).toBe("failover");
    expect(await stateOf("degrees")).toMatchObject({ mode: "normal", bad: 0 });
  });
  it("each site has its own counter object and its own state, history and stale-alert keys", async () => {
    await seedCounter("degrees", 400, 0);
    await seedCounter("learn", 0, 0);
    await ticks(fast, "degrees", healthy, 1, 4);
    await ticks(fast, "learn", healthy, 1, 4);
    expect((await stateOf("degrees")).mode).toBe("failover");
    expect((await stateOf("learn")).mode).toBe("normal");
    expect(await env.STATE.get("learn:history")).toBeNull();
    expect(await env.STATE.get("degrees:history")).not.toBeNull();
  });
  it("page-view failures and successes recorded for one site land in that site's counter and not the other's", async () => {
    for (let i = 0; i < 3; i++) await recordFailure(env, "learn");
    await recordOk(env, "degrees");
    const total = async (site: string, prefix: string) => runInDurableObject(env.COUNTER.get(env.COUNTER.idFromName(site)), async (_i, state) =>
      [...(await state.storage.list<number>({ prefix })).values()].reduce((a, b) => a + b, 0));
    expect([await total("learn", "fail:"), await total("learn", "ok:")]).toEqual([3, 0]);
    expect([await total("degrees", "fail:"), await total("degrees", "ok:")]).toEqual([0, 1]);
  });
  it("a tick that fails for one site doesn't stop the other, in the cron handler", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response("", { status: 503 }));
    const flaky = { ...env, FAIL_AFTER_MINUTES: "2",
      STATE: { get: (k: string) => { if (k === "learn:state") throw new Error("kv down for learn"); return env.STATE.get(k); },
               put: (k: string, v: string) => env.STATE.put(k, v) } } as unknown as typeof env;
    const pending: Promise<unknown>[] = [];
    const ctx = { waitUntil(p: Promise<unknown>) { pending.push(p); }, passThroughOnException() {} } as unknown as ExecutionContext;
    for (let i = 0; i < 3; i++) { await worker.scheduled({} as ScheduledController, flaky, ctx); await Promise.all(pending.splice(0)); }
    expect((await stateOf("degrees")).mode).toBe("failover");     // degrees ticked 3 times against a threshold of 2 and switched
    expect(await env.STATE.get("learn:state")).toBeNull();          // learn's tick failed before writing anything
    expect(log.mock.calls.filter((c) => c.join(" ").includes("health tick failed for learn")).length).toBe(3);
    vi.restoreAllMocks();
  });
  it("the cron handler probes each site separately: a down learn switches only learn, with the committed thresholds from the env", async () => {
    // Real wiring: scheduled() -> runTick(site) -> defaultProbe(site, env) -> fetch(that site's URL) -> step with env thresholds.
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) =>
      String(input).startsWith("https://learn.") ? new Response("", { status: 503 }) : new Response('<input name="logintoken">', { status: 200 }));
    const pending: Promise<unknown>[] = [];
    const ctx = { waitUntil(p: Promise<unknown>) { pending.push(p); }, passThroughOnException() {} } as unknown as ExecutionContext;
    const threeMinutes = { ...env, FAIL_AFTER_MINUTES: "3" } as typeof env;
    for (let i = 0; i < 3; i++) { await worker.scheduled({} as ScheduledController, threeMinutes, ctx); await Promise.all(pending.splice(0)); }
    expect((await stateOf("learn")).mode).toBe("normal");
    await worker.scheduled({} as ScheduledController, threeMinutes, ctx); await Promise.all(pending.splice(0));
    expect((await stateOf("learn")).mode).toBe("failover");
    expect(await stateOf("degrees")).toMatchObject({ mode: "normal", bad: 0, good: 4 });
    vi.restoreAllMocks();
  });
  it("with the committed env, 3 failed cron runs on learn do not switch it", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response("", { status: 503 }));
    const pending: Promise<unknown>[] = [];
    const ctx = { waitUntil(p: Promise<unknown>) { pending.push(p); }, passThroughOnException() {} } as unknown as ExecutionContext;
    for (let i = 0; i < 3; i++) { await worker.scheduled({} as ScheduledController, env, ctx); await Promise.all(pending.splice(0)); }
    expect(await stateOf("learn")).toMatchObject({ mode: "normal", bad: 3 });
    expect(await stateOf("degrees")).toMatchObject({ mode: "normal", bad: 3 });
    vi.restoreAllMocks();
  });
});

describe("live traffic", () => {
  it("a minute with over 50% of page views failing is unhealthy even though the probe passed", async () => {
    await seedCounter("learn", 40, 0);
    await ticks(env, "learn", healthy, 1, 60);
    expect((await stateOf("learn")).mode).toBe("normal");
    await ticks(env, "learn", healthy, 61, 1);
    expect((await stateOf("learn")).mode).toBe("failover");
    expect(JSON.parse((await env.STATE.get("learn:history"))!)[0].reason).toBe("61 unhealthy checks over 60 minutes (live traffic failing)");
  });
  it("sampled successes are scaled by 50 before comparing", async () => {
    // 40 failures against 1 sampled success is ~50 real successes: 40 / (40 + 50) = 44%, not over half.
    await seedCounter("learn", 40, 1);
    await ticks(fast, "learn", healthy, 1, 4);
    expect(JSON.parse((await env.STATE.get("learn:state"))!).mode).toBe("normal");
    // 40 failures against 0 sampled successes is over half.
    await seedCounter("learn", 40, 0);
    await runTick(env, "learn", { probe: healthy, now: 4 * 60, alert: noAlert });
    expect(JSON.parse((await env.STATE.get("learn:state"))!).bad).toBe(1);
  });
  it("the floor is 20 failures a minute", () => {
    expect(LIVE_FAIL_FLOOR).toBe(20);
  });
  it("a single failure with no sampled success never fails the site over", async () => {
    await seedCounter("learn", 1, 0);
    await ticks(fast, "learn", healthy, 1, 4);
    const st = JSON.parse((await env.STATE.get("learn:state"))!);
    expect(st.mode).toBe("normal");
    expect(st.bad).toBe(0);
  });
  it("19 failures with no sampled success stays healthy for that minute, 20 makes it unhealthy", async () => {
    await seedCounter("learn", LIVE_FAIL_FLOOR - 1, 0);
    await runTick(env, "learn", { probe: healthy, now: 60, alert: noAlert });
    expect(JSON.parse((await env.STATE.get("learn:state"))!).bad).toBe(0);
    await seedCounter("learn", LIVE_FAIL_FLOOR, 0);
    await runTick(env, "learn", { probe: healthy, now: 120, alert: noAlert });
    expect(JSON.parse((await env.STATE.get("learn:state"))!).bad).toBe(1);
  });
  it("no failures means the live signal stays quiet", async () => {
    await seedCounter("learn", 0, 0);
    await runTick(env, "learn", { probe: healthy, now: 60, alert: noAlert });
    expect(JSON.parse((await env.STATE.get("learn:state"))!).bad).toBe(0);
  });
});

describe("stale copy alert", () => {
  const day = Date.parse("2026-10-23") / 1000;
  it("alerts once a day when the copy is over 36 hours old", async () => {
    await env.STATE.put("learn:current", "20261001T060000Z");
    const alerts: any[] = [];
    const alert = async (e: object) => { alerts.push(e); };
    await runTick(env, "learn", { probe: healthy, now: day, alert });
    expect(alerts.filter((a) => a.event === "stale_copy")).toEqual([{ event: "stale_copy", site: "learn", build_id: "20261001T060000Z" }]);
    expect(await env.STATE.get("learn:stale_alerted")).toBe("2026-10-23");
    await runTick(env, "learn", { probe: healthy, now: day + 60, alert });
    expect(alerts.filter((a) => a.event === "stale_copy").length).toBe(1);
    // The next day it alerts again.
    await runTick(env, "learn", { probe: healthy, now: day + 86400, alert });
    expect(alerts.filter((a) => a.event === "stale_copy").length).toBe(2);
  });
  it("a copy under 36 hours old doesn't alert", async () => {
    await env.STATE.put("learn:current", "20261022T000000Z");   // 24 hours before `day`
    const alerts: any[] = [];
    await runTick(env, "learn", { probe: healthy, now: day, alert: async (e) => { alerts.push(e); } });
    expect(alerts.length).toBe(0);
    expect(await env.STATE.get("learn:stale_alerted")).toBeNull();
  });
  it("no current build or an unreadable build id doesn't alert", async () => {
    const alerts: any[] = [];
    const alert = async (e: object) => { alerts.push(e); };
    await runTick(env, "learn", { probe: healthy, now: day, alert });
    await env.STATE.put("learn:current", "b1");
    await runTick(env, "learn", { probe: healthy, now: day, alert });
    expect(alerts.length).toBe(0);
  });
});

describe("scheduled", () => {
  afterEach(() => { vi.restoreAllMocks(); });
  it("a tick that throws is logged by name and message, not left as an unhandled rejection", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    // STATE.get throws before the probe is reached, so no network call is made.
    const broken = { ...env, STATE: { get: () => { throw new Error("kv down"); } } } as unknown as typeof env;
    const pending: Promise<unknown>[] = [];
    const ctx = { waitUntil(p: Promise<unknown>) { pending.push(p); }, passThroughOnException() {} } as unknown as ExecutionContext;
    await worker.scheduled({} as ScheduledController, broken, ctx);
    expect(pending.length).toBe(2);   // one tick per site; the test hostnames' DNS steps are left out while their records aren't pinned (the test pins)
    await expect(Promise.all(pending)).resolves.toBeDefined();
    expect(log).toHaveBeenCalledTimes(2);
    for (const call of log.mock.calls) expect(call.join(" ")).toContain("Error: kv down");
  });
});

// The thresholds are Tom's rules (2026-10-28). The drills lower FAIL_AFTER_MINUTES for one deploy with --var, and a plain
// `npx wrangler deploy` must put the committed 60 and 10 back.
describe("committed switching thresholds", () => {
  it("wrangler.toml sets FAIL_AFTER_MINUTES to 60 and RECOVER_AFTER_MINUTES to 10, once each", () => {
    expect(wranglerToml.match(/^\s*FAIL_AFTER_MINUTES\s*=/gm)).toHaveLength(1);
    expect(wranglerToml).toMatch(/^FAIL_AFTER_MINUTES\s*=\s*"60"\s*$/m);
    expect(wranglerToml.match(/^\s*RECOVER_AFTER_MINUTES\s*=/gm)).toHaveLength(1);
    expect(wranglerToml).toMatch(/^RECOVER_AFTER_MINUTES\s*=\s*"10"\s*$/m);
  });
  it("both are in [vars], above the first other table", () => {
    const vars = wranglerToml.indexOf("[vars]");
    const next = wranglerToml.indexOf("\n[", vars + 1);
    expect(vars).toBeGreaterThan(-1);
    for (const k of ["FAIL_AFTER_MINUTES", "RECOVER_AFTER_MINUTES"]) {
      const at = wranglerToml.indexOf(`\n${k}`);
      expect(at).toBeGreaterThan(vars);
      expect(at).toBeLessThan(next);
    }
  });
});

// TEST_MODE exists only for the end-to-end run on the test hostname (the internal runbook (not in this public copy)). It must be off everywhere else.
describe("TEST_MODE probe target", () => {
  afterEach(() => { vi.restoreAllMocks(); });
  const loginOk = () => new Response('<input name="logintoken">', { status: 200 });

  it("is off in the committed wrangler.toml and in this test environment", () => {
    expect(wranglerToml.match(/^\s*TEST_MODE\s*=/gm)).toHaveLength(1);   // one assignment, no second line turning it on
    expect(wranglerToml).toMatch(/^TEST_MODE\s*=\s*"0"\s*$/m);
    expect(env.TEST_MODE).toBe("0");
    expect(probeUrl("learn", env)).toBe(ORIGIN_PROBE_URL.learn);
    expect(probeUrl("degrees", env)).toBe(ORIGIN_PROBE_URL.degrees);
  });
  it("is off when the variable is unset, empty or anything but a known value", () => {
    for (const v of [undefined, "", "0", "true", "2", "yes", "LOOPCHECK", " 1"]) {
      expect(probeUrl("learn", { TEST_MODE: v })).toBe(ORIGIN_PROBE_URL.learn);
    }
  });
  it("TEST_MODE=1 sends learn's probe to the fake origin and leaves degrees alone", () => {
    expect(probeUrl("learn", { TEST_MODE: "1" })).toBe(`${FAKE_ORIGIN_URL}/login/index.php`);
    expect(probeUrl("degrees", { TEST_MODE: "1" })).toBe(ORIGIN_PROBE_URL.degrees);
  });
  it("TEST_MODE=loopcheck sends learn's probe to the test hostname itself and leaves degrees alone", () => {
    expect(probeUrl("learn", { TEST_MODE: "loopcheck" })).toBe(`https://${TEST_HOST}/login/index.php`);
    expect(probeUrl("degrees", { TEST_MODE: "loopcheck" })).toBe(ORIGIN_PROBE_URL.degrees);
  });
  it("defaultProbe fetches the URL for the mode it is given", async () => {
    const fetched: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => { fetched.push(String(input)); return loginOk(); });
    await defaultProbe("learn", { TEST_MODE: "0" });
    await defaultProbe("learn", { TEST_MODE: "1" });
    await defaultProbe("learn", { TEST_MODE: "loopcheck" });
    expect(fetched).toEqual([ORIGIN_PROBE_URL.learn, `${FAKE_ORIGIN_URL}/login/index.php`, `https://${TEST_HOST}/login/index.php`]);
  });
  it("defaultProbe sends the origin-probe token when BYPASS_SECRET is set, and no header without it", async () => {
    const sent: (string | null)[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (_input, init) => {
      sent.push(new Headers(init?.headers).get(PROBE_HEADER)); return loginOk(); });
    await defaultProbe("learn", { TEST_MODE: "0", BYPASS_SECRET: "s1" });
    await defaultProbe("learn", { TEST_MODE: "0" });
    expect(sent).toEqual([await probeToken({ BYPASS_SECRET: "s1" }), null]);
    expect(sent[0]).toMatch(/^[A-Za-z0-9]{20,}$/);
  });
  it("the cron handler passes its env to the probe: learn goes to the fake origin only while TEST_MODE=1", async () => {
    const fetched: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => { fetched.push(String(input)); return loginOk(); });
    const pending: Promise<unknown>[] = [];
    const ctx = { waitUntil(p: Promise<unknown>) { pending.push(p); }, passThroughOnException() {} } as unknown as ExecutionContext;
    await worker.scheduled({} as ScheduledController, { ...env, TEST_MODE: "1" } as typeof env, ctx);
    await Promise.all(pending.splice(0));
    expect(fetched.sort()).toEqual([ORIGIN_PROBE_URL.degrees, `${FAKE_ORIGIN_URL}/login/index.php`].sort());
    fetched.length = 0;
    await worker.scheduled({} as ScheduledController, env, ctx);
    await Promise.all(pending.splice(0));
    expect(fetched.sort()).toEqual([ORIGIN_PROBE_URL.degrees, ORIGIN_PROBE_URL.learn].sort());
  });
});
