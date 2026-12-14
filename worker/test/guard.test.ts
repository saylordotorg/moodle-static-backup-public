import { env, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import { guardCall, type AuthGuard } from "../src/guard";

// Every test uses its own object name, so tests never share storage (isolatedStorage is off, see vitest.config.ts).
const fresh = () => `t:${crypto.randomUUID()}`;
const stubFor = (name: string) => env.GUARD.get(env.GUARD.idFromName(name));
const T0 = 1_800_000_000;   // a round number of seconds, divisible by 600, 3600 and 86400's factors used below

// The clock is a property of the object, replaced here without any request path.
async function setClock(name: string, t: number): Promise<void> {
  await runInDurableObject(stubFor(name), (inst: AuthGuard) => { inst.now = () => t; });
}
const post = (name: string, op: string, body: unknown) => stubFor(name).fetch(`https://guard/${op}`, { method: "POST", body: JSON.stringify(body) });
const hit = (name: string, limits: { name: string; max: number; window: number }[]) => guardCall<{ ok: boolean }>(env, name, "hit", { limits });
const sha256Hex = async (s: string) =>
  [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s)))].map((b) => b.toString(16).padStart(2, "0")).join("");
// Row counts of every table the object has made (a table is gone once the alarm has deallocated storage).
const rowCounts = (name: string) => runInDurableObject(stubFor(name), (_i, state) => {
  const out: Record<string, number> = {};
  const tables = state.storage.sql.exec<{ name: string }>("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE '\\_cf\\_%' ESCAPE '\\' AND name NOT LIKE 'sqlite_%'").toArray();
  for (const t of tables) out[t.name] = state.storage.sql.exec<{ c: number }>(`SELECT COUNT(*) c FROM ${t.name}`).one().c;
  return out;
});

afterEach(() => { vi.restoreAllMocks(); });

describe("AuthGuard /hit", () => {
  it("hit allows up to max then refuses", async () => {
    const n = fresh();
    await setClock(n, T0);
    const l = [{ name: "pages", max: 3, window: 600 }];
    expect([await hit(n, l), await hit(n, l), await hit(n, l), await hit(n, l), await hit(n, l)].map((r) => r.ok)).toEqual([true, true, true, false, false]);
  });
  it("hit with two limits counts neither when one refuses", async () => {
    const n = fresh();
    await setClock(n, T0);
    expect((await hit(n, [{ name: "a", max: 5, window: 600 }, { name: "b", max: 1, window: 600 }])).ok).toBe(true);   // a=1, b=1
    expect((await hit(n, [{ name: "a", max: 5, window: 600 }, { name: "b", max: 1, window: 600 }])).ok).toBe(false);  // b refuses: a must stay 1
    // a is at 1, so it allows exactly one more hit under max 2. Had the refused hit counted a, this would be refused.
    expect((await hit(n, [{ name: "a", max: 2, window: 600 }])).ok).toBe(true);
    expect((await hit(n, [{ name: "a", max: 2, window: 600 }])).ok).toBe(false);
  });
  it("window resets", async () => {
    const n = fresh();
    const l = [{ name: "pages", max: 2, window: 600 }];
    await setClock(n, T0);
    expect([(await hit(n, l)).ok, (await hit(n, l)).ok, (await hit(n, l)).ok]).toEqual([true, true, false]);
    await setClock(n, T0 + 599);   // same fixed window: floor(now / 600) * 600 has not moved
    expect((await hit(n, l)).ok).toBe(false);
    await setClock(n, T0 + 600);   // next window
    expect([(await hit(n, l)).ok, (await hit(n, l)).ok, (await hit(n, l)).ok]).toEqual([true, true, false]);
  });
  it("the same name with a different window length is a separate counter", async () => {
    const n = fresh();
    await setClock(n, T0);
    expect((await hit(n, [{ name: "pages", max: 1, window: 600 }])).ok).toBe(true);
    expect((await hit(n, [{ name: "pages", max: 1, window: 86400 }])).ok).toBe(true);
    expect((await hit(n, [{ name: "pages", max: 1, window: 600 }])).ok).toBe(false);
  });
  it("a max of 0 always refuses", async () => {
    const n = fresh();
    expect((await hit(n, [{ name: "x", max: 0, window: 60 }])).ok).toBe(false);
  });
  it("twenty concurrent hits against a max of five let exactly five through", async () => {
    const n = fresh();
    const l = [{ name: "pages", max: 5, window: 600 }];
    const rs = await Promise.all(Array.from({ length: 20 }, () => hit(n, l)));
    expect(rs.filter((r) => r.ok).length).toBe(5);
  });
  it("an old window's row is overwritten, not kept beside the new one", async () => {
    const n = fresh();
    const l = [{ name: "pages", max: 9, window: 600 }];
    for (let i = 0; i < 6; i++) { await setClock(n, T0 + i * 600); await hit(n, l); }
    expect((await rowCounts(n)).win).toBe(1);
  });
});

