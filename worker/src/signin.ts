// Email code sign-in (spec 4.2) and the session start every sign-in method shares. Never log an email address, a code, a
// pick token or an identifier hash: failures are logged by a fixed phrase and the error's type name only.
//
// Guard objects (guard.ts): ip:<site>:<ip> (per-IP sign-in posts, distinct identities), code:<site>:<emailhash> (the
// address's code and its per-address limit), send:<site> (the site's send ceiling), pick:<site>:<sha256 of token> (a
// pick token's single use). Limit names and windows are the fixed values below, never user input.
import { sign, timingSafeEqual } from "./bypass";
import { DISPOSABLE } from "./disposable-domains";
import { guardCall } from "./guard";
import {
  checkEmailPage, googleNoMatchPage, pickAccountPage, SITE_NAMES, signInPage, slowDownPage, unavailablePage,
} from "./pages";
import { identHash, lookup, lookupHash, rosterInForce, type LookupResult } from "./roster";
import { clearSession, issueSession, type Method, type Session } from "./session";
import type { Env, Site } from "./types";

const EMAIL_PATH = "/_backup/auth/email", CODE_PATH = "/_backup/auth/code", PICK_PATH = "/_backup/auth/pick", SIGNOUT_PATH = "/_backup/auth/signout";
const GOOGLE_PATH = "/_backup/auth/google", GOOGLE_CALLBACK = "/_backup/auth/google/callback";
const POST_PATHS = new Set([EMAIL_PATH, CODE_PATH, PICK_PATH]);

const IP_LIMITS = [{ name: "signin-10m", max: 30, window: 600 }, { name: "signin-1h", max: 20, window: 3600 }];   // /email
export const VERIFY_LIMITS = [{ name: "verify", max: 30, window: 600 }];   // /code, /pick, the Google callback and the NSDC handoff
const ADDRESS_LIMITS = [{ name: "codes-1h", max: 3, window: 3600 }];
// The site's send ceiling: a minute's burst and a day's total, in one guard call (nothing counts unless both allow it).
export const SEND_LIMITS = [{ name: "sends-1m", max: 300, window: 60 }, { name: "send-day", max: 20000, window: 86400 }];
const IDENTITY_WINDOW = 3600;
const DEFAULT_MAX_IDENTITIES = 10;
const PICK_TTL = 300;
const MAX_EMAIL = 320;           // characters, checked before any hashing or lookup
const MAX_BODY = 16_384;         // bytes of form body; the real forms send well under 1 KB. Past it: a plain 413
const MAX_NEXT = 2048;

export const UNAVAILABLE = "Sign-in is temporarily unavailable. Please try again later.";
const BAD_EMAIL = "Please enter a valid email address.";
const THROWAWAY = "Please use a personal or school email address.";
const BAD_CODE = "That code didn't work. Check it and try again, or send a new code.";
const NO_ACCOUNT = "We couldn't find an account for that address.";
const PICK_EXPIRED = "That sign-in step has expired. Please sign in again.";
const GOOGLE_FAILED = "Google sign-in didn't work. Please try again, or get a code by email.";

export const NO_STORE = { "Cache-Control": "no-store", "X-Robots-Tag": "noindex", "Referrer-Policy": "no-referrer" };
export const typeName = (e: unknown) => (e instanceof Error ? e.name : typeof e);
const METHODS: readonly Method[] = ["email", "google", "nsdc"];
export const plain = (status: number, text: string) =>
  new Response(text, { status, headers: { "Content-Type": "text/plain; charset=utf-8", ...NO_STORE } });

export const googleEnabled = (env: Env) => Boolean(env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET);

// The return URL after sign-in: a path on this host, or "/". A leading "//" or any backslash could leave the host; a
// control character or space could too once a browser strips it ("/\t/evil" becomes "//evil"), and anything outside
// printable ASCII can't go in a Location header.
export function safeNext(raw: string | null): string {
  if (typeof raw !== "string" || raw.length > MAX_NEXT) return "/";
  if (!raw.startsWith("/") || raw.startsWith("//") || raw.includes("\\")) return "/";
  if (/[^\x21-\x7e]/.test(raw)) return "/";
  return raw;
}

