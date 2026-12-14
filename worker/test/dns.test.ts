import { env, runInDurableObject } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import worker from "../src/index";
import { DNS_ALERT_REPEAT_SECS, DNS_INTENT_SECS, DNS_LEDGER_ALERT_AFTER, DNS_SETTLE_SECS, dnsMissing, dnsPin, dnsPinStarted, dnsSetupProblem, DNS_LOOKUP_KEY, lookupIfAsked, noteStrayTraffic, reconcileDns, resetStrayMemo,
  TEST_TARGETS, type DnsTarget } from "../src/dns";
import { resetKvCache } from "../src/kvcache";
import { handle } from "../src/route";
import wranglerToml from "../wrangler.toml?raw";

// The DNS switcher (Tom, 2026-11-02): each minute the cron makes a site's Cloudflare DNS record proxied while the site's effective mode
// is failover, and DNS-only otherwise. It PATCHes only the `proxied` field, after checking the record is the pinned one. What it has
// set lives in a Durable Object (not eventually consistent KV), and it waits about 90 seconds before proxying so every edge can see
// failover first. The test hostname's record is a third target (Tom, 2026-11-05): proxied exactly when KV `test:override` is "on", with the
// same safety rules and its own pin, ledger and alerts (see "the test hostname's record" below).

const TOKEN = "cf-dns-token-s3cret-value";
const ZONE = "a".repeat(32), LEARN_ID = "1".repeat(32), DEGREES_ID = "2".repeat(32), TEST_ID = "3".repeat(32);
const LEARN = { id: LEARN_ID, type: "A", name: "learn.saylor.org", content: "203.0.113.10", proxied: false, ttl: 60 };
const DEGREES = { id: DEGREES_ID, type: "CNAME", name: "degrees.saylor.org", content: "moodle-us.example.net", proxied: false, ttl: 60 };
// The test hostname's record, as it really is: an AAAA at the placeholder address 100::.
const TESTREC = { id: TEST_ID, type: "AAAA", name: "failover-test.saylor.org", content: "100::", proxied: false, ttl: 60 };
// `configured` is the two real sites only, so the tests that run the whole cron with it never see the test hostname's record (its pins stay
// placeholders there); `withTest` adds it.
const configured = {
  ...env, CF_DNS_TOKEN: TOKEN, DNS_ZONE_ID: ZONE,
  DNS_LEARN_RECORD_ID: LEARN_ID, DNS_LEARN_RECORD_TYPE: "A", DNS_LEARN_RECORD_CONTENT: "203.0.113.10",
  DNS_DEGREES_RECORD_ID: DEGREES_ID, DNS_DEGREES_RECORD_TYPE: "CNAME", DNS_DEGREES_RECORD_CONTENT: "moodle-us.example.net",
} as typeof env;

type Rec = typeof LEARN | typeof DEGREES | typeof TESTREC | typeof TESTDEGREC;
type Call = { method: string; url: string; auth: string | null; body: unknown };

// A stand-in for Cloudflare's API: records by id, every call kept, and a way to make the next calls fail in each way.
function fakeCf(...records: Rec[]) {
  const store = new Map(records.map((r) => [r.id, { ...r }]));
  const calls: Call[] = [];
  const fail = { get: null as null | string, patch: null as null | string, patchEcho: null as null | boolean };
  // Anything that isn't Cloudflare's API (the health probe, the n8n webhook) goes here, for the tests that run the whole cron.
  const other = { handle: (_url: string, _init?: RequestInit): Response => new Response("not found", { status: 404 }) };
  const answer = (how: string, result?: unknown): Response => {
    if (how === "throw") throw new TypeError("network down");
    if (how === "500") return new Response("upstream error", { status: 500 });
    if (how === "429") return new Response(JSON.stringify({ success: false, errors: [{ code: 971 }] }), { status: 429 });
    if (how === "403") return new Response(JSON.stringify({ success: false, errors: [{ code: 10000, message: `bad ${TOKEN}` }] }), { status: 403 });
    if (how === "html") return new Response("<html>maintenance</html>", { status: 200 });
    if (how === "unsuccessful") return new Response(JSON.stringify({ success: false, result: null }), { status: 200 });
    return Response.json({ success: true, errors: [], result });
  };
  vi.spyOn(globalThis, "fetch").mockImplementation((async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input), method = init?.method ?? "GET";
    if (!url.startsWith("https://api.cloudflare.com/")) return other.handle(url, init);
    const headers = new Headers(init?.headers);
    calls.push({ method, url, auth: headers.get("Authorization"), body: init?.body ? JSON.parse(String(init.body)) : undefined });
    const m = url.match(/^https:\/\/api\.cloudflare\.com\/client\/v4\/zones\/([0-9a-f]+)\/dns_records\/([0-9a-f]+)$/);
    if (!m || m[1] !== ZONE || !store.has(m[2])) return new Response("not found", { status: 404 });
    const rec = store.get(m[2])!;
    if (method === "GET") return fail.get ? answer(fail.get) : answer("ok", rec);
    if (method === "PATCH") {
      // `applyThenThrow`: the change goes through but the answer is lost on the way back
      if (fail.patch === "applyThenThrow") { Object.assign(rec, JSON.parse(String(init!.body))); throw new TypeError("connection reset"); }
      if (fail.patch) return answer(fail.patch);
      Object.assign(rec, JSON.parse(String(init!.body)));
      // `patchEcho`: Cloudflare answers success but with the old value (a change that didn't stick)
      return answer("ok", fail.patchEcho === false ? { ...rec, proxied: !rec.proxied } : rec);
    }
    return new Response("method not allowed", { status: 405 });
  }) as typeof fetch);
  return { store, calls, fail, other, patches: () => calls.filter((c) => c.method !== "GET") };
}

const withTest = {
  ...configured, DNS_TEST_RECORD_ID: TEST_ID, DNS_TEST_RECORD_TYPE: "AAAA", DNS_TEST_RECORD_CONTENT: "100::",
} as typeof env;
// Degrees' test hostname's record (failover-test-degrees.saylor.org), the fourth target, also an AAAA at 100::.
const TESTDEG_ID = "4".repeat(32);
const TESTDEGREC = { id: TESTDEG_ID, type: "AAAA", name: "failover-test-degrees.saylor.org", content: "100::", proxied: false, ttl: 60 };
const withBothTests = {
  ...withTest, DNS_TEST_DEGREES_RECORD_ID: TESTDEG_ID, DNS_TEST_DEGREES_RECORD_TYPE: "AAAA", DNS_TEST_DEGREES_RECORD_CONTENT: "100::",
} as typeof env;

const NOW = 1_800_000_000;
const alerts: any[] = [];
const alert = async (e: object) => { alerts.push(e); };
const run = (site: DnsTarget, e: typeof env = configured, now = NOW) => reconcileDns(e, site, { now, alert });
const put = (k: string, v: unknown) => env.STATE.put(k, typeof v === "string" ? v : JSON.stringify(v));
const setState = (site: string, mode: "normal" | "failover") => put(`${site}:state`, { mode, since: 0, bad: 0, good: 0 });

// The switcher's ledger, in its Durable Object (src/dnsstate.ts): read it, seed it, empty it.
const stub = (site: string) => env.DNS_STATE.get(env.DNS_STATE.idFromName(site));
const ledgerOf = async (site: string) => (await (await stub(site).fetch("https://dns-state/")).json()) as Record<string, any>;
const seed = (site: string, ledger: Record<string, unknown>) => stub(site).fetch("https://dns-state/", { method: "POST", body: JSON.stringify({ put: ledger }) });
const lastOf = async (site: string) => (await ledgerOf(site)).last ?? null;
const kvJson = async (k: string) => JSON.parse((await env.STATE.get(k)) ?? "null");
// A site in failover that has been wanted long enough for the switcher to act (the wait before proxying has passed).
const failover = async (site: string, since = NOW - 600) => { await setState(site, "failover"); await seed(site, { want: { proxied: true, since } }); };

beforeEach(async () => {
  alerts.length = 0;
  resetStrayMemo();
  resetKvCache();
  for (const site of ["learn", "degrees", "test", "test-degrees"]) {
    for (const k of ["state", "override", "drill", "dns", "dns_alerted", "dns_ledger_alerted", "dns_ledger_fails", "dns_read_fails"]) await env.STATE.delete(`${site}:${k}`);   // for "test": test:override, test:dns, ...
    await runInDurableObject(stub(site), async (_i, state) => { await state.storage.deleteAll(); });
    // the auth guard's once-an-hour claim for "the ledger is down" (dns.ts) is real time, so it is cleared between tests
    await runInDurableObject(env.GUARD.get(env.GUARD.idFromName(`dns-ledger:${site}`)), async (_i, state) => { await state.storage.deleteAll(); });
  }
});
// The tests share KV with the other files (isolatedStorage is off): never leave the test hostname switched on behind us.
afterEach(async () => { vi.restoreAllMocks(); await env.STATE.delete("test:override"); resetKvCache(); });