describe("AuthGuard /code", () => {
  it("code verifies once", async () => {
    const n = fresh();
    await setClock(n, T0);
    const { code } = await guardCall<{ code: string }>(env, n, "code/issue", {});
    expect(code).toMatch(/^\d{6}$/);
    expect((await guardCall<{ ok: boolean }>(env, n, "code/verify", { code })).ok).toBe(true);
    expect((await guardCall<{ ok: boolean }>(env, n, "code/verify", { code })).ok).toBe(false);   // a right code deletes the stored code
  });
  it("verify is false when no code was ever issued", async () => {
    expect((await guardCall<{ ok: boolean }>(env, fresh(), "code/verify", { code: "123456" })).ok).toBe(false);
  });
  it("wrong code five times locks", async () => {
    const n = fresh();
    await setClock(n, T0);
    const { code } = await guardCall<{ code: string }>(env, n, "code/issue", {});
    const wrong = code === "000000" ? "000001" : "000000";
    for (let i = 0; i < 5; i++) expect((await guardCall<{ ok: boolean }>(env, n, "code/verify", { code: wrong })).ok).toBe(false);
    expect((await guardCall<{ ok: boolean }>(env, n, "code/verify", { code })).ok).toBe(false);   // the right code no longer works
  });
  it("the right code still works after four wrong tries", async () => {
    const n = fresh();
    await setClock(n, T0);
    const { code } = await guardCall<{ code: string }>(env, n, "code/issue", {});
    const wrong = code === "000000" ? "000001" : "000000";
    for (let i = 0; i < 4; i++) await guardCall(env, n, "code/verify", { code: wrong });
    expect((await guardCall<{ ok: boolean }>(env, n, "code/verify", { code })).ok).toBe(true);
  });
  it("code expires after 600 s", async () => {
    const live = fresh(), dead = fresh();
    for (const [n, t] of [[live, T0 + 599], [dead, T0 + 600]] as const) {
      await setClock(n, T0);
      const { code } = await guardCall<{ code: string }>(env, n, "code/issue", {});
      await setClock(n, t);
      expect((await guardCall<{ ok: boolean }>(env, n, "code/verify", { code })).ok).toBe(n === live);
    }
  });
  it("new issue replaces old code", async () => {
    const n = fresh();
    await setClock(n, T0);
    const first = (await guardCall<{ code: string }>(env, n, "code/issue", {})).code;
    let second = (await guardCall<{ code: string }>(env, n, "code/issue", {})).code;
    while (second === first) second = (await guardCall<{ code: string }>(env, n, "code/issue", {})).code;   // a 1-in-a-million tie
    expect((await guardCall<{ ok: boolean }>(env, n, "code/verify", { code: first })).ok).toBe(false);
    expect((await guardCall<{ ok: boolean }>(env, n, "code/verify", { code: second })).ok).toBe(true);
  });
  it("a new issue resets the try count", async () => {
    const n = fresh();
    await setClock(n, T0);
    const a = (await guardCall<{ code: string }>(env, n, "code/issue", {})).code;
    for (let i = 0; i < 5; i++) await guardCall(env, n, "code/verify", { code: a === "000000" ? "000001" : "000000" });   // locked
    const b = (await guardCall<{ code: string }>(env, n, "code/issue", {})).code;
    expect((await guardCall<{ ok: boolean }>(env, n, "code/verify", { code: b })).ok).toBe(true);
  });
  it("stores only the SHA-256 hex of the code, with exp = now + 600 and no tries", async () => {
    const n = fresh();
    await setClock(n, T0);
    const { code } = await guardCall<{ code: string }>(env, n, "code/issue", {});
    const rows = await runInDurableObject(stubFor(n), (_i, state) => state.storage.sql.exec("SELECT * FROM code").toArray());
    expect(rows.length).toBe(1);
    expect(Object.values(rows[0])).toContain(await sha256Hex(code));
    expect(Object.values(rows[0])).toContain(T0 + 600);
    expect(Object.values(rows[0])).not.toContain(code);
    expect(JSON.stringify(rows)).not.toContain(`"${code}"`);
  });
  it("draws digits with rejection sampling: 32-bit values at or past 4,294,000,000 are redrawn", async () => {
    const draws = [4_294_967_295, 4_294_000_000, 4_293_999_999];   // two rejects, then the last accepted value (mod 1e6 = 999999)
    const spy = vi.spyOn(crypto, "getRandomValues").mockImplementation(((a: Uint32Array) => { a[0] = draws.shift() ?? 5; return a; }) as never);
    const n = fresh();
    const { code } = await guardCall<{ code: string }>(env, n, "code/issue", {});
    expect(code).toBe("999999");
    expect(spy).toHaveBeenCalledTimes(3);
  });
  it("keeps leading zeros", async () => {
    vi.spyOn(crypto, "getRandomValues").mockImplementation(((a: Uint32Array) => { a[0] = 42; return a; }) as never);
    const { code } = await guardCall<{ code: string }>(env, fresh(), "code/issue", {});
    expect(code).toBe("000042");
  });
  it("a verified or expired code leaves no row behind", async () => {
    const a = fresh(), b = fresh();
    await setClock(a, T0);
    const { code } = await guardCall<{ code: string }>(env, a, "code/issue", {});
    await guardCall(env, a, "code/verify", { code });
    expect((await rowCounts(a)).code).toBe(0);
    await setClock(b, T0);
    await guardCall(env, b, "code/issue", {});
    await setClock(b, T0 + 601);
    await guardCall(env, b, "code/verify", { code: "123456" });
    expect((await rowCounts(b)).code).toBe(0);
  });
});

