// An in-process stand-in for server/app.mjs's POST /api/sync, for client tests that need to control what the server
// says (refusals, a wrong clock, damaged changes) without running it. contract.test.ts runs the same scenarios
// against this fake and the real server, so the two can't quietly drift apart.
//
// Like the real server: last-write-wins by (updatedAt, device); a 30-day future limit on updatedAt; a change that
// would turn a live record into another type refuses the whole sync (400); a sync from another epoch, or with a
// cursor past what's stored, is reset to cursor 0; pages of at most `pageSize` records, with `more`; 401 once the
// session is revoked; an identical write (the same one retried) is not echoed back.
// Unlike it, by default: no `now` in replies and no echo of the winner of a change that lost, as a server from before
// those were added. `sendNow` and `echo` turn them on (the real server always sends both).
import type { Rec } from "../../src/types.ts";

export const DAY = 86_400_000;
const isNewer = (a: Rec, b: Rec) => a.updatedAt > b.updatedAt || (a.updatedAt === b.updatedAt && (a.device ?? "") > (b.device ?? ""));
export const json = (status: number, b: unknown) => new Response(JSON.stringify(b), { status, headers: { "content-type": "application/json" } });

export interface FakeOptions {
  /** The server's clock. */
  now?: () => number;
  /** Send `now` in replies. */
  sendNow?: boolean;
  /** Echo the stored winner of a change that lost. */
  echo?: boolean;
  /** An extra reason to refuse a change (refusing the whole sync, as the real server does): an error message, or
   *  `true` for a generic one. */
  refuse?: (c: Rec) => string | boolean | null | undefined;
  /** Refuse every sync, even an empty one, with this message. */
  refuseAll?: string;
  /** Records per page (the real server's default is 2000). */
  pageSize?: number;
}

const same = (a: Rec, b: Rec) => a.updatedAt === b.updatedAt && (a.device ?? "") === (b.device ?? "") && a.type === b.type &&
  !!a.deleted === !!b.deleted && JSON.stringify(a.data) === JSON.stringify(b.data);

export function fakeServer(opts: FakeOptions = {}) {
  const now = opts.now ?? Date.now;
  const pageSize = opts.pageSize ?? 2000;
  // Keyed by id; `serve` can add things that aren't records at all, under a key of their own.
  const rows = new Map<string, { seq: number; c: Rec }>();
  const requests: Rec[][] = [];
  let seq = 0;
  let epoch = "e1";
  let revoked = false;

  function sync(body: { epoch?: string; cursor?: number; changes?: Rec[] }) {
    if (revoked) return json(401, { error: "Your session has ended. Sign in again." });
    const changes = body.changes ?? [];
    requests.push(changes);
    if (opts.refuseAll) return json(400, { error: opts.refuseAll });
    for (const c of changes) {
      if (c.updatedAt > now() + 30 * DAY)
        return json(400, { error: `The change to "${c.id}" in this sync is malformed: its updatedAt must be at most 30 days ahead of the server's clock.` });
      const why = opts.refuse?.(c);
      if (why) return json(400, { error: typeof why === "string" ? why : `The change to "${c.id}" in this sync is malformed.` });
      const old = rows.get(c.id)?.c;
      if (old && !old.deleted && old.type !== c.type && isNewer(c, old))
        return json(400, { error: `The change to "${c.id}" would turn a ${old.type} into a ${c.type}; an item can't change type.` });
    }
    const cursor = Number(body.cursor) || 0;
    const reset = cursor > seq || (typeof body.epoch === "string" && body.epoch !== epoch);
    const lost = new Set<string>();
    for (const c of changes) {
      const old = rows.get(c.id)?.c;
      if (old && !isNewer(c, old)) { if (!same(c, old)) lost.add(c.id); continue; }
      lost.delete(c.id);
      rows.set(c.id, { seq: ++seq, c });
    }
    const echoes = opts.echo ? [...lost].map(id => rows.get(id)!.c) : [];
    const sent = new Set(echoes.map(c => c.id));
    const since = [...rows.values()].filter(r => r.seq > (reset ? 0 : cursor)).sort((a, b) => a.seq - b.seq);
    const page = since.slice(0, pageSize);
    const reply: Record<string, unknown> = {
      epoch,
      cursor: page.length ? page.at(-1)!.seq : (reset ? 0 : cursor),
      more: since.length > pageSize,
      reset,
      changes: [...echoes, ...page.map(r => r.c).filter(c => !sent.has(c?.id))],
    };
    if (opts.sendNow) reply.now = now();
    return json(200, reply);
  }

  const fetch = (async (_url: string, init: RequestInit) => sync(JSON.parse(init.body as string))) as typeof globalThis.fetch;
  return {
    fetch,
    /** Makes this fake the global fetch (tests restore the real one afterwards). */
    install() { globalThis.fetch = fetch; return this; },
    requests,
    sentIds: () => requests.flat().map(c => c.id),
    storedIds: () => [...rows.values()].map(r => r.c?.id),
    get: (id: string) => rows.get(id)?.c,
    /** Stores a change directly, as an older server (or one with a different clock) once did. */
    plant(c: Rec) { rows.set(c.id, { seq: ++seq, c }); },
    /** Adds anything, even something that isn't a record, to what the server sends back. */
    serve(c: unknown) {
      const id = (c as Rec | null)?.id;
      rows.set(typeof id === "string" ? id : `#raw${seq + 1}`, { seq: ++seq, c: c as Rec });
    },
    /** As if the server's database were replaced by a copy holding only the first `keep` changes: a new epoch. */
    restore(keep = 0) {
      for (const [id, r] of rows) if (r.seq > keep) rows.delete(id);
      seq = Math.min(seq, keep);
      epoch = `e${Number(epoch.slice(1)) + 1}`;
    },
    /** Ends the session: every later sync gets 401. */
    revoke() { revoked = true; },
  };
}
