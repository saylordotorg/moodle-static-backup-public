import { env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PROBE_HEADER, probeToken } from "../src/bypass";
import { resetKvCache } from "../src/kvcache";
import { handle } from "../src/route";
import worker from "../src/index";
import { STATUS_PATH } from "../src/status";
import type { Env } from "../src/types";
import wranglerToml from "../wrangler.toml?raw";

const WORKERS_DEV = "moodle-static-backup.nobody-11f.workers.dev";
const NOW = 1_800_000_000;
const ctx = { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext;
const NORMAL = '{"learn":"normal","degrees":"normal"}';

// An origin that fails the test if anything reaches it.
const forbiddenOrigin = vi.fn(async (): Promise<Response> => new Response("origin was reached", { status: 200 }));

const KEYS = ["learn", "degrees"].flatMap((s) => ["state", "override", "drill", "current"].map((k) => `${s}:${k}`));
const failoverState = JSON.stringify({ mode: "failover", since: 1, bad: 31, good: 0 });
const normalState = JSON.stringify({ mode: "normal", since: 1, bad: 0, good: 0 });
const put = async (site: string, key: string, value: string) => { await env.STATE.put(`${site}:${key}`, value); resetKvCache(); };

// isolatedStorage is off (vitest.config.ts): KV persists between tests and files, so every key this file touches is cleared.
async function clearKeys() { for (const k of KEYS) await env.STATE.delete(k); resetKvCache(); }
beforeEach(async () => { await clearKeys(); forbiddenOrigin.mockClear(); });
afterEach(async () => { vi.restoreAllMocks(); await clearKeys(); });

const req = (host: string, path = STATUS_PATH, init?: RequestInit) => new Request(`https://${host}${path}`, init);
const status = (host: string, init?: RequestInit, path = STATUS_PATH) =>
  handle(req(host, path, init), env, ctx, { origin: forbiddenOrigin, passthrough: forbiddenOrigin, now: () => NOW });
const modes = async (r: Response) => JSON.parse(await r.text()) as { learn: string; degrees: string };

describe("status endpoint: the two modes", () => {
  it("answers exactly the contract's JSON, normal for both when nothing is stored", async () => {
    const r = await status(WORKERS_DEV);
    expect(r.status).toBe(200);
    expect(await r.text()).toBe(NORMAL);
    expect(forbiddenOrigin).not.toHaveBeenCalled();
  });
  it("sends the contract's headers", async () => {
    const r = await status(WORKERS_DEV);
    expect(r.headers.get("Content-Type")).toBe("application/json");
    expect(r.headers.get("Cache-Control")).toBe("public, max-age=60");
    expect(r.headers.get("Vary")).toBe("Origin");
    expect(r.headers.get("X-Robots-Tag")).toBe("noindex");
    expect(r.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(r.headers.get("Access-Control-Allow-Origin")).toBeNull();
    expect(r.headers.get("Set-Cookie")).toBeNull();
  });
  it("every status answer (GET, HEAD, preflight, 405, error) carries nosniff and noindex", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const answers = [await status(WORKERS_DEV), await status(WORKERS_DEV, { method: "HEAD" }), await status(WORKERS_DEV, { method: "OPTIONS" }),
      await status(WORKERS_DEV, { method: "POST" }), await handle(req(WORKERS_DEV), { ...env, STATE: { get: async () => { throw new Error("x"); } } } as unknown as Env, ctx, { now: () => NOW })];
    for (const r of answers) {
      expect(r.headers.get("X-Content-Type-Options")).toBe("nosniff");
      expect(r.headers.get("X-Robots-Tag")).toBe("noindex");
    }
  });
  it("reports each site's automatic mode independently", async () => {
    await put("learn", "state", failoverState);
    expect(await (await status(WORKERS_DEV)).text()).toBe('{"learn":"backup","degrees":"normal"}');
    await put("learn", "state", normalState);
    await put("degrees", "state", failoverState);
    expect(await (await status(WORKERS_DEV)).text()).toBe('{"learn":"normal","degrees":"backup"}');
    await put("learn", "state", failoverState);
    expect(await (await status(WORKERS_DEV)).text()).toBe('{"learn":"backup","degrees":"backup"}');
  });
  it("force-static is backup, whatever the automatic state says, for one site at a time", async () => {
    await put("learn", "state", normalState);
    await put("learn", "override", "force-static");
    expect(await modes(await status(WORKERS_DEV))).toEqual({ learn: "backup", degrees: "normal" });
    await put("learn", "override", "auto");
    await put("degrees", "override", "force-static");
    expect(await modes(await status(WORKERS_DEV))).toEqual({ learn: "normal", degrees: "backup" });
  });
  it("force-origin is normal even while the automatic state is failover, per site", async () => {
    await put("learn", "state", failoverState);
    await put("degrees", "state", failoverState);
    await put("learn", "override", "force-origin");
    expect(await modes(await status(WORKERS_DEV))).toEqual({ learn: "normal", degrees: "backup" });
    await put("degrees", "override", "force-origin");
    expect(await modes(await status(WORKERS_DEV))).toEqual({ learn: "normal", degrees: "normal" });
  });
  it("a drill is backup only between switch_at and switch_until, per site", async () => {
    const drill = (from: number, until: number) => JSON.stringify({ warn_from: from - 600, switch_at: from, switch_until: until });
    await put("degrees", "drill", drill(NOW - 10, NOW + 600));
    expect(await modes(await status(WORKERS_DEV))).toEqual({ learn: "normal", degrees: "backup" });
    await put("degrees", "drill", drill(NOW + 60, NOW + 600));   // only the warning bar is up so far
    expect(await modes(await status(WORKERS_DEV))).toEqual({ learn: "normal", degrees: "normal" });
    await put("degrees", "drill", drill(NOW - 600, NOW));        // over: switch_until is exclusive
    expect(await modes(await status(WORKERS_DEV))).toEqual({ learn: "normal", degrees: "normal" });
    await put("learn", "drill", drill(NOW, NOW + 1));            // switch_at is inclusive
    expect(await modes(await status(WORKERS_DEV))).toEqual({ learn: "backup", degrees: "normal" });
  });
  it("force-origin beats an active drill", async () => {
    await put("learn", "drill", JSON.stringify({ warn_from: NOW - 100, switch_at: NOW - 10, switch_until: NOW + 100 }));
    await put("learn", "override", "force-origin");
    expect(await modes(await status(WORKERS_DEV))).toEqual({ learn: "normal", degrees: "normal" });
  });
  it("unknown or unusable stored values mean normal", async () => {
    await put("learn", "state", "null");
    await put("degrees", "state", '"failover"');
    await put("learn", "override", "something-else");
    await put("degrees", "drill", "null");
    expect(await (await status(WORKERS_DEV)).text()).toBe(NORMAL);
  });
  it("ignores the query string", async () => {
    await put("learn", "state", failoverState);
    const r = await status(WORKERS_DEV, undefined, STATUS_PATH + "?t=123&site=degrees");
    expect(await r.text()).toBe('{"learn":"backup","degrees":"normal"}');
  });
});

describe("status endpoint: errors fail quiet, one site at a time", () => {
  const brokenKv = (message: string) => ({ ...env, STATE: { get: async () => { throw new TypeError(message); } } }) as unknown as Env;
  // A KV whose reads fail only for one site's keys.
  const brokenFor = (site: string) => ({ ...env, STATE: { get: async (k: string) => {
    if (k.startsWith(`${site}:`)) throw new TypeError("kv detail 777");
    return env.STATE.get(k);
  } } }) as unknown as Env;
  const run = (e: Env) => handle(req(WORKERS_DEV), e, ctx, { origin: forbiddenOrigin, now: () => NOW });

  it("a KV outage (both sites' reads fail) answers all-normal with a 200 and logs the error type only", async () => {
    await put("learn", "state", failoverState);   // would be "backup" if the read worked
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const r = await run(brokenKv("kv secret detail 12345"));
    expect(r.status).toBe(200);
    expect(await r.text()).toBe(NORMAL);
    expect(r.headers.get("Content-Type")).toBe("application/json");
    expect(r.headers.get("Cache-Control")).toBe("public, max-age=10");
    expect(log).toHaveBeenCalled();
    const logged = log.mock.calls.flat().join(" ");
    expect(logged).toContain("TypeError");
    expect(logged).not.toContain("kv secret detail");
    expect(forbiddenOrigin).not.toHaveBeenCalled();
  });
  it("a failed read for one site makes only that site normal", async () => {
    await put("learn", "state", failoverState);
    await put("degrees", "state", failoverState);
    vi.spyOn(console, "error").mockImplementation(() => {});
    expect(await (await run(brokenFor("learn"))).text()).toBe('{"learn":"normal","degrees":"backup"}');
    resetKvCache();
    expect(await (await run(brokenFor("degrees"))).text()).toBe('{"learn":"backup","degrees":"normal"}');
  });
  it("a corrupt stored state for one site makes only that site normal", async () => {
    await put("degrees", "state", failoverState);
    await put("learn", "state", "{not json");
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const r = await status(WORKERS_DEV);
    expect(r.status).toBe(200);
    expect(await r.text()).toBe('{"learn":"normal","degrees":"backup"}');
    expect(r.headers.get("Cache-Control")).toBe("public, max-age=10");
    expect(log.mock.calls.flat().join(" ")).toContain("SyntaxError");
    resetKvCache();
    await put("learn", "state", failoverState);
    await put("degrees", "state", "{not json");
    expect(await (await status(WORKERS_DEV)).text()).toBe('{"learn":"backup","degrees":"normal"}');
  });
  it("a corrupt stored drill for one site makes only that site normal, even if its state says failover", async () => {
    await put("learn", "state", failoverState);
    await put("degrees", "state", failoverState);
    await put("degrees", "drill", "{not json");
    vi.spyOn(console, "error").mockImplementation(() => {});
    expect(await (await status(WORKERS_DEV)).text()).toBe('{"learn":"backup","degrees":"normal"}');
  });
  it("corrupt values for both sites answer all-normal", async () => {
    await put("learn", "state", "{not json");
    await put("degrees", "drill", "nope");
    vi.spyOn(console, "error").mockImplementation(() => {});
    expect(await (await status(WORKERS_DEV)).text()).toBe(NORMAL);
  });
  it("only an answer with a failed read is cached for 10 seconds; a good one, even all-normal, keeps 60", async () => {
    await put("learn", "state", failoverState);
    expect((await status(WORKERS_DEV)).headers.get("Cache-Control")).toBe("public, max-age=60");
    await clearKeys();
    expect((await status(WORKERS_DEV)).headers.get("Cache-Control")).toBe("public, max-age=60");
  });
});

describe("status endpoint: CORS", () => {
  const withOrigin = (o: string) => ({ headers: { Origin: o } });

  it("echoes the origin for https://saylor.org and https://www.saylor.org", async () => {
    for (const o of ["https://saylor.org", "https://www.saylor.org"]) {
      const r = await status(WORKERS_DEV, withOrigin(o));
      expect(r.headers.get("Access-Control-Allow-Origin")).toBe(o);
      expect(r.headers.get("Vary")).toBe("Origin");
      expect(await r.text()).toBe(NORMAL);
    }
  });
  it("sends no Access-Control-Allow-Origin for any other origin, but still Vary: Origin", async () => {
    for (const o of ["https://evil.example", "http://saylor.org", "https://saylor.org.evil.example", "https://learn.saylor.org",
        "https://SAYLOR.org", "https://saylor.org:8443", "https://saylor.org/", "null", "*", ""]) {
      const r = await status(WORKERS_DEV, withOrigin(o));
      expect(r.headers.get("Access-Control-Allow-Origin"), o).toBeNull();
      expect(r.headers.get("Vary")).toBe("Origin");
      expect(r.status).toBe(200);
    }
  });
  it("answers a preflight with 204 and the CORS headers for the two saylor.org origins", async () => {
    for (const o of ["https://saylor.org", "https://www.saylor.org"]) {
      const r = await status(WORKERS_DEV, { method: "OPTIONS", headers: { Origin: o, "Access-Control-Request-Method": "GET" } });
      expect(r.status).toBe(204);
      expect(await r.text()).toBe("");
      expect(r.headers.get("Access-Control-Allow-Origin")).toBe(o);
      expect(r.headers.get("Access-Control-Allow-Methods")).toBe("GET, HEAD, OPTIONS");
      expect(r.headers.get("Vary")).toBe("Origin");
    }
    expect(forbiddenOrigin).not.toHaveBeenCalled();
  });
  it("answers a preflight from any other origin with 204 and no Access-Control-Allow-Origin", async () => {
    for (const init of [{ headers: { Origin: "https://evil.example" } }, {}]) {
      const r = await status(WORKERS_DEV, { method: "OPTIONS", ...init });
      expect(r.status).toBe(204);
      expect(r.headers.get("Access-Control-Allow-Origin")).toBeNull();
      expect(r.headers.get("Vary")).toBe("Origin");
    }
  });
});

describe("status endpoint: methods", () => {
  it("HEAD gets the GET headers and no body", async () => {
    await put("learn", "state", failoverState);
    const r = await status(WORKERS_DEV, { method: "HEAD", headers: { Origin: "https://saylor.org" } });
    expect(r.status).toBe(200);
    expect(await r.text()).toBe("");
    expect(r.headers.get("Content-Type")).toBe("application/json");
    expect(r.headers.get("Cache-Control")).toBe("public, max-age=60");
    expect(r.headers.get("Access-Control-Allow-Origin")).toBe("https://saylor.org");
  });
  it("answers 405 with an Allow header to POST, PUT, PATCH and DELETE, and never reaches an origin", async () => {
    for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
      const r = await status(WORKERS_DEV, { method, body: "x=1" });
      expect(r.status, method).toBe(405);
      expect(r.headers.get("Allow")).toBe("GET, HEAD, OPTIONS");
      expect(r.headers.get("X-Robots-Tag")).toBe("noindex");
    }
    for (const host of ["learn.saylor.org", "degrees.saylor.org", "failover-test.saylor.org"]) {
      expect((await status(host, { method: "POST", body: "x=1" })).status).toBe(405);
    }
    expect(forbiddenOrigin).not.toHaveBeenCalled();
  });
});