describe("AuthGuard /once", () => {
  it("once is true then false", async () => {
    const n = fresh();
    await setClock(n, T0);
    expect((await guardCall<{ first: boolean }>(env, n, "once", { ttl: 300 })).first).toBe(true);
    expect((await guardCall<{ first: boolean }>(env, n, "once", { ttl: 300 })).first).toBe(false);
    await setClock(n, T0 + 299);
    expect((await guardCall<{ first: boolean }>(env, n, "once", { ttl: 300 })).first).toBe(false);
    await setClock(n, T0 + 300);   // the ttl has run out: first again, and the entry is overwritten, not added
    expect((await guardCall<{ first: boolean }>(env, n, "once", { ttl: 300 })).first).toBe(true);
    expect((await rowCounts(n)).once).toBe(1);
  });
  it("a refused repeat does not extend the ttl", async () => {
    const n = fresh();
    await setClock(n, T0);
    await guardCall(env, n, "once", { ttl: 100 });
    await setClock(n, T0 + 90);
    expect((await guardCall<{ first: boolean }>(env, n, "once", { ttl: 100 })).first).toBe(false);
    await setClock(n, T0 + 100);
    expect((await guardCall<{ first: boolean }>(env, n, "once", { ttl: 100 })).first).toBe(true);
  });
  it("concurrent calls: exactly one is first", async () => {
    const n = fresh();
    const rs = await Promise.all(Array.from({ length: 10 }, () => guardCall<{ first: boolean }>(env, n, "once", { ttl: 300 })));
    expect(rs.filter((r) => r.first).length).toBe(1);
  });
});