describe("setup: nothing happens until it is all filled in", () => {
  it("the tests run with placeholder pins (vitest.config.ts), so nothing is set up", () => {
    for (const k of ["DNS_ZONE_ID", "DNS_LEARN_RECORD_ID", "DNS_LEARN_RECORD_TYPE", "DNS_LEARN_RECORD_CONTENT", "DNS_DEGREES_RECORD_ID", "DNS_DEGREES_RECORD_TYPE", "DNS_DEGREES_RECORD_CONTENT",
                     "DNS_TEST_RECORD_ID", "DNS_TEST_RECORD_TYPE", "DNS_TEST_RECORD_CONTENT",
                     "DNS_TEST_DEGREES_RECORD_ID", "DNS_TEST_DEGREES_RECORD_TYPE", "DNS_TEST_DEGREES_RECORD_CONTENT"])
      expect((env as unknown as Record<string, string>)[k], k).toMatch(/^FILL_IN_/);
    for (const t of ["learn", "degrees", "test", "test-degrees"] as DnsTarget[]) expect(dnsPin(env, t), t).toBeNull();
  });
  it("the pins in wrangler.toml are real or placeholders, never half of each", () => {
    const v = (k: string) => wranglerToml.match(new RegExp(`^${k}\\s*=\\s*"([^"]*)"`, "m"))?.[1] ?? "";
    for (const site of ["LEARN", "DEGREES", "TEST", "TEST_DEGREES"]) {
      const vals = [v("DNS_ZONE_ID"), v(`DNS_${site}_RECORD_ID`), v(`DNS_${site}_RECORD_TYPE`), v(`DNS_${site}_RECORD_CONTENT`)];
      // The zone is shared, so it may be real while a target's own record is still all placeholders (Degrees' test record until it is made).
      const filled = vals.slice(1).filter((x) => !x.startsWith("FILL_IN_")).length;
      expect([0, 3], site).toContain(filled);
      if (filled) {
        const pin = dnsPin({ ...env, DNS_ZONE_ID: vals[0], [`DNS_${site}_RECORD_ID`]: vals[1], [`DNS_${site}_RECORD_TYPE`]: vals[2],
                             [`DNS_${site}_RECORD_CONTENT`]: vals[3] } as typeof env, site.toLowerCase().replace("_", "-") as DnsTarget);
        expect(pin, site).not.toBeNull();
      }
    }
  });
  it("the test hostname's record is pinned in wrangler.toml as an AAAA at 100::, and the pin accepts it", () => {
    const v = (k: string) => wranglerToml.match(new RegExp(`^${k}\\s*=\\s*"([^"]*)"`, "m"))?.[1] ?? "";
    expect([v("DNS_TEST_RECORD_ID"), v("DNS_TEST_RECORD_TYPE"), v("DNS_TEST_RECORD_CONTENT")]).toEqual(["00000000000000000000000000000004", "AAAA", "100::"]);
    expect(dnsPin({ ...env, DNS_ZONE_ID: v("DNS_ZONE_ID"), DNS_TEST_RECORD_ID: v("DNS_TEST_RECORD_ID"), DNS_TEST_RECORD_TYPE: v("DNS_TEST_RECORD_TYPE"),
                    DNS_TEST_RECORD_CONTENT: v("DNS_TEST_RECORD_CONTENT") } as typeof env, "test"))
      .toEqual({ zoneId: v("DNS_ZONE_ID"), recordId: "00000000000000000000000000000004", name: "failover-test.saylor.org", type: "AAAA", content: "100::" });
  });
  it("the token is a secret: it is not in wrangler.toml", () => {
    expect(wranglerToml).not.toMatch(/CF_DNS_TOKEN\s*=/);
  });
  it("the ledger is a Durable Object with its migration, not KV", () => {
    expect(wranglerToml).toMatch(/\[\[durable_objects\.bindings\]\]\s*name = "DNS_STATE"\s*class_name = "DnsState"/);
    expect(wranglerToml).toMatch(/tag = "v3"\s*new_sqlite_classes = \["DnsState"\]/);
  });
  it("a filled-in site gives its pin: the zone, the record id, the fixed name, and the pinned type and content", () => {
    expect(dnsPin(configured, "learn")).toEqual({ zoneId: ZONE, recordId: LEARN_ID, name: "learn.saylor.org", type: "A", content: "203.0.113.10" });
    expect(dnsPin(configured, "degrees")).toEqual({ zoneId: ZONE, recordId: DEGREES_ID, name: "degrees.saylor.org", type: "CNAME", content: "moodle-us.example.net" });
  });
  it("anything not a real id, type or content gives no pin", () => {
    const bad = (o: Record<string, unknown>) => dnsPin({ ...configured, ...o } as typeof env, "learn");
    expect(bad({ DNS_ZONE_ID: "FILL_IN_ZONE_ID" })).toBeNull();
    expect(bad({ DNS_ZONE_ID: undefined })).toBeNull();
    expect(bad({ DNS_ZONE_ID: "abc" })).toBeNull();
    expect(bad({ DNS_ZONE_ID: "g".repeat(32) })).toBeNull();
    expect(bad({ DNS_LEARN_RECORD_ID: "FILL_IN_RECORD_ID" })).toBeNull();
    expect(bad({ DNS_LEARN_RECORD_ID: "../" + "1".repeat(29) })).toBeNull();   // never a path
    expect(bad({ DNS_LEARN_RECORD_TYPE: "MX" })).toBeNull();
    expect(bad({ DNS_LEARN_RECORD_TYPE: "FILL_IN_A_OR_CNAME" })).toBeNull();
    expect(bad({ DNS_LEARN_RECORD_CONTENT: "FILL_IN_ORIGIN_ADDRESS" })).toBeNull();
    expect(bad({ DNS_LEARN_RECORD_CONTENT: "" })).toBeNull();
    expect(bad({ DNS_LEARN_RECORD_CONTENT: undefined })).toBeNull();
    expect(bad({ DNS_LEARN_RECORD_TYPE: "a" })).toEqual(expect.objectContaining({ type: "A" }));   // type is case-insensitive
  });
  it("dnsMissing names what isn't set, by setting name only: nothing when all of it is", () => {
    expect(dnsMissing(configured, "learn")).toEqual([]);
    expect(dnsMissing(env, "learn")).toEqual(["CF_DNS_TOKEN", "DNS_ZONE_ID", "DNS_LEARN_RECORD_ID", "DNS_LEARN_RECORD_TYPE", "DNS_LEARN_RECORD_CONTENT"]);
    expect(dnsMissing({ ...configured, CF_DNS_TOKEN: undefined } as typeof env, "degrees")).toEqual(["CF_DNS_TOKEN"]);
    expect(dnsMissing({ ...configured, BYPASS_SECRET: "" } as typeof env, "learn")).toEqual(["BYPASS_SECRET"]);   // the probe needs it to see Moodle recover
    expect(dnsMissing({ ...configured, BYPASS_SECRET: "" } as typeof env, "learn", false)).toEqual([]);            // ...but going back to DNS-only doesn't
    expect(dnsMissing({ ...configured, DNS_DEGREES_RECORD_ID: "nope", DNS_ZONE_ID: "x" } as typeof env, "degrees")).toEqual(["DNS_ZONE_ID", "DNS_DEGREES_RECORD_ID"]);
  });

  it("without a token it calls nothing, writes nothing and never proxies: silent on a normal day, an alert in failover", async () => {
    const cf = fakeCf(LEARN);
    const noToken = { ...configured, CF_DNS_TOKEN: undefined } as typeof env;
    await setState("learn", "normal");
    await run("learn", noToken);
    expect(alerts).toEqual([]);
    await setState("learn", "failover");
    await run("learn", noToken);
    await run("learn", { ...configured, CF_DNS_TOKEN: "" } as typeof env, NOW + 60);   // an hour hasn't passed: not alerted again
    expect(cf.calls).toEqual([]);
    expect(alerts).toEqual([{ event: "dns_not_ready", site: "learn", missing: ["CF_DNS_TOKEN"] }]);
    expect(await lastOf("learn")).toBeNull();
  });
  it("with the committed placeholders, even with a token, a site in failover alerts and nothing is called", async () => {
    const cf = fakeCf(LEARN);
    await setState("learn", "failover");
    await run("learn", { ...env, CF_DNS_TOKEN: TOKEN } as typeof env);
    expect(cf.calls).toEqual([]);
    expect(alerts).toEqual([{ event: "dns_not_ready", site: "learn", missing: ["DNS_ZONE_ID", "DNS_LEARN_RECORD_ID", "DNS_LEARN_RECORD_TYPE", "DNS_LEARN_RECORD_CONTENT"] }]);
  });
  it("without BYPASS_SECRET it never proxies (the probe could not see Moodle recover): no call at all, an alert in failover", async () => {
    const cf = fakeCf(LEARN);
    const noBypass = { ...configured, BYPASS_SECRET: undefined } as unknown as typeof env;
    await failover("learn");
    await run("learn", noBypass);
    expect(cf.calls).toEqual([]);
    expect(alerts).toEqual([{ event: "dns_not_ready", site: "learn", missing: ["BYPASS_SECRET"] }]);
    await setState("learn", "normal");
    alerts.length = 0;
    await run("learn", noBypass, NOW + 7200);
    expect(alerts).toEqual([]);
    expect(cf.patches()).toEqual([]);
  });
  it("an unset or rotated-away BYPASS_SECRET never blocks the return to DNS-only: un-proxying needs only the token and the pin", async () => {
    const cf = fakeCf({ ...LEARN, proxied: true });
    const noBypass = { ...configured, BYPASS_SECRET: undefined } as unknown as typeof env;
    await setState("learn", "normal");
    await seed("learn", { last: { proxied: true, at: NOW - 600 } });
    await run("learn", noBypass);
    expect(cf.patches().map((c) => c.body)).toEqual([{ proxied: false }]);
    expect(cf.store.get(LEARN_ID)!.proxied).toBe(false);
    expect(alerts).toEqual([{ event: "dns_switch", site: "learn", proxied: false, at: NOW }]);
    // and a forced off, in failover, does the same
    cf.store.get(LEARN_ID)!.proxied = true;
    await seed("learn", { last: { proxied: true, at: NOW } });
    await setState("learn", "failover");
    await put("learn:override", "force-origin");
    alerts.length = 0;
    await run("learn", noBypass, NOW + 60);
    expect(cf.store.get(LEARN_ID)!.proxied).toBe(false);
  });
  it("without BYPASS_SECRET a normal day with the record already DNS-only is quiet: no alert, no change", async () => {
    const cf = fakeCf(LEARN);
    await setState("learn", "normal");
    await run("learn", { ...configured, BYPASS_SECRET: undefined } as unknown as typeof env);
    expect(alerts).toEqual([]);
    expect(cf.patches()).toEqual([]);
  });
  it("the not-ready alert is once an hour, and the alert never carries a value", async () => {
    fakeCf(LEARN);
    await setState("learn", "failover");
    const half = { ...env, CF_DNS_TOKEN: TOKEN, DNS_LEARN_RECORD_CONTENT: "198.51.100.1" } as typeof env;
    for (let i = 0; i < 5; i++) await run("learn", half, NOW + i * 60);
    expect(alerts).toHaveLength(1);
    await run("learn", half, NOW + DNS_ALERT_REPEAT_SECS);
    expect(alerts).toHaveLength(2);
    expect(JSON.stringify(alerts)).not.toContain(TOKEN);
    expect(JSON.stringify(alerts)).not.toContain("198.51.100.1");
  });
  it("an unreadable state when nothing is set up is silent: the health tick reports that", async () => {
    const cf = fakeCf(LEARN);
    await put("learn:state", "{not json");
    await expect(run("learn", env)).resolves.toBeUndefined();
    expect(alerts).toEqual([]);
    expect(cf.calls).toEqual([]);
  });
  it("does nothing while TEST_MODE is on (the e2e run flips learn's mode from a fake origin, which must never move real DNS), and says nothing", async () => {
    const cf = fakeCf(LEARN, DEGREES);
    await failover("learn");
    await failover("degrees");
    for (const m of ["1", "loopcheck"]) {
      await run("learn", { ...configured, TEST_MODE: m } as typeof env);
      await run("degrees", { ...configured, TEST_MODE: m } as typeof env);
      await run("learn", { ...env, TEST_MODE: m } as typeof env);
    }
    expect(cf.calls).toEqual([]);
    expect(alerts).toEqual([]);
    await run("learn", { ...configured, TEST_MODE: "0" } as typeof env);   // off: the switcher works
    expect(cf.patches()).toHaveLength(1);
  });
  it("a site that is not configured is left alone while the other one works", async () => {
    const cf = fakeCf(LEARN, DEGREES);
    await failover("learn");
    await failover("degrees");
    const onlyLearn = { ...configured, DNS_DEGREES_RECORD_ID: "FILL_IN_RECORD_ID" } as typeof env;
    await run("learn", onlyLearn);
    await run("degrees", onlyLearn);
    expect(cf.calls.map((c) => c.url)).toEqual([`https://api.cloudflare.com/client/v4/zones/${ZONE}/dns_records/${LEARN_ID}`, `https://api.cloudflare.com/client/v4/zones/${ZONE}/dns_records/${LEARN_ID}`]);
    expect(alerts).toEqual([expect.objectContaining({ event: "dns_switch", site: "learn" }), { event: "dns_not_ready", site: "degrees", missing: ["DNS_DEGREES_RECORD_ID"] }]);
  });
  it("dnsSetupProblem: silent when nothing is set up or all of it is, a fixed line when half of it is", () => {
    expect(dnsSetupProblem(env, "learn")).toBeNull();                       // placeholders and no token: not set up, not a problem
    expect(dnsSetupProblem(configured, "learn")).toBeNull();                // all of it
    expect(dnsSetupProblem({ ...configured, TEST_MODE: "1" } as typeof env, "learn")).toBeNull();
    const noToken = dnsSetupProblem({ ...configured, CF_DNS_TOKEN: undefined } as typeof env, "learn");
    const noIds = dnsSetupProblem({ ...env, CF_DNS_TOKEN: TOKEN } as typeof env, "learn");
    const badId = dnsSetupProblem({ ...configured, DNS_LEARN_RECORD_ID: "nope" } as typeof env, "learn");
    for (const p of [noToken, noIds, badId]) {
      expect(p).toBe("DNS switcher for learn is only partly set up (CF_DNS_TOKEN, DNS_ZONE_ID and DNS_LEARN_RECORD_ID, _TYPE and _CONTENT): it does nothing");
    }
  });
});

describe("what the record should be", () => {
  it("normal mode: DNS-only, so a record already DNS-only is not touched, and nothing is alerted", async () => {
    const cf = fakeCf(LEARN);
    await setState("learn", "normal");
    await run("learn");
    expect(cf.patches()).toEqual([]);
    expect(alerts).toEqual([]);
    expect(await lastOf("learn")).toEqual({ proxied: false, at: NOW });   // what we saw, so a later hand edit is told from our own change
  });
  it("no state at all counts as normal", async () => {
    const cf = fakeCf(LEARN);
    await run("learn");
    expect(cf.patches()).toEqual([]);
  });
  it("failover: proxied. One GET to check the record, one PATCH of only the proxied flag, then a dns_switch alert", async () => {
    const cf = fakeCf(LEARN);
    await failover("learn");
    await run("learn");
    const url = `https://api.cloudflare.com/client/v4/zones/${ZONE}/dns_records/${LEARN_ID}`;
    expect(cf.calls).toEqual([
      { method: "GET", url, auth: `Bearer ${TOKEN}`, body: undefined },
      { method: "PATCH", url, auth: `Bearer ${TOKEN}`, body: { proxied: true } },
    ]);
    expect(cf.store.get(LEARN_ID)).toEqual({ ...LEARN, proxied: true });   // nothing but proxied changed
    expect(await lastOf("learn")).toEqual({ proxied: true, at: NOW });
    expect((await ledgerOf("learn")).intent).toBeUndefined();               // the change is done: no open intent
    expect(alerts).toEqual([{ event: "dns_switch", site: "learn", proxied: true, at: NOW }]);
  });
  it("recovery: back to DNS-only once the effective mode is normal, with no wait", async () => {
    const cf = fakeCf({ ...LEARN, proxied: true });
    await setState("learn", "normal");
    await seed("learn", { last: { proxied: true, at: NOW - 600 } });
    await run("learn");
    expect(cf.patches().map((c) => c.body)).toEqual([{ proxied: false }]);
    expect(cf.store.get(LEARN_ID)!.proxied).toBe(false);
    expect(await lastOf("learn")).toEqual({ proxied: false, at: NOW });
    expect(alerts).toEqual([{ event: "dns_switch", site: "learn", proxied: false, at: NOW }]);
  });
  it("a record already in the right state is left alone, minute after minute", async () => {
    const cf = fakeCf({ ...LEARN, proxied: true });
    await failover("learn");
    await seed("learn", { last: { proxied: true, at: NOW - 60 } });
    for (let i = 0; i < 3; i++) await run("learn", configured, NOW + i * 60);
    expect(cf.patches()).toEqual([]);
    expect(alerts).toEqual([]);
  });
  it("static-backup on (force-static) is proxied even when the health check says normal", async () => {
    const cf = fakeCf(LEARN);
    await setState("learn", "normal");
    await put("learn:override", "force-static");
    await seed("learn", { want: { proxied: true, since: NOW - 600 } });
    await run("learn");
    expect(cf.patches().map((c) => c.body)).toEqual([{ proxied: true }]);
  });
  it("static-backup off (force-origin) is DNS-only even in failover", async () => {
    const cf = fakeCf({ ...LEARN, proxied: true });
    await setState("learn", "failover");
    await put("learn:override", "force-origin");
    await seed("learn", { last: { proxied: true, at: NOW - 600 } });
    await run("learn");
    expect(cf.patches().map((c) => c.body)).toEqual([{ proxied: false }]);
  });
  it("a drill is proxied from its switch time (plus the wait) to its end, and the record comes back after", async () => {
    const cf = fakeCf(LEARN);
    await setState("learn", "normal");
    await put("learn:drill", { warn_from: NOW - 7200, switch_at: NOW + 100, switch_until: NOW + 1000 });
    await run("learn", configured, NOW);          // before the window
    expect(cf.patches()).toEqual([]);
    await run("learn", configured, NOW + 100);    // inside: first seen, so it waits
    await run("learn", configured, NOW + 160);
    expect(cf.patches()).toEqual([]);
    await run("learn", configured, NOW + 100 + DNS_SETTLE_SECS);
    expect(cf.patches().map((c) => c.body)).toEqual([{ proxied: true }]);
    await run("learn", configured, NOW + 1000);   // after
    expect(cf.patches().map((c) => c.body)).toEqual([{ proxied: true }, { proxied: false }]);
  });
  it("each site on its own record: learn in failover never touches degrees", async () => {
    const cf = fakeCf(LEARN, DEGREES);
    await failover("learn");
    await setState("degrees", "normal");
    await run("learn");
    await run("degrees");
    expect(cf.patches().map((c) => c.url)).toEqual([`https://api.cloudflare.com/client/v4/zones/${ZONE}/dns_records/${LEARN_ID}`]);
    expect(cf.store.get(DEGREES_ID)!.proxied).toBe(false);
    expect(await lastOf("degrees")).toEqual({ proxied: false, at: NOW });
  });
  it("a record of another type: a CNAME works the same", async () => {
    const cf = fakeCf(DEGREES);
    await failover("degrees");
    await run("degrees");
    expect(cf.store.get(DEGREES_ID)).toEqual({ ...DEGREES, proxied: true });
  });
  it("the ledger is also mirrored to KV for static-backup status, best effort and never read back: a KV that can't be written changes nothing", async () => {
    const cf = fakeCf(LEARN);
    await failover("learn");
    await run("learn");
    expect(await kvJson("learn:dns")).toEqual({ proxied: true, at: NOW });
    const noWrites = { ...configured, STATE: { get: (k: string) => env.STATE.get(k), put: async () => { throw new Error("kv down"); }, delete: async () => { throw new Error("kv down"); } } } as unknown as typeof env;
    await setState("learn", "normal");
    await run("learn", noWrites, NOW + 600);
    expect(cf.store.get(LEARN_ID)!.proxied).toBe(false);
    expect(await lastOf("learn")).toEqual({ proxied: false, at: NOW + 600 });
  });
});