// CF-Connecting-IP is set by Cloudflare. Anything that doesn't look like an address is pooled under "unknown".
export function clientIp(req: Request): string {
  const ip = req.headers.get("CF-Connecting-IP") ?? "";
  return /^[0-9A-Fa-f:.]{2,45}$/.test(ip) ? ip : "unknown";
}

// A basic check, not RFC 5322: one "@", a local part, a dotted domain with no empty label, no whitespace inside. The
// address keeps its case for sending; the domain is lowercased for the blocklist.
function parseEmail(raw: string): { address: string; domain: string } | null {
  if (raw.length > MAX_EMAIL) return null;
  const address = raw.replace(/^[ \t\r\n\f\v]+|[ \t\r\n\f\v]+$/g, "");   // bounded input, so no quadratic risk
  if (!address || /\s/.test(address)) return null;
  const parts = address.split("@");
  if (parts.length !== 2 || !parts[0]) return null;
  const domain = parts[1].toLowerCase();
  if (!/^[^.]+(\.[^.]+)+$/.test(domain)) return null;
  return { address, domain };
}

// The domain or any parent of it (not the bare top-level label) is on the throwaway list: x.mailinator.com is refused.
function isThrowaway(domain: string): boolean {
  const labels = domain.split(".");
  for (let i = 0; i < labels.length - 1; i++) if (DISPOSABLE.has(labels.slice(i).join("."))) return true;
  return false;
}

// CSRF: a browser posting from another site says so. Sec-Fetch-Site, when sent, must be same-origin. Origin, when sent,
// must be this host, or "null": our pages send Referrer-Policy: no-referrer, and under that policy a browser sends
// "Origin: null" even on a same-origin form post, so "null" passes only together with Sec-Fetch-Site: same-origin.
function sameOrigin(req: Request): boolean {
  const fetchSite = req.headers.get("Sec-Fetch-Site");
  if (fetchSite !== null && fetchSite !== "same-origin") return false;
  const origin = req.headers.get("Origin");
  if (origin === null) return true;
  if (origin === `https://${new URL(req.url).host}`) return true;
  return origin === "null" && fetchSite === "same-origin";
}

function maxIdentities(env: Env): number {
  const n = Number(env.MAX_IDENTITIES_PER_IP);
  return Number.isSafeInteger(n) && n >= 1 && n <= 10_000 ? n : DEFAULT_MAX_IDENTITIES;
}

async function sha256Hex(s: string): Promise<string> {
  const d = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s)));
  return Array.from(d, (b) => b.toString(16).padStart(2, "0")).join("");
}

// ---- sending ----

// One plain-text email through SendGrid. Throws on a missing key, a network failure or a non-2xx answer; no message it
// throws ever carries the address or the code.
export async function sendCode(env: Env, to: string, code: string, siteName: string): Promise<void> {
  if (!env.SENDGRID_API_KEY) throw new Error("sendgrid key not set");
  let r: Response;
  try {
    r = await fetch("https://api.sendgrid.com/v3/mail/send", {
      method: "POST",
      headers: { Authorization: `Bearer ${env.SENDGRID_API_KEY}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        personalizations: [{ to: [{ email: to }] }],
        from: { email: "noreply@mail.saylor.org", name: siteName },
        subject: `Your ${siteName} backup sign-in code`,
        content: [{ type: "text/plain", value: `Your sign-in code is ${code}. It expires in 10 minutes. If you didn't ask for it, ignore this email.` }],
      }),
    });
  } catch {
    throw new Error("sendgrid request failed");
  }
  await r.body?.cancel();
  if (!r.ok) throw new Error(`sendgrid send failed: ${r.status}`);
}

