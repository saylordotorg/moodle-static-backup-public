import { env, runInDurableObject } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetKvCache } from "../src/kvcache";
import { decryptNsdc, handleNsdc, nsdcFresh } from "../src/nsdc";
import { identHash, resetRosterCache } from "../src/roster";
import { readSession } from "../src/session";
import { handleSignin } from "../src/signin";
import type { Env } from "../src/types";

// Test key material only (never the real NSDC key): 32 and 16 fixed bytes.
const KEY_BYTES = Uint8Array.from({ length: 32 }, (_, i) => i + 1);
const IV_BYTES = Uint8Array.from({ length: 16 }, (_, i) => 200 - i);
const b64 = (b: Uint8Array) => btoa(String.fromCharCode(...b));
const KEY = b64(KEY_BYTES), IV = b64(IV_BYTES);
const NENV = { ...env, NSDC_KEY: KEY, NSDC_IV: IV, NSDC_TIMEZONE: "UTC" } as Env;
const IP = "203.0.113.44";
const RID = "20261028T080000Z";
const RETURN_MSG = "Please return to eSkill India and open the course again.";
const now = () => Math.floor(Date.now() / 1000);

// The same thing PHP openssl_encrypt($json, 'AES-256-CBC', $key, 0, $iv) gives: base64 of the PKCS7-padded ciphertext.
async function encrypt(obj: unknown, key = KEY_BYTES, iv = IV_BYTES): Promise<string> {
  const k = await crypto.subtle.importKey("raw", key, { name: "AES-CBC" }, false, ["encrypt"]);
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-CBC", iv }, k, new TextEncoder().encode(JSON.stringify(obj))));
  return b64(ct);
}
// A UTC time as NSDC writes it: "YYYY-MM-DD HH:MM:SS".
const stamp = (t: number) => new Date(t * 1000).toISOString().slice(0, 19).replace("T", " ");
let seq = 0;
const payload = (extra: Record<string, unknown> = {}) =>
  ({ candidate_id: `CAND${++seq}`, kp_course_id: 42, time_stamp: stamp(now()), nonce: `${seq}-${Math.random()}`, ...extra });

async function wipeGuard(name: string): Promise<void> {
  await runInDurableObject(env.GUARD.get(env.GUARD.idFromName(name)), async (_i, state) => { await state.storage.deleteAll(); });
}
beforeEach(async () => {
  resetKvCache();
  resetRosterCache();
  await env.STATE.delete("roster:learn:current");
  await wipeGuard(`ip:learn:${IP}`);
  const listed = await env.BACKUP.list({ prefix: "roster/" });
  for (const o of listed.objects) await env.BACKUP.delete(o.key);
});
afterEach(() => { vi.restoreAllMocks(); });

const ctx = { waitUntil: (_p: Promise<unknown>) => {} };
const inCopy = (ids: number[]) => async (id: number) => ids.includes(id);
function post(body: string | Record<string, string>, headers: Record<string, string> = {}) {
  return new Request("https://learn.saylor.org/auth/nsdc/login.php", {
    method: "POST", body: typeof body === "string" ? body : new URLSearchParams(body),
    headers: { "CF-Connecting-IP": IP, "Content-Type": "application/x-www-form-urlencoded", ...headers },
  });
}
const send = async (encrypted: string, e: Env = NENV, t = now(), opts = inCopy([42, 7])) => (await handleNsdc(post({ encrypt_data: encrypted }), e, t, ctx, opts))!;
const sessionOf = (res: Response) => {
  const c = (res.headers.get("Set-Cookie") ?? "").split(";")[0];
  return readSession(new Request("https://learn.saylor.org/", { headers: { Cookie: c } }), env, "learn", now());
};
async function expectRefused(res: Response) {
  expect(res.headers.get("Location")).toBeNull();
  expect(res.headers.get("Set-Cookie")).toBeNull();
  expect(await res.text()).toContain(RETURN_MSG);
}