describe("the wait before proxying: every edge has to see failover first", () => {
  it("the wait is about 90 seconds, two ticks", () => {
    expect(DNS_SETTLE_SECS).toBe(90);
  });
  it("a failover that has just begun is not proxied yet: no call at all until it has been wanted for 90 seconds", async () => {
    const cf = fakeCf(LEARN);
    await setState("learn", "failover");
    await run("learn", configured, NOW);
    expect((await ledgerOf("learn")).want).toEqual({ proxied: true, since: NOW });
    await run("learn", configured, NOW + 60);
    await run("learn", configured, NOW + DNS_SETTLE_SECS - 1);
    expect(cf.calls).toEqual([]);
    expect(alerts).toEqual([]);
    await run("learn", configured, NOW + DNS_SETTLE_SECS);
    expect(cf.patches().map((c) => c.body)).toEqual([{ proxied: true }]);
  });
  it("the same for a forced static-backup on: counted from the first minute the Worker sees it", async () => {
    const cf = fakeCf(LEARN);
    await setState("learn", "normal");
    await put("learn:override", "force-static");
    await run("learn", configured, NOW);
    await run("learn", configured, NOW + 60);
    expect(cf.calls).toEqual([]);
    await run("learn", configured, NOW + 120);
    expect(cf.patches().map((c) => c.body)).toEqual([{ proxied: true }]);
  });
  it("going back is never held: DNS-only at once, and a flap restarts the wait", async () => {
    const cf = fakeCf(LEARN);
    await setState("learn", "failover");
    await run("learn", configured, NOW);                        // wanted from NOW
    await setState("learn", "normal");
    await run("learn", configured, NOW + 60);                   // not wanted any more
    await setState("learn", "failover");
    await run("learn", configured, NOW + 120);                  // wanted again, from NOW + 120
    await run("learn", configured, NOW + 180);                  // 60 s: still waiting, though NOW + 180 is 180 s after the first time
    expect(cf.patches()).toEqual([]);
    await run("learn", configured, NOW + 120 + DNS_SETTLE_SECS);
    expect(cf.patches().map((c) => c.body)).toEqual([{ proxied: true }]);
    await setState("learn", "normal");
    await run("learn", configured, NOW + 400);
    expect(cf.patches().map((c) => c.body)).toEqual([{ proxied: true }, { proxied: false }]);
  });
  it("a failover whose record is already proxied (say a person did it) is adopted only after the wait too: it is the same rule, with no API call before it", async () => {
    const cf = fakeCf({ ...LEARN, proxied: true });
    await setState("learn", "failover");
    await run("learn", configured, NOW);
    expect(cf.calls).toEqual([]);
  });
});

describe("the record is checked before every change, and nothing is changed but proxied", () => {
  it("a different name, type or content is drift: an alert naming the fields, and no PATCH", async () => {
    await failover("learn");
    for (const [change, fields] of [[{ name: "other.saylor.org" }, ["name"]], [{ type: "AAAA" }, ["type"]], [{ content: "198.51.100.7" }, ["content"]],
        [{ name: "x.saylor.org", content: "198.51.100.7" }, ["name", "content"]]] as const) {
      await stub("learn").fetch("https://dns-state/", { method: "POST", body: JSON.stringify({ del: ["alerted"] }) });
      alerts.length = 0;
      const cf = fakeCf({ ...LEARN, ...change });
      await run("learn");
      expect(cf.calls.map((c) => c.method), JSON.stringify(change)).toEqual(["GET"]);
      expect(alerts, JSON.stringify(change)).toEqual([{ event: "dns_drift", site: "learn", fields }]);
      vi.restoreAllMocks();
    }
  });
  it("the name and content are compared without case and without a trailing dot", async () => {
    const cf = fakeCf({ ...DEGREES, name: "Degrees.Saylor.org.", content: "Moodle-US.example.net." });
    await failover("degrees");
    await run("degrees");
    expect(cf.patches().map((c) => c.body)).toEqual([{ proxied: true }]);
  });
  it("the alert never carries the record's name, content or any address: field names only", async () => {
    fakeCf({ ...LEARN, content: "198.51.100.7" });
    await failover("learn");
    await run("learn");
    expect(JSON.stringify(alerts)).not.toContain("198.51.100.7");
    expect(JSON.stringify(alerts)).not.toContain("203.0.113.10");
  });
  it("a record that has no proxied flag at all is treated as drift, not guessed at", async () => {
    const cf = fakeCf({ ...LEARN, proxied: undefined as unknown as boolean });
    await failover("learn");
    await run("learn");
    expect(cf.patches()).toEqual([]);
    expect(alerts).toEqual([{ event: "dns_drift", site: "learn", fields: ["proxied"] }]);
  });
  it("proxied changed by hand: we last set DNS-only, someone proxied it. Alert, and don't touch it", async () => {
    const cf = fakeCf({ ...LEARN, proxied: true });
    await setState("learn", "normal");
    await seed("learn", { last: { proxied: false, at: NOW - 600 } });
    await run("learn");
    expect(cf.patches()).toEqual([]);
    expect(alerts).toEqual([{ event: "dns_drift", site: "learn", fields: ["proxied"] }]);
    expect(await lastOf("learn")).toEqual({ proxied: false, at: NOW - 600 });   // our record of what we set is not rewritten
  });
  it("proxied changed by hand the other way: we proxied it for an outage, someone set it DNS-only", async () => {
    const cf = fakeCf({ ...LEARN, proxied: false });
    await failover("learn");
    await seed("learn", { last: { proxied: true, at: NOW - 600 } });
    await run("learn");
    expect(cf.patches()).toEqual([]);
    expect(alerts).toEqual([{ event: "dns_drift", site: "learn", fields: ["proxied"] }]);
  });
  it("a record we have never changed is assumed DNS-only: found proxied in normal mode it is drift, not something to flip", async () => {
    const cf = fakeCf({ ...LEARN, proxied: true });
    await setState("learn", "normal");
    await run("learn");
    expect(cf.patches()).toEqual([]);
    expect(alerts).toEqual([{ event: "dns_drift", site: "learn", fields: ["proxied"] }]);
  });
  it("drift is alerted once an hour, not every minute, and the record stays untouched all along", async () => {
    const cf = fakeCf({ ...LEARN, proxied: true });
    await setState("learn", "normal");
    await seed("learn", { last: { proxied: false, at: NOW - 600 } });
    for (let i = 0; i < 5; i++) await run("learn", configured, NOW + i * 60);
    expect(alerts).toHaveLength(1);
    await run("learn", configured, NOW + DNS_ALERT_REPEAT_SECS - 1);
    expect(alerts).toHaveLength(1);
    await run("learn", configured, NOW + DNS_ALERT_REPEAT_SECS);
    expect(alerts).toHaveLength(2);
    expect(cf.patches()).toEqual([]);
  });
  it("when a person puts the record where we want it, we adopt that state and the drift ends", async () => {
    const cf = fakeCf({ ...LEARN, proxied: true });
    await failover("learn");                                  // an outage began, and someone proxied it by hand: now it matches
    await seed("learn", { last: { proxied: false, at: NOW - 600 } });
    await run("learn");
    expect(cf.patches()).toEqual([]);
    expect(alerts).toEqual([]);
    expect(await lastOf("learn")).toEqual({ proxied: true, at: NOW });
  });
  it("once a drift is fixed, the next drift alerts at once instead of waiting out the hour", async () => {
    const cf = fakeCf({ ...LEARN, proxied: true });
    await setState("learn", "normal");
    await seed("learn", { last: { proxied: false, at: NOW - 600 } });
    await run("learn", configured, NOW);
    expect(alerts).toHaveLength(1);
    cf.store.get(LEARN_ID)!.proxied = false;                  // a person fixes it
    await run("learn", configured, NOW + 60);
    expect((await ledgerOf("learn")).alerted).toBeUndefined();
    cf.store.get(LEARN_ID)!.proxied = true;                   // and it drifts again
    await run("learn", configured, NOW + 120);
    expect(alerts).toHaveLength(2);
  });
  it("the PATCH body is exactly {proxied}: never the name, content, type, ttl or comment", async () => {
    const cf = fakeCf({ ...LEARN, ttl: 60 });
    await failover("learn");
    await run("learn");
    const body = cf.patches()[0].body as Record<string, unknown>;
    expect(Object.keys(body)).toEqual(["proxied"]);
    expect(cf.store.get(LEARN_ID)!.ttl).toBe(60);
  });
  it("only GET and PATCH are ever sent, only to the pinned record", async () => {
    const cf = fakeCf(LEARN, DEGREES);
    await failover("learn");
    await run("learn");
    await run("learn", configured, NOW + 60);
    await setState("learn", "normal");
    await run("learn", configured, NOW + 120);
    for (const c of cf.calls) {
      expect(["GET", "PATCH"]).toContain(c.method);
      expect(c.url).toBe(`https://api.cloudflare.com/client/v4/zones/${ZONE}/dns_records/${LEARN_ID}`);
    }
  });
});