// The background half of a code request: looks the address up, decides whether to send (Learn: always; Degrees: only to
// a rostered address, and not when the lookup can't answer), counts the site's send ceiling and then the address's
// limit (in that order, so a flood that hits the ceiling doesn't use up students' own allowance), then issues and sends
// a code. Runs after the response has gone (waitUntil), so no address takes longer to answer than another. Never throws.
async function issueAndSend(env: Env, site: Site, to: string): Promise<void> {
  try {
    const r = await lookup(env, site, "email", to);
    if (site === "degrees" && (r === "no-roster" || !r.degrees?.length)) return;
    const hash = r !== "no-roster" ? r.hash : await identHash(env.ROSTER_PEPPER!, "email", to);
    if (!(await guardCall<{ ok: boolean }>(env, `send:${site}`, "hit", { limits: SEND_LIMITS })).ok) {
      console.error(`sign-in code send ceiling reached for ${site}`);
      return;
    }
    const name = `code:${site}:${hash}`;
    if (!(await guardCall<{ ok: boolean }>(env, name, "hit", { limits: ADDRESS_LIMITS })).ok) return;
    const { code } = await guardCall<{ code: string }>(env, name, "code/issue", {});
    await sendCode(env, to, code, SITE_NAMES[site]);
  } catch (e) {
    console.error(`sign-in code send failed for ${site}:`, typeName(e));
  }
}

// ---- sessions ----

export interface StartOpts { ip: string; next: string; pick?: number }

// Looks the identity up and starts a session (a 302 to `next` with the cookie), or says why it can't:
//   "no-match"  Degrees, no account under this identity (or `pick` names one that isn't listed while only one is);
//   "pick"      Degrees, several accounts and no listed `pick`.
// With no roster, Learn signs in with no courses (r: "none") and Degrees answers with the unavailable page, so
// "no-roster" isn't returned today; it stays in the type for callers written against it. Past MAX_IDENTITIES_PER_IP
// distinct identities from one IP in an hour, the answer is the slow-down page. Throws when SESSION_SECRET or
// ROSTER_PEPPER is unset, or when the guard can't be reached: the caller turns that into the unavailable page.
export async function startSession(
  env: Env, site: Site, method: Method, email: string | null, nsdc: string | null, now: number, opts: StartOpts,
): Promise<Response | "pick" | "no-match" | "no-roster"> {
  const kind = email !== null ? "email" : "nsdc";
  const value = email ?? nsdc ?? "";
  const r = await lookup(env, site, kind, value);
  if (r === "no-roster") {
    if (site === "degrees") return unavailablePage(site, UNAVAILABLE);
    if (!env.ROSTER_PEPPER) throw new Error("roster pepper not set");
    return finishSession(env, site, method, { rosterId: "none", hash: await identHash(env.ROSTER_PEPPER, kind, value), learn: { c: [] } }, now, opts);
  }
  return finishSession(env, site, method, r, now, opts);
}

async function finishSession(
  env: Env, site: Site, method: Method, r: LookupResult, now: number, opts: StartOpts,
): Promise<Response | "pick" | "no-match"> {
  let s: Omit<Session, "exp">;
  if (site === "learn") {
    s = { site, m: method, id: r.hash, c: r.learn?.c ?? [], r: r.rosterId };
  } else {
    const accounts = r.degrees ?? [];
    if (!accounts.length) return "no-match";
    const a = opts.pick !== undefined ? accounts.find((x) => x.u === opts.pick) : accounts.length === 1 ? accounts[0] : undefined;
    if (!a) return accounts.length > 1 ? "pick" : "no-match";
    s = { site, m: method, id: r.hash, u: a.u, f: a.f, c: a.c, r: r.rosterId };
  }
  const d = await guardCall<{ ok: boolean }>(env, `ip:${site}:${opts.ip}`, "distinct", { value: r.hash, max: maxIdentities(env), window: IDENTITY_WINDOW });
  if (!d.ok) return slowDownPage(site, IDENTITY_WINDOW);
  const cookie = await issueSession(env, s, now);
  return new Response(null, { status: 302, headers: { Location: safeNext(opts.next), "Set-Cookie": cookie, ...NO_STORE } });
}

