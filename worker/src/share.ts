// Share links for the staff preview (Tom, 2026-10-30): a link for one named person and one site, made with
// `static-backup share` (build/backupsite/share.py), that runs out on its own (30 days at most) and can be cancelled with
// `static-backup unshare <id>`. The token is base64url(JSON payload) + "." + base64url(HMAC-SHA256(staff token,
// "share:" + payload_b64)), so the CLI makes it with the staff token alone. It only ever opens the preview host's copy of
// its one site: it is never staff (isStaff never reads it) and does nothing on learn, degrees or the test hostname.
// Every request re-checks the expiry and reads `share:revoked:<id>` from KV, so a cancel holds from the next page load
// (once KV has caught up).
import { timingSafeEqual } from "./bypass";
import { staffToken } from "./staff";
import type { Env, Site, UrlMap } from "./types";
import type { Target } from "./urlmap";

// __Host-: the browser keeps it only if it is Secure, Path=/ and has no Domain, so no other saylor.org host can set it.
export const SHARE_COOKIE = "__Host-bk_share";
export const MAX_NAME = 80;
export const MAX_SHARE_SECONDS = 30 * 86400;
const MAX_TOKEN = 1024;
const SKEW = 300;   // the CLI's clock may run a little ahead of Cloudflare's
const enc = new TextEncoder();

export interface Share { id: string; site: Site; exp: number; name: string }

const b64url = (b: Uint8Array) => btoa(String.fromCharCode(...b)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const unb64url = (s: string) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));

export async function signShare(key: string, payloadB64: string): Promise<string> {
  const k = await crypto.subtle.importKey("raw", enc.encode(key), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return b64url(new Uint8Array(await crypto.subtle.sign("HMAC", k, enc.encode(`share:${payloadB64}`))));
}

// The share a token names, signed with `key` and not expired, or null. Cancellation is checked by readShare.
export async function verifyShareToken(token: string, key: string, now: number): Promise<Share | null> {
  if (token.length > MAX_TOKEN || !/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(token)) return null;
  const [payload, sig] = token.split(".");
  if (!timingSafeEqual(sig, await signShare(key, payload))) return null;
  let p: Record<string, unknown>;
  try { p = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(unb64url(payload))); } catch { return null; }
  if (!p || typeof p !== "object" || p.v !== 1) return null;
  const { id, s, e, n } = p;
  if (typeof id !== "string" || !/^[0-9a-f]{12}$/.test(id)) return null;
  if (s !== "learn" && s !== "degrees") return null;
  if (typeof e !== "number" || !Number.isInteger(e) || e <= now || e > now + MAX_SHARE_SECONDS + SKEW) return null;
  if (typeof n !== "string" || badName(n)) return null;
  return { id, site: s, exp: e, name: n };
}

// A valid share that hasn't been cancelled, or null. Keyed with the staff token, so no BYPASS_SECRET means no share.
export async function readShare(token: string, env: Env, now: number): Promise<Share | null> {
  const key = await staffToken(env);
  const share = key === null ? null : await verifyShareToken(token, key, now);
  if (!share) return null;
  try {
    return (await env.STATE.get(`share:revoked:${share.id}`)) === null ? share : null;
  } catch (e) {
    // Fails closed: a link that can't be checked against the cancel list is refused.
    console.error("share revocation check failed:", e instanceof Error ? e.name : typeof e);
    return null;
  }
}

// The name rules, the same as build/backupsite/share.py bad_name: 1 to 80 code points, not all spaces, and no control or
// format characters (Unicode Cc and Cf, such as U+200B or the U+202E that flips text).
export const badName = (n: string) => !n.trim() || [...n].length > MAX_NAME || /[\p{Cc}\p{Cf}]/u.test(n);

// What a share viewer may read of its site's copy: everything staff may, but not urlmap.json, and a file by its hash only
// when this site's map uses it (both sites' files share one R2 namespace, so a Learn link must not read a Degrees file).
// Not found otherwise.
const NOTFOUND: Target = { kind: "key", key: "notfound.html", status: 404 };
export function shareTarget(t: Target, map: UrlMap): Target {
  if (t.kind === "key" && t.key === "urlmap.json") return NOTFOUND;
  if (t.kind === "file" && t.cacheable) {
    const ids = map.hash_courses && Object.hasOwn(map.hash_courses, t.hash) ? map.hash_courses[t.hash] : undefined;
    const used = (Array.isArray(ids) && ids.length > 0) || Object.values(map.pluginfiles ?? {}).includes(t.hash);
    return used ? t : NOTFOUND;
  }
  return t;
}

export function shareCookieToken(req: Request): string | null {
  const m = (req.headers.get("Cookie") ?? "").match(/(?:^|[;,]\s*)__Host-bk_share=([A-Za-z0-9_.-]+)/);
  return m?.[1] ?? null;
}

// The site a share cookie names, unchecked: only for the copy's own stylesheet and logo, which are open to anyone.
export function shareCookieSiteUnchecked(req: Request): Site | null {
  const t = shareCookieToken(req);
  if (!t || t.length > MAX_TOKEN) return null;
  try {
    const s = JSON.parse(new TextDecoder().decode(unb64url(t.split(".")[0]))).s;
    return s === "learn" || s === "degrees" ? s : null;
  } catch { return null; }
}