// What the switcher has set lives in its Durable Object, which is read after write. KV, which can answer with an old value for up to a
// minute, is never read for it: a quick toggle, or a write that failed after the change went through, must not look like a hand edit.
describe("the ledger: the switcher's own change is never mistaken for a hand edit", () => {
  it("a quick on then off: the change just made is ours, and is reverted on the next tick", async () => {
    const cf = fakeCf(LEARN);
    await failover("learn");
    await run("learn", configured, NOW);                       // proxied
    expect(cf.store.get(LEARN_ID)!.proxied).toBe(true);
    await setState("learn", "normal");
    await run("learn", configured, NOW + 60);                  // straight back
    expect(cf.store.get(LEARN_ID)!.proxied).toBe(false);
    expect(alerts.map((a) => a.event)).toEqual(["dns_switch", "dns_switch"]);
  });
  it("an old value in KV (what an eventually consistent read can return) changes nothing", async () => {
    const cf = fakeCf(LEARN);
    await failover("learn");
    await run("learn", configured, NOW);
    await put("learn:dns", { proxied: false, at: NOW - 600 });   // a stale copy of the KV mirror
    await put("learn:dns_alerted", `dns_drift:${NOW}`);          // and a stale alert marker
    await setState("learn", "normal");
    await run("learn", configured, NOW + 60);
    expect(cf.store.get(LEARN_ID)!.proxied).toBe(false);
    expect(alerts.map((a) => a.event)).toEqual(["dns_switch", "dns_switch"]);   // no dns_drift
  });
  it("the intent is written before the change is sent", async () => {
    const cf = fakeCf(LEARN);
    await failover("learn");
    let intentAtPatch: unknown = "unset";
    const real = globalThis.fetch;
    vi.spyOn(globalThis, "fetch").mockImplementation((async (input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === "PATCH") intentAtPatch = (await ledgerOf("learn")).intent;
      return real(input, init);
    }) as typeof fetch);
    await run("learn");
    expect(intentAtPatch).toEqual({ proxied: true, at: NOW });
    expect(cf.store.get(LEARN_ID)!.proxied).toBe(true);
  });
  it("if the intent can't be written, nothing is sent", async () => {
    const cf = fakeCf(LEARN);
    await failover("learn");
    const real = env.DNS_STATE;
    const NS = { idFromName: (n: string) => real.idFromName(n), get: (id: DurableObjectId) => { const s = real.get(id);
      return { fetch: async (u: string, init?: RequestInit) => { if (init?.method === "POST" && String(init.body).includes("intent")) throw new Error("do down"); return s.fetch(u, init); } }; } };
    await expect(run("learn", { ...configured, DNS_STATE: NS } as unknown as typeof env)).rejects.toThrow("dns ledger unavailable");
    expect(cf.patches()).toEqual([]);
    expect(cf.store.get(LEARN_ID)!.proxied).toBe(false);
  });
  it("if the ledger can't be read, nothing is sent", async () => {
    const cf = fakeCf(LEARN);
    await failover("learn");
    const NS = { idFromName: () => "x", get: () => ({ fetch: async () => { throw new Error("do down"); } }) };
    await expect(run("learn", { ...configured, DNS_STATE: NS } as unknown as typeof env)).rejects.toThrow("dns ledger unavailable");
    expect(cf.calls).toEqual([]);
  });
  it("a change that went through but whose answer was lost: the next tick adopts it, with no drift alert", async () => {
    const cf = fakeCf(LEARN);
    cf.fail.patch = "applyThenThrow";
    await failover("learn");
    await run("learn", configured, NOW);
    expect(cf.store.get(LEARN_ID)!.proxied).toBe(true);
    expect(alerts.map((a) => a.event)).toEqual(["dns_error"]);
    expect(await lastOf("learn")).toBeNull();
    expect((await ledgerOf("learn")).intent).toEqual({ proxied: true, at: NOW });
    cf.fail.patch = null;
    await run("learn", configured, NOW + 60);
    expect(await lastOf("learn")).toEqual({ proxied: true, at: NOW + 60 });
    expect((await ledgerOf("learn")).intent).toBeUndefined();
    expect(alerts.map((a) => a.event)).toEqual(["dns_error"]);                  // no drift
  });
  it("the same, but the mode flips back before the next tick: the open intent shows the proxied record is ours, so it is reverted, not reported", async () => {
    const cf = fakeCf(LEARN);
    cf.fail.patch = "applyThenThrow";
    await failover("learn");
    await run("learn", configured, NOW);
    cf.fail.patch = null;
    await setState("learn", "normal");
    await run("learn", configured, NOW + 60);
    expect(cf.store.get(LEARN_ID)!.proxied).toBe(false);
    expect(alerts.map((a) => a.event)).toEqual(["dns_error", "dns_switch"]);
    expect(await lastOf("learn")).toEqual({ proxied: false, at: NOW + 60 });
  });
  it("the alert marker lives in the ledger, not in KV: a stale KV marker doesn't hold an alert back, and the KV copy follows", async () => {
    fakeCf({ ...LEARN, proxied: true });
    await setState("learn", "normal");
    await seed("learn", { last: { proxied: false, at: NOW - 600 } });
    await put("learn:dns_alerted", `dns_drift:${NOW}`);
    await run("learn");
    expect(alerts).toHaveLength(1);
    expect((await ledgerOf("learn")).alerted).toBe(`dns_drift:${NOW}`);
    expect(await env.STATE.get("learn:dns_alerted")).toBe(`dns_drift:${NOW}`);
  });
  it("the ledger accepts only its own keys and plain objects", async () => {
    const post = (body: unknown) => stub("learn").fetch("https://dns-state/", { method: "POST", body: typeof body === "string" ? body : JSON.stringify(body) });
    expect((await post({ put: { evil: 1 } })).status).toBe(400);
    expect((await post({ put: [1] })).status).toBe(400);
    expect((await post({ del: ["evil"] })).status).toBe(400);
    expect((await post("{not json")).status).toBe(400);
    expect((await stub("learn").fetch("https://dns-state/", { method: "DELETE" })).status).toBe(405);
    expect((await post({ put: { alerted: "dns_drift:1" } })).status).toBe(200);
    expect(await ledgerOf("learn")).toEqual({ alerted: "dns_drift:1" });
  });
  it("each site has its own ledger", async () => {
    fakeCf(LEARN, DEGREES);
    await failover("learn");
    await setState("degrees", "normal");
    await run("learn");
    await run("degrees");
    expect((await lastOf("learn")).proxied).toBe(true);
    expect((await lastOf("degrees")).proxied).toBe(false);
  });
});

describe("when Cloudflare's API fails", () => {
  it("a failed read: an alert, no PATCH, and nothing recorded as set, so the next minute tries again", async () => {
    for (const how of ["500", "429", "403", "throw", "html", "unsuccessful"]) {
      alerts.length = 0;
      await stub("learn").fetch("https://dns-state/", { method: "POST", body: JSON.stringify({ del: ["alerted"] }) });
      const cf = fakeCf(LEARN);
      cf.fail.get = how;
      await failover("learn");
      await run("learn");
      expect(cf.patches(), how).toEqual([]);
      expect(alerts, how).toHaveLength(1);
      expect(alerts[0], how).toMatchObject({ event: "dns_error", site: "learn", step: "read" });
      expect(await lastOf("learn"), how).toBeNull();
      vi.restoreAllMocks();
    }
  });
  it("the alert says why in a few fixed words, never the token or anything Cloudflare sent back", async () => {
    for (const [how, why] of [["500", "http 500"], ["429", "http 429"], ["403", "http 403"], ["throw", "network"], ["html", "bad answer"], ["unsuccessful", "bad answer"]]) {
      alerts.length = 0;
      await stub("learn").fetch("https://dns-state/", { method: "POST", body: JSON.stringify({ del: ["alerted"] }) });
      const cf = fakeCf(LEARN);
      cf.fail.get = how;
      await failover("learn");
      await run("learn");
      expect(alerts[0].why, how).toBe(why);
      expect(JSON.stringify(alerts), how).not.toContain(TOKEN);
      vi.restoreAllMocks();
    }
  });
  it("a failed change: an alert, nothing recorded as set, and the next minute's tick makes the change", async () => {
    const cf = fakeCf(LEARN);
    cf.fail.patch = "500";
    await failover("learn");
    await run("learn", configured, NOW);
    expect(alerts).toEqual([{ event: "dns_error", site: "learn", step: "change", why: "http 500" }]);
    expect(cf.store.get(LEARN_ID)!.proxied).toBe(false);
    expect(await lastOf("learn")).toBeNull();
    cf.fail.patch = null;
    await run("learn", configured, NOW + 60);
    expect(cf.store.get(LEARN_ID)!.proxied).toBe(true);
    expect(await lastOf("learn")).toEqual({ proxied: true, at: NOW + 60 });
    expect(alerts.map((a) => a.event)).toEqual(["dns_error", "dns_switch"]);
  });
  it("a change Cloudflare says succeeded but that did not stick is an error, not a switch", async () => {
    const cf = fakeCf(LEARN);
    cf.fail.patchEcho = false;
    await failover("learn");
    await run("learn");
    expect(alerts).toEqual([{ event: "dns_error", site: "learn", step: "change", why: "bad answer" }]);
    expect(await lastOf("learn")).toBeNull();
  });
  it("errors are alerted at the first failure, then once an hour while it lasts, and again at once after a success", { timeout: 60_000 }, async () => {
    const cf = fakeCf(LEARN);
    cf.fail.get = "500";
    await failover("learn");   // a switch is waiting, so the first failure alerts
    for (let i = 0; i < 10; i++) await run("learn", configured, NOW + i * 60);
    expect(alerts).toHaveLength(1);
    await run("learn", configured, NOW + DNS_ALERT_REPEAT_SECS);
    expect(alerts).toHaveLength(2);
    cf.fail.get = null;
    await run("learn", configured, NOW + DNS_ALERT_REPEAT_SECS + 60);     // works again
    expect((await ledgerOf("learn")).alerted).toBeUndefined();
    expect(await env.STATE.get("learn:dns_alerted")).toBeNull();
    cf.fail.get = "500";
    await run("learn", configured, NOW + DNS_ALERT_REPEAT_SECS + 120);
    expect(alerts).toHaveLength(3);
  });
  it("the two sites rate-limit on their own", async () => {
    const cf = fakeCf(LEARN, DEGREES);
    cf.fail.get = "500";
    await failover("learn");
    await failover("degrees");
    await run("learn");
    await run("degrees");
    await run("learn", configured, NOW + 60);
    await run("degrees", configured, NOW + 60);
    expect(alerts.map((a) => a.site)).toEqual(["learn", "degrees"]);
  });
  it("a different kind of alert is not held back by the last one", async () => {
    const cf = fakeCf(LEARN);
    cf.fail.get = "500";
    await failover("learn");
    await run("learn", configured, NOW);
    cf.fail.get = null;
    cf.store.get(LEARN_ID)!.name = "other.saylor.org";
    await run("learn", configured, NOW + 60);
    expect(alerts.map((a) => a.event)).toEqual(["dns_error", "dns_drift"]);
  });
  it("the token is never logged, whatever fails", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const info = vi.spyOn(console, "log").mockImplementation(() => {});
    const cf = fakeCf(LEARN);
    cf.fail.get = "403";
    await failover("learn");
    await run("learn");
    cf.fail.get = null;
    cf.fail.patch = "throw";
    await stub("learn").fetch("https://dns-state/", { method: "POST", body: JSON.stringify({ del: ["alerted"] }) });
    await run("learn", configured, NOW + 60);
    for (const spy of [log, warn, info]) expect(JSON.stringify(spy.mock.calls)).not.toContain(TOKEN);
  });
  it("an unreadable switch state throws before anything is sent: never a guess in either direction", async () => {
    const cf = fakeCf({ ...LEARN, proxied: true });
    await put("learn:state", "{not json");
    await expect(run("learn")).rejects.toThrow();
    expect(cf.calls).toEqual([]);
  });
});

// A record that is proxied while the switcher can't manage it would show every student "Moodle is back" instead of Moodle, and a
// site in failover that can't be proxied would never reach the copy. Both are said out loud, not only logged.
describe("traffic that reaches the Worker while the switcher isn't set up", () => {
  const hook = { ...env, N8N_WEBHOOK_URL: "https://n8n.example/hook" } as typeof env;
  const learnGet = (p = "/course/view.php?id=1") => new Request("https://learn.saylor.org" + p);
  const tracked = () => { const pending: Promise<unknown>[] = []; return { ctx: { waitUntil(p: Promise<unknown>) { pending.push(p); }, passThroughOnException() {} } as unknown as ExecutionContext, settle: () => Promise.all(pending.splice(0)) }; };

  it("noteStrayTraffic alerts once an hour per site, and not at all when the switcher is set up or TEST_MODE is on", async () => {
    await noteStrayTraffic(env, "learn", NOW, alert);
    await noteStrayTraffic(env, "learn", NOW + 100, alert);      // the isolate remembers it just checked
    expect(alerts).toEqual([{ event: "dns_unmanaged_traffic", site: "learn", missing: dnsMissing(env, "learn") }]);
    resetStrayMemo();
    await noteStrayTraffic(env, "learn", NOW + 600, alert);      // but the ledger holds it back for the hour
    expect(alerts).toHaveLength(1);
    resetStrayMemo();
    await noteStrayTraffic(env, "learn", NOW + DNS_ALERT_REPEAT_SECS, alert);
    expect(alerts).toHaveLength(2);
    await noteStrayTraffic(env, "degrees", NOW, alert);          // each site on its own
    expect(alerts).toHaveLength(3);
    alerts.length = 0;
    resetStrayMemo();
    await noteStrayTraffic(configured, "learn", NOW + 99999, alert);
    await noteStrayTraffic({ ...env, TEST_MODE: "1" } as typeof env, "learn", NOW + 99999, alert);
    await noteStrayTraffic({ ...configured, BYPASS_SECRET: undefined } as unknown as typeof env, "learn", NOW + 99999, alert);   // it can still put the record back
    expect(alerts).toEqual([]);
  });
  it("many isolates asking at once still alert once: the claim is made in the Durable Object, not read then written", async () => {
    const results = await Promise.all(Array.from({ length: 25 }, async () => {
      resetStrayMemo();   // each call is its own "isolate": it has no memory of the others
      return noteStrayTraffic(env, "learn", NOW, async (e) => { alerts.push(e); });
    }));
    expect(results).toHaveLength(25);
    expect(alerts.filter((a) => a.event === "dns_unmanaged_traffic")).toHaveLength(1);
  });
  it("a request for learn in normal mode, with the switcher unset, alerts through the n8n path, once however many requests come", async () => {
    const cf = fakeCf(LEARN);
    const posted: any[] = [];
    cf.other.handle = (url, init) => { if (url === "https://n8n.example/hook") posted.push(JSON.parse(String(init!.body))); return new Response("ok"); };
    await setState("learn", "normal");
    const t = tracked();
    for (let i = 0; i < 5; i++) await handle(learnGet(), hook, t.ctx, { now: () => NOW });
    await t.settle();
    expect(posted).toEqual([{ source: "moodle-static-backup-worker", event: "dns_unmanaged_traffic", site: "learn", missing: dnsMissing(hook, "learn") }]);
  });
  it("with the switcher set up the same request alerts nothing: that is just a browser holding the proxied address after a recovery", async () => {
    const cf = fakeCf(LEARN);
    const posted: any[] = [];
    cf.other.handle = (url, init) => { if (url === "https://n8n.example/hook") posted.push(JSON.parse(String(init!.body))); return new Response("ok"); };
    await setState("learn", "normal");
    const t = tracked();
    await handle(learnGet(), { ...configured, N8N_WEBHOOK_URL: "https://n8n.example/hook" } as typeof env, t.ctx, { now: () => NOW });
    await t.settle();
    expect(posted).toEqual([]);
  });
  it("failover traffic and the test hostname never count: only normal mode on a real site", async () => {
    const cf = fakeCf(LEARN);
    const posted: any[] = [];
    cf.other.handle = (url, init) => { if (url === "https://n8n.example/hook") posted.push(JSON.parse(String(init!.body))); return new Response("<html>x</html>", { headers: { "Content-Type": "text/html" } }); };
    const t = tracked();
    await setState("learn", "normal");
    await handle(new Request("https://failover-test.saylor.org/x"), hook, t.ctx, { now: () => NOW, origin: async () => new Response("ok") });
    await setState("learn", "failover");
    resetKvCache();
    await handle(learnGet(), hook, t.ctx, { now: () => NOW });
    await t.settle();
    expect(posted).toEqual([]);
  });
});

