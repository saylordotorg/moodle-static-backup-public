import type { Env } from "./types";
const enc = new TextEncoder();
export async function sign(secret: string, data: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", key, enc.encode(data));
  return btoa(String.fromCharCode(...new Uint8Array(sig))).replace(/[+/=]/g, "");
}
// The path as the admin bypass and staff links are matched: repeated slashes folded and a trailing slash dropped, so a
// mangled link ("/_backup//bypass", "/_backup/staff/") is still answered by the Worker, never sent on with its token.
export const linkPath = (p: string) => p.replace(/\/{2,}/g, "/").replace(/(.)\/$/, "$1");
// Constant-time string comparison: the length check is the only early exit, then every character is compared.
export function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}
// The Worker's own minute probe (health.ts) carries this header so the Worker hands it straight to the origin. The value
// is derived from BYPASS_SECRET, so no extra secret has to be set, and rotating the bypass secret rotates it too.
export const PROBE_HEADER = "X-Backup-Probe";
export async function probeToken(env: Partial<Pick<Env, "BYPASS_SECRET">>): Promise<string | null> {
  return env.BYPASS_SECRET ? sign(env.BYPASS_SECRET, "origin-probe") : null;
}
export async function isOriginProbe(req: Request, env: Env): Promise<boolean> {
  const got = req.headers.get(PROBE_HEADER);
  if (got === null) return false;   // checked first so ordinary requests never pay for the HMAC
  const want = await probeToken(env);
  return want !== null && timingSafeEqual(got, want);
}
export async function issueBypassCookie(env: Env, now: number): Promise<string> {
  const exp = now + 8 * 3600;
  return `bk_bypass=${exp}.${await sign(env.BYPASS_SECRET, String(exp))}; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=28800`;
}
export async function hasValidBypass(req: Request, env: Env, now: number): Promise<boolean> {
  if (!env.BYPASS_SECRET) return false;   // secret not set yet: nothing can be signed with it, so no cookie is honored
  const m = (req.headers.get("Cookie") ?? "").match(/(?:^|;\s*)bk_bypass=(\d+)\.([A-Za-z0-9]+)/);
  if (!m || Number(m[1]) < now) return false;
  return timingSafeEqual(await sign(env.BYPASS_SECRET, m[1]), m[2]);
}
