import { request as httpRequest } from "node:http";
import type { PlatformApiContextName } from "../../src/config";
import { atOnce, type Bench } from "./bench";
import { holding, trap, until, type Caught } from "./collections-failures";
import { send, type Ask, type AskOf } from "./compare";
import type { Side } from "./databases";
import { publicHost } from "./hosts";
import * as held from "./identity-attempts";

/** What cannot be written, and whether the change is stored all the same. */
export type Death = readonly [name: string, write: Caught, isStored: boolean];

/** The host dies while an event of this kind is stored, or when all is, and then nothing or everything is there. */
export const deaths = (kind: string) => {
  const event: Caught = {
    table: "event_store_events",
    on: "BEFORE INSERT ON event_store_events",
    when: `NEW.event_type = '${kind}'`,
  };
  const on = "AFTER INSERT ON event_store_events DEFERRABLE INITIALLY DEFERRED";
  const commit: Caught = { ...event, kind: "CONSTRAINT", on };
  return [
    ["the event", event, false],
    ["the commit", commit, true],
  ] as const;
};

export const crowded = 12;
export const times = (ask: (n: number) => Ask) => Array.from({ length: crowded }, (_, n) => ask(n));

/** What may go wrong while a change of this context is stored. */
export function writesIn(context: PlatformApiContextName) {
  const align = (bench: Bench) => held.align(bench, context);
  const stored = (bench: Bench) => held.events(bench, "native", context);

  /** One of `deaths`, for a change that the other side answers `done`, or `refused` when its database fails. */
  async function dies(bench: Bench, [name, write, isStored]: Death, asked: AskOf, refused: number, done = 200) {
    const { compare, databases } = bench;
    const ask = (side: Side) => (typeof asked === "function" ? asked(side) : asked);
    const native = databases.on("native", context);
    const undo = [await trap(native, !isStored, write)];
    if (!isStored) undo.push(await trap(databases.on("typescript", context), true, write));
    await compare.alone(
      `the other side at ${name}`,
      "typescript",
      ask("typescript"),
      "front",
      isStored ? done : refused,
    );
    await holding(native, async (caught) => {
      const answer = send(bench.native().port, ask("native")).then(
        ({ status }) => `answered ${status}`,
        () => null,
      );
      await caught();
      await bench.native().stop("SIGKILL");
      compare.note(`the caller of the host that died at ${name}`, await answer);
    });
    await until("the end of the write", async () => {
      const busy = await native.query<{ busy: boolean }>(
        "SELECT EXISTS (SELECT FROM pg_stat_activity WHERE usename = 'platform_api_native' AND datname = current_database() AND state <> 'idle') AS busy",
      );
      return busy.rows[0]?.busy === false;
    });
    for (const drop of undo) await drop();
    await bench.restart();
    await align(bench);
  }

  /** The caller leaves while the change is stored, which stores this many events all the same. */
  async function leaves(bench: Bench, write: Caught, asked: AskOf, events: number, done = 200) {
    const { compare, databases } = bench;
    const native = databases.on("native", context);
    const ask = (side: Side) => (typeof asked === "function" ? asked(side) : asked);
    const before = await stored(bench);
    const undo = await trap(native, false, write);
    await holding(native, async (caught) => {
      const { method = "POST", path, headers, body } = ask("native");
      const sent = Buffer.isBuffer(body) ? body : body === undefined ? "" : JSON.stringify(body);
      const left = httpRequest({
        host: "127.0.0.1",
        port: bench.native().port,
        agent: false,
        method,
        path,
        headers: {
          "content-type": "application/json",
          ...headers,
          host: publicHost,
          "content-length": Buffer.byteLength(sent),
        },
      });
      left.on("error", () => {});
      left.end(sent);
      await caught();
      left.destroy();
      // Long enough for the host to see it.
      await new Promise((resolve) => setTimeout(resolve, 200));
    });
    await until("the change of a caller who left", async () => (await stored(bench)) === before + events);
    await undo();
    await compare.alone("the same change on the other side", "typescript", ask("typescript"), "front", done);
  }

  /** All of it at once, half at either host. The first of the statuses is that of one who did something. */
  async function crowd(
    bench: Bench,
    name: string,
    allowed: readonly number[],
    asks: readonly Ask[],
    events: (done: number) => number,
  ) {
    const before = await stored(bench);
    const answers = await atOnce(bench, name, allowed, asks);
    const done = answers.filter(({ status }) => status === allowed[0]).length;
    const more = (await stored(bench)) - before;
    bench.compare.note(name, done > 0 && more === events(done) ? null : `${done} answers and ${more} events`);
    return answers;
  }

  /** Every stream has all its events, and its head says so, but for those that were seeded with a gap. */
  async function gaps({ compare, databases }: Bench, seeded = 0) {
    const { rows } = await databases.on("native", context).query<{ count: string }>(
      `SELECT count(*) FROM (SELECT stream_id FROM event_store_events GROUP BY stream_id
          HAVING max(stream_version) <> count(*)
            OR max(stream_version) <> (SELECT current_version FROM event_store_streams s WHERE s.stream_id = event_store_events.stream_id)) AS gaps`,
    );
    compare.note("gaps in a stream", rows[0]!.count === `${seeded}` ? null : rows[0]!.count);
  }

  return { align, stored, dies, leaves, crowd, gaps };
}