describe("the cron", () => {
  const LOGIN_OK = () => new Response('<input name="logintoken">', { status: 200 });
  async function cron(e: typeof env) {
    const pending: Promise<unknown>[] = [];
    const ctx = { waitUntil(p: Promise<unknown>) { pending.push(p); }, passThroughOnException() {} } as unknown as ExecutionContext;
    await worker.scheduled({} as ScheduledController, e, ctx);
    // one task per site, and one for each test hostname whose record is pinned at all (an unpinned one is left out)
    expect(pending).toHaveLength(2 + TEST_TARGETS.filter((t) => dnsPinStarted(e, t)).length);
    await Promise.all(pending);
  }

  it("with the placeholders and no token, the cron makes no Cloudflare API call and logs nothing about DNS (a failover only alerts)", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const calls: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => { calls.push(String(input)); return LOGIN_OK(); });
    await setState("learn", "failover");
    await cron(env);
    expect(calls.filter((u) => u.includes("api.cloudflare.com"))).toEqual([]);
    expect(log.mock.calls.map((c) => c.join(" ")).filter((l) => l.includes("DNS"))).toEqual([]);
  });
  it("a site in failover with the switcher unset alerts through n8n from the cron, once", async () => {
    const posted: any[] = [];
    const cf = fakeCf(LEARN, DEGREES);
    cf.other.handle = (url, init) => {
      if (url === "https://n8n.example/hook") { posted.push(JSON.parse(String(init!.body))); return new Response("ok"); }
      return LOGIN_OK();
    };
    await put("learn:override", "force-static");
    await cron({ ...env, N8N_WEBHOOK_URL: "https://n8n.example/hook" } as typeof env);
    await cron({ ...env, N8N_WEBHOOK_URL: "https://n8n.example/hook" } as typeof env);
    expect(posted.filter((p) => p.event === "dns_not_ready")).toEqual([{ source: "moodle-static-backup-worker", event: "dns_not_ready", site: "learn", missing: dnsMissing(env, "learn") }]);
    expect(cf.calls).toEqual([]);
  });
  it("once configured, the minute's cron moves a failed-over site's record once the wait has passed, and only that site's", async () => {
    const cf = fakeCf(LEARN, DEGREES);
    cf.other.handle = LOGIN_OK;
    await setState("learn", "failover");
    await setState("degrees", "normal");
    await seed("learn", { want: { proxied: true, since: Math.floor(Date.now() / 1000) - 600 } });
    await cron(configured);
    expect(cf.patches().map((c) => [c.url.split("/").pop(), c.body])).toEqual([[LEARN_ID, { proxied: true }]]);
  });
  it("the health tick that switches a site to failover starts the clock, and DNS follows about two ticks later, not at once", async () => {
    const cf = fakeCf(LEARN, DEGREES);
    cf.other.handle = (url) => (url.startsWith("https://learn.saylor.org/") ? new Response("", { status: 503 }) : LOGIN_OK());
    await put("learn:state", { mode: "normal", since: 0, bad: 1, good: 0 });
    await cron({ ...configured, FAIL_AFTER_MINUTES: "1" } as typeof env);   // the 2nd failed check is the one that switches
    expect(JSON.parse((await env.STATE.get("learn:state"))!).mode).toBe("failover");
    expect(cf.calls.filter((c) => c.url.includes(LEARN_ID))).toEqual([]);   // seen for the first time: waiting for every edge to see it
    expect((await ledgerOf("learn")).want).toEqual({ proxied: true, since: expect.any(Number) });
  });
  it("a failing Cloudflare API never breaks the cron: the health tick still runs, and the error reaches the n8n alert path", async () => {
    const posted: any[] = [];
    const cf = fakeCf(LEARN, DEGREES);
    cf.other.handle = (url, init) => {
      if (url === "https://n8n.example/hook") { posted.push(JSON.parse(String(init!.body))); return new Response("ok"); }
      return LOGIN_OK();
    };
    cf.fail.get = "throw";
    await put("learn:state", { mode: "failover", since: 0, bad: 0, good: 3 });
    await seed("learn", { want: { proxied: true, since: Math.floor(Date.now() / 1000) - 600 } });
    await cron({ ...configured, N8N_WEBHOOK_URL: "https://n8n.example/hook" } as typeof env);
    expect(JSON.parse((await env.STATE.get("learn:state"))!).good).toBe(4);   // the tick ran
    expect(cf.patches()).toEqual([]);
    expect(posted).toEqual(expect.arrayContaining([{ source: "moodle-static-backup-worker", event: "dns_error", site: "learn", step: "read", why: "network" }]));
    expect(JSON.stringify(posted)).not.toContain(TOKEN);
  });
  it("a DNS step that throws is logged by name only and never stops the other site", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const cf = fakeCf(LEARN, DEGREES);
    cf.other.handle = LOGIN_OK;
    await put("learn:state", "{not json");        // learn's tick and its DNS step both fail on this
    await setState("degrees", "failover");
    await seed("degrees", { want: { proxied: true, since: Math.floor(Date.now() / 1000) - 600 } });
    await cron(configured);
    expect(cf.patches().map((c) => c.url.split("/").pop())).toEqual([DEGREES_ID]);
    const lines = log.mock.calls.map((c) => c.join(" "));
    expect(lines.some((l) => l.startsWith("dns switcher failed for learn:"))).toBe(true);
    for (const l of lines) expect(l).not.toContain(TOKEN);
  });
  it("the test hostname's record is its own task: test on moves only that record, once the wait has passed", async () => {
    const cf = fakeCf(LEARN, DEGREES, TESTREC);
    cf.other.handle = LOGIN_OK;
    await setState("learn", "normal");
    await setState("degrees", "normal");
    await put("test:override", "on");
    await seed("test", { want: { proxied: true, since: Math.floor(Date.now() / 1000) - 600 } });
    await cron(withTest);
    expect(cf.patches().map((c) => [c.url.split("/").pop(), c.body])).toEqual([[TEST_ID, { proxied: true }]]);
  });
  it("a test step that fails is logged by name only and never stops the two sites", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const cf = fakeCf(LEARN, DEGREES, TESTREC);
    cf.other.handle = LOGIN_OK;
    await setState("learn", "failover");
    await seed("learn", { want: { proxied: true, since: Math.floor(Date.now() / 1000) - 600 } });
    const real = env.DNS_STATE;   // only the test hostname's ledger is down
    const NS = { idFromName: (n: string) => (n === "test" ? "broken" : real.idFromName(n)),
      get: (id: unknown) => (id === "broken" ? { fetch: async () => { throw new Error("do down"); } } : real.get(id as DurableObjectId)) };
    await cron({ ...withTest, DNS_STATE: NS } as unknown as typeof env);
    expect(cf.patches().map((c) => c.url.split("/").pop())).toEqual([LEARN_ID]);
    const lines = log.mock.calls.map((c) => c.join(" "));
    expect(lines.some((l) => l.startsWith("dns switcher failed for test:"))).toBe(true);
    for (const l of lines) expect(l).not.toContain(TOKEN);
  });
  it("half set up: the cron says so in one fixed line per site per minute, without any value; an unpinned test hostname is silent", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => LOGIN_OK());
    await cron({ ...env, CF_DNS_TOKEN: TOKEN } as typeof env);
    await cron({ ...env, CF_DNS_TOKEN: TOKEN, DNS_TEST_DEGREES_RECORD_ID: TESTDEG_ID } as typeof env);   // a test record half pinned does say so
    const lines = log.mock.calls.map((c) => c.join(" ")).filter((l) => l.includes("DNS"));
    const learn = "DNS switcher for learn is only partly set up (CF_DNS_TOKEN, DNS_ZONE_ID and DNS_LEARN_RECORD_ID, _TYPE and _CONTENT): it does nothing";
    const degrees = "DNS switcher for degrees is only partly set up (CF_DNS_TOKEN, DNS_ZONE_ID and DNS_DEGREES_RECORD_ID, _TYPE and _CONTENT): it does nothing";
    expect(lines).toEqual([learn, degrees, learn, degrees,
      "DNS switcher for test-degrees is only partly set up (CF_DNS_TOKEN, DNS_ZONE_ID and DNS_TEST_DEGREES_RECORD_ID, _TYPE and _CONTENT): it does nothing"]);
    for (const l of lines) expect(l).not.toContain(TOKEN);
  });
  it("Degrees' test hostname is its own task too: with both test records pinned, test on moves both and nothing else", async () => {
    const cf = fakeCf(LEARN, DEGREES, TESTREC, TESTDEGREC);
    cf.other.handle = LOGIN_OK;
    await setState("learn", "normal");
    await setState("degrees", "normal");
    await put("test:override", "on");
    for (const t of ["test", "test-degrees"]) await seed(t, { want: { proxied: true, since: Math.floor(Date.now() / 1000) - 600 } });
    await cron(withBothTests);
    expect(cf.patches().map((c) => [c.url.split("/").pop(), c.body]).sort()).toEqual([[TEST_ID, { proxied: true }], [TESTDEG_ID, { proxied: true }]].sort());
  });
  it("with test on and Degrees' test record not pinned yet, the cron neither alerts nor calls Cloudflare for it", async () => {
    const posted: any[] = [];
    const cf = fakeCf(LEARN, DEGREES, TESTREC);
    cf.other.handle = (url, init) => {
      if (url === "https://n8n.example/hook") { posted.push(JSON.parse(String(init!.body))); return new Response("ok"); }
      return LOGIN_OK();
    };
    await put("test:override", "on");
    await cron({ ...withTest, N8N_WEBHOOK_URL: "https://n8n.example/hook" } as typeof env);
    expect(posted.filter((p) => p.site === "test-degrees")).toEqual([]);
    expect(cf.calls.filter((c) => c.url.endsWith(TESTDEG_ID))).toEqual([]);
  });
});

// An alert marker is claimed in one step inside the Durable Object: the first caller in the window wins, however many ask at once.
describe("alert claims are atomic", () => {
  const claim = async (site: string, kind: string, now: number, window = DNS_ALERT_REPEAT_SECS) =>
    ((await (await stub(site).fetch("https://dns-state/claim", { method: "POST", body: JSON.stringify({ kind, now, window }) })).json()) as { claimed: boolean }).claimed;

  it("the first caller gets it, the rest in the window don't, the next window gets it again", async () => {
    expect(await claim("learn", "dns_drift", NOW)).toBe(true);
    expect(await claim("learn", "dns_drift", NOW + 1)).toBe(false);
    expect(await claim("learn", "dns_drift", NOW + DNS_ALERT_REPEAT_SECS - 1)).toBe(false);
    expect(await claim("learn", "dns_drift", NOW + DNS_ALERT_REPEAT_SECS)).toBe(true);
    expect((await ledgerOf("learn")).alerted).toBe(`dns_drift:${NOW + DNS_ALERT_REPEAT_SECS}`);
  });
  it("25 at once: exactly one wins", async () => {
    const got = await Promise.all(Array.from({ length: 25 }, () => claim("degrees", "dns_unmanaged_traffic", NOW)));
    expect(got.filter(Boolean)).toHaveLength(1);
  });
  it("a different kind is a new problem, and the sites are separate", async () => {
    expect(await claim("learn", "dns_drift", NOW)).toBe(true);
    expect(await claim("learn", "dns_error", NOW)).toBe(true);
    expect(await claim("degrees", "dns_error", NOW)).toBe(true);
    expect(await claim("learn", "dns_error", NOW + 5)).toBe(false);
  });
  it("it refuses a body that isn't a kind and two whole numbers", async () => {
    const post = (b: unknown) => stub("learn").fetch("https://dns-state/claim", { method: "POST", body: typeof b === "string" ? b : JSON.stringify(b) });
    for (const bad of [{ kind: "x y", now: 1, window: 1 }, { kind: "dns_drift", now: "1", window: 1 }, { kind: "dns_drift", now: 1, window: 0 }, { kind: "", now: 1, window: 1 },
        { kind: "dns_drift", now: 1.5, window: 1 }, [], "{not json"]) expect((await post(bad)).status, JSON.stringify(bad)).toBe(400);
    expect((await stub("learn").fetch("https://dns-state/claim")).status).toBe(405);
    expect(await ledgerOf("learn")).toEqual({});
  });
  it("many reconcile runs at once alert once, whatever the kind", async () => {
    fakeCf(LEARN);
    await setState("learn", "failover");
    await Promise.all(Array.from({ length: 20 }, () => run("learn", { ...configured, CF_DNS_TOKEN: undefined } as unknown as typeof env)));
    expect(alerts.filter((a) => a.event === "dns_not_ready")).toHaveLength(1);
  });
});

