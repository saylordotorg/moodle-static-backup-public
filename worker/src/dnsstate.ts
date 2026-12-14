// DnsState: the DNS switcher's own record of what it has done, one object per target (idFromName("learn" | "degrees" | "test" | "test-degrees"), the last two being the test hostnames' records), reached with
// dns.ts. It is a Durable Object, not KV, because the switcher decides whether a record was changed by hand by comparing it with
// what the switcher last set, and KV is eventually consistent (a read a minute after a write can still return the old value), which
// would make the switcher mistake its own change for a hand edit and never put the record back. A Durable Object is read after write.
//
//   last     { proxied, at }  the state the switcher last set, or last saw the record in when it matched what it wanted
//   intent   { proxied, at }  written BEFORE a change is sent: the change may have gone through even if the answer was lost
//   want     { proxied, since } the state the switcher wants and the first minute it wanted it (the wait before proxying, dns.ts)
//   alerted  "<kind>:<epoch>" the last DNS alert, so a problem isn't alerted every minute
//
// GET answers the whole ledger; POST { put, del } applies a change and answers the new ledger. POST /claim { kind, now, window } is the
// once-per-window alert marker in one step: it answers { claimed: true } to the first caller and false to the rest until the window
// has passed (a Durable Object runs one request at a time through its storage reads and writes, so callers in different isolates
// can't both win). Only those four keys are ever kept, and a body that isn't a plain object of them is refused. Nothing in it is
// secret: no token, no address, no record content.
const KEYS = ["last", "intent", "want", "alerted"] as const;
type Key = (typeof KEYS)[number];

export class DnsState {
  constructor(private state: DurableObjectState) {}

  async fetch(req: Request): Promise<Response> {
    if (new URL(req.url).pathname === "/claim") return this.claim(req);
    if (req.method === "POST") {
      let change: { put?: Record<string, unknown>; del?: unknown };
      try { change = (await req.json()) as typeof change; } catch { return new Response(null, { status: 400 }); }
      const put = change?.put ?? {}, del = Array.isArray(change?.del) ? change.del : [];
      if (typeof put !== "object" || put === null || Array.isArray(put)) return new Response(null, { status: 400 });
      const isKey = (k: unknown): k is Key => KEYS.includes(k as Key);
      if (!Object.keys(put).every(isKey) || !del.every(isKey)) return new Response(null, { status: 400 });
      if (Object.keys(put).length) await this.state.storage.put(put);
      if (del.length) await this.state.storage.delete(del as string[]);
    } else if (req.method !== "GET") {
      return new Response(null, { status: 405 });
    }
    return Response.json(Object.fromEntries(await this.state.storage.list()));
  }

  // The alert marker is "<kind>:<epoch>". The same kind inside the window is held back; a different kind or a later window is a new alert.
  private async claim(req: Request): Promise<Response> {
    if (req.method !== "POST") return new Response(null, { status: 405 });
    let b: { kind?: unknown; now?: unknown; window?: unknown };
    try { b = (await req.json()) as typeof b; } catch { return new Response(null, { status: 400 }); }
    const { kind, now, window } = b ?? {};
    if (typeof kind !== "string" || !/^[a-z_]{1,64}$/.test(kind) || !Number.isSafeInteger(now) || !Number.isSafeInteger(window) || (window as number) < 1)
      return new Response(null, { status: 400 });
    const [k, t] = (((await this.state.storage.get("alerted")) as string | undefined) ?? "").split(":");
    if (k === kind && Number.isFinite(Number(t)) && (now as number) - Number(t) < (window as number)) return Response.json({ claimed: false });
    await this.state.storage.put("alerted", `${kind}:${now}`);
    return Response.json({ claimed: true });
  }
}