describe("AuthGuard /distinct", () => {
  it("distinct caps at max but lets known values through", async () => {
    const n = fresh();
    await setClock(n, T0);
    const d = (value: string) => guardCall<{ ok: boolean }>(env, n, "distinct", { value, max: 2, window: 3600 });
    expect([(await d("a")).ok, (await d("b")).ok]).toEqual([true, true]);
    expect((await d("c")).ok).toBe(false);   // a third distinct value is over the cap
    expect((await d("a")).ok).toBe(true);    // already counted
    expect((await d("b")).ok).toBe(true);
    expect((await d("c")).ok).toBe(false);   // and c was not counted by being refused
  });
  it("a new window starts the count over and drops the old window's values", async () => {
    const n = fresh();
    const d = (value: string) => guardCall<{ ok: boolean }>(env, n, "distinct", { value, max: 1, window: 3600 });
    await setClock(n, T0);
    expect((await d("a")).ok).toBe(true);
    expect((await d("b")).ok).toBe(false);
    await setClock(n, T0 + 3600);
    expect((await d("b")).ok).toBe(true);
    expect((await d("a")).ok).toBe(false);
    expect((await rowCounts(n)).dist).toBe(1);
  });
});

describe("AuthGuard request handling", () => {
  it("bad JSON, a non-object body, a wrong method and unknown ops are 400 with an empty body", async () => {
    const n = fresh();
    const stub = stubFor(n);
    const rs = [
      await stub.fetch("https://guard/hit", { method: "POST", body: "{nope" }),
      await stub.fetch("https://guard/hit", { method: "POST", body: "[]" }),
      await stub.fetch("https://guard/hit", { method: "POST", body: "null" }),
      await stub.fetch("https://guard/hit", { method: "POST", body: "" }),
      await stub.fetch("https://guard/hit"),
      await post(n, "nope", {}),
      await post(n, "", {}),
      await post(n, "code/issue/extra", {}),
    ];
    for (const r of rs) { expect(r.status).toBe(400); expect(await r.text()).toBe(""); }
  });
  it("bodies of the wrong shape are 400", async () => {
    const n = fresh();
    const bad: [string, unknown][] = [
      ["hit", {}], ["hit", { limits: [] }], ["hit", { limits: "x" }],
      ["hit", { limits: [{ name: "a", max: 1 }] }],
      ["hit", { limits: [{ name: "a", max: -1, window: 60 }] }],
      ["hit", { limits: [{ name: "a", max: 1.5, window: 60 }] }],
      ["hit", { limits: [{ name: "a", max: 1, window: 0 }] }],
      ["hit", { limits: [{ name: 5, max: 1, window: 60 }] }],
      ["hit", { limits: Array.from({ length: 9 }, (_, i) => ({ name: `l${i}`, max: 1, window: 60 })) }],
      ["code/verify", {}], ["code/verify", { code: 123456 }],
      ["once", {}], ["once", { ttl: 0 }], ["once", { ttl: "5" }],
      ["distinct", { value: "a", max: 1 }], ["distinct", { value: 1, max: 1, window: 60 }], ["distinct", { value: "a", max: 1, window: 0 }],
    ];
    for (const [op, body] of bad) expect((await post(n, op, body)).status, `${op} ${JSON.stringify(body)}`).toBe(400);
  });
  it("no header or body field sets the clock: x-now is ignored", async () => {
    const n = fresh();
    const real = Math.floor(Date.now() / 1000);
    const r = await stubFor(n).fetch("https://guard/once", { method: "POST", headers: { "x-now": "5" }, body: JSON.stringify({ ttl: 100, now: 5 }) });
    expect(r.status).toBe(200);
    const row = await runInDurableObject(stubFor(n), (_i, state) => state.storage.sql.exec<{ exp: number }>("SELECT exp FROM once").one());
    expect(row.exp).toBeGreaterThanOrEqual(real + 100);
    expect(row.exp).toBeLessThanOrEqual(real + 105);
  });
  it("never logs the code or the request body", async () => {
    const logs: unknown[][] = [];
    for (const m of ["log", "error", "warn", "info", "debug"] as const) vi.spyOn(console, m).mockImplementation((...a: unknown[]) => { logs.push(a); });
    const n = fresh();
    const { code } = await guardCall<{ code: string }>(env, n, "code/issue", {});
    await guardCall(env, n, "code/verify", { code });
    await post(n, "hit", { limits: "secret-marker" });
    expect(JSON.stringify(logs)).not.toContain(code);
    expect(JSON.stringify(logs)).not.toContain("secret-marker");
  });
});

