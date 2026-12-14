import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { sign as signRaw } from "../src/bypass";
import { MAX_SESSION_COURSES, SESSION_COOKIE, SESSION_TTL, clearSession, issueSession, readSession } from "../src/session";
import type { Session } from "../src/session";
import type { Env } from "../src/types";

const NOW = 1_800_000_000;
const e = env as unknown as Env;
const HASH = "f46ae18fb937bf2d1e05fff43ad1c4f8250421b4140fae7ec9e5ecb3d2a44229";
const base: Omit<Session, "exp"> = { site: "learn", m: "email", id: HASH, c: [11, 22, 33], r: "2026-10-28T03:00" };
const cookieOf = (setCookie: string) => setCookie.split(";")[0];
const reqWith = (cookie: string) => new Request("https://learn.saylor.org/", { headers: { Cookie: cookie } });
// What the Worker signs: the payload under the "session:" domain prefix (any other use of SESSION_SECRET signs something else).
const sign = (secret: string, payload: string) => signRaw(secret, "session:" + payload);
const b64url = (s: string) => btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

describe("session cookie", () => {
  it("round trip", async () => {
    const sc = await issueSession(e, { ...base, site: "degrees", m: "google", u: 4242, f: "José" }, NOW);
    expect(sc).toMatch(/^__Host-backup_session=[A-Za-z0-9_-]+\.[A-Za-z0-9]+; Path=\/; Secure; HttpOnly; SameSite=Lax; Max-Age=43200$/);
    expect(sc.startsWith(`${SESSION_COOKIE}=`)).toBe(true);
    expect(SESSION_TTL).toBe(43200);
    const s = await readSession(reqWith(`other=1; ${cookieOf(sc)}; more=2`), e, "degrees", NOW + 60);
    expect(s).toEqual({ site: "degrees", m: "google", id: HASH, u: 4242, f: "José", c: [11, 22, 33], r: "2026-10-28T03:00", exp: NOW + SESSION_TTL });
    // u and f are optional and stay absent when not given
    const sc2 = await issueSession(e, base, NOW);
    const s2 = await readSession(reqWith(cookieOf(sc2)), e, "learn", NOW);
    expect(s2).toEqual({ ...base, exp: NOW + SESSION_TTL });
    expect(s2).not.toHaveProperty("u");
    expect(s2).not.toHaveProperty("f");
  });

  it("tampered payload rejected", async () => {
    const sc = await issueSession(e, base, NOW);
    const [payload, sig] = cookieOf(sc).slice(SESSION_COOKIE.length + 1).split(".");
    const json = JSON.parse(atob(payload.replace(/-/g, "+").replace(/_/g, "/")));
    json.id = "0".repeat(64);   // a different identity with the old signature
    const forged = `${SESSION_COOKIE}=${b64url(JSON.stringify(json))}.${sig}`;
    expect(await readSession(reqWith(forged), e, "learn", NOW)).toBeNull();
    // a changed signature is rejected too, and so is a signature made with another secret
    expect(await readSession(reqWith(`${SESSION_COOKIE}=${payload}.${sig.slice(1)}x`), e, "learn", NOW)).toBeNull();
    const other = `${SESSION_COOKIE}=${payload}.${await sign("not-the-secret", payload)}`;
    expect(await readSession(reqWith(other), e, "learn", NOW)).toBeNull();
    expect(await readSession(reqWith(cookieOf(sc)), e, "learn", NOW)).not.toBeNull();   // control: the untouched cookie is fine
  });

  it("wrong site rejected", async () => {
    const sc = await issueSession(e, base, NOW);
    expect(await readSession(reqWith(cookieOf(sc)), e, "degrees", NOW)).toBeNull();
    expect(await readSession(reqWith(cookieOf(sc)), e, "learn", NOW)).not.toBeNull();
  });

  it("expired rejected", async () => {
    const sc = await issueSession(e, base, NOW);
    expect(await readSession(reqWith(cookieOf(sc)), e, "learn", NOW + SESSION_TTL - 1)).not.toBeNull();
    expect(await readSession(reqWith(cookieOf(sc)), e, "learn", NOW + SESSION_TTL)).toBeNull();
    expect(await readSession(reqWith(cookieOf(sc)), e, "learn", NOW + SESSION_TTL + 1)).toBeNull();
  });

  it("no SESSION_SECRET means no session", async () => {
    const sc = await issueSession(e, base, NOW);
    const noSecret = { ...e, SESSION_SECRET: undefined } as Env;
    expect(await readSession(reqWith(cookieOf(sc)), noSecret, "learn", NOW)).toBeNull();
    await expect(issueSession(noSecret, base, NOW)).rejects.toThrow();   // nothing to sign with: never issue an unsigned cookie
  });

  it("500 course ids are cut to 300 and the cookie stays under 4096 bytes", async () => {
    expect(MAX_SESSION_COURSES).toBe(300);
    const c = Array.from({ length: 500 }, (_, i) => 1_000_000 + i);   // 7-digit ids, the worst realistic width
    const f = "é".repeat(100);                                    // an over-long first name, cut to 64 characters
    const sc = await issueSession(e, { ...base, site: "degrees", u: 123456, f, c }, NOW);
    expect(new TextEncoder().encode(cookieOf(sc)).length).toBeLessThan(4096);
    const s = await readSession(reqWith(cookieOf(sc)), e, "degrees", NOW);
    expect(s!.c).toEqual(c.slice(0, 300));   // the first 300, in order
    expect(s!.f).toBe("é".repeat(64));
    // the worst case for the name too: 64 four-byte characters, and 8-digit ids (more than any real Moodle site has)
    const sc2 = await issueSession(e, { ...base, site: "degrees", f: "\u{1F600}".repeat(80), c: Array.from({ length: 500 }, (_, i) => 10_000_000 + i) }, NOW);
    expect(new TextEncoder().encode(cookieOf(sc2)).length).toBeLessThan(4096);
    const s2 = (await readSession(reqWith(cookieOf(sc2)), e, "degrees", NOW))!;
    expect(Array.from(s2.f!).length).toBe(64);
    // past the 300-id cap the size backstop may drop more ids, always from the end
    expect(s2.c.length).toBeGreaterThan(0);
    expect(s2.c.length).toBeLessThanOrEqual(300);
    expect(s2.c).toEqual(Array.from({ length: s2.c.length }, (_, i) => 10_000_000 + i));
  });

  it("malformed values give null and never throw", async () => {
    const secret = e.SESSION_SECRET!;
    const signed = async (payload: string) => `${SESSION_COOKIE}=${payload}.${await sign(secret, payload)}`;
    const ok = { site: "learn", m: "email", id: HASH, c: [1], r: "r", exp: NOW + 100 };
    const bad: string[] = [
      "", "x=1", `${SESSION_COOKIE}=`, `${SESSION_COOKIE}=abc`, `${SESSION_COOKIE}=.`, `${SESSION_COOKIE}=a.b.c`, `${SESSION_COOKIE}=%%%.%%%`,
      await signed("!!!not-base64!!!"),
      await signed(b64url("not json")),
      await signed(b64url("null")),
      await signed(b64url("[]")),
      await signed(b64url(JSON.stringify({ ...ok, m: "sms" }))),
      await signed(b64url(JSON.stringify({ ...ok, id: 5 }))),
      await signed(b64url(JSON.stringify({ ...ok, c: "1,2" }))),
      await signed(b64url(JSON.stringify({ ...ok, c: [1, "2"] }))),
      await signed(b64url(JSON.stringify({ ...ok, r: null }))),
      await signed(b64url(JSON.stringify({ ...ok, exp: "soon" }))),
      await signed(b64url(JSON.stringify({ ...ok, u: "7" }))),
      await signed(b64url(JSON.stringify({ ...ok, f: 7 }))),
      await signed(b64url(JSON.stringify({ ...ok, site: "elsewhere" }))),
    ];
    for (const cookie of bad) expect(await readSession(reqWith(cookie), e, "learn", NOW), cookie.slice(0, 60)).toBeNull();
    expect(await readSession(new Request("https://learn.saylor.org/"), e, "learn", NOW)).toBeNull();   // no Cookie header at all
    expect(await readSession(reqWith(await signed(b64url(JSON.stringify(ok)))), e, "learn", NOW)).not.toBeNull();   // control: a well-formed signed value reads
  });

  it("a signature over the bare payload is rejected (domain separation)", async () => {
    const sc = await issueSession(e, base, NOW);
    const payload = cookieOf(sc).slice(SESSION_COOKIE.length + 1).split(".")[0];
    const bare = `${SESSION_COOKIE}=${payload}.${await signRaw(e.SESSION_SECRET!, payload)}`;   // as if another feature signed this exact string
    expect(await readSession(reqWith(bare), e, "learn", NOW)).toBeNull();
    expect(await readSession(reqWith(cookieOf(sc)), e, "learn", NOW)).not.toBeNull();   // control: the prefixed signature reads
  });

  it("course ids and user id must be safe positive integers, at most 300 ids", async () => {
    const secret = e.SESSION_SECRET!;
    const ok = { site: "learn", m: "email", id: HASH, c: [1], r: "r", exp: NOW + 100 };
    const signed = async (o: object) => { const p = b64url(JSON.stringify(o)); return `${SESSION_COOKIE}=${p}.${await sign(secret, p)}`; };
    const bad: object[] = [
      { ...ok, c: [0] }, { ...ok, c: [-5] }, { ...ok, c: [1.5] }, { ...ok, c: [Number.MAX_SAFE_INTEGER + 2] }, { ...ok, c: [1, 2, null] },
      { ...ok, c: Array.from({ length: 301 }, (_, i) => i + 1) },
      { ...ok, u: 0 }, { ...ok, u: -1 }, { ...ok, u: 2.5 }, { ...ok, u: Number.MAX_SAFE_INTEGER + 2 },
    ];
    for (const o of bad) expect(await readSession(reqWith(await signed(o)), e, "learn", NOW), JSON.stringify(o).slice(0, 60)).toBeNull();
    const good = { ...ok, u: 7, c: Array.from({ length: 300 }, (_, i) => i + 1) };   // control: exactly 300, with a user id
    expect((await readSession(reqWith(await signed(good)), e, "learn", NOW))!.c.length).toBe(300);
  });

  it("issueSession drops ids and a user id that could never be read back (no sign-in loop)", async () => {
    const dirty = [5, 0, -3, 2.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 2, 9, 12];
    const sc = await issueSession(e, { ...base, site: "degrees", u: 0, c: dirty }, NOW);
    const s = await readSession(reqWith(cookieOf(sc)), e, "degrees", NOW);
    expect(s).not.toBeNull();                 // a bad id never makes the whole session unreadable
    expect(s!.c).toEqual([5, 9, 12]);         // only the good ones, in order
    expect(s).not.toHaveProperty("u");        // an invalid user id is left out rather than signed
    // the 300 cap applies after the filter: 1 bad id up front does not cost a good one
    const many = [0, ...Array.from({ length: 400 }, (_, i) => i + 1)];
    expect((await readSession(reqWith(cookieOf(await issueSession(e, { ...base, c: many }, NOW))), e, "learn", NOW))!.c).toEqual(many.slice(1, 301));
  });

  it("clearSession expires the cookie with the same name and attributes", () => {
    expect(clearSession()).toBe("__Host-backup_session=; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=0");
  });
});