// ---- pick tokens (Degrees, one address with several accounts) ----
// "<method>.<emailhash>.<exp>.<sig>", sig = sign(SESSION_SECRET, "pick:<method>:<emailhash>:<exp>"). Good for PICK_TTL
// seconds, once. The method is carried so a Google sign-in (Task 11) can use the same picker; the session gets it.

async function pickToken(secret: string, method: Method, hash: string, now: number): Promise<string> {
  const exp = String(now + PICK_TTL);
  return `${method}.${hash}.${exp}.${await sign(secret, `pick:${method}:${hash}:${exp}`)}`;
}

// The method and hash a genuine, unexpired token carries, or null. Doesn't use the token up.
async function readPickToken(secret: string, token: string, now: number): Promise<{ method: Method; hash: string } | null> {
  const m = /^([a-z]{1,16})\.([0-9a-f]{64})\.(\d{1,15})\.([A-Za-z0-9]{1,64})$/.exec(token);
  if (!m || !(METHODS as readonly string[]).includes(m[1])) return null;
  if (!timingSafeEqual(await sign(secret, `pick:${m[1]}:${m[2]}:${m[3]}`), m[4])) return null;
  if (Number(m[3]) <= now) return null;
  return { method: m[1] as Method, hash: m[2] };
}

// The picker for an address that startSession answered "pick" for. Exported for the Google sign-in (Task 11).
export async function pickPage(env: Env, site: Site, method: Method, hash: string, next: string, now: number): Promise<Response> {
  const r = await lookupHash(env, site, "email", hash);
  if (r === "no-roster" || !r.degrees || r.degrees.length < 2) return unavailablePage(site, UNAVAILABLE);
  const accounts = r.degrees.map((a) => ({ u: a.u, f: a.f }));
  return pickAccountPage(site, next, accounts, await pickToken(env.SESSION_SECRET!, method, hash, now));
}

// ---- Google (spec 4.1): OpenID Connect, authorization code with PKCE ----
// The state cookie holds {s: state, v: PKCE verifier, n: next, e: expiry} as base64url JSON, signed with SESSION_SECRET over
// "oidc:" + payload so no other token signed with that secret can pass as one. SameSite=Lax so the browser sends it on
// Google's top-level redirect back. Never log the code, a token, the token response or the email: failures are logged by
// a fixed phrase and the error's type name (or the token endpoint's HTTP status) only.

const OIDC_COOKIE = "__Host-backup_oidc";
const OIDC_TTL = 600;
const OIDC_DOMAIN = "oidc:";
const GOOGLE_AUTH = "https://accounts.google.com/o/oauth2/v2/auth";
const GOOGLE_TOKEN = "https://oauth2.googleapis.com/token";
const GOOGLE_ISSUERS = new Set(["https://accounts.google.com", "accounts.google.com"]);
const MAX_TOKEN_RESPONSE = 65_536;
const clearOidc = () => `${OIDC_COOKIE}=; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=0`;

const b64urlBytes = (b: Uint8Array) => btoa(String.fromCharCode(...b)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const b64urlText = (s: string) => b64urlBytes(new TextEncoder().encode(s));
function unB64urlText(s: string): string {
  const bin = atob(s.replace(/-/g, "+").replace(/_/g, "/"));
  return new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(Uint8Array.from(bin, (c) => c.charCodeAt(0)));
}
const randomB64url = (n: number) => b64urlBytes(crypto.getRandomValues(new Uint8Array(n)));
const callbackUrl = (req: Request) => `https://${new URL(req.url).host}${GOOGLE_CALLBACK}`;

// The response with one more Set-Cookie header (pages are built here, so their headers are mutable).
function withCookie(res: Response, cookie: string): Response {
  const out = new Response(res.body, res);
  out.headers.append("Set-Cookie", cookie);
  return out;
}

async function googleStart(req: Request, env: Env, site: Site, now: number): Promise<Response> {
  const next = safeNext(new URL(req.url).searchParams.get("next"));
  if (!googleEnabled(env)) return signInPage(site, next, undefined, false);
  const state = randomB64url(16), verifier = randomB64url(32);
  const challenge = b64urlBytes(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier))));
  const payload = b64urlText(JSON.stringify({ s: state, v: verifier, n: next, e: now + OIDC_TTL }));
  const cookie = `${OIDC_COOKIE}=${payload}.${await sign(env.SESSION_SECRET!, OIDC_DOMAIN + payload)}; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=${OIDC_TTL}`;
  const q = new URLSearchParams({
    client_id: env.GOOGLE_CLIENT_ID!, redirect_uri: callbackUrl(req), response_type: "code", scope: "openid email profile",
    state, code_challenge: challenge, code_challenge_method: "S256", prompt: "select_account",
  });
  return new Response(null, { status: 302, headers: { Location: `${GOOGLE_AUTH}?${q}`, "Set-Cookie": cookie, ...NO_STORE } });
}

