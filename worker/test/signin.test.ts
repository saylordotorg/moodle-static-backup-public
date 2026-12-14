import { env, runInDurableObject } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { sign } from "../src/bypass";
import { guardCall, type AuthGuard } from "../src/guard";
import { resetKvCache } from "../src/kvcache";
import {
  checkEmailPage, degreesHomePage, googleNoMatchPage, notEnrolledPage, nsdcNoAccountPage, pickAccountPage, signInPage,
  slowDownPage, unavailablePage,
} from "../src/pages";
import { identHash, resetRosterCache, rosterInForce } from "../src/roster";
import { readSession } from "../src/session";
import { SEND_LIMITS, handleSignin, pickPage, safeNext, sendCode, startSession } from "../src/signin";
import type { Env, Site } from "../src/types";

const PEPPER = env.ROSTER_PEPPER!;
const IP = "203.0.113.7";
const RID = "20261028T060000Z";
const CODE_SENT = "If that address can sign in here, we've sent a code. It expires in 10 minutes.";
const now = () => Math.floor(Date.now() / 1000);
const hashOf = (email: string) => identHash(PEPPER, "email", email);
const sha256Hex = async (t: string) =>
  [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(t)))].map((b) => b.toString(16).padStart(2, "0")).join("");
const HOST: Record<Site, string> = { learn: "learn.saylor.org", degrees: "degrees.saylor.org" };

// Emails the tests use. Their guard objects (code limits) are wiped before each test, with the IP and send objects.
const EMAILS = ["new@example.org", "ana@gmail.com", "sam@example.org", "kim@example.org", "nobody@example.org", "fail@example.org"];

async function wipeGuard(name: string): Promise<void> {
  await runInDurableObject(env.GUARD.get(env.GUARD.idFromName(name)), async (_i, state) => { await state.storage.deleteAll(); });
}

async function seedRoster(site: Site, entries: Record<string, unknown>): Promise<void> {
  const shards: Record<string, Record<string, unknown>> = {};
  for (const [email, entry] of Object.entries(entries)) {
    const h = await hashOf(email);
    (shards[`email/${h.slice(0, 3)}`] ??= {})[h] = entry;
  }
  for (const [name, body] of Object.entries(shards)) await env.BACKUP.put(`roster/${site}/${RID}/${name}.json`, JSON.stringify(body));
  const manifest = { id: RID, count: 1, shards: Object.fromEntries(Object.keys(shards).map((n) => [n, RID])), sha: {} };
  await env.BACKUP.put(`roster/${site}/${RID}/manifest.json`, JSON.stringify(manifest));
  await env.STATE.put(`roster:${site}:current`, RID);
  resetKvCache();
}

// The SendGrid stub: records each message's recipient and code, answering with `status`.
let sent: { to: string; code: string; body: Record<string, unknown> }[] = [];
let sendStatus = 202;
function stubSendgrid() {
  return vi.spyOn(globalThis, "fetch").mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    if (!url.startsWith("https://api.sendgrid.com/")) throw new Error(`unexpected fetch ${url}`);
    const body = JSON.parse(String(init?.body)) as { personalizations: { to: { email: string }[] }[]; content: { value: string }[] };
    const code = /\b(\d{6})\b/.exec(body.content[0].value)?.[1] ?? "";
    sent.push({ to: body.personalizations[0].to[0].email, code, body: body as unknown as Record<string, unknown> });
    return new Response(null, { status: sendStatus });
  });
}

beforeEach(async () => {
  resetKvCache();
  resetRosterCache();
  sent = [];
  sendStatus = 202;
  for (const site of ["learn", "degrees"] as Site[]) {
    await env.STATE.delete(`roster:${site}:current`);
    await wipeGuard(`send:${site}`);
    for (const ip of [IP, "198.51.100.9"]) await wipeGuard(`ip:${site}:${ip}`);
    for (const e of EMAILS) await wipeGuard(`code:${site}:${await hashOf(e)}`);
  }
  const listed = await env.BACKUP.list({ prefix: "roster/" });
  for (const o of listed.objects) await env.BACKUP.delete(o.key);
  stubSendgrid();
});
afterEach(() => { vi.restoreAllMocks(); });

function post(site: Site, path: string, fields: Record<string, string>, ip = IP): Request {
  return new Request(`https://${HOST[site]}${path}`, {
    method: "POST", body: new URLSearchParams(fields),
    headers: { "CF-Connecting-IP": ip, "Content-Type": "application/x-www-form-urlencoded" },
  });
}
// A waitUntil that keeps the promises, so a test can wait for the background work (the code send) to finish.
function makeCtx() {
  const pending: Promise<unknown>[] = [];
  return { pending, waitUntil: (p: Promise<unknown>) => { pending.push(p); }, done: () => Promise.all(pending) };
}
async function run(req: Request, site: Site, t = now(), e: Env = env) {
  const ctx = makeCtx();
  const res = await handleSignin(req, e, site, t, ctx);
  await ctx.done();
  return res;
}
const call = async (site: Site, path: string, fields: Record<string, string>, t = now(), ip = IP) =>
  (await run(post(site, path, fields, ip), site, t))!;