describe("decryptNsdc", () => {
  it("round trip decrypts", async () => {
    const obj = { candidate_id: 12345, kp_course_id: 42, time_stamp: "2026-10-28 10:00:00" };
    expect(await decryptNsdc(await encrypt(obj), KEY, IV)).toEqual(obj);
  });

  it("tampered ciphertext rejected", async () => {
    const good = await encrypt({ candidate_id: "A1", kp_course_id: 42, time_stamp: "2026-10-28 10:00:00" });
    const raw = Uint8Array.from(atob(good), (c) => c.charCodeAt(0));
    raw[raw.length - 1] ^= 0x01;
    await expect(decryptNsdc(b64(raw), KEY, IV)).rejects.toThrow();
    await expect(decryptNsdc(good, b64(Uint8Array.from({ length: 32 }, () => 9)), IV)).rejects.toThrow();
    await expect(decryptNsdc("not base64!!", KEY, IV)).rejects.toThrow();
    // An empty key or an IV of the wrong length is refused before anything is decrypted. A short key is padded (below), so a
    // different key of any length is simply the wrong key.
    await expect(decryptNsdc(good, "", IV)).rejects.toThrow();
    await expect(decryptNsdc(good, b64(KEY_BYTES.slice(0, 16)), IV)).rejects.toThrow();
    await expect(decryptNsdc(good, KEY, b64(IV_BYTES.slice(0, 8)))).rejects.toThrow();
    // Valid ciphertext of something that isn't a JSON object.
    await expect(decryptNsdc(await encrypt([1, 2]), KEY, IV)).rejects.toThrow();
  });
});

describe("a key shorter than 32 bytes, as Learn's is", () => {
  // Made with PHP 8 itself: openssl_encrypt('{"a":1}', 'AES-256-CBC', str_repeat("A", 16), 0, str_repeat("B", 16)).
  const PHP_KEY = btoa("A".repeat(16)), PHP_IV = btoa("B".repeat(16)), PHP_CT = "hNCYi0wpTKoEoLXSnwPkOQ==";
  it("decrypts exactly as PHP does, padding the key with zero bytes", async () => {
    expect(await decryptNsdc(PHP_CT, PHP_KEY, PHP_IV)).toEqual({ a: 1 });
  });
  it("the same 16 bytes padded by hand give the same key; other padding does not", async () => {
    const padded = new Uint8Array(32);
    padded.set(new TextEncoder().encode("A".repeat(16)));
    expect(await decryptNsdc(PHP_CT, b64(padded), PHP_IV)).toEqual({ a: 1 });
    await expect(decryptNsdc(PHP_CT, btoa("A".repeat(32)), PHP_IV)).rejects.toThrow();
  });
});

describe("nsdcFresh", () => {
  const t0 = Date.UTC(2026, 9, 28, 10, 0, 0) / 1000;
  it("stale timestamp rejected", () => {
    expect(nsdcFresh("2026-10-28 10:00:00", t0, "UTC")).toBe(true);
    expect(nsdcFresh("2026-10-28 10:00:00", t0 + 30, "UTC")).toBe(true);
    expect(nsdcFresh("2026-10-28 10:00:00", t0 + 31, "UTC")).toBe(false);
    expect(nsdcFresh("2026-10-28 10:00:31", t0, "UTC")).toBe(false);
    expect(nsdcFresh("2026-10-28T10:00:00Z", t0 + 5, "Asia/Kolkata")).toBe(true);    // an explicit Z wins over the zone
    expect(nsdcFresh("2026-10-28T15:30:00+05:30", t0, "UTC")).toBe(true);
    expect(nsdcFresh("2026-10-28T10:00:00", t0, "UTC")).toBe(true);
    for (const bad of ["", "yesterday", "2026-10-28", "2026-13-28 10:00:00", "2026-02-30 10:00:00", "2026-10-28 25:00:00", String(t0)])
      expect(nsdcFresh(bad, t0, "UTC"), bad).toBe(false);
  });

  it("naive timestamp in Asia/Kolkata accepted when NSDC_TIMEZONE is Asia/Kolkata", async () => {
    expect(nsdcFresh("2026-10-28 15:30:00", t0, "Asia/Kolkata")).toBe(true);
    expect(nsdcFresh("2026-10-28 15:30:00", t0, "UTC")).toBe(false);
    expect(nsdcFresh("2026-10-28 10:00:00", t0, "Not/AZone")).toBe(true);   // an invalid zone falls back to UTC
    // A zone with daylight saving: 2026-07-01 06:00 in New York is 10:00 UTC (EDT, -04:00).
    expect(nsdcFresh("2026-07-01 06:00:00", Date.UTC(2026, 6, 1, 10) / 1000, "America/New_York")).toBe(true);
    // End to end: a Kolkata wall-clock stamp is accepted under NSDC_TIMEZONE = Asia/Kolkata.
    const kolkata = new Date((now() + 5.5 * 3600) * 1000).toISOString().slice(0, 19).replace("T", " ");
    const e = { ...NENV, NSDC_TIMEZONE: "Asia/Kolkata" } as Env;
    expect((await send(await encrypt(payload({ time_stamp: kolkata })), e)).status).toBe(302);
    expect((await send(await encrypt(payload({ time_stamp: kolkata })), NENV)).status).not.toBe(302);
  });
});