// An intent is "what an unfinished change of ours was heading for", so a record found in that state is ours. It must not outlive the
// change: one Cloudflare definitely refused is forgotten at once, and any other expires, so a hand edit is never mistaken for ours.
describe("an intent never adopts a hand edit", () => {
  const handEdit = async () => {
    // the mode reverts, and someone proxies the record by hand
    await setState("learn", "normal");
  };
  it("a change Cloudflare refused outright (4xx) leaves no intent behind: a later hand edit to the same state is drift", async () => {
    for (const how of ["403", "429"]) {
      alerts.length = 0;
      const cf = fakeCf(LEARN);
      cf.fail.patch = how;
      await runInDurableObject(stub("learn"), async (_i, state) => { await state.storage.deleteAll(); });
      await failover("learn");
      await run("learn", configured, NOW);
      expect((await ledgerOf("learn")).intent, how).toBeUndefined();
      cf.fail.patch = null;
      await handEdit();
      cf.store.get(LEARN_ID)!.proxied = true;                       // the same state the refused change was heading for
      const patchesBefore = cf.patches().length;
      await run("learn", configured, NOW + 60);
      expect(cf.patches(), how).toHaveLength(patchesBefore);        // nothing more is sent: it is left alone
      expect(alerts.map((a) => a.event), how).toEqual(["dns_error", "dns_drift"]);
      vi.restoreAllMocks();
    }
  });
  it("a change that didn't stick (Cloudflare said success but the record is unchanged) leaves no intent either", async () => {
    const cf = fakeCf(LEARN);
    cf.fail.patchEcho = false;
    await failover("learn");
    await run("learn", configured, NOW);
    expect((await ledgerOf("learn")).intent).toBeUndefined();
  });
  it("a refusal Cloudflare sent as success:false in a 200 is definite too", async () => {
    fakeCf(LEARN);
    const real = globalThis.fetch;
    vi.spyOn(globalThis, "fetch").mockImplementation((async (input: RequestInfo | URL, init?: RequestInit) =>
      init?.method === "PATCH" ? Response.json({ success: false, errors: [{ code: 1 }], result: null }) : real(input, init)) as typeof fetch);
    await failover("learn");
    await run("learn", configured, NOW);
    expect(alerts.map((a) => a.event)).toEqual(["dns_error"]);
    expect((await ledgerOf("learn")).intent).toBeUndefined();
  });
  it("an ambiguous failure (a 5xx or no answer) keeps the intent, because the change may have gone through", async () => {
    for (const how of ["500", "throw", "applyThenThrow"]) {
      const cf = fakeCf(LEARN);
      cf.fail.patch = how;
      await runInDurableObject(stub("learn"), async (_i, state) => { await state.storage.deleteAll(); });
      await failover("learn");
      await run("learn", configured, NOW);
      expect((await ledgerOf("learn")).intent, how).toEqual({ proxied: true, at: NOW });
      vi.restoreAllMocks();
    }
  });
  it("an intent that is old is not adopted: it expires after 5 minutes", async () => {
    expect(DNS_INTENT_SECS).toBe(300);
    const cf = fakeCf({ ...LEARN, proxied: true });
    await setState("learn", "normal");
    await seed("learn", { last: { proxied: false, at: NOW - 3600 }, intent: { proxied: true, at: NOW - DNS_INTENT_SECS - 1 } });
    await run("learn", configured, NOW);
    expect(cf.patches()).toEqual([]);
    expect(alerts).toEqual([{ event: "dns_drift", site: "learn", fields: ["proxied"] }]);
  });
  it("an intent inside the 5 minutes still is (the lost-answer case)", async () => {
    const cf = fakeCf({ ...LEARN, proxied: true });
    await setState("learn", "normal");
    await seed("learn", { last: { proxied: false, at: NOW - 3600 }, intent: { proxied: true, at: NOW - DNS_INTENT_SECS } });
    await run("learn", configured, NOW);
    expect(cf.patches().map((c) => c.body)).toEqual([{ proxied: false }]);
  });
});

// The ledger is what the switcher decides from, so when it can't be used the flip stops. That has to be said somewhere that doesn't
// depend on it: the auth guard's once-an-hour claim, then a KV marker, and if both are down, the alert itself.
// A ledger that is down altogether: every call to it throws.
const brokenNs = { idFromName: () => "x", get: () => ({ fetch: async () => { throw new Error("do down"); } }) };
const ledgerDown = { ...configured, DNS_STATE: brokenNs } as unknown as typeof env;
describe("when the ledger itself is down", () => {
  const guardDown = (e: typeof env) => ({ ...e, GUARD: brokenNs }) as unknown as typeof env;
  const downAlerts = () => alerts.filter((a) => a.event === "dns_ledger_unavailable");
  // The ledger has already been down for all but one of the minutes it takes to alert, so the next failed minute alerts.
  const downBefore = (site: string) => put(`${site}:dns_ledger_fails`, String(DNS_LEDGER_ALERT_AFTER - 1));
  beforeEach(() => { vi.spyOn(console, "error").mockImplementation(() => {}); });

  it(`waits for ${DNS_LEDGER_ALERT_AFTER} failed minutes in a row, then sends dns_ledger_unavailable; it always rejects so the cron logs it, and moves nothing`, async () => {
    const cf = fakeCf(LEARN);
    await failover("learn");
    for (let i = 0; i < DNS_LEDGER_ALERT_AFTER - 1; i++) {
      await expect(run("learn", ledgerDown, NOW + i * 60)).rejects.toThrow("dns ledger unavailable");
      expect(alerts).toEqual([]);
    }
    await expect(run("learn", ledgerDown, NOW + 600)).rejects.toThrow("dns ledger unavailable");
    expect(alerts).toEqual([{ event: "dns_ledger_unavailable", site: "learn" }]);
    expect(cf.calls).toEqual([]);
  });
  it("once an hour per site, however many minutes it lasts", async () => {
    fakeCf(LEARN, DEGREES);
    await setState("learn", "normal");
    await setState("degrees", "normal");
    for (let i = 0; i < 5; i++) await run("learn", ledgerDown, NOW + i * 60).catch(() => undefined);
    await downBefore("degrees");
    await run("degrees", ledgerDown).catch(() => undefined);
    expect(downAlerts().map((a) => a.site)).toEqual(["learn", "degrees"]);
  });
  it("many at once alert once (the claim is the auth guard's, which is atomic)", async () => {
    fakeCf(LEARN);
    await setState("learn", "normal");
    await downBefore("learn");
    await Promise.all(Array.from({ length: 15 }, () => run("learn", ledgerDown).catch(() => undefined)));
    expect(downAlerts()).toHaveLength(1);
  });
  it("it needs nothing from the ledger to be said: with the auth guard down too, a KV marker holds it to once an hour", async () => {
    fakeCf(LEARN);
    await setState("learn", "normal");
    const both = guardDown(ledgerDown);
    await downBefore("learn");
    for (let i = 0; i < 4; i++) await run("learn", both, NOW + i * 60).catch(() => undefined);
    expect(downAlerts()).toHaveLength(1);
    expect(Number(await env.STATE.get("learn:dns_ledger_alerted"))).toBe(NOW);
    await run("learn", both, NOW + DNS_ALERT_REPEAT_SECS).catch(() => undefined);
    expect(downAlerts()).toHaveLength(2);
    await env.STATE.delete("learn:dns_ledger_alerted");
  });
  it("and with KV down as well it says so every time rather than never", async () => {
    fakeCf(LEARN);
    await setState("learn", "normal");
    const allDown = { ...guardDown(ledgerDown), STATE: { get: (k: string) => env.STATE.get(k), put: async () => { throw new Error("kv down"); } } } as unknown as typeof env;
    for (let i = 0; i < 3; i++) await run("learn", allDown, NOW + i * 60).catch(() => undefined);
    expect(downAlerts()).toHaveLength(3);
  });
  it("a set-up that has no ledger binding at all (the migration wasn't applied) is the same", async () => {
    fakeCf(LEARN);
    await failover("learn");
    const noBinding = { ...configured, DNS_STATE: undefined } as unknown as typeof env;
    await downBefore("learn");
    await expect(run("learn", noBinding)).rejects.toThrow("dns ledger unavailable");
    expect(downAlerts()).toHaveLength(1);
  });
  it("it also covers the not-set-up path, which keeps its alert marker in the ledger", async () => {
    fakeCf(LEARN);
    await setState("learn", "failover");
    await downBefore("learn");
    await run("learn", { ...ledgerDown, CF_DNS_TOKEN: undefined } as unknown as typeof env).catch(() => undefined);
    expect(downAlerts()).toHaveLength(1);
  });
  it("noteStrayTraffic reports it too, and never throws into the request", async () => {
    await expect(noteStrayTraffic({ ...env, DNS_STATE: brokenNs } as unknown as typeof env, "learn", NOW, alert)).resolves.toBeUndefined();
    expect(downAlerts()).toHaveLength(1);
  });
  it("the alert carries only the site, never a token or an error message", async () => {
    fakeCf(LEARN);
    await failover("learn");
    await downBefore("learn");
    await run("learn", ledgerDown).catch(() => undefined);
    expect(downAlerts()).toHaveLength(1);
    expect(JSON.stringify(alerts)).not.toContain(TOKEN);
    expect(JSON.stringify(alerts)).not.toContain("do down");
  });
});

// A ledger call that fails for a moment (11-11, 11-18, 11-23: one failed call, sites fine) is retried within the minute and logged with
// what actually went wrong; only a ledger that stays down for DNS_LEDGER_ALERT_AFTER minutes in a row is alerted.
describe("a read that fails for a passing reason (no false alarm)", () => {
  it("a dropped request is retried inside the same minute: no alert, and the record is read", async () => {
    const cf = fakeCf(LEARN);
    await setState("learn", "normal");
    const real = globalThis.fetch;
    let gets = 0;
    vi.spyOn(globalThis, "fetch").mockImplementation((async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).startsWith("https://api.cloudflare.com/") && (init?.method ?? "GET") === "GET" && ++gets <= 2) throw new TypeError("network down");
      return real(input, init);
    }) as typeof fetch);
    await run("learn");
    expect(gets).toBe(3);
    expect(alerts).toEqual([]);
    expect(cf.patches()).toEqual([]);
  });
  it("record already where we want it: network and 5xx failures alert only on the 3rd minute in a row", async () => {
    const cf = fakeCf(LEARN);
    cf.fail.get = "throw";
    await setState("learn", "normal");
    await run("learn", configured, NOW);
    await run("learn", configured, NOW + 60);
    expect(alerts).toEqual([]);
    await run("learn", configured, NOW + 120);
    expect(alerts).toEqual([{ event: "dns_error", site: "learn", step: "read", why: "network" }]);
  });
  it("a minute that works starts the count over", async () => {
    const cf = fakeCf(LEARN);
    await setState("learn", "normal");
    cf.fail.get = "500";
    await run("learn", configured, NOW);
    await run("learn", configured, NOW + 60);
    cf.fail.get = null;
    await run("learn", configured, NOW + 120);
    cf.fail.get = "500";
    await run("learn", configured, NOW + 180);
    await run("learn", configured, NOW + 240);
    expect(alerts).toEqual([]);
  });
  it("a 4xx (bad token, rate limit) alerts at the first failure and is not retried", async () => {
    for (const [how, why] of [["403", "http 403"], ["429", "http 429"]]) {
      alerts.length = 0;
      await stub("learn").fetch("https://dns-state/", { method: "POST", body: JSON.stringify({ del: ["alerted"] }) });
      const cf = fakeCf(LEARN);
      cf.fail.get = how;
      await setState("learn", "normal");
      await run("learn");
      expect(cf.calls.filter((c) => c.method === "GET"), how).toHaveLength(1);
      expect(alerts, how).toEqual([{ event: "dns_error", site: "learn", step: "read", why }]);
      vi.restoreAllMocks();
    }
  });
  it("a switch waiting (failover, record still DNS-only) alerts at the first failed read, as before", async () => {
    const cf = fakeCf(LEARN);
    cf.fail.get = "throw";
    await failover("learn");
    await run("learn");
    expect(alerts).toEqual([{ event: "dns_error", site: "learn", step: "read", why: "network" }]);
  });
  it("a failed change always alerts at once", async () => {
    const cf = fakeCf(LEARN);
    cf.fail.patch = "throw";
    await failover("learn");
    await run("learn");
    expect(alerts).toEqual([{ event: "dns_error", site: "learn", step: "change", why: "network" }]);
  });
});

describe("a ledger that fails for a moment", () => {
  // The real ledger, except that the first `failures` calls fail the way `how` says.
  const flaky = (failures: number, how: () => Promise<Response> = async () => { throw new Error("do reset"); }) => {
    const real = env.DNS_STATE;
    let n = 0;
    return { ...configured, DNS_STATE: { idFromName: (s: string) => real.idFromName(s),
      get: (id: DurableObjectId) => ({ fetch: (u: string, init?: RequestInit) => (n++ < failures ? how() : real.get(id).fetch(u, init)) }) } } as unknown as typeof env;
  };
  let log: ReturnType<typeof vi.spyOn>;
  const errors = () => log.mock.calls.map((c) => c.join(" "));
  beforeEach(() => { log = vi.spyOn(console, "error").mockImplementation(() => {}); });

  it("is tried again in the same minute: the switch goes through, nothing is alerted, and the error is logged with the site and step", async () => {
    const cf = fakeCf(LEARN);
    await failover("learn");
    await run("learn", flaky(2));
    expect(cf.store.get(LEARN_ID)!.proxied).toBe(true);
    expect(alerts.map((a) => a.event)).toEqual(["dns_switch"]);
    expect(errors()).toEqual(["dns ledger read failed for learn (attempt 1 of 3): Error: do reset",
                              "dns ledger read failed for learn (attempt 2 of 3): Error: do reset"]);
  });
  it("a refusal is retried and logged with its status", async () => {
    fakeCf(LEARN);
    await setState("learn", "normal");
    await run("learn", flaky(1, async () => new Response(null, { status: 503 })));
    expect(errors()).toEqual(["dns ledger read failed for learn (attempt 1 of 3): Error: refused: http 503"]);
    expect(alerts).toEqual([]);
  });
  it("a call that hangs is given up on and tried again", async () => {
    fakeCf(LEARN);
    await setState("learn", "normal");
    await run("learn", flaky(1, () => new Promise<Response>(() => {})));
    expect(errors()).toEqual(["dns ledger read failed for learn (attempt 1 of 3): Error: timed out after 5000 ms"]);
    expect(alerts).toEqual([]);
  }, 15_000);
  it("a ledger that stays down is logged on every try, and the minute fails without an alert", async () => {
    fakeCf(LEARN);
    await setState("learn", "normal");
    await expect(run("learn", ledgerDown)).rejects.toThrow("dns ledger unavailable");
    expect(errors()).toEqual([1, 2, 3].map((i) => `dns ledger read failed for learn (attempt ${i} of 3): Error: do down`));
    expect(alerts).toEqual([]);
    expect(await env.STATE.get("learn:dns_ledger_fails")).toBe("1");
  });
  it("an alert claim is never retried (a second try could lose the alert for the hour): the minute fails and the next one claims", async () => {
    const cf = fakeCf(LEARN);
    cf.fail.get = "500";
    await failover("learn");
    const real = env.DNS_STATE;
    const claimDown = { ...configured, DNS_STATE: { idFromName: (s: string) => real.idFromName(s), get: (id: DurableObjectId) => ({
      fetch: async (u: string, init?: RequestInit) => { if (u.endsWith("/claim")) throw new Error("do reset"); return real.get(id).fetch(u, init); } }) } } as unknown as typeof env;
    await expect(run("learn", claimDown)).rejects.toThrow("dns ledger unavailable");
    expect(errors().filter((l) => l.startsWith("dns ledger"))).toEqual(["dns ledger claim failed for learn (attempt 1 of 1): Error: do reset"]);
    await run("learn", configured, NOW + 60);
    expect(alerts.map((a) => a.event)).toEqual(["dns_error"]);
  });
  it("the count of failed minutes starts over after a minute that works, so failures that aren't in a row never alert", async () => {
    fakeCf(LEARN);
    await setState("learn", "normal");
    for (let round = 0; round < 3; round++) {
      for (let i = 0; i < DNS_LEDGER_ALERT_AFTER - 1; i++) await run("learn", ledgerDown).catch(() => undefined);
      expect(await env.STATE.get("learn:dns_ledger_fails")).toBe(String(DNS_LEDGER_ALERT_AFTER - 1));
      await run("learn");
      expect(await env.STATE.get("learn:dns_ledger_fails")).toBeNull();
    }
    expect(alerts).toEqual([]);
  });
  it("each site counts its own minutes", async () => {
    fakeCf(LEARN, DEGREES);
    await setState("learn", "normal");
    await setState("degrees", "normal");
    for (let i = 0; i < DNS_LEDGER_ALERT_AFTER - 1; i++) await run("learn", ledgerDown).catch(() => undefined);
    await run("degrees", ledgerDown).catch(() => undefined);
    expect(alerts).toEqual([]);
    await run("learn", ledgerDown).catch(() => undefined);
    expect(alerts).toEqual([{ event: "dns_ledger_unavailable", site: "learn" }]);
  });
});

