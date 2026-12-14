// The signed sign-in session cookie. Never log the cookie, the identifier hash or anything decoded from it.
import { sign, timingSafeEqual } from "./bypass";
import type { Env, Site } from "./types";
export type Method = "email" | "google" | "nsdc";
// id is the identifier hash; u and f are the Degrees user id and first name; c is the enrolled course ids (already
// ordered by the caller); r is the roster id the identity was matched against.
export interface Session { site: Site; m: Method; id: string; u?: number; f?: string; c: number[]; r: string; exp: number }
export const SESSION_COOKIE = "__Host-backup_session";
export const SESSION_TTL = 12 * 3600;
export const MAX_SESSION_COURSES = 300;   // keeps the cookie well under the browser's 4 KB limit (a longer one is silently dropped)
const MAX_FIRST_NAME = 64;                // characters, for the same reason
const MAX_COOKIE_BYTES = 4000;            // name=value; browsers drop a cookie past 4096. The 300-id cap meets this for any real course id; this is the backstop
const ATTRS = "Path=/; Secure; HttpOnly; SameSite=Lax";
const enc = new TextEncoder();
const METHODS: readonly string[] = ["email", "google", "nsdc"];
// Domain separation: the signature covers "session:" + payload, so a token signed with SESSION_SECRET for any other
// purpose can never be replayed as a session (and a session signature is no good anywhere else).
const DOMAIN = "session:";
const isId = (n: unknown): n is number => typeof n === "number" && Number.isSafeInteger(n) && n > 0;   // course ids and Moodle user ids

function toB64url(s: string): string {
  let bin = "";
  for (const b of enc.encode(s)) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
function fromB64url(s: string): string {
  const bin = atob(s.replace(/-/g, "+").replace(/_/g, "/"));
  return new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(Uint8Array.from(bin, (ch) => ch.charCodeAt(0)));
}

// The Set-Cookie value: base64url(JSON) + "." + HMAC signature. Needs SESSION_SECRET: it throws without one rather than
// ever issuing an unsigned cookie (the caller checks first).
export async function issueSession(env: Env, s: Omit<Session, "exp">, now: number): Promise<string> {
  if (!env.SESSION_SECRET) throw new Error("session secret not set");
  // Only values readSession accepts go into the cookie: one bad id must not make the whole session unreadable (a sign-in loop).
  const out: Session = { site: s.site, m: s.m, id: s.id, c: s.c.filter(isId).slice(0, MAX_SESSION_COURSES), r: s.r, exp: now + SESSION_TTL };
  if (isId(s.u)) out.u = s.u;
  if (s.f !== undefined) out.f = Array.from(s.f).slice(0, MAX_FIRST_NAME).join("");   // by code point, so a surrogate pair is never cut in half
  let payload = toB64url(JSON.stringify(out));
  // sign() returns at most 44 characters (SHA-256 as base64, before it strips =, + and /).
  while (SESSION_COOKIE.length + 1 + payload.length + 1 + 44 > MAX_COOKIE_BYTES && out.c.length > 0) {
    out.c = out.c.slice(0, Math.max(0, out.c.length - 10));   // drop from the end: the enrolled-first ordering of the kept ids is unchanged
    payload = toB64url(JSON.stringify(out));
  }
  return `${SESSION_COOKIE}=${payload}.${await sign(env.SESSION_SECRET, DOMAIN + payload)}; ${ATTRS}; Max-Age=${SESSION_TTL}`;
}

// The session in the request's cookie, or null: no secret, no cookie, bad signature, a malformed value, another site's
// session, or an expired one. Never throws.
export async function readSession(req: Request, env: Env, site: Site, now: number): Promise<Session | null> {
  try {
    if (!env.SESSION_SECRET) return null;
    const m = (req.headers.get("Cookie") ?? "").match(/(?:^|;\s*)__Host-backup_session=([A-Za-z0-9_-]+)\.([A-Za-z0-9]+)(?=;|\s|$)/);
    if (!m) return null;
    if (!timingSafeEqual(await sign(env.SESSION_SECRET, DOMAIN + m[1]), m[2])) return null;
    const v: unknown = JSON.parse(fromB64url(m[1]));
    if (typeof v !== "object" || v === null || Array.isArray(v)) return null;
    const o = v as Record<string, unknown>;
    if (o.site !== site || typeof o.m !== "string" || !METHODS.includes(o.m)) return null;
    if (typeof o.id !== "string" || typeof o.r !== "string") return null;
    if (typeof o.exp !== "number" || !Number.isFinite(o.exp) || o.exp <= now) return null;
    if (!Array.isArray(o.c) || o.c.length > MAX_SESSION_COURSES || !o.c.every(isId)) return null;
    if (o.u !== undefined && !isId(o.u)) return null;
    if (o.f !== undefined && typeof o.f !== "string") return null;
    const s: Session = { site, m: o.m as Method, id: o.id, c: o.c as number[], r: o.r, exp: o.exp };
    if (o.u !== undefined) s.u = o.u as number;
    if (o.f !== undefined) s.f = o.f as string;
    return s;
  } catch {
    return null;
  }
}

export function clearSession(): string {
  return `${SESSION_COOKIE}=; ${ATTRS}; Max-Age=0`;
}