describe("guardCall", () => {
  it("posts to the named object and returns the parsed body", async () => {
    const n = fresh();
    expect(await guardCall(env, n, "once", { ttl: 60 })).toEqual({ first: true });
    // the same name reaches the same object
    expect(await guardCall(env, n, "once", { ttl: 60 })).toEqual({ first: false });
    // another name reaches another object
    expect(await guardCall(env, fresh(), "once", { ttl: 60 })).toEqual({ first: true });
  });
  it("throws on a non-2xx answer without putting the request body in the message", async () => {
    const err = await guardCall(env, fresh(), "nope", { secret: "marker-123" }).then(() => null, (e: unknown) => e as Error);
    expect(err).toBeInstanceOf(Error);
    expect(err!.message).not.toContain("marker-123");
  });
});

describe("AuthGuard storage stays bounded", () => {
  it("arms an alarm after a write, and the alarm deletes everything once all entries have expired", async () => {
    const n = fresh();
    await setClock(n, T0);
    await hit(n, [{ name: "pages", max: 5, window: 600 }]);
    await guardCall(env, n, "code/issue", {});
    await guardCall(env, n, "once", { ttl: 300 });
    await guardCall(env, n, "distinct", { value: "a", max: 3, window: 3600 });
    expect(Object.values(await rowCounts(n)).reduce((a, b) => a + b, 0)).toBe(4);
    expect(await runInDurableObject(stubFor(n), (_i, state) => state.storage.getAlarm())).not.toBeNull();
    // the real alarm time is about the longest lifetime from now (the distinct window), not a clock-skewed instant
    const at = (await runInDurableObject(stubFor(n), (_i, state) => state.storage.getAlarm()))!;
    expect(at - Date.now()).toBeGreaterThan(60_000);
    expect(at - Date.now()).toBeLessThan(2 * 3600_000);

    await setClock(n, T0 + 700);   // the window, the code and the once entry are over; the distinct window is not
    expect(await runDurableObjectAlarm(stubFor(n))).toBe(true);
    expect(await rowCounts(n)).toEqual({ win: 0, code: 0, once: 0, dist: 1 });
    expect(await runInDurableObject(stubFor(n), (_i, state) => state.storage.getAlarm())).not.toBeNull();   // re-armed for what is left

    await setClock(n, T0 + 3600);
    expect(await runDurableObjectAlarm(stubFor(n))).toBe(true);
    expect(await rowCounts(n)).toEqual({});   // storage deallocated
    expect(await runInDurableObject(stubFor(n), (_i, state) => state.storage.getAlarm())).toBeNull();
    // and the object still works afterwards
    expect((await guardCall<{ first: boolean }>(env, n, "once", { ttl: 60 })).first).toBe(true);
  });
  it("ordinary traffic prunes expired once and distinct entries without waiting for the alarm", async () => {
    const n = fresh();
    await setClock(n, T0);
    await guardCall(env, n, "distinct", { value: "a", max: 3, window: 600 });
    await guardCall(env, n, "once", { ttl: 10 });
    await setClock(n, T0 + 1200);
    await guardCall(env, n, "distinct", { value: "b", max: 3, window: 600 });
    expect((await rowCounts(n)).dist).toBe(1);
    expect((await guardCall<{ first: boolean }>(env, n, "once", { ttl: 10 })).first).toBe(true);
  });
});