// The state cookie's contents when its signature is good and it hasn't expired, else null.
async function readOidc(req: Request, secret: string, now: number): Promise<{ s: string; v: string; n: string } | null> {
  const m = new RegExp(`(?:^|;\\s*)${OIDC_COOKIE}=([A-Za-z0-9_-]{1,2048})\\.([A-Za-z0-9]{1,64})(?:;|$)`).exec(req.headers.get("Cookie") ?? "");
  if (!m || !timingSafeEqual(await sign(secret, OIDC_DOMAIN + m[1]), m[2])) return null;
  try {
    const o = JSON.parse(unB64urlText(m[1])) as Record<string, unknown>;
    if (typeof o.s !== "string" || typeof o.v !== "string" || typeof o.n !== "string" || typeof o.e !== "number" || o.e <= now) return null;
    return { s: o.s, v: o.v, n: o.n };
  } catch {
    return null;
  }
}

// The verified email in an id_token payload, or null. The token came straight from Google's token endpoint over TLS, so its
// signature isn't re-checked (OIDC Core 3.1.3.7); the claims are.
export function googleEmail(idToken: unknown, clientId: string, now: number): string | null {
  if (typeof idToken !== "string") return null;
  const parts = idToken.split(".");
  if (parts.length !== 3) return null;
  let c: Record<string, unknown>;
  try {
    const o: unknown = JSON.parse(unB64urlText(parts[1]));
    if (typeof o !== "object" || o === null || Array.isArray(o)) return null;
    c = o as Record<string, unknown>;
  } catch {
    return null;
  }
  if (typeof c.iss !== "string" || !GOOGLE_ISSUERS.has(c.iss)) return null;
  const audOk = c.aud === clientId || (Array.isArray(c.aud) && c.aud.includes(clientId) && c.azp === clientId);
  if (!audOk) return null;
  if (typeof c.exp !== "number" || !(c.exp > now)) return null;
  if (c.email_verified !== true) return null;
  if (typeof c.email !== "string" || !c.email.trim() || c.email.length > MAX_EMAIL) return null;
  return c.email;
}

// The id_token from the token endpoint, or null (logged by type or status only).
async function exchangeCode(env: Env, req: Request, code: string, verifier: string): Promise<unknown> {
  let r: Response;
  try {
    r = await fetch(GOOGLE_TOKEN, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
      body: new URLSearchParams({
        code, code_verifier: verifier, client_id: env.GOOGLE_CLIENT_ID!, client_secret: env.GOOGLE_CLIENT_SECRET!,
        redirect_uri: callbackUrl(req), grant_type: "authorization_code",
      }),
    });
  } catch (e) {
    console.error("google token request failed:", typeName(e));
    return null;
  }
  if (!r.ok) {
    await r.body?.cancel();
    console.error(`google token request refused: ${r.status}`);
    return null;
  }
  try {
    const text = await r.text();
    if (text.length > MAX_TOKEN_RESPONSE) throw new RangeError("token response too large");
    const o: unknown = JSON.parse(text);
    return typeof o === "object" && o !== null ? (o as Record<string, unknown>).id_token : null;
  } catch (e) {
    console.error("google token response unreadable:", typeName(e));
    return null;
  }
}

