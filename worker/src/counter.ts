export class FailureCounter {
  constructor(private state: DurableObjectState) {}
  // Only the last full minute is ever read, so counts older than `minute - 2` are dead weight. Minutes are 8-digit
  // numbers, so key order matches numeric order; `end` is exclusive and a normal write finds nothing or one key.
  private async dropOld(minute: number): Promise<void> {
    for (const prefix of ["fail:", "ok:"]) {
      const old = await this.state.storage.list({ prefix, end: `${prefix}${minute - 2}`, limit: 128 });
      if (old.size) await this.state.storage.delete([...old.keys()]);
    }
  }

  async fetch(req: Request): Promise<Response> {
    const minute = Math.floor(Date.now() / 60000);
    const path = new URL(req.url).pathname;
    if (path === "/fail" || path === "/ok") {
      const k = `${path.slice(1)}:${minute}`;
      await this.state.storage.put(k, ((await this.state.storage.get<number>(k)) ?? 0) + 1);
      await this.dropOld(minute);
      return new Response("ok");
    }
    const prev = minute - 1;
    const fail = (await this.state.storage.get<number>(`fail:${prev}`)) ?? 0;
    const ok = (await this.state.storage.get<number>(`ok:${prev}`)) ?? 0;
    return Response.json({ minute: prev, fail, ok });
  }
}