const askCode = (site: Site, email: string, next = "/", ip = IP) => call(site, "/_backup/auth/email", { email, next }, now(), ip);
const giveCode = (site: Site, email: string, code: string, next = "/", t = now()) => call(site, "/_backup/auth/code", { email, code, next }, t);
async function sessionOf(res: Response, site: Site) {
  const cookie = res.headers.get("Set-Cookie");
  if (!cookie) return null;
  return readSession(new Request(`https://${HOST[site]}/`, { headers: { Cookie: cookie.split(";")[0] } }), env, site, now());
}
// A full email code sign-in: ask, read the code from the stubbed email, give it back.
async function signIn(site: Site, email: string, next = "/") {
  const before = sent.length;
  await askCode(site, email, next);
  expect(sent.length, "a code was sent").toBe(before + 1);
  return giveCode(site, email, sent[sent.length - 1].code, next);
}
const tokenIn = async (res: Response) => /name="token" value="([^"]+)"/.exec(await res.text())?.[1] ?? "";

describe("email code sign-in", () => {
  it("learn new address gets code and session with no courses", async () => {
    await seedRoster("learn", { "ana@gmail.com": { c: [101] } });
    const asked = await askCode("learn", " New@Example.org ", "/course/view.php?id=5");
    expect(asked.status).toBe(200);
    expect(await asked.text()).toContain(CODE_SENT);
    expect(sent.map((s) => s.to)).toEqual(["New@Example.org"]);
    const res = await giveCode("learn", "new@example.org", sent[0].code, "/course/view.php?id=5");
    expect(res.status).toBe(302);
    expect(res.headers.get("Location")).toBe("/course/view.php?id=5");
    const s = await sessionOf(res, "learn");
    expect(s).toMatchObject({ site: "learn", m: "email", id: await hashOf("new@example.org"), c: [], r: RID });
    expect(s).not.toHaveProperty("u");
  });

  it("learn returning address gets enrolled course ids", async () => {
    await seedRoster("learn", { "ana@gmail.com": { c: [101, 205] } });
    const res = await signIn("learn", "Ana@Gmail.com");
    expect(res.status).toBe(302);
    expect(await sessionOf(res, "learn")).toMatchObject({ c: [101, 205], r: RID, id: await hashOf("ana@gmail.com") });
  });

  it("degrees unknown address shows same page and sends nothing", async () => {
    await seedRoster("degrees", { "sam@example.org": [{ u: 12, f: "Sam", c: [3] }] });
    const unknown = await askCode("degrees", "nobody@example.org");
    const known = await askCode("degrees", "sam@example.org");
    expect(sent.map((s) => s.to)).toEqual(["sam@example.org"]);
    expect(unknown.status).toBe(known.status);
    const a = (await unknown.text()).replaceAll("nobody@example.org", "X"), b = (await known.text()).replaceAll("sam@example.org", "X");
    expect(a).toBe(b);
    expect(a).toContain(CODE_SENT);
    // An unknown address doesn't count against the per-address limit either: three more asks are still answered the same.
    for (let i = 0; i < 3; i++) expect((await askCode("degrees", "nobody@example.org")).status).toBe(200);
    expect(sent).toHaveLength(1);
  });

  it("degrees known address signs in with user id", async () => {
    await seedRoster("degrees", { "sam@example.org": [{ u: 12, f: "Sam", c: [3, 4] }] });
    const res = await signIn("degrees", "sam@example.org", "/my/");
    expect(res.status).toBe(302);
    expect(res.headers.get("Location")).toBe("/my/");
    expect(await sessionOf(res, "degrees")).toMatchObject({ site: "degrees", m: "email", u: 12, f: "Sam", c: [3, 4], r: RID });
  });

  it("degrees shared address shows picker and pick token works once within 300 s", async () => {
    await seedRoster("degrees", { "kim@example.org": [{ u: 21, f: "Kim", c: [1] }, { u: 22, f: "Lee <b>", c: [2, 3] }] });
    const picker = await signIn("degrees", "kim@example.org", "/course/view.php?id=2");
    expect(picker.status).toBe(200);
    const html = await picker.clone().text();
    expect(html).toContain("Kim");
    expect(html).toContain("Lee &lt;b&gt;");
    expect(html).not.toContain("kim@example.org\" name=\"u");
    const token = await tokenIn(picker);
    expect(token).toMatch(/^email\.[0-9a-f]{64}\.\d+\.[A-Za-z0-9]+$/);
    const pick = (u: string, t = now(), tok = token) =>
      call("degrees", "/_backup/auth/pick", { token: tok, u, next: "/course/view.php?id=2" }, t);
    // an account that isn't listed under that address is refused and doesn't use the token up
    expect((await pick("999")).status).toBe(400);
    const res = await pick("22");
    expect(res.status).toBe(302);
    expect(res.headers.get("Location")).toBe("/course/view.php?id=2");
    expect(await sessionOf(res, "degrees")).toMatchObject({ u: 22, f: "Lee <b>", c: [2, 3] });
    // single use
    const again = await pick("22");
    expect(again.status).toBe(400);
    expect(again.headers.get("Set-Cookie")).toBeNull();
    // a second token is good until 300 s after it was made, and no longer. (Made 10 s on: a token is a pure function of
    // the hash and its expiry, so one made in the same second as the first would be the first, already used.)
    const t0 = now() + 10;
    const second = await tokenIn(await giveCode("degrees", "kim@example.org", (await askCode("degrees", "kim@example.org"), sent[sent.length - 1].code), "/", t0));
    expect((await pick("21", t0 + 301, second)).status).toBe(400);
    expect((await pick("21", t0 + 299, second)).status).toBe(302);
  });

  it("forged pick token rejected", async () => {
    await seedRoster("degrees", { "kim@example.org": [{ u: 21, f: "Kim", c: [1] }, { u: 22, f: "Lee", c: [2] }] });
    const h = await hashOf("kim@example.org");
    const exp = now() + 300;
    const S = env.SESSION_SECRET!;
    const forged = [
      `email.${h}.${exp}.${await sign("not-the-secret", `pick:email:${h}:${exp}`)}`,         // wrong key
      `email.${h}.${exp}.${await sign(S, `${h}:${exp}`)}`,                                   // no purpose prefix
      `email.${h}.${exp}.${await sign(S, `pick:${h}:${exp}`)}`,                              // the old form, without the method
      `email.${h}.${exp + 1000}.${await sign(S, `pick:email:${h}:${exp}`)}`,                 // exp changed after signing
      `google.${h}.${exp}.${await sign(S, `pick:email:${h}:${exp}`)}`,                       // method changed after signing
      `email.${h}.${exp}.${await sign(S, `session:pick:email:${h}:${exp}`)}`,                // another purpose
      `admin.${h}.${exp}.${await sign(S, `pick:admin:${h}:${exp}`)}`,                        // not a sign-in method
      `email.${h}.${exp}`, "", "x".repeat(5000),
    ];
    for (const token of forged) {
      const res = await call("degrees", "/_backup/auth/pick", { token, u: "21", next: "/" });
      expect(res.status, token.slice(0, 40)).toBe(400);
      expect(res.headers.get("Set-Cookie")).toBeNull();
    }
    // the genuine article works, which shows the test above was refusing for the right reason
    const good = `email.${h}.${exp}.${await sign(S, `pick:email:${h}:${exp}`)}`;
    await wipeGuard(`pick:degrees:${await sha256Hex(good)}`);   // guard storage outlives a run; this token may have been used by an earlier one
    expect((await call("degrees", "/_backup/auth/pick", { token: good, u: "21", next: "/" })).status).toBe(302);
  });

  it("throwaway domain refused", async () => {
    for (const email of ["x@mailinator.com", "X@MAILINATOR.COM", "x@a.b.mailinator.com", "x@Sub.Mailinator.com"]) {
      const res = await askCode("learn", email);
      const html = await res.text();
      expect(html).toContain("Please use a personal or school email address.");
      expect(html).not.toContain(CODE_SENT);
    }
    // a lookalike domain that isn't on the list is fine, and so is one that only ends in a listed name's letters
    expect(await (await askCode("learn", "new@notmailinator.example")).text()).toContain(CODE_SENT);
    sent = [];
    expect(await (await askCode("learn", "new@example.org")).text()).toContain(CODE_SENT);
    expect(sent.map((s) => s.to)).toEqual(["new@example.org"]);
  });

  it("an address that isn't one is refused with the sign-in page", async () => {
    for (const email of ["", "no-at-sign", "a@b@c.org", "@example.org", "a@localhost", "a b@example.org", "a@exa mple.org", "a".repeat(310) + "@example.org"]) {
      const html = await (await askCode("learn", email)).text();
      expect(html, email).toContain("Please enter a valid email address.");
    }
    expect(sent).toHaveLength(0);
  });

  it("fourth code in an hour not sent", async () => {
    for (let i = 0; i < 4; i++) expect(await (await askCode("learn", "new@example.org")).text()).toContain(CODE_SENT);
    expect(sent).toHaveLength(3);
    // the address's limit is its own: another address still gets one
    await askCode("learn", "ana@gmail.com");
    expect(sent).toHaveLength(4);
  });

  it("wrong code five times then right code fails", async () => {
    await askCode("learn", "new@example.org");
    const code = sent[0].code;
    const wrong = code === "000000" ? "111111" : "000000";
    for (let i = 0; i < 5; i++) {
      const res = await giveCode("learn", "new@example.org", wrong);
      expect(res.status).toBe(400);
      expect(res.headers.get("Set-Cookie")).toBeNull();
    }
    const res = await giveCode("learn", "new@example.org", code);
    expect(res.status).toBe(400);
    expect(res.headers.get("Set-Cookie")).toBeNull();
  });

  it("a code is good for its own site only", async () => {
    await askCode("learn", "new@example.org");
    expect((await giveCode("degrees", "new@example.org", sent[0].code)).status).toBe(400);
  });

  it("no-roster on degrees shows unavailable, on learn signs in", async () => {
    // Degrees: no roster in force, so the code request itself says sign-in is unavailable, and nothing is sent.
    const asked = await askCode("degrees", "sam@example.org");
    expect(asked.status).toBe(503);
    expect(await asked.text()).toContain("Sign-in is temporarily unavailable. Please try again later.");
    expect(sent).toHaveLength(0);
    const deg = await startSession(env, "degrees", "email", "sam@example.org", null, now(), { ip: IP, next: "/" });
    expect(deg).toBeInstanceOf(Response);
    expect((deg as Response).status).toBe(503);
    expect(await (deg as Response).text()).toContain("Sign-in is temporarily unavailable. Please try again later.");
    // Learn: a code is sent and the session has no courses and no roster id.
    const res = await signIn("learn", "new@example.org");
    expect(res.status).toBe(302);
    expect(await sessionOf(res, "learn")).toMatchObject({ c: [], r: "none", id: await hashOf("new@example.org") });
  });

  it("degrees: one unreadable shard gives the normal page and sends nothing", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    await seedRoster("degrees", { "sam@example.org": [{ u: 12, f: "Sam", c: [3] }] });
    // The manifest also lists nobody@'s shard, which R2 doesn't have: that lookup is "no-roster".
    const name = `email/${(await hashOf("nobody@example.org")).slice(0, 3)}`;
    const m = await (await env.BACKUP.get(`roster/degrees/${RID}/manifest.json`))!.json<{ shards: Record<string, string> }>();
    expect(m.shards[name]).toBeUndefined();
    m.shards[name] = RID;
    await env.BACKUP.put(`roster/degrees/${RID}/manifest.json`, JSON.stringify(m));
    resetRosterCache();
    const broken = await askCode("degrees", "nobody@example.org");
    const known = await askCode("degrees", "sam@example.org");
    expect(broken.status).toBe(200);
    expect((await broken.text()).replaceAll("nobody@example.org", "X")).toBe((await known.text()).replaceAll("sam@example.org", "X"));
    expect(sent.map((x) => x.to)).toEqual(["sam@example.org"]);
  });

  it("eleventh identity from one IP gets 429", async () => {
    const results: number[] = [];
    for (let i = 0; i < 11; i++) {
      const r = await startSession(env, "learn", "email", `person${i}@example.org`, null, now(), { ip: IP, next: "/" });
      results.push((r as Response).status);
    }
    expect(results).toEqual([...Array(10).fill(302), 429]);
    // the same identity again is still fine, and another IP is unaffected
    expect(((await startSession(env, "learn", "email", "person3@example.org", null, now(), { ip: IP, next: "/" })) as Response).status).toBe(302);
    expect(((await startSession(env, "learn", "email", "person10@example.org", null, now(), { ip: "198.51.100.9", next: "/" })) as Response).status).toBe(302);
  });

  it("degrees: no accounts is no-match, several without pick is pick, a listed pick wins", async () => {
    await seedRoster("degrees", { "kim@example.org": [{ u: 21, f: "Kim", c: [1] }, { u: 22, f: "Lee", c: [2] }] });
    const o = { ip: IP, next: "/" };
    expect(await startSession(env, "degrees", "email", "nobody@example.org", null, now(), o)).toBe("no-match");
    expect(await startSession(env, "degrees", "email", "kim@example.org", null, now(), o)).toBe("pick");
    expect(await startSession(env, "degrees", "email", "kim@example.org", null, now(), { ...o, pick: 99 })).toBe("pick");
    const r = await startSession(env, "degrees", "email", "kim@example.org", null, now(), { ...o, pick: 21 });
    expect(await sessionOf(r as Response, "degrees")).toMatchObject({ u: 21, f: "Kim", c: [1] });
  });

  it("per-IP limit: the 21st request from one IP in an hour gets 429", async () => {
    await seedRoster("degrees", { "sam@example.org": [{ u: 12, f: "Sam", c: [3] }] });
    for (let i = 0; i < 20; i++) expect((await askCode("degrees", `p${i}@example.org`)).status).toBe(200);
    const res = await askCode("degrees", "p20@example.org");
    expect(res.status).toBe(429);
    expect(res.headers.get("Retry-After")).toMatch(/^\d+$/);
  });

  it("safeNext rejects https://evil.example, //evil.example and \\\\evil", () => {
    for (const bad of ["https://evil.example", "//evil.example", "\\\\evil", "/\\evil.example", "/\t/evil.example", "/\n/x", "evil", "", null])
      expect(safeNext(bad), String(bad)).toBe("/");
    for (const good of ["/", "/course/view.php?id=5", "/my/", "/mod/page/view.php?id=9#top"]) expect(safeNext(good)).toBe(good);
  });

  it("a hostile next falls back to /", async () => {
    const res = await signIn("learn", "new@example.org", "//evil.example/");
    expect(res.headers.get("Location")).toBe("/");
  });

  it("sendgrid failure logs no address", async () => {
    sendStatus = 500;
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const res = await askCode("learn", "fail@example.org");
    expect(await res.text()).toContain(CODE_SENT);
    expect(err).toHaveBeenCalled();
    const logged = JSON.stringify([...err.mock.calls, ...warn.mock.calls, ...log.mock.calls]);
    expect(logged).not.toContain("@");
    expect(logged).not.toContain(sent[0].code);
  });

  it("sendCode posts the exact message and never puts the address in an error", async () => {
    await sendCode(env, "ana@gmail.com", "123456", "Saylor Learn");
    expect(sent[0].body).toEqual({
      personalizations: [{ to: [{ email: "ana@gmail.com" }] }],
      from: { email: "noreply@mail.saylor.org", name: "Saylor Learn" },
      subject: "Your Saylor Learn backup sign-in code",
      content: [{ type: "text/plain", value: "Your sign-in code is 123456. It expires in 10 minutes. If you didn't ask for it, ignore this email." }],
    });
    const auth = (vi.mocked(fetch).mock.calls[0][1]!.headers as Record<string, string>).Authorization;
    expect(auth).toBe("Bearer test-sendgrid");
    sendStatus = 400;
    const e = await sendCode(env, "ana@gmail.com", "123456", "Saylor Learn").catch((x: Error) => x);
    expect(e).toBeInstanceOf(Error);
    expect(String((e as Error).message)).not.toContain("@");
    const noKey = await sendCode({ ...env, SENDGRID_API_KEY: undefined } as Env, "ana@gmail.com", "1", "Saylor Learn").catch((x: Error) => x);
    expect(String((noKey as Error).message)).not.toContain("@");
  });

  it("sign-out clears the cookie and goes home", async () => {
    const res = (await run(new Request("https://learn.saylor.org/_backup/auth/signout"), "learn"))!;
    expect(res.status).toBe(302);
    expect(res.headers.get("Location")).toBe("/");
    expect(res.headers.get("Set-Cookie")).toMatch(/^__Host-backup_session=; .*Max-Age=0/);
  });

  it("paths it doesn't own are null", async () => {
    for (const path of ["/", "/_backup/auth/googlex", "/_backup/auth/emailx", "/my/"])   // /_backup/auth/google is owned since Task 11 (google.test.ts)
      expect(await run(new Request(`https://learn.saylor.org${path}`, { method: "POST" }), "learn")).toBeNull();
  });

  it("missing secrets make sign-in unavailable rather than throwing", async () => {
    for (const e of [{ ...env, SESSION_SECRET: undefined }, { ...env, ROSTER_PEPPER: undefined }] as Env[]) {
      const res = (await run(post("learn", "/_backup/auth/email", { email: "new@example.org", next: "/" }), "learn", now(), e))!;
      expect(res.status).toBe(503);
    }
    expect(sent).toHaveLength(0);
  });
});

