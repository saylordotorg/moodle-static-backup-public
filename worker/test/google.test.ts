import { env, runInDurableObject } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetKvCache } from "../src/kvcache";
import { signInPage } from "../src/pages";
import { identHash, resetRosterCache } from "../src/roster";
import { readSession } from "../src/session";
import { handleSignin } from "../src/signin";
import type { Env, Site } from "../src/types";

const CID = "test-client.apps.googleusercontent.com";
const SECRET = "test-google-secret";
const IP = "203.0.113.21";
const RID = "20261028T070000Z";
const HOST: Record<Site, string> = { learn: "learn.saylor.org", degrees: "degrees.saylor.org" };
const GENV = { ...env, GOOGLE_CLIENT_ID: CID, GOOGLE_CLIENT_SECRET: SECRET } as Env;
const now = () => Math.floor(Date.now() / 1000);

const b64url = (s: string) => btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const bytesB64url = (b: Uint8Array) => b64url(String.fromCharCode(...b));
const idToken = (claims: Record<string, unknown>) => `${b64url(JSON.stringify({ alg: "RS256", typ: "JWT" }))}.${b64url(JSON.stringify(claims))}.sig`;
const goodClaims = (email: string, extra: Record<string, unknown> = {}) =>
  ({ iss: "https://accounts.google.com", aud: CID, azp: CID, sub: "1234567890", email, email_verified: true, exp: now() + 3600, iat: now(), ...extra });

async function wipeGuard(name: string): Promise<void> {
  await runInDurableObject(env.GUARD.get(env.GUARD.idFromName(name)), async (_i, state) => { await state.storage.deleteAll(); });
}
async function seedRoster(site: Site, entries: Record<string, unknown>): Promise<void> {
  const shards: Record<string, Record<string, unknown>> = {};
  for (const [email, entry] of Object.entries(entries)) {
    const h = await identHash(env.ROSTER_PEPPER!, "email", email);
    (shards[`email/${h.slice(0, 3)}`] ??= {})[h] = entry;
  }
  for (const [name, body] of Object.entries(shards)) await env.BACKUP.put(`roster/${site}/${RID}/${name}.json`, JSON.stringify(body));
  const manifest = { id: RID, count: 1, shards: Object.fromEntries(Object.keys(shards).map((n) => [n, RID])), sha: {} };
  await env.BACKUP.put(`roster/${site}/${RID}/manifest.json`, JSON.stringify(manifest));
  await env.STATE.put(`roster:${site}:current`, RID);
  resetKvCache();
}

// The token endpoint stub: records each request's form, answers with `tokenReply`.
let tokenCalls: URLSearchParams[] = [];
let tokenReply: () => Response = () => new Response("{}", { status: 500 });
beforeEach(async () => {
  resetKvCache();
  resetRosterCache();
  tokenCalls = [];
  for (const site of ["learn", "degrees"] as Site[]) {
    await env.STATE.delete(`roster:${site}:current`);
    await wipeGuard(`ip:${site}:${IP}`);
  }
  const listed = await env.BACKUP.list({ prefix: "roster/" });
  for (const o of listed.objects) await env.BACKUP.delete(o.key);
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url !== "https://oauth2.googleapis.com/token") throw new Error(`unexpected fetch ${url}`);
    tokenCalls.push(new URLSearchParams(String(init?.body)));
    return tokenReply();
  });
});
afterEach(() => { vi.restoreAllMocks(); });

const ctx = { waitUntil: (_p: Promise<unknown>) => {} };
const get = (site: Site, path: string, cookie?: string, e: Env = GENV) =>
  handleSignin(new Request(`https://${HOST[site]}${path}`, { headers: { "CF-Connecting-IP": IP, ...(cookie ? { Cookie: cookie } : {}) } }), e, site, now(), ctx);

