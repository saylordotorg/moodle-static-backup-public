import type { Env, Site, UrlMap } from "./types";
// `cacheable` is set only for /_backup/files/ links (content-addressed, safe to keep in the browser). Files reached
// through Moodle URLs are not marked, so they are sent no-store and don't outlive the failover after failback.
export type Target = { kind: "key"; key: string; status?: number } | { kind: "redirect"; location: string } | { kind: "file"; hash: string; name: string; cacheable?: true };

const CATALOG = new Set(["/", "/index.php", "/my", "/my/", "/my/index.php", "/login/index.php", "/course/index.php"]);
const NOTFOUND: Target = { kind: "key", key: "notfound.html", status: 404 };

// The map comes from JSON.parse, so every lookup table inherits from Object.prototype. Object.hasOwn keeps
// "constructor", "__proto__", "toString" and friends from resolving to a function (same guard as siteForHost).
function own<T>(table: Record<string, T>, key: string): T | undefined {
  return Object.hasOwn(table, key) ? table[key] : undefined;
}

export function resolve(url: URL, map: UrlMap): Target {
  let path: string;
  try { path = decodeURIComponent(url.pathname); } catch { return NOTFOUND; }   // malformed %-escape
  // Defense in depth: no decoded ".." segment ever reaches a key (an encoded %2e%2e or %2F survives URL normalisation).
  if (path.split("/").includes("..")) return NOTFOUND;
  const id = url.searchParams.get("id") ?? "";
  if (CATALOG.has(path)) return { kind: "key", key: "index.html" };
  if (path === "/_backup/offline.html") return { kind: "key", key: "notfound.html" };   // build links unresolved files here (not a 404)
  if (path.startsWith("/_backup/assets/")) return { kind: "key", key: path.slice("/_backup/".length) };
  // The current build's map, for `static-backup check`. It holds only included-course ids and file hashes, no secrets. Only
  // staff get it: in failover (access.ts) and on the preview host, never with a share link (share.ts shareTarget).
  if (path === "/_backup/urlmap.json") return { kind: "key", key: "urlmap.json" };
  const fm = path.match(/^\/_backup\/files\/([0-9a-f]+)\/(.+)$/);
  if (fm) return { kind: "file", hash: fm[1], name: fm[2], cacheable: true };
  if (path === "/course/view.php") {
    const key = own(map.courses, id);
    return key ? { kind: "key", key } : NOTFOUND;
  }
  const short = path.match(/^\/course\/([^/]+)\/?$/);
  if (short) {
    const cid = own(map.shortnames, short[1].toLowerCase());
    return cid !== undefined ? { kind: "key", key: `course/${cid}.html` } : NOTFOUND;
  }
  const mod = path.match(/^\/mod\/([a-z0-9_]+)\/view\.php$/);
  if (mod) {
    const cm = own(map.cms, id);
    if (!cm) return NOTFOUND;
    if (cm.kind === "page" || cm.kind === "book") return { kind: "key", key: `cm/${id}.html` };
    if (cm.kind === "url" && cm.url) return { kind: "redirect", location: cm.url };
    if (cm.kind === "file" && cm.hash) return { kind: "file", hash: cm.hash, name: cm.name ?? "file" };
    return { kind: "key", key: `offline/${cm.course}.html` };
  }
  const pf = path.match(/^\/pluginfile\.php\/(\d+)\/([a-z_]+)\/([a-z_]+)\/(.+)$/);
  if (pf) {
    const [, ctx, comp, area, tail] = pf;
    const base = `${ctx}/${comp}/${area}`;
    const withItem = tail.match(/^(\d+)\/(.+)$/);   // <itemid or revision>/<relpath>
    const keys: string[] = [];
    if (comp === "mod_label") {
      // Moodle's label file URLs carry no itemid segment; the build stores them under itemid 0.
      keys.push(`${base}/0/${tail}`);
      if (withItem) keys.push(`${base}/0/${withItem[2]}`);   // tolerate an explicit itemid too
    } else if (withItem) {
      // Only mod_book keys on the itemid (chapter id); elsewhere that segment is a revision number.
      keys.push(`${base}/${comp === "mod_book" ? withItem[1] : "0"}/${withItem[2]}`);
    }
    for (const key of keys) {
      const hash = own(map.pluginfiles, key);
      if (hash) return { kind: "file", hash, name: key.split("/").pop() ?? "file" };
    }
    return NOTFOUND;
  }
  return NOTFOUND;
}