describe("POST /auth/nsdc/login.php", () => {
  it("redirects to kp_course_id", async () => {
    const res = await send(await encrypt(payload({ kp_course_id: 7 })));
    expect(res.status).toBe(302);
    expect(res.headers.get("Location")).toBe("/course/view.php?id=7");
    const s = await sessionOf(res);
    expect(s).toMatchObject({ site: "learn", m: "nsdc", c: [] });
    // A cross-site post from eSkill India is accepted: the handoff is cross-site by design.
    const x = (await handleNsdc(post({ encrypt_data: await encrypt(payload({ candidate_id: 999 })) }, { "Sec-Fetch-Site": "cross-site", Origin: "https://www.eskillindia.org" }), NENV, now(), ctx, inCopy([42])))!;
    expect(x.status).toBe(302);
    expect((await sessionOf(x))?.id).toBe(await identHash(env.ROSTER_PEPPER!, "nsdc", "999"));
  });

  it("a rostered candidate gets their courses; a course not in the copy shows the no-account page", async () => {
    const h = await identHash(env.ROSTER_PEPPER!, "nsdc", "CAND-R");
    await env.BACKUP.put(`roster/learn/${RID}/nsdc/${h.slice(0, 3)}.json`, JSON.stringify({ [h]: { c: [42, 43] } }));
    await env.BACKUP.put(`roster/learn/${RID}/manifest.json`, JSON.stringify({ id: RID, count: 1, shards: { [`nsdc/${h.slice(0, 3)}`]: RID }, sha: {} }));
    await env.STATE.put("roster:learn:current", RID);
    resetKvCache();
    const res = await send(await encrypt(payload({ candidate_id: " CAND-R " })));
    expect(res.status).toBe(302);
    expect(await sessionOf(res)).toMatchObject({ m: "nsdc", id: h, c: [42, 43] });
    const missing = await send(await encrypt(payload({ kp_course_id: 5 })));
    expect(missing.headers.get("Location")).toBeNull();
    expect(await missing.text()).toContain("Your Saylor account will be ready when the main site is back.");
  });

  it("stale timestamp rejected", async () => {
    await expectRefused(await send(await encrypt(payload({ time_stamp: stamp(now() - 31) }))));
    await expectRefused(await send(await encrypt(payload({ time_stamp: 12345 })), NENV));
  });

  it("replay within 120 s rejected", async () => {
    const p = await encrypt(payload());
    expect((await send(p)).status).toBe(302);
    await expectRefused(await send(p));
  });

  it("replay with the same ciphertext spelled differently is refused", async () => {
    // Pad the candidate until the ciphertext's base64 ends in "=" (its length isn't a multiple of 3 bytes).
    let p = "";
    for (let pad = ""; !p.endsWith("="); pad += "X") p = await encrypt(payload({ candidate_id: `CAND${pad}` }));
    expect((await send(p)).status).toBe(302);
    const variants = [p.replace(/=+$/, ""), `${p.slice(0, 8)} ${p.slice(8)}`, `${p.slice(0, 8)}\t${p.slice(8)}`, `${p.slice(0, 4)}\n${p.slice(4)}`];
    for (const v of variants) {
      expect(await decryptNsdc(v, KEY, IV), "the variant decodes to the same payload").toBeTruthy();
      await expectRefused(await send(v));
    }
  });

  it("candidate_id must be a string or a safe integer", async () => {
    for (const c of [1.5, 2 ** 60, true, ["A1"], NaN]) await expectRefused(await send(await encrypt(payload({ candidate_id: c }))));
    const n = await send(await encrypt(payload({ candidate_id: 4242 })));
    expect((await sessionOf(n))?.id).toBe(await identHash(env.ROSTER_PEPPER!, "nsdc", "4242"));
  });

  it("a bad key or IV setting logs a fixed phrase, with the same answer to the learner", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    // A short key is padded the way PHP pads it (not a config error), so the bad key here is one that isn't base64.
    for (const e of [{ NSDC_KEY: "not base64!!" }, { NSDC_IV: b64(IV_BYTES.slice(0, 15)) }, { NSDC_KEY: undefined }]) {
      err.mockClear();
      await expectRefused(await send(await encrypt(payload()), { ...NENV, ...e } as Env));
      expect(err.mock.calls).toEqual([["nsdc key config invalid"]]);
    }
  });

  it("non-integer course id rejected", async () => {
    for (const id of ["12abc", 1.5, -3, 0, null, "", 2 ** 60, "../admin"])
      await expectRefused(await send(await encrypt(payload({ kp_course_id: id }))));
    // A digit string is a whole number.
    expect((await send(await encrypt(payload({ kp_course_id: "42" })))).headers.get("Location")).toBe("/course/view.php?id=42");
  });

  it("bad candidate, tampered payload, missing field or missing key all give the return message and log nothing", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    for (const c of ["", "   ", null, { a: 1 }]) await expectRefused(await send(await encrypt(payload({ candidate_id: c }))));
    const good = await encrypt(payload());
    await expectRefused(await send(good.slice(0, -4) + "AAA="));
    await expectRefused((await handleNsdc(post({ other: "x" }), NENV, now(), ctx, inCopy([42])))!);
    for (const e of [{ NSDC_KEY: "" }, { NSDC_IV: undefined }, { NSDC_KEY: b64(KEY_BYTES.slice(0, 24)) }, { NSDC_KEY: "@@@" }])
      await expectRefused(await send(await encrypt(payload()), { ...NENV, ...e } as Env));
    const logged = JSON.stringify([...err.mock.calls, ...log.mock.calls]);
    expect(logged).not.toContain(good);
    expect(logged).not.toContain("CAND");
  });

  it("counts against the per-IP verify limit", async () => {
    for (let i = 0; i < 30; i++) await handleNsdc(post({ encrypt_data: "x" }), NENV, now(), ctx, inCopy([42]));
    expect((await send(await encrypt(payload()))).status).toBe(429);
  });

  it("an oversized body is a 413, other paths are null, other methods 405", async () => {
    expect((await handleNsdc(post("encrypt_data=" + "A".repeat(20_000)), NENV, now(), ctx, inCopy([42])))!.status).toBe(413);
    expect(await handleNsdc(new Request("https://learn.saylor.org/login/index.php", { method: "POST" }), NENV, now(), ctx, inCopy([42]))).toBeNull();
    expect((await handleNsdc(new Request("https://learn.saylor.org/auth/nsdc/login.php"), NENV, now(), ctx, inCopy([42])))!.status).toBe(405);
  });
});

describe("learn sign-in page", () => {
  it("tells eSkill India learners to open the course from eSkill India, on Learn only", async () => {
    const page = async (site: "learn" | "degrees") => (await handleSignin(new Request(`https://${site}.saylor.org/_backup/auth/email`, {
      method: "POST", body: new URLSearchParams({ email: "bad", next: "/" }), headers: { "CF-Connecting-IP": "198.51.100.200", "Content-Type": "application/x-www-form-urlencoded" },
    }), env, site, now(), ctx))!.text();
    expect(await page("learn")).toContain("eSkill India learners: please open your course from eSkill India.");
    expect(await page("degrees")).not.toContain("eSkill");
  });
});