async function start(site: Site, next = "/course/view.php?id=7") {
  const res = (await get(site, `/_backup/auth/google?next=${encodeURIComponent(next)}`))!;
  const loc = new URL(res.headers.get("Location") ?? "");
  const setCookie = res.headers.get("Set-Cookie") ?? "";
  return { res, loc, setCookie, cookie: setCookie.split(";")[0], state: loc.searchParams.get("state") ?? "" };
}
async function finish(site: Site, claims: Record<string, unknown>, next?: string) {
  tokenReply = () => Response.json({ access_token: "at", id_token: idToken(claims), token_type: "Bearer", expires_in: 3599 });
  const s = await start(site, next);
  const res = (await get(site, `/_backup/auth/google/callback?code=abc123&state=${s.state}`, s.cookie))!;
  return { s, res };
}
const sessionOf = async (res: Response, site: Site) => {
  const c = (res.headers.get("Set-Cookie") ?? "").match(/__Host-backup_session=[^;]+/)?.[0];
  return c ? readSession(new Request(`https://${HOST[site]}/`, { headers: { Cookie: c } }), env, site, now()) : null;
};

describe("google sign-in", () => {
  it("redirect sets state cookie with S256 challenge", async () => {
    const { res, loc, setCookie } = await start("learn");
    expect(res.status).toBe(302);
    expect(`${loc.origin}${loc.pathname}`).toBe("https://accounts.google.com/o/oauth2/v2/auth");
    const p = loc.searchParams;
    expect(p.get("client_id")).toBe(CID);
    expect(p.get("redirect_uri")).toBe("https://learn.saylor.org/_backup/auth/google/callback");
    expect(p.get("response_type")).toBe("code");
    expect(p.get("scope")).toBe("openid email profile");
    expect(p.get("code_challenge_method")).toBe("S256");
    expect(p.get("prompt")).toBe("select_account");
    expect(p.get("state")).toMatch(/^[A-Za-z0-9_-]{22}$/);   // 16 bytes
    expect(p.get("code_challenge")).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(setCookie).toMatch(/^__Host-backup_oidc=[^;]+; Path=\/; Secure; HttpOnly; SameSite=Lax; Max-Age=600$/);
    expect(res.headers.get("X-Robots-Tag")).toBe("noindex");
    // The callback sends the verifier whose S256 is the challenge.
    tokenReply = () => Response.json({ id_token: idToken(goodClaims("ana@gmail.com")) });
    const s = await start("learn");
    await get("learn", `/_backup/auth/google/callback?code=thecode&state=${s.state}`, s.cookie);
    expect(tokenCalls).toHaveLength(1);
    const f = tokenCalls[0];
    const verifier = f.get("code_verifier")!;
    expect(verifier).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)));
    expect(bytesB64url(digest)).toBe(s.loc.searchParams.get("code_challenge"));
    expect(f.get("code")).toBe("thecode");
    expect(f.get("client_id")).toBe(CID);
    expect(f.get("client_secret")).toBe(SECRET);
    expect(f.get("grant_type")).toBe("authorization_code");
    expect(f.get("redirect_uri")).toBe("https://learn.saylor.org/_backup/auth/google/callback");
  });

  it("state mismatch rejected", async () => {
    tokenReply = () => Response.json({ id_token: idToken(goodClaims("ana@gmail.com")) });
    const s = await start("learn");
    const other = await start("learn");
    for (const [state, cookie] of [[other.state, s.cookie], ["", s.cookie], [s.state, undefined], [s.state, "__Host-backup_oidc=x.y"]] as const) {
      const res = (await get("learn", `/_backup/auth/google/callback?code=c&state=${state}`, cookie))!;
      expect(res.headers.get("Location")).toBeNull();
      expect(await res.text()).toContain("Sign in to Saylor Learn");
      expect(res.headers.get("Set-Cookie")).toMatch(/^__Host-backup_oidc=; .*Max-Age=0/);
    }
    expect(tokenCalls).toHaveLength(0);
    // A cookie whose signature is good but whose time is up is refused too.
    const later = (await handleSignin(new Request(`https://learn.saylor.org/_backup/auth/google/callback?code=c&state=${s.state}`,
      { headers: { "CF-Connecting-IP": IP, Cookie: s.cookie } }), GENV, "learn", now() + 601, ctx))!;
    expect(later.headers.get("Location")).toBeNull();
    expect(tokenCalls).toHaveLength(0);
  });

  it("wrong aud rejected", async () => {
    for (const extra of [{ aud: "other.apps.googleusercontent.com" }, { aud: ["other", CID], azp: "other" }, { iss: "https://evil.example" }, { exp: now() - 1 }]) {
      const { res } = await finish("learn", goodClaims("ana@gmail.com", extra));
      expect(res.headers.get("Location")).toBeNull();
      expect(await sessionOf(res, "learn")).toBeNull();
    }
    // An aud list holding our id is fine when azp is ours.
    const { res } = await finish("learn", goodClaims("ana@gmail.com", { aud: [CID, "other"], azp: CID }));
    expect(res.status).toBe(302);
  });

  it("unverified email rejected", async () => {
    for (const v of [false, "true", undefined]) {
      const { res } = await finish("learn", goodClaims("ana@gmail.com", { email_verified: v }));
      expect(res.headers.get("Location")).toBeNull();
      expect(await sessionOf(res, "learn")).toBeNull();
    }
    const { res } = await finish("learn", goodClaims("", {}));
    expect(res.headers.get("Location")).toBeNull();
  });

  it("learn any verified email signs in", async () => {
    await seedRoster("learn", { "ana@gmail.com": { c: [101, 102] } });
    const { res } = await finish("learn", goodClaims("Ana@Gmail.com"), "/course/view.php?id=101");
    expect(res.status).toBe(302);
    expect(res.headers.get("Location")).toBe("/course/view.php?id=101");
    const cookies = res.headers.get("Set-Cookie") ?? "";
    expect(cookies).toContain("__Host-backup_oidc=; ");   // the state cookie is cleared
    const s = await sessionOf(res, "learn");
    expect(s).toMatchObject({ site: "learn", m: "google", c: [101, 102], id: await identHash(env.ROSTER_PEPPER!, "email", "ana@gmail.com") });
    // A new address: a session with no courses.
    const n = await finish("learn", goodClaims("brand-new@gmail.com"));
    expect(await sessionOf(n.res, "learn")).toMatchObject({ m: "google", c: [] });
  });

  it("degrees unmatched email shows no-match", async () => {
    await seedRoster("degrees", {
      "sam@example.org": [{ u: 55, f: "Sam", c: [9] }],
      "kim@example.org": [{ u: 61, f: "Kim", c: [9] }, { u: 62, f: "Kim", c: [10] }],
    });
    const miss = (await finish("degrees", goodClaims("nobody@gmail.com"))).res;
    expect(miss.headers.get("Location")).toBeNull();
    expect(await miss.text()).toContain("We couldn't find a Saylor University Degrees account for this Google account.");
    expect(miss.headers.get("Set-Cookie")).toContain("__Host-backup_oidc=; ");
    const hit = (await finish("degrees", goodClaims("sam@example.org"))).res;
    expect(await sessionOf(hit, "degrees")).toMatchObject({ m: "google", u: 55, c: [9] });
    // Several accounts: the same picker as the email path, carrying the method.
    const pick = (await finish("degrees", goodClaims("kim@example.org"))).res;
    const html = await pick.text();
    expect(html).toContain('action="/_backup/auth/pick"');
    expect(/name="token" value="(google\.[^"]+)"/.test(html)).toBe(true);
  });

  it("the sign-in page shows Google's standard button: the four-color G and the words Sign in with Google", async () => {
    const html = await signInPage("learn", "/", undefined, true).text();
    expect(html).toMatch(/<a class="gsi" href="\/_backup\/auth\/google\?next=%2F"><svg [^>]*aria-hidden="true">/);
    for (const c of ["#EA4335", "#4285F4", "#FBBC05", "#34A853"]) expect(html).toContain(`fill="${c}"`);
    expect(html).toContain("<span>Sign in with Google</span>");
    expect(html).toContain("border:1px solid #747775");
  });

  it("the sign-in page has Learn's header with the copy's logo, and its CSP allows only that image and Google Fonts", async () => {
    const res = signInPage("learn", "/", undefined, true);
    expect(await res.text()).toContain('<header><img src="/_backup/assets/logo.svg" alt="Saylor University" height="36"><span>Backup copy</span></header>');
    const csp = res.headers.get("Content-Security-Policy")!;
    expect(csp).toContain("default-src 'none'");
    expect(csp).toContain("img-src 'self';");
    expect(csp).toContain("style-src 'unsafe-inline' https://fonts.googleapis.com;");
    expect(csp).toContain("font-src https://fonts.gstatic.com;");
    expect(csp).not.toContain("script-src");
  });

  it("missing client config hides button", async () => {
    for (const e of [{ GOOGLE_CLIENT_ID: "", GOOGLE_CLIENT_SECRET: SECRET }, { GOOGLE_CLIENT_ID: CID, GOOGLE_CLIENT_SECRET: "" }]) {
      const off = { ...env, ...e } as Env;
      for (const path of ["/_backup/auth/google?next=/", "/_backup/auth/google/callback?code=c&state=s"]) {
        const res = (await get("learn", path, undefined, off))!;
        expect(res.headers.get("Location")).toBeNull();
        const html = await res.text();
        expect(html).toContain('action="/_backup/auth/email"');
        expect(html).not.toContain("/_backup/auth/google");
      }
    }
    expect(tokenCalls).toHaveLength(0);
  });

  it("a token endpoint failure shows the sign-in page and logs no secret", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    tokenReply = () => new Response(JSON.stringify({ error: "invalid_grant", id_token: "secret-token" }), { status: 400 });
    const s = await start("learn");
    const res = (await get("learn", `/_backup/auth/google/callback?code=secretcode&state=${s.state}`, s.cookie))!;
    expect(res.headers.get("Location")).toBeNull();
    expect(await res.text()).toContain("Sign in to Saylor Learn");
    const logged = JSON.stringify(err.mock.calls);
    for (const x of ["secretcode", "secret-token", SECRET, s.state]) expect(logged).not.toContain(x);
  });

  it("the callback counts against the per-IP verify limit", async () => {
    tokenReply = () => Response.json({ id_token: idToken(goodClaims("ana@gmail.com")) });
    for (let i = 0; i < 30; i++) await get("learn", "/_backup/auth/google/callback?code=c&state=s");
    const res = (await get("learn", "/_backup/auth/google/callback?code=c&state=s"))!;
    expect(res.status).toBe(429);
  });

  it("start takes GET and HEAD; the callback takes GET only and clears the state cookie on every exit", async () => {
    const at = (path: string, method: string, e: Env = GENV) =>
      handleSignin(new Request(`https://learn.saylor.org${path}`, { method, headers: { "CF-Connecting-IP": IP } }), e, "learn", now(), ctx);
    expect((await at("/_backup/auth/google", "POST"))!.status).toBe(405);
    expect((await at("/_backup/auth/google", "HEAD"))!.status).toBe(302);
    for (const m of ["HEAD", "POST"]) {
      const res = (await at("/_backup/auth/google/callback?code=c&state=s", m))!;
      expect(res.status).toBe(405);
      expect(res.headers.get("Set-Cookie")).toMatch(/^__Host-backup_oidc=; .*Max-Age=0/);
    }
    const noSecrets = (await at("/_backup/auth/google/callback?code=c&state=s", "GET", { ...GENV, SESSION_SECRET: "" } as Env))!;
    expect(noSecrets.status).toBe(503);
    expect(noSecrets.headers.get("Set-Cookie")).toMatch(/^__Host-backup_oidc=; .*Max-Age=0/);
  });
});