async function googleCallback(req: Request, env: Env, site: Site, now: number): Promise<Response> {
  const google = googleEnabled(env);
  if (!google) return withCookie(signInPage(site, "/", undefined, false), clearOidc());
  try {
    const ip = clientIp(req);
    if (!(await guardCall<{ ok: boolean }>(env, `ip:${site}:${ip}`, "hit", { limits: VERIFY_LIMITS })).ok)
      return withCookie(slowDownPage(site, 600), clearOidc());
    const q = new URL(req.url).searchParams;
    const o = await readOidc(req, env.SESSION_SECRET!, now);
    const state = q.get("state") ?? "", code = q.get("code") ?? "";
    if (!o || !state || !timingSafeEqual(o.s, state)) return withCookie(signInPage(site, "/", GOOGLE_FAILED, google), clearOidc());
    const next = safeNext(o.n);
    if (!code || code.length > 2048) return withCookie(signInPage(site, next, GOOGLE_FAILED, google), clearOidc());
    const email = googleEmail(await exchangeCode(env, req, code, o.v), env.GOOGLE_CLIENT_ID!, now);
    if (!email) return withCookie(signInPage(site, next, GOOGLE_FAILED, google), clearOidc());
    const r = await startSession(env, site, "google", email, null, now, { ip, next });
    let res: Response;
    if (r instanceof Response) res = r;
    else if (r === "pick") res = await pickPage(env, site, "google", await identHash(env.ROSTER_PEPPER!, "email", email), next, now);
    else if (r === "no-match") res = googleNoMatchPage();
    else res = unavailablePage(site, UNAVAILABLE);
    return withCookie(res, clearOidc());
  } catch (e) {
    console.error(`google sign-in failed for ${site}:`, typeName(e));
    return withCookie(unavailablePage(site, UNAVAILABLE), clearOidc());
  }
}

// ---- endpoints ----

// The urlencoded form, or null once the body passes MAX_BODY bytes. Read as a stream and stopped there, so a huge or
// endless body (chunked, no Content-Length) is never buffered whole.
export async function readForm(req: Request): Promise<((k: string) => string) | null> {
  const len = Number(req.headers.get("Content-Length") ?? "0");
  if (!Number.isFinite(len) || len > MAX_BODY) return null;
  const chunks: Uint8Array[] = [];
  let total = 0;
  if (req.body) {
    const reader = req.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > MAX_BODY) { await reader.cancel(); return null; }
      chunks.push(value);
    }
  }
  const buf = new Uint8Array(total);
  let at = 0;
  for (const c of chunks) { buf.set(c, at); at += c.byteLength; }
  const f = new URLSearchParams(new TextDecoder().decode(buf));
  return (k) => f.get(k) ?? "";
}