// The test hostname's record (Tom, 2026-11-05): a third target, so the sign-in drill and the first real switch can be tried with no student
// on a real record. It is proxied exactly when KV `test:override` is "on" (`static-backup test on`), whatever Learn's mode is, and it follows
// every rule the two sites' records follow: its own pin (an AAAA at 100::), its own ledger, the wait before proxying, drift and error alerts.
describe("the test hostname's record", () => {
  const URL_T = `https://api.cloudflare.com/client/v4/zones/${ZONE}/dns_records/${TEST_ID}`;
  // `static-backup test on`, seen long enough that the wait before proxying has passed.
  const testOn = async (since = NOW - 600) => { await put("test:override", "on"); await seed("test", { want: { proxied: true, since } }); };
  const runT = (e: typeof env = withTest, now = NOW) => run("test", e, now);

  describe("its pin", () => {
    it("is the fixed name failover-test.saylor.org, an AAAA and an IPv6 address; the two sites' pins are unchanged", () => {
      expect(dnsPin(withTest, "test")).toEqual({ zoneId: ZONE, recordId: TEST_ID, name: "failover-test.saylor.org", type: "AAAA", content: "100::" });
      expect(dnsPin({ ...withTest, DNS_TEST_RECORD_TYPE: "aaaa", DNS_TEST_RECORD_CONTENT: "2001:db8::1" } as typeof env, "test"))
        .toEqual(expect.objectContaining({ type: "AAAA", content: "2001:db8::1" }));
      expect(dnsPin(withTest, "learn")).toEqual(expect.objectContaining({ name: "learn.saylor.org" }));
      expect(dnsPin(withTest, "degrees")).toEqual(expect.objectContaining({ name: "degrees.saylor.org" }));
    });
    it("is refused for anything that isn't an address or an alias, or isn't filled in", () => {
      const bad = (o: Record<string, unknown>) => dnsPin({ ...withTest, ...o } as typeof env, "test");
      expect(bad({ DNS_TEST_RECORD_TYPE: "MX" })).toBeNull();
      expect(bad({ DNS_TEST_RECORD_TYPE: "TXT" })).toBeNull();
      expect(bad({ DNS_TEST_RECORD_TYPE: "FILL_IN_A_OR_CNAME" })).toBeNull();
      expect(bad({ DNS_TEST_RECORD_ID: "FILL_IN_RECORD_ID" })).toBeNull();
      expect(bad({ DNS_TEST_RECORD_ID: "../" + "3".repeat(29) })).toBeNull();   // never a path
      expect(bad({ DNS_TEST_RECORD_CONTENT: "FILL_IN_ORIGIN_ADDRESS" })).toBeNull();
      expect(bad({ DNS_TEST_RECORD_CONTENT: "" })).toBeNull();
      expect(bad({ DNS_ZONE_ID: "FILL_IN_ZONE_ID" })).toBeNull();
    });
    it("dnsMissing names the DNS_TEST_RECORD_ settings, by name only", () => {
      expect(dnsMissing(withTest, "test")).toEqual([]);
      expect(dnsMissing(env, "test")).toEqual(["CF_DNS_TOKEN", "DNS_ZONE_ID", "DNS_TEST_RECORD_ID", "DNS_TEST_RECORD_TYPE", "DNS_TEST_RECORD_CONTENT"]);
      expect(dnsMissing(configured, "test")).toEqual(["DNS_TEST_RECORD_ID", "DNS_TEST_RECORD_TYPE", "DNS_TEST_RECORD_CONTENT"]);
    });
    it("dnsSetupProblem: silent when none of it is set up or all of it is, a fixed line when half of it is", () => {
      expect(dnsSetupProblem(env, "test")).toBeNull();
      expect(dnsSetupProblem(withTest, "test")).toBeNull();
      expect(dnsSetupProblem({ ...withTest, TEST_MODE: "1" } as typeof env, "test")).toBeNull();
      const line = "DNS switcher for test is only partly set up (CF_DNS_TOKEN, DNS_ZONE_ID and DNS_TEST_RECORD_ID, _TYPE and _CONTENT): it does nothing";
      expect(dnsSetupProblem({ ...withTest, DNS_TEST_RECORD_ID: "nope" } as typeof env, "test")).toBe(line);
      expect(dnsSetupProblem({ ...withTest, CF_DNS_TOKEN: undefined } as typeof env, "test")).toBe(line);
      expect(dnsSetupProblem(configured, "test")).toBe(line);   // a token and the sites' records, but not this one
    });
  });

  describe("what it should be: proxied exactly when test:override is on", () => {
    it("no test:override: DNS-only, so a record already DNS-only is not touched, and nothing is alerted", async () => {
      const cf = fakeCf(TESTREC);
      await runT();
      expect(cf.patches()).toEqual([]);
      expect(alerts).toEqual([]);
      expect(await lastOf("test")).toEqual({ proxied: false, at: NOW });   // what it saw, so a later hand edit is told from its own change
    });
    it("on: proxied. One GET to check the record, one PATCH of only the proxied flag, then a dns_switch alert for site test", async () => {
      const cf = fakeCf(TESTREC);
      await testOn();
      await runT();
      expect(cf.calls).toEqual([
        { method: "GET", url: URL_T, auth: `Bearer ${TOKEN}`, body: undefined },
        { method: "PATCH", url: URL_T, auth: `Bearer ${TOKEN}`, body: { proxied: true } },
      ]);
      expect(cf.store.get(TEST_ID)).toEqual({ ...TESTREC, proxied: true });   // nothing but proxied changed
      expect(await lastOf("test")).toEqual({ proxied: true, at: NOW });
      expect((await ledgerOf("test")).intent).toBeUndefined();
      expect(alerts).toEqual([{ event: "dns_switch", site: "test", proxied: true, at: NOW }]);
      expect(await kvJson("test:dns")).toEqual({ proxied: true, at: NOW });   // the KV copy `static-backup test status` reads
    });
    it("off again: back to DNS-only at once, with no wait", async () => {
      const cf = fakeCf({ ...TESTREC, proxied: true });
      await seed("test", { last: { proxied: true, at: NOW - 600 } });
      await runT();   // no test:override
      expect(cf.patches().map((c) => c.body)).toEqual([{ proxied: false }]);
      expect(await lastOf("test")).toEqual({ proxied: false, at: NOW });
      expect(alerts).toEqual([{ event: "dns_switch", site: "test", proxied: false, at: NOW }]);
    });
    it("only the exact value on counts: anything else is off", async () => {
      const cf = fakeCf(TESTREC);
      for (const v of ["ON", "On", "yes", "true", "1", "", "on ", "off", "force-static", "auto"]) {
        await put("test:override", v);
        await seed("test", { want: { proxied: true, since: NOW - 600 } });
        await runT();
        expect((await ledgerOf("test")).want, JSON.stringify(v)).toEqual({ proxied: false, since: NOW });
      }
      expect(cf.patches()).toEqual([]);
    });
    it("waits about 90 seconds before proxying, counted from the first minute it sees on, and going back is never held", async () => {
      const cf = fakeCf(TESTREC);
      await put("test:override", "on");
      await runT(withTest, NOW);
      await runT(withTest, NOW + 60);
      await runT(withTest, NOW + DNS_SETTLE_SECS - 1);
      expect(cf.calls).toEqual([]);
      expect((await ledgerOf("test")).want).toEqual({ proxied: true, since: NOW });
      await runT(withTest, NOW + DNS_SETTLE_SECS);
      expect(cf.patches().map((c) => c.body)).toEqual([{ proxied: true }]);
      await env.STATE.delete("test:override");
      await runT(withTest, NOW + DNS_SETTLE_SECS + 10);
      expect(cf.patches().map((c) => c.body)).toEqual([{ proxied: true }, { proxied: false }]);
    });
    it("a record already in the right state is left alone, minute after minute", async () => {
      const cf = fakeCf({ ...TESTREC, proxied: true });
      await testOn();
      await seed("test", { last: { proxied: true, at: NOW - 60 } });
      for (let i = 0; i < 3; i++) await runT(withTest, NOW + i * 60);
      expect(cf.patches()).toEqual([]);
      expect(alerts).toEqual([]);
    });
  });

  describe("it is independent of the two sites", () => {
    it("Learn's mode never moves it: Learn in failover and forced on leave the test record alone", async () => {
      const cf = fakeCf(LEARN, DEGREES, TESTREC);
      await failover("learn");
      await put("degrees:override", "force-static");
      await seed("degrees", { want: { proxied: true, since: NOW - 600 } });
      await run("learn", withTest);
      await run("degrees", withTest);
      await runT();
      expect(cf.patches().map((c) => c.url)).toEqual([LEARN_ID, DEGREES_ID].map((id) => `https://api.cloudflare.com/client/v4/zones/${ZONE}/dns_records/${id}`));
      expect(cf.store.get(TEST_ID)!.proxied).toBe(false);
      await env.STATE.delete("degrees:override");
    });
    it("test on never moves Learn or Degrees: no call to their records, and their ledgers stay empty", async () => {
      const cf = fakeCf(LEARN, DEGREES, TESTREC);
      await setState("learn", "normal");
      await setState("degrees", "normal");
      await testOn();
      await runT();
      expect(cf.patches().map((c) => c.url)).toEqual([URL_T]);
      expect(cf.calls.map((c) => c.url)).toEqual([URL_T, URL_T]);
      expect(await ledgerOf("learn")).toEqual({});
      expect(await ledgerOf("degrees")).toEqual({});
      // and what Learn would do is unaffected by it
      await run("learn", withTest);
      expect(cf.store.get(LEARN_ID)!.proxied).toBe(false);
      expect((await ledgerOf("learn")).want).toEqual({ proxied: false, since: NOW });
    });
  });

  describe("the same safety rules", () => {
    it("a different name, type or content is drift: an alert for site test naming the fields, and no PATCH", async () => {
      await testOn();
      for (const [change, fields] of [[{ name: "learn.saylor.org" }, ["name"]], [{ type: "A" }, ["type"]], [{ content: "100::1" }, ["content"]],
          [{ type: "CNAME", content: "moodle.example.net" }, ["type", "content"]]] as const) {
        await stub("test").fetch("https://dns-state/", { method: "POST", body: JSON.stringify({ del: ["alerted"] }) });
        alerts.length = 0;
        const cf = fakeCf({ ...TESTREC, ...change });
        await runT();
        expect(cf.calls.map((c) => c.method), JSON.stringify(change)).toEqual(["GET"]);
        expect(alerts, JSON.stringify(change)).toEqual([{ event: "dns_drift", site: "test", fields }]);
        vi.restoreAllMocks();
      }
    });
    it("the alert never carries the record's address or the token", async () => {
      fakeCf({ ...TESTREC, content: "198.51.100.7" });
      await testOn();
      await runT();
      expect(JSON.stringify(alerts)).not.toContain("198.51.100.7");
      expect(JSON.stringify(alerts)).not.toContain("100::");
      expect(JSON.stringify(alerts)).not.toContain(TOKEN);
    });
    it("proxied by hand: it was DNS-only and someone proxied it. Alert, and don't touch it", async () => {
      const cf = fakeCf({ ...TESTREC, proxied: true });
      await seed("test", { last: { proxied: false, at: NOW - 600 } });
      await runT();
      expect(cf.patches()).toEqual([]);
      expect(alerts).toEqual([{ event: "dns_drift", site: "test", fields: ["proxied"] }]);
      expect(await lastOf("test")).toEqual({ proxied: false, at: NOW - 600 });
    });
    it("a record the switcher has never changed is assumed DNS-only, so one left proxied (the old standing setup) is drift, not something to flip", async () => {
      const cf = fakeCf({ ...TESTREC, proxied: true });
      await runT();   // test is off
      expect(cf.patches()).toEqual([]);
      expect(alerts).toEqual([{ event: "dns_drift", site: "test", fields: ["proxied"] }]);
    });
    it("a person who sets it to what the switcher wants is adopted: the drift ends", async () => {
      const cf = fakeCf({ ...TESTREC, proxied: true });
      await testOn();
      await seed("test", { last: { proxied: false, at: NOW - 600 } });
      await runT();
      expect(cf.patches()).toEqual([]);
      expect(alerts).toEqual([]);
      expect(await lastOf("test")).toEqual({ proxied: true, at: NOW });
    });
    it("drift is alerted once an hour, in its own ledger's alert marker", async () => {
      const cf = fakeCf({ ...TESTREC, proxied: true });
      await seed("test", { last: { proxied: false, at: NOW - 600 } });
      for (let i = 0; i < 5; i++) await runT(withTest, NOW + i * 60);
      expect(alerts).toHaveLength(1);
      expect((await ledgerOf("test")).alerted).toBe(`dns_drift:${NOW}`);
      expect(await ledgerOf("learn")).toEqual({});
      expect(await env.STATE.get("test:dns_alerted")).toBe(`dns_drift:${NOW}`);
      await runT(withTest, NOW + DNS_ALERT_REPEAT_SECS);
      expect(alerts).toHaveLength(2);
      expect(cf.patches()).toEqual([]);
    });
    it("the intent is written, in the test ledger, before the change is sent", async () => {
      const cf = fakeCf(TESTREC);
      await testOn();
      let intentAtPatch: unknown = "unset";
      const real = globalThis.fetch;
      vi.spyOn(globalThis, "fetch").mockImplementation((async (input: RequestInfo | URL, init?: RequestInit) => {
        if (init?.method === "PATCH") intentAtPatch = (await ledgerOf("test")).intent;
        return real(input, init);
      }) as typeof fetch);
      await runT();
      expect(intentAtPatch).toEqual({ proxied: true, at: NOW });
      expect(cf.store.get(TEST_ID)!.proxied).toBe(true);
    });
    it("a change that went through but whose answer was lost: the next tick adopts it, with no drift alert", async () => {
      const cf = fakeCf(TESTREC);
      cf.fail.patch = "applyThenThrow";
      await testOn();
      await runT(withTest, NOW);
      expect(alerts).toEqual([{ event: "dns_error", site: "test", step: "change", why: "network" }]);
      expect((await ledgerOf("test")).intent).toEqual({ proxied: true, at: NOW });
      cf.fail.patch = null;
      await runT(withTest, NOW + 60);
      expect(await lastOf("test")).toEqual({ proxied: true, at: NOW + 60 });
      expect(alerts.map((a) => a.event)).toEqual(["dns_error"]);
    });
    it("only GET and PATCH are ever sent, only to the pinned test record, and the body is exactly {proxied}", async () => {
      const cf = fakeCf(LEARN, DEGREES, TESTREC);
      await testOn();
      await runT(withTest, NOW);
      await env.STATE.delete("test:override");
      await runT(withTest, NOW + 120);
      for (const c of cf.calls) {
        expect(["GET", "PATCH"]).toContain(c.method);
        expect(c.url).toBe(URL_T);
      }
      for (const c of cf.patches()) expect(Object.keys(c.body as object)).toEqual(["proxied"]);
      expect(cf.store.get(TEST_ID)).toEqual(TESTREC);   // proxied, then back: nothing else was changed
    });
    it("a failing Cloudflare API is a dns_error for site test, never carrying the token", async () => {
      const cf = fakeCf(TESTREC);
      await testOn();
      cf.fail.get = "403";
      await runT();
      expect(alerts).toEqual([{ event: "dns_error", site: "test", step: "read", why: "http 403" }]);
      cf.fail.get = null;
      cf.fail.patch = "500";
      await runT(withTest, NOW + DNS_ALERT_REPEAT_SECS);   // a new kind of problem alerts at once, the same kind only once an hour
      expect(alerts.map((a) => [a.event, a.step, a.why])).toEqual([["dns_error", "read", "http 403"], ["dns_error", "change", "http 500"]]);
      expect(JSON.stringify(alerts)).not.toContain(TOKEN);
      expect(cf.store.get(TEST_ID)!.proxied).toBe(false);
    });
    it("a test:override that can't be read changes nothing: it throws, and no call is made", async () => {
      const cf = fakeCf(TESTREC);
      const kvDown = { ...withTest, STATE: { get: () => { throw new Error("kv down"); }, put: async () => undefined, delete: async () => undefined } } as unknown as typeof env;
      await expect(runT(kvDown)).rejects.toThrow("kv down");
      expect(cf.calls).toEqual([]);
    });
  });

  describe("until it is all set up, and on the other preconditions", () => {
    it("the placeholders: with test off nothing is called and nothing is said; with test on it is a dns_not_ready alert naming the settings, once an hour", async () => {
      const cf = fakeCf(TESTREC);
      await runT(configured);   // the token and the sites' pins, but this record's are placeholders
      await runT({ ...env, CF_DNS_TOKEN: TOKEN } as typeof env);
      expect(alerts).toEqual([]);
      await put("test:override", "on");
      await runT(configured);
      await runT(configured, NOW + 60);
      expect(cf.calls).toEqual([]);
      expect(alerts).toEqual([{ event: "dns_not_ready", site: "test", missing: ["DNS_TEST_RECORD_ID", "DNS_TEST_RECORD_TYPE", "DNS_TEST_RECORD_CONTENT"] }]);
      expect(await env.STATE.get("test:dns_alerted")).toBe(`dns_not_ready:${NOW}`);
    });
    it("without the token it calls nothing, whatever test:override says", async () => {
      const cf = fakeCf(TESTREC);
      await put("test:override", "on");
      await runT({ ...withTest, CF_DNS_TOKEN: undefined } as typeof env);
      expect(cf.calls).toEqual([]);
      expect(alerts).toEqual([{ event: "dns_not_ready", site: "test", missing: ["CF_DNS_TOKEN"] }]);
    });
    it("without BYPASS_SECRET it never proxies, but can still put the record back to DNS-only", async () => {
      const cf = fakeCf(TESTREC);
      const noBypass = { ...withTest, BYPASS_SECRET: undefined } as unknown as typeof env;
      await testOn();
      await runT(noBypass);
      expect(cf.calls).toEqual([]);
      expect(alerts).toEqual([{ event: "dns_not_ready", site: "test", missing: ["BYPASS_SECRET"] }]);
      cf.store.get(TEST_ID)!.proxied = true;
      await seed("test", { last: { proxied: true, at: NOW } });
      await env.STATE.delete("test:override");
      await runT(noBypass, NOW + 60);
      expect(cf.store.get(TEST_ID)!.proxied).toBe(false);
    });
    it("it does nothing while TEST_MODE is on, and says nothing", async () => {
      const cf = fakeCf(TESTREC);
      await testOn();
      for (const m of ["1", "loopcheck"]) {
        await runT({ ...withTest, TEST_MODE: m } as typeof env);
        await runT({ ...configured, TEST_MODE: m } as typeof env);
      }
      expect(cf.calls).toEqual([]);
      expect(alerts).toEqual([]);
      await runT({ ...withTest, TEST_MODE: "0" } as typeof env);
      expect(cf.patches()).toHaveLength(1);
    });
    it("when its ledger is down it says so for site test, moves nothing, and rejects so the cron logs it", async () => {
      const cf = fakeCf(TESTREC);
      await testOn();
      const brokenNs = { idFromName: () => "x", get: () => ({ fetch: async () => { throw new Error("do down"); } }) };
      await put("test:dns_ledger_fails", String(DNS_LEDGER_ALERT_AFTER - 1));
      await expect(runT({ ...withTest, DNS_STATE: brokenNs } as unknown as typeof env)).rejects.toThrow("dns ledger unavailable");
      expect(alerts).toEqual([{ event: "dns_ledger_unavailable", site: "test" }]);
      expect(cf.calls).toEqual([]);
    });
  });
});