// One isolate keeps each build's map for 5 minutes. Each request that misses the cache does its own read: sharing one
// in-flight read across requests would make the waiting requests resume inside the request that started it, which the
// Workers runtime doesn't allow for their later R2 reads (handle_cross_request_promise_resolution is off at this
// compatibility date). The map is small and a miss happens once per 5 minutes per isolate, so the extra reads are cheap.
const MAP_TTL_MS = 300_000;
const cache = new Map<string, { at: number; map: UrlMap }>();

// `timeoutMs` bounds how long this caller waits (it then rejects). `keepAlive` is handed the read, so this request keeps
// it running after its response is sent (ctx.waitUntil) and the map still lands in the cache for the next request.
export async function loadUrlMap(env: Env, site: Site, buildId: string,
    opts: { timeoutMs?: number; keepAlive?: (p: Promise<unknown>) => void } = {}): Promise<UrlMap | null> {
  const k = `${site}/${buildId}`, hit = cache.get(k);
  if (hit && Date.now() - hit.at < MAP_TTL_MS) return hit.map;
  const load = (async () => {
    const obj = await env.BACKUP.get(`builds/${site}/${buildId}/urlmap.json`);
    if (!obj) return null;
    const map = (await obj.json()) as UrlMap;
    cache.set(k, { at: Date.now(), map });
    return map;
  })();
  opts.keepAlive?.(load.then(() => undefined, () => undefined));
  if (opts.timeoutMs === undefined) return load;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("urlmap load timeout")), opts.timeoutMs);
  });
  return Promise.race([load, timeout]).finally(() => clearTimeout(timer));
}

// The course a target belongs to, for the failover gate: a course id, "public" (the catalog, the 404 page, the copy's own
// assets), or null (urlmap.json, which is staff-only, and anything the map doesn't tie to a course). A content-addressed
// /_backup/files/ link can belong to several courses: the first of them in `enrolled` is returned, else the first listed.
export function courseOf(t: Target, url: URL, map: UrlMap, enrolled: readonly number[] = []): number | null | "public" {
  if (t.kind === "key") {
    if (t.key === "index.html" || t.key === "notfound.html" || t.key.startsWith("assets/")) return "public";
    const m = t.key.match(/^(course|offline)\/(\d+)\.html$/);
    if (m) return Number(m[2]);
    const cm = t.key.match(/^cm\/(\d+)\.html$/);
    if (cm) return own(map.cms, cm[1])?.course ?? null;
    return null;   // urlmap.json and any key this doesn't know
  }
  let path: string;
  try { path = decodeURIComponent(url.pathname); } catch { return null; }
  if (/^\/mod\/[a-z0-9_]+\/view\.php$/.test(path)) return own(map.cms, url.searchParams.get("id") ?? "")?.course ?? null;
  if (t.kind === "redirect") return null;
  if (t.cacheable) {
    const ids = map.hash_courses ? own(map.hash_courses, t.hash) : undefined;
    if (!Array.isArray(ids) || !ids.length) return null;
    return ids.find((id) => enrolled.includes(id)) ?? ids[0];
  }
  const pf = path.match(/^\/pluginfile\.php\/(\d+)\//);
  if (pf && map.ctx_course) return own(map.ctx_course, pf[1]) ?? null;
  return null;
}