// The sign-in endpoints, or null for a path this module doesn't own. `ctx.waitUntil` runs the code send after the
// response, so /email answers in the same time for every address.
export async function handleSignin(
  req: Request, env: Env, site: Site, now: number, ctx: { waitUntil(p: Promise<unknown>): void },
): Promise<Response | null> {
  const path = new URL(req.url).pathname;
  if (path === SIGNOUT_PATH) {
    if (req.method !== "GET" && req.method !== "HEAD") return new Response(null, { status: 405, headers: { Allow: "GET", ...NO_STORE } });
    return new Response(null, { status: 302, headers: { Location: "/", "Set-Cookie": clearSession(), ...NO_STORE } });
  }
  if (path === GOOGLE_PATH) {
    if (req.method !== "GET" && req.method !== "HEAD") return new Response(null, { status: 405, headers: { Allow: "GET, HEAD", ...NO_STORE } });
    if (!env.SESSION_SECRET || !env.ROSTER_PEPPER) return unavailablePage(site, UNAVAILABLE);
    return googleStart(req, env, site, now);
  }
  if (path === GOOGLE_CALLBACK) {
    // Every exit from the callback clears the state cookie, whatever the outcome.
    if (req.method !== "GET") return new Response(null, { status: 405, headers: { Allow: "GET", "Set-Cookie": clearOidc(), ...NO_STORE } });
    if (!env.SESSION_SECRET || !env.ROSTER_PEPPER) return withCookie(unavailablePage(site, UNAVAILABLE), clearOidc());
    return googleCallback(req, env, site, now);
  }
  if (!POST_PATHS.has(path)) return null;
  if (req.method !== "POST") return new Response(null, { status: 405, headers: { Allow: "POST", ...NO_STORE } });
  if (!sameOrigin(req)) return plain(403, "Forbidden");
  if (!env.SESSION_SECRET || !env.ROSTER_PEPPER) return unavailablePage(site, UNAVAILABLE);
  const google = googleEnabled(env);
  try {
    const ip = clientIp(req);
    // Every post counts against the IP before anything about it is checked.
    const limits = path === EMAIL_PATH ? IP_LIMITS : VERIFY_LIMITS;
    if (!(await guardCall<{ ok: boolean }>(env, `ip:${site}:${ip}`, "hit", { limits })).ok) return slowDownPage(site, 600);
    const field = await readForm(req);
    if (!field) return plain(413, "Request too large");
    const next = safeNext(field("next"));

    if (path === EMAIL_PATH) {
      const addr = parseEmail(field("email"));
      if (!addr) return signInPage(site, next, BAD_EMAIL, google);
      if (isThrowaway(addr.domain)) return signInPage(site, next, THROWAWAY, google);
      // Degrees can't let anyone in without a roster, so it says so up front. This is a fact about the site, not the
      // address: a per-address lookup failure (one bad shard) still gets the same page as everyone else.
      if (site === "degrees" && !(await rosterInForce(env, site))) return unavailablePage(site, UNAVAILABLE);
      ctx.waitUntil(issueAndSend(env, site, addr.address));
      return checkEmailPage(site, next, addr.address);
    }

    if (path === CODE_PATH) {
      const addr = parseEmail(field("email"));
      if (!addr) return signInPage(site, next, BAD_EMAIL, google);
      const hash = await identHash(env.ROSTER_PEPPER, "email", addr.address);
      const v = await guardCall<{ ok: boolean }>(env, `code:${site}:${hash}`, "code/verify", { code: field("code").trim() });
      if (!v.ok) return checkEmailPage(site, next, addr.address, BAD_CODE);
      const r = await startSession(env, site, "email", addr.address, null, now, { ip, next });
      if (r instanceof Response) return r;
      if (r === "pick") return pickPage(env, site, "email", hash, next, now);
      if (r === "no-match") return signInPage(site, next, NO_ACCOUNT, google);
      return unavailablePage(site, UNAVAILABLE);
    }

    // PICK_PATH: Degrees only (Learn has nothing to pick).
    const token = field("token");
    const t = site === "degrees" ? await readPickToken(env.SESSION_SECRET, token, now) : null;
    const u = /^\d{1,15}$/.test(field("u")) ? Number(field("u")) : NaN;
    if (!t || !Number.isSafeInteger(u) || u <= 0) return signInPage(site, next, PICK_EXPIRED, google);
    const r = await lookupHash(env, site, "email", t.hash);
    if (r === "no-roster") return unavailablePage(site, UNAVAILABLE);
    if (!r.degrees?.some((a) => a.u === u)) return signInPage(site, next, PICK_EXPIRED, google);   // the token isn't used up
    if (!(await guardCall<{ first: boolean }>(env, `pick:${site}:${await sha256Hex(token)}`, "once", { ttl: PICK_TTL })).first)
      return signInPage(site, next, PICK_EXPIRED, google);
    const s = await finishSession(env, site, t.method, r, now, { ip, next, pick: u });
    return s instanceof Response ? s : signInPage(site, next, PICK_EXPIRED, google);
  } catch (e) {
    console.error(`sign-in failed for ${site}:`, typeName(e));
    return unavailablePage(site, UNAVAILABLE);
  }
}