// Degrees' test hostname's record (Tom, 2026-11-05): a fourth target on the same switch as the Learn one, with its own pin, ledger and alerts.
describe("Degrees' test hostname's record", () => {
  const URL_D = `https://api.cloudflare.com/client/v4/zones/${ZONE}/dns_records/${TESTDEG_ID}`;
  it("is pinned by the fixed name failover-test-degrees.saylor.org; dnsMissing and dnsPinStarted name only its own settings", () => {
    expect(dnsPin(withBothTests, "test-degrees")).toEqual({ zoneId: ZONE, recordId: TESTDEG_ID, name: "failover-test-degrees.saylor.org", type: "AAAA", content: "100::" });
    expect(dnsMissing(withTest, "test-degrees")).toEqual(["DNS_TEST_DEGREES_RECORD_ID", "DNS_TEST_DEGREES_RECORD_TYPE", "DNS_TEST_DEGREES_RECORD_CONTENT"]);
    expect(dnsPinStarted(withTest, "test-degrees")).toBe(false);
    expect(dnsPinStarted(withTest, "test")).toBe(true);
    expect(dnsPinStarted({ ...withTest, DNS_TEST_DEGREES_RECORD_TYPE: "AAAA" } as typeof env, "test-degrees")).toBe(true);
  });
  it("test:override on proxies it after the wait, in its own ledger, with a dns_switch alert for site test-degrees", async () => {
    const cf = fakeCf(TESTDEGREC);
    await put("test:override", "on");
    await run("test-degrees", withBothTests, NOW);
    expect(cf.patches()).toEqual([]);   // the wait before proxying starts now
    await run("test-degrees", withBothTests, NOW + DNS_SETTLE_SECS);
    expect(cf.patches()).toEqual([{ method: "PATCH", url: URL_D, auth: `Bearer ${TOKEN}`, body: { proxied: true } }]);
    expect(await lastOf("test-degrees")).toEqual({ proxied: true, at: NOW + DNS_SETTLE_SECS });
    expect(await lastOf("test")).toBeNull();
    expect(await kvJson("test-degrees:dns")).toEqual({ proxied: true, at: NOW + DNS_SETTLE_SECS });
    expect(alerts).toEqual([{ event: "dns_switch", site: "test-degrees", proxied: true, at: NOW + DNS_SETTLE_SECS }]);
  });
  it("test off puts it back to DNS-only at once; Degrees' own failover never moves it", async () => {
    const cf = fakeCf({ ...TESTDEGREC, proxied: true });
    await seed("test-degrees", { last: { proxied: true, at: NOW - 600 } });
    await failover("degrees");
    await run("test-degrees", withBothTests);
    expect(cf.store.get(TESTDEG_ID)!.proxied).toBe(false);
  });
});

// Setting up a new test hostname: asked once through KV, the cron logs the record's id, type and content, found by its fixed name.
describe("lookupIfAsked", () => {
  const LENV = { ...env, CF_DNS_TOKEN: "tok", DNS_ZONE_ID: "a".repeat(32) } as typeof env;
  afterEach(async () => { await env.STATE.delete(DNS_LOOKUP_KEY); vi.restoreAllMocks(); });

  it("does nothing unless asked for this target", async () => {
    const f = vi.spyOn(globalThis, "fetch");
    await lookupIfAsked(LENV, "test-degrees");
    await env.STATE.put(DNS_LOOKUP_KEY, "test");
    await lookupIfAsked(LENV, "test-degrees");
    expect(f).not.toHaveBeenCalled();
    expect(await env.STATE.get(DNS_LOOKUP_KEY)).toBe("test");
  });

  it("asked: one read-only GET by the fixed name, the record logged, and the ask cleared so it runs once", async () => {
    const seen: { url: string; method: string }[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation((async (input: RequestInfo | URL, init?: RequestInit) => {
      seen.push({ url: String(input), method: init?.method ?? "GET" });
      return Response.json({ success: true, result: [{ id: "9".repeat(32), type: "AAAA", content: "100::", proxied: false }] });
    }) as typeof fetch);
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    await env.STATE.put(DNS_LOOKUP_KEY, "test-degrees");
    await lookupIfAsked(LENV, "test-degrees");
    expect(seen).toEqual([{ url: `https://api.cloudflare.com/client/v4/zones/${"a".repeat(32)}/dns_records?name=failover-test-degrees.saylor.org`, method: "GET" }]);
    expect(log.mock.calls).toEqual([[`dns lookup for test-degrees: id=${"9".repeat(32)} type=AAAA content=100:: proxied=false`]]);
    expect(await env.STATE.get(DNS_LOOKUP_KEY)).toBeNull();
    await lookupIfAsked(LENV, "test-degrees");
    expect(seen).toHaveLength(1);
  });

  it("says so with no record or no token, and logs only an error's type", async () => {
    const f = vi.spyOn(globalThis, "fetch").mockImplementation((async () => Response.json({ success: true, result: [] })) as typeof fetch);
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    await env.STATE.put(DNS_LOOKUP_KEY, "test-degrees");
    await lookupIfAsked({ ...LENV, CF_DNS_TOKEN: "" } as typeof env, "test-degrees");
    expect(f).not.toHaveBeenCalled();
    await env.STATE.put(DNS_LOOKUP_KEY, "test-degrees");
    await lookupIfAsked(LENV, "test-degrees");
    expect(log.mock.calls).toEqual([["dns lookup for test-degrees: CF_DNS_TOKEN or DNS_ZONE_ID not set"],
      ["dns lookup for test-degrees: no record named failover-test-degrees.saylor.org"]]);
    f.mockImplementation((async () => { throw new TypeError("boom tok"); }) as typeof fetch);
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    await env.STATE.put(DNS_LOOKUP_KEY, "test-degrees");
    await lookupIfAsked(LENV, "test-degrees");
    expect(err.mock.calls).toEqual([["dns lookup for test-degrees failed:", "TypeError"]]);
  });
});