describe("fix round 1", () => {
  it("/email answers before a slow SendGrid call finishes, and the send completes through waitUntil", async () => {
    vi.restoreAllMocks();
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const calls: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (_i: RequestInfo | URL, init?: RequestInit) => {
      await gate;
      calls.push(String(init?.body));
      return new Response(null, { status: 202 });
    });
    const ctx = makeCtx();
    const res = (await handleSignin(post("learn", "/_backup/auth/email", { email: "new@example.org", next: "/" }), env, "learn", now(), ctx))!;
    expect(await res.text()).toContain(CODE_SENT);
    expect(ctx.pending).toHaveLength(1);
    expect(calls).toHaveLength(0);   // answered while the send is still waiting
    release();
    await ctx.done();
    expect(calls).toHaveLength(1);
    expect(calls[0]).toContain("new@example.org");
  });

  it("degrees /email also answers before the send, for a rostered address", async () => {
    await seedRoster("degrees", { "sam@example.org": [{ u: 12, f: "Sam", c: [3] }] });
    const ctx = makeCtx();
    const res = (await handleSignin(post("degrees", "/_backup/auth/email", { email: "sam@example.org", next: "/" }), env, "degrees", now(), ctx))!;
    expect(sent).toHaveLength(0);
    expect(await res.text()).toContain(CODE_SENT);
    await ctx.done();
    expect(sent.map((x) => x.to)).toEqual(["sam@example.org"]);
  });

  it("a cross-site post is refused with a plain 403", async () => {
    const withHeaders = (h: Record<string, string>) => {
      const r = post("learn", "/_backup/auth/email", { email: "new@example.org", next: "/" });
      for (const [k, v] of Object.entries(h)) r.headers.set(k, v);
      return r;
    };
    for (const h of <Record<string, string>[]>[{ Origin: "https://evil.example" }, { Origin: "https://degrees.saylor.org" }, { Origin: "http://learn.saylor.org" },
      { Origin: "null" }, { "Sec-Fetch-Site": "cross-site" }, { "Sec-Fetch-Site": "same-site" },
      { Origin: "https://learn.saylor.org", "Sec-Fetch-Site": "cross-site" }]) {
      for (const path of ["/_backup/auth/email", "/_backup/auth/code", "/_backup/auth/pick"]) {
        const r = withHeaders(h);
        const res = (await run(new Request(`https://learn.saylor.org${path}`, r), "learn"))!;
        expect(res.status, `${path} ${JSON.stringify(h)}`).toBe(403);
        expect(res.headers.get("Cache-Control")).toBe("no-store");
        expect(res.headers.get("Content-Type")).toBe("text/plain; charset=utf-8");
      }
    }
    expect(sent).toHaveLength(0);
    // Same origin passes, including the "Origin: null" a browser sends under our no-referrer policy on a same-origin post.
    for (const h of <Record<string, string>[]>[{ Origin: "https://learn.saylor.org" }, { Origin: "null", "Sec-Fetch-Site": "same-origin" }, { "Sec-Fetch-Site": "same-origin" }]) {
      expect((await run(withHeaders(h), "learn"))!.status, JSON.stringify(h)).toBe(200);
    }
  });

  it("/code and /pick share a per-IP verify limit of 30 per 10 minutes, counted before validation", async () => {
    for (let i = 0; i < 20; i++) expect((await giveCode("learn", "not an address", "123456")).status).toBe(400);
    for (let i = 0; i < 10; i++) expect((await call("learn", "/_backup/auth/pick", { token: "junk", u: "1" })).status).toBe(400);
    // 30 counted: both endpoints are refused now, even with nothing wrong in the post
    const res = await giveCode("learn", "new@example.org", "123456");
    expect(res.status).toBe(429);
    expect(res.headers.get("Retry-After")).toBe("600");
    expect((await call("learn", "/_backup/auth/pick", { token: "junk", u: "1" })).status).toBe(429);
    // degrees has its own counter
    expect((await call("degrees", "/_backup/auth/pick", { token: "junk", u: "1" })).status).toBe(400);
    // another IP is unaffected, and /email has its own limits
    expect((await call("learn", "/_backup/auth/code", { email: "new@example.org", code: "1" }, now(), "198.51.100.9")).status).toBe(400);
    expect((await askCode("learn", "new@example.org")).status).toBe(200);
  });

  it("the site send ceiling is checked before the address limit, so a flood doesn't use up a student's codes", async () => {
    const T = 1_800_000_000;
    const stub = env.GUARD.get(env.GUARD.idFromName("send:learn"));
    await runInDurableObject(stub, (inst: AuthGuard) => { inst.now = () => T; });
    for (let i = 0; i < 300; i++) await guardCall(env, "send:learn", "hit", { limits: [{ name: "sends-1m", max: 300, window: 60 }] });
    for (let i = 0; i < 4; i++) await askCode("learn", "new@example.org");
    expect(sent).toHaveLength(0);
    await wipeGuard("send:learn");
    await runInDurableObject(stub, (inst: AuthGuard) => { inst.now = () => Math.floor(Date.now() / 1000); });
    for (let i = 0; i < 3; i++) await askCode("learn", "new@example.org");
    expect(sent).toHaveLength(3);   // the address's three were all still there
  });

  it("the site send ceiling also has a daily cap of 20,000, checked in the same call", async () => {
    expect(SEND_LIMITS.map((l) => [l.name, l.max, l.window])).toEqual([["sends-1m", 300, 60], ["send-day", 20000, 86400]]);
    const T = 1_800_000_000;
    const stub = env.GUARD.get(env.GUARD.idFromName("send:learn"));
    await runInDurableObject(stub, (inst: AuthGuard) => { inst.now = () => T; });
    await guardCall(env, "send:learn", "hit", { limits: SEND_LIMITS });   // creates the tables and the rows
    // a day's sends already made, the minute's count nearly empty
    await runInDurableObject(stub, (_i: AuthGuard, state) => { state.storage.sql.exec("UPDATE win SET n = 20000 WHERE name = 'send-day'"); });
    await askCode("learn", "new@example.org");
    expect(sent).toHaveLength(0);
    await wipeGuard("send:learn");
    await runInDurableObject(stub, (inst: AuthGuard) => { inst.now = () => Math.floor(Date.now() / 1000); });
    await askCode("learn", "new@example.org");
    expect(sent).toHaveLength(1);
  });

  it("a large chunked body is cut off at the limit with a 413", async () => {
    let pulled = 0;
    const big = new ReadableStream<Uint8Array>({
      pull(c) {
        pulled++;
        if (pulled > 1000) { c.close(); return; }   // 1000 x 4 KB if read to the end
        c.enqueue(new TextEncoder().encode(pulled === 1 ? "email=new%40example.org&next=/&pad=" : "a".repeat(4096)));
      },
    });
    const req = new Request("https://learn.saylor.org/_backup/auth/email", {
      method: "POST", body: big, headers: { "CF-Connecting-IP": IP, "Content-Type": "application/x-www-form-urlencoded" },
    });
    expect(req.headers.get("Content-Length")).toBeNull();
    const res = (await run(req, "learn"))!;
    expect(res.status).toBe(413);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    expect(pulled).toBeLessThan(20);
    expect(sent).toHaveLength(0);
    // a declared length over the limit is refused without reading
    const declared = post("learn", "/_backup/auth/email", { email: "new@example.org", pad: "a".repeat(20_000) });
    expect((await run(declared, "learn"))!.status).toBe(413);
  });

  it("the pick token carries the sign-in method into the session", async () => {
    await seedRoster("degrees", { "kim@example.org": [{ u: 21, f: "Kim", c: [1] }, { u: 22, f: "Lee", c: [2] }] });
    const h = await hashOf("kim@example.org");
    const exp = now() + 200;
    const token = `google.${h}.${exp}.${await sign(env.SESSION_SECRET!, `pick:google:${h}:${exp}`)}`;
    await wipeGuard(`pick:degrees:${await sha256Hex(token)}`);
    const res = await call("degrees", "/_backup/auth/pick", { token, u: "22", next: "/" });
    expect(res.status).toBe(302);
    expect(await sessionOf(res, "degrees")).toMatchObject({ m: "google", u: 22 });
    // and pickPage makes a token for the method it's given
    const page = await pickPage(env, "degrees", "google", h, "/", now());
    expect(await tokenIn(page)).toMatch(/^google\./);
  });
});

