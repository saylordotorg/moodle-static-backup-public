import { cachedGet } from "./kvcache";
import { effectiveMode, initialState } from "./state";
import type { Drill, Env, Override, Site, SiteState } from "./types";

// The public status endpoint (Tom, 2026-10-28). The main site, saylor.org, reads it to decide whether to show a banner while
// learn or degrees is on its backup copy. It is answered before anything else in route.ts, on every host and in every mode,
// so it works with Moodle down, with no copy built, and on the Worker's own workers.dev address, where no production route
// exists. It never reaches Moodle, never reads sessions or cookies, and says nothing but the two modes.
export const STATUS_PATH = "/_backup/status.json";
const ALLOW = "GET, HEAD, OPTIONS";
// On every status answer: never indexed, and never sniffed into another content type.
const HARDEN = { "X-Robots-Tag": "noindex", "X-Content-Type-Options": "nosniff" };
// Only the main site's own pages may read the answer from a browser. Anyone else (curl, a monitor) needs no CORS header.
const ALLOWED_ORIGINS = ["https://saylor.org", "https://www.saylor.org"];

export type PublicMode = "normal" | "backup";
export interface PublicStatus { learn: PublicMode; degrees: PublicMode }

export const isStatusPath = (pathname: string): boolean => pathname === STATUS_PATH;

// The same inputs route.ts feeds effectiveMode, read the same way (cachedGet, so a minute's polling never costs a KV read per
// request). A missing or not-an-object state is the initial state, which is "normal". Each site is read on its own: an error
// (a failed KV read, a stored value that can't be parsed) makes only that site "normal", logs the error type only (never a
// message or a value), and marks the answer as degraded. A KV outage fails both reads, so both come out "normal".
async function modeFor(env: Env, site: Site, now: number): Promise<{ mode: PublicMode; ok: boolean }> {
  try {
    const [st, ov, dr] = await Promise.all(["state", "override", "drill"].map((k) => cachedGet(env.STATE, `${site}:${k}`)));
    const parsedState: unknown = st ? JSON.parse(st) : null;
    const state = (parsedState && typeof parsedState === "object" ? parsedState : initialState(0)) as SiteState;
    const parsedDrill: unknown = dr ? JSON.parse(dr) : null;
    const drill = (parsedDrill && typeof parsedDrill === "object" ? parsedDrill : null) as Drill | null;
    return { mode: effectiveMode(state, (ov ?? "auto") as Override, drill, now) === "failover" ? "backup" : "normal", ok: true };
  } catch (e) {
    // Fail quiet: a banner that can't be sure stays hidden.
    console.error(`status endpoint: could not read ${site} state:`, e instanceof Error ? e.name : typeof e);
    return { mode: "normal", ok: false };
  }
}

// `ok` is false when any site's read failed: the answer is still the contract's JSON, but it is cached for only 10 seconds.
export async function readStatus(env: Env, now: number): Promise<{ status: PublicStatus; ok: boolean }> {
  const [learn, degrees] = await Promise.all([modeFor(env, "learn", now), modeFor(env, "degrees", now)]);
  return { status: { learn: learn.mode, degrees: degrees.mode }, ok: learn.ok && degrees.ok };
}

// ACAO only for the two saylor.org origins, and Vary: Origin on every answer so a shared cache keeps the variants apart.
function corsHeaders(req: Request): Record<string, string> {
  const origin = req.headers.get("Origin");
  const h: Record<string, string> = { "Vary": "Origin" };
  if (origin !== null && ALLOWED_ORIGINS.includes(origin)) h["Access-Control-Allow-Origin"] = origin;
  return h;
}

export async function handleStatus(req: Request, env: Env, now: number): Promise<Response> {
  const cors = corsHeaders(req);
  if (req.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: { ...cors, "Access-Control-Allow-Methods": ALLOW, "Access-Control-Max-Age": "600",
      "Cache-Control": "public, max-age=60", ...HARDEN } });
  }
  if (req.method !== "GET" && req.method !== "HEAD") {
    return new Response("Method Not Allowed", { status: 405, headers: { ...cors, "Allow": ALLOW, "Content-Type": "text/plain; charset=utf-8",
      "Cache-Control": "no-store", ...HARDEN } });
  }
  const { status, ok } = await readStatus(env, now);
  return new Response(req.method === "HEAD" ? null : JSON.stringify(status), { status: 200, headers: { ...cors, "Content-Type": "application/json",
    "Cache-Control": ok ? "public, max-age=60" : "public, max-age=10", ...HARDEN } });
}

// Any other path on a host that isn't one of ours (in practice the workers.dev address). Plain, with nothing in it, and never
// sent on to an origin: on workers.dev the Worker's own hostname is the only thing a fetch could reach, which is itself.
export function notFound(): Response {
  return new Response("Not found", { status: 404, headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store", "X-Robots-Tag": "noindex" } });
}