describe("status endpoint: routed hosts", () => {
  it("is answered on learn, degrees and the test hostname, in normal mode", async () => {
    await put("degrees", "state", failoverState);
    for (const host of ["learn.saylor.org", "degrees.saylor.org", "failover-test.saylor.org"]) {
      const r = await status(host);
      expect(r.status, host).toBe(200);
      expect(await r.text(), host).toBe('{"learn":"normal","degrees":"backup"}');
    }
    expect(forbiddenOrigin).not.toHaveBeenCalled();
  });
  it("is answered in failover with no copy built, and for a bare browser with no sign-in", async () => {
    await put("learn", "override", "force-static");
    await put("degrees", "override", "force-static");
    for (const host of ["learn.saylor.org", "degrees.saylor.org", "failover-test.saylor.org"]) {
      const r = await status(host);
      expect(r.status, host).toBe(200);
      expect(await r.text(), host).toBe('{"learn":"backup","degrees":"backup"}');
      expect(r.headers.get("X-Backup-Copy")).toBeNull();
    }
  });
  it("is answered before the probe, the bypass and the staff link: a probe token or cookie changes nothing", async () => {
    await put("learn", "override", "force-static");
    const probe = await status("learn.saylor.org", { headers: { [PROBE_HEADER]: (await probeToken(env))!, Cookie: "MoodleSession=abc; backup_bypass=zzz" } });
    expect(await probe.text()).toBe('{"learn":"backup","degrees":"normal"}');
    expect(probe.headers.get("Set-Cookie")).toBeNull();
    expect(probe.headers.get("Content-Type")).toBe("application/json");
    const bypass = await status("learn.saylor.org", undefined, STATUS_PATH + "?token=test-secret");
    expect(await bypass.text()).toBe('{"learn":"backup","degrees":"normal"}');
    expect(bypass.headers.get("Set-Cookie")).toBeNull();
    expect(forbiddenOrigin).not.toHaveBeenCalled();
  });
  it("only that exact path is the endpoint: lookalikes go on to Moodle on the test hostname, and get the notice on a real site", async () => {
    const seen: string[] = [];
    const origin = async (r: Request) => { seen.push(new URL(r.url).pathname); return new Response("moodle"); };
    const lookalikes = [STATUS_PATH + "/", STATUS_PATH + "x", "/_backup/status", "/status.json", "/_backup/STATUS.JSON"];
    for (const p of lookalikes) {
      const r = await handle(req("failover-test.saylor.org", p), env, ctx, { origin, now: () => NOW });
      expect(r.headers.get("Content-Type"), p).not.toBe("application/json");
    }
    expect(seen).toContain("/status.json");   // an ordinary path is still sent on in normal mode (the test hostname passes through)
    seen.length = 0;
    for (const p of lookalikes) {
      const r = await handle(req("learn.saylor.org", p), env, ctx, { origin, now: () => NOW });
      expect(r.headers.get("Content-Type"), p).not.toBe("application/json");
    }
    expect(seen).toEqual([]);   // on learn a normal-mode request is never sent on to Moodle (the DNS swap)
  });
});