describe("rosterInForce", () => {
  it("is true only with a pointer and a readable manifest", async () => {
    expect(await rosterInForce(env, "degrees")).toBe(false);
    await env.STATE.put("roster:degrees:current", RID);
    resetKvCache();
    expect(await rosterInForce(env, "degrees")).toBe(false);   // pointer, no manifest
    await seedRoster("degrees", { "sam@example.org": [{ u: 12, f: "Sam", c: [3] }] });
    expect(await rosterInForce(env, "degrees")).toBe(true);
    expect(await rosterInForce(env, "learn")).toBe(false);
  });
});

describe("pages", () => {
  const pages: [string, Response][] = [
    ["signIn", signInPage("learn", "/", "oops")],
    ["checkEmail", checkEmailPage("learn", "/", "a@b.org")],
    ["pick", pickAccountPage("degrees", "/", [{ u: 1, f: "A" }], "tok")],
    ["notEnrolled", notEnrolledPage("degrees")],
    ["slowDown", slowDownPage("learn", 600)],
    ["degreesHome", degreesHomePage("degrees", "Sam", [])],
    ["unavailable", unavailablePage("degrees", "Down.")],
    ["nsdcNoAccount", nsdcNoAccountPage("learn")],
    ["googleNoMatch", googleNoMatchPage()],
  ];
  it("every page is uncached, noindex, no-referrer HTML", () => {
    for (const [name, r] of pages) {
      expect(r.headers.get("Content-Type"), name).toBe("text/html; charset=utf-8");
      expect(r.headers.get("Cache-Control"), name).toBe("no-store");
      expect(r.headers.get("X-Robots-Tag"), name).toBe("noindex");
      expect(r.headers.get("Referrer-Policy"), name).toBe("no-referrer");
    }
    expect(pages.map(([, r]) => r.status)).toEqual([400, 200, 200, 403, 429, 200, 503, 200, 200]);   // a sign-in page with an error is 400
    expect(pages[4][1].headers.get("Retry-After")).toBe("600");
  });

  it("copy is exact", async () => {
    const text = (r: Response) => r.text();
    expect(await text(signInPage("learn", "/"))).toContain("New to Saylor? You can use the backup with just your email.");
    expect(await text(signInPage("degrees", "/"))).toContain("For enrolled Saylor University students.");
    expect(await text(signInPage("degrees", "/"))).not.toContain("New to Saylor?");
    expect(await text(checkEmailPage("degrees", "/", "a@b.org"))).toContain("If that address can sign in here, we've sent a code. It expires in 10 minutes.");
    expect(await text(notEnrolledPage("degrees"))).toContain("You're not enrolled in this course.");
    expect(await text(degreesHomePage("degrees", "Sam", []))).toContain("None of your courses are in the backup copy. They'll be back when the main site returns.");
    expect(await text(nsdcNoAccountPage("learn"))).toContain("Your Saylor account will be ready when the main site is back.");
    expect(await text(googleNoMatchPage())).toContain("We couldn't find a Saylor University Degrees account for this Google account.");
    expect(await text(signInPage("learn", "/"))).toContain("Saylor Learn");
    expect(await text(signInPage("degrees", "/"))).toContain("Saylor University");
  });

  it("forms have the right fields and post to this host", async () => {
    const si = await signInPage("learn", "/x?a=1&b=2").text();
    expect(si).toContain('action="/_backup/auth/email"');
    expect(si).toMatch(/<input[^>]*type="email"[^>]*autocomplete="email"|<input[^>]*autocomplete="email"[^>]*type="email"/);
    expect(si).toContain('name="next" value="/x?a=1&amp;b=2"');
    const ce = await checkEmailPage("learn", "/", "a@b.org").text();
    expect(ce).toContain('action="/_backup/auth/code"');
    for (const attr of ['inputmode="numeric"', 'autocomplete="one-time-code"', 'pattern="[0-9]{6}"', 'name="code"']) expect(ce).toContain(attr);
  });

  it("the Google button shows only when both Google settings are set", async () => {
    expect(await signInPage("degrees", "/my/", undefined, false).text()).not.toContain("/_backup/auth/google");
    expect(await signInPage("degrees", "/my/?a=1", undefined, true).text()).toContain('href="/_backup/auth/google?next=%2Fmy%2F%3Fa%3D1"');
  });

  it("the email code sign-in page shows Google only with both settings", async () => {
    const page = async (e: Partial<Env>) =>
      (await run(post("learn", "/_backup/auth/email", { email: "bad", next: "/" }), "learn", now(), { ...env, ...e } as Env))!.text();
    expect(await page({ GOOGLE_CLIENT_ID: "id", GOOGLE_CLIENT_SECRET: "" })).not.toContain("/_backup/auth/google");
    expect(await page({ GOOGLE_CLIENT_ID: "id", GOOGLE_CLIENT_SECRET: "s" })).toContain("/_backup/auth/google");
  });

  it("every interpolated value is escaped", async () => {
    const x = `"><script>alert(1)</script>`;
    const all = [
      await signInPage("learn", x, x).text(), await checkEmailPage("learn", x, x, x).text(),
      await pickAccountPage("degrees", x, [{ u: 1, f: x }], x).text(), await unavailablePage("learn", x).text(),
      await degreesHomePage("degrees", x, [{ id: 5, name: x, short: x }]).text(),
    ];
    for (const html of all) expect(html).not.toContain("<script>");
  });

  it("degrees home lists the courses with links", async () => {
    const html = await degreesHomePage("degrees", "Sam", [{ id: 5, name: "Intro to Business", short: "BUS101" }]).text();
    expect(html).toContain('href="/course/view.php?id=5"');
    expect(html).toContain("Intro to Business");
    expect(html).not.toContain("None of your courses");
    expect(html).toContain("/_backup/auth/signout");
  });
});
