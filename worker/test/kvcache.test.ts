import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { KV_CACHE_MS, cachedGet, resetKvCache } from "../src/kvcache";
import { handle } from "../src/route";

const ctx = { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext;
const okOrigin = async () => new Response("<html>moodle</html>", { headers: { "Content-Type": "text/html" } });
// The test hostname: it is the one host whose normal-mode traffic is passed on to Moodle (the DNS swap, route.ts).
const get = (p: string) => new Request("https://failover-test.saylor.org" + p);

beforeEach(async () => {
  resetKvCache();
  for (const k of ["override", "drill", "banner", "status_note"]) await env.STATE.delete(`learn:${k}`);
  await env.STATE.put("learn:state", JSON.stringify({ mode: "normal", since: 0, bad: 0, good: 0 }));
  await env.STATE.put("learn:current", "b1");
  await env.BACKUP.put("builds/learn/b1/urlmap.json", JSON.stringify({ site: "learn", build_id: "b1", built_at: "2026-10-23T06:00",
    courses: { "1": "course/1.html" }, shortnames: {}, cms: {}, pluginfiles: {} }));
  await env.BACKUP.put("builds/learn/b1/course/1.html", "<html><body><h1>C1</h1></body></html>",
    { httpMetadata: { contentType: "text/html; charset=utf-8" } });
});

describe("per-site KV reads are cached in the isolate for 10 seconds", () => {
  it("the cache window is 10 seconds", () => { expect(KV_CACHE_MS).toBe(10_000); });
  it("a read inside the window is served from memory, a read after it goes to KV", async () => {
    await env.STATE.put("learn:banner", "first");
    expect(await cachedGet(env.STATE, "learn:banner", 1_000)).toBe("first");
    await env.STATE.put("learn:banner", "second");
    expect(await cachedGet(env.STATE, "learn:banner", 1_000 + KV_CACHE_MS - 1)).toBe("first");
    expect(await cachedGet(env.STATE, "learn:banner", 1_000 + KV_CACHE_MS)).toBe("second");
  });
  it("a missing key is cached as missing too", async () => {
    expect(await cachedGet(env.STATE, "learn:status_note", 5_000)).toBeNull();
    await env.STATE.put("learn:status_note", "now set");
    expect(await cachedGet(env.STATE, "learn:status_note", 5_001)).toBeNull();
    resetKvCache();
    expect(await cachedGet(env.STATE, "learn:status_note", 5_002)).toBe("now set");
  });
  it("the request path uses the cache: an override change shows up once the window has passed", async () => {
    const first = await handle(get("/course/view.php?id=1"), env, ctx, { origin: okOrigin });
    expect(await first.text()).toContain("moodle");
    await env.STATE.put("learn:override", "force-static");
    const cached = await handle(get("/course/view.php?id=1"), env, ctx, { origin: okOrigin });
    expect(await cached.text()).toContain("moodle");          // still the cached "auto"
    resetKvCache();                                           // stands in for the 10 seconds passing
    const fresh = await handle(get("/course/view.php?id=1"), env, ctx, { origin: okOrigin });
    expect(await fresh.text()).toContain('action="/_backup/auth/email"');   // failover now: the Worker's sign-in gate answers
  });
});