describe("the workers.dev host", () => {
  const paths = ["/", "/login/index.php", "/course/view.php?id=1", "/_backup/bypass?token=test-secret", "/_backup/assets/site.css", "/_backup/urlmap.json",
    "/_backup/staff?token=test-secret", STATUS_PATH + "/", STATUS_PATH + "x", "/favicon.ico", "//evil.example/x"];

  it("answers every other path with a plain 404 and never calls fetch or an origin", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    for (const p of paths) {
      for (const method of ["GET", "HEAD", "POST"]) {
        const r = await handle(req(WORKERS_DEV, p, { method, headers: { [PROBE_HEADER]: (await probeToken(env))!, Cookie: "a=b" }, ...(method === "POST" ? { body: "x" } : {}) }),
          env, ctx, { origin: forbiddenOrigin, passthrough: forbiddenOrigin, now: () => NOW });
        expect(r.status, `${method} ${p}`).toBe(404);
        expect(r.headers.get("Set-Cookie")).toBeNull();
        expect(r.headers.get("Location")).toBeNull();
        if (method === "GET") expect(await r.text()).toBe("Not found");
      }
    }
    expect(forbiddenOrigin).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
  });
  it("does the same through the Worker's own fetch handler, with no state read for the 404", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    for (const p of paths) {
      const r = await worker.fetch(req(WORKERS_DEV, p), env, ctx);
      expect(r.status, p).toBe(404);
    }
    expect(fetchSpy).not.toHaveBeenCalled();
  });
  it("still 404s, not a fetch of itself, if the handler throws on a host that isn't ours", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(Date, "now").mockImplementation(() => { throw new Error("boom"); });   // handle() reads the clock first
    const r = await worker.fetch(req(WORKERS_DEV, "/anything"), env, ctx);
    expect(r.status).toBe(404);
    expect(fetchSpy).not.toHaveBeenCalled();
  });
  it("any other unknown host gets the same 404, never the origin", async () => {
    const r = await handle(req("example.com", "/course/view.php?id=1"), env, ctx, { origin: forbiddenOrigin, now: () => NOW });
    expect(r.status).toBe(404);
    expect(forbiddenOrigin).not.toHaveBeenCalled();
  });
  it("answers the status path through the Worker's own fetch handler", async () => {
    await put("degrees", "override", "force-static");
    const r = await worker.fetch(req(WORKERS_DEV, STATUS_PATH, { headers: { Origin: "https://www.saylor.org" } }), env, ctx);
    expect(r.status).toBe(200);
    expect(await r.text()).toBe('{"learn":"normal","degrees":"backup"}');
    expect(r.headers.get("Access-Control-Allow-Origin")).toBe("https://www.saylor.org");
  });
});

describe("wrangler.toml", () => {
  it("turns the workers.dev address on explicitly, once, among the top-level keys above the first table", () => {
    expect(wranglerToml.match(/^\s*workers_dev\s*=/gm)).toHaveLength(1);
    expect(wranglerToml).toMatch(/^workers_dev\s*=\s*true\s*$/m);
    const firstTable = wranglerToml.search(/^\[/m);
    expect(firstTable).toBeGreaterThan(-1);
    expect(wranglerToml.search(/^workers_dev\s*=/m)).toBeLessThan(firstTable);
    expect(wranglerToml.search(/^routes\s*=/m)).toBeLessThan(firstTable);
  });
  it("turns per-version preview addresses off explicitly, once, in the same top-level block", () => {
    expect(wranglerToml.match(/^\s*preview_urls\s*=/gm)).toHaveLength(1);
    expect(wranglerToml).toMatch(/^preview_urls\s*=\s*false\s*$/m);
    const firstTable = wranglerToml.search(/^\[/m);
    expect(wranglerToml.search(/^preview_urls\s*=/m)).toBeLessThan(firstTable);
    expect(wranglerToml.search(/^preview_urls\s*=/m)).toBeGreaterThan(wranglerToml.search(/^workers_dev\s*=/m));
  });
});
