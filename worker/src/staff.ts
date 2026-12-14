import { linkPath, sign, timingSafeEqual } from "./bypass";
import type { Env } from "./types";

// Staff copy access: lets Saylor staff view the whole backup copy (every course, urlmap.json) during failover, without a
// student sign-in. Two ways in, both derived from BYPASS_SECRET so no extra secret has to be set: the link below (sets a
// cookie) and a header (for the check tool). The cookie signs "staff:" + exp, so a bypass cookie (which signs only exp)
// can't be turned into a staff cookie and the other way round.
export const STAFF_HEADER = "X-Backup-Staff";

export async function staffToken(env: Partial<Pick<Env, "BYPASS_SECRET">>): Promise<string | null> {
  return env.BYPASS_SECRET ? sign(env.BYPASS_SECRET, "staff-copy") : null;
}

export async function issueStaffCookie(env: Env, now: number): Promise<string> {
  const exp = now + 8 * 3600;
  return `bk_staff=${exp}.${await sign(env.BYPASS_SECRET, `staff:${exp}`)}; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=28800`;
}

export async function isStaff(req: Request, env: Env, now: number): Promise<boolean> {
  if (!env.BYPASS_SECRET) return false;   // secret not set yet: nothing can be signed with it, so nothing is honored
  const got = req.headers.get(STAFF_HEADER);
  if (got !== null) {
    const want = await staffToken(env);
    if (want !== null && timingSafeEqual(got, want)) return true;
  }
  const m = (req.headers.get("Cookie") ?? "").match(/(?:^|;\s*)bk_staff=(\d+)\.([A-Za-z0-9]+)/);
  if (!m || Number(m[1]) < now) return false;
  return timingSafeEqual(await sign(env.BYPASS_SECRET, `staff:${m[1]}`), m[2]);
}

// GET /_backup/staff?token=<BYPASS_SECRET>: the same checks and headers as the admin bypass link (route.ts). Route.ts
// calls this in every mode before anything else, because the token is BYPASS_SECRET itself and must never be sent on to
// Moodle: so every method on this path is answered here (anything but GET or HEAD is a 405). Null for any other path.
// Outside failover the cookie does nothing (normal mode strips it before Moodle), so setting it there is harmless.
export async function handleStaffLink(req: Request, env: Env, now: number): Promise<Response | null> {
  const url = new URL(req.url);
  if (linkPath(url.pathname) !== "/_backup/staff") return null;
  // Never cached, and the token URL is never sent on as a Referer.
  const headers = { "Cache-Control": "no-store", "Referrer-Policy": "no-referrer", "X-Robots-Tag": "noindex" };
  if (req.method !== "GET" && req.method !== "HEAD") return new Response(null, { status: 405, headers: { ...headers, Allow: "GET, HEAD" } });
  const token = url.searchParams.get("token");
  if (!env.BYPASS_SECRET || token === null || !timingSafeEqual(token, env.BYPASS_SECRET)) return new Response("Forbidden", { status: 403, headers });
  return new Response(null, { status: 302, headers: { ...headers, Location: "/", "Set-Cookie": await issueStaffCookie(env, now) } });
}
