import type { PgQueryable } from "@chase-sets/event-core-postgres";
import type { PlatformApiContextName } from "../../src/config";
import type { Bench } from "./bench";
import { accounts, id, insert, type CallerName } from "./callers";
import type { Ask } from "./compare";
import { sides, type Side } from "./databases";
import { events, taken, until, watchBoth } from "./streams";
import { ago, day, hour } from "./times";

/** Jobs of one kind, whose events a stream tells. */
export type Store = Readonly<{
  name: string;
  context: PlatformApiContextName;
  /** What the names of its two tables begin with. */
  table: string;
  /** The one of the jobs, where it begins with something else. */
  jobs?: string;
  idOf: (n: number) => string;
  path: (jobId: string) => string;
  /** Who watches, and who may watch as well but does not see that one's jobs. */
  by: CallerName;
  other?: CallerName;
  /** What a job's row says of whose it is. */
  owned: (jobId: string, account: string) => Readonly<Record<string, unknown>>;
  /** Whether its events say little of what is stored, so that none is ever large. */
  isBrief?: boolean;
  /** What else is stored of a job. */
  beside?: Readonly<{
    begin: (db: PgQueryable, jobId: string, status: string, account: string) => Promise<unknown>;
    end: (db: PgQueryable, jobId: string, status: string) => Promise<unknown>;
    forget: (db: PgQueryable) => Promise<unknown>;
  }>;
}>;

const kind = "watched-by-parity";
export const jobId = (n: number) => id("job", 950 + n);
export const pathOf = (store: Store, n: number) => store.path(store.idOf(n));
export const missing = (store: Store) => store.path(id("job", 999));

/** What a job's event says. Its texts are those an event stream has to keep on one line. */
export const snapshot = (n: number, status: string) => ({
  status,
  jobId: `job ${n}`,
  progress: { completed: n, message: 'It says:\n\n"id: 7"\r\né 🐉\u2028', ratio: 0.1 + n, none: null },
});
export const range = (from: number, count: number) =>
  Array.from({ length: count }, (_, n) => snapshot(from + n, "running"));
export const after = (last: string | number) => ({ headers: { "last-event-id": String(last) } });

export const must = ({ compare }: Bench, name: string, holds: boolean, told = "does not hold") =>
  compare.note(name, holds ? null : told);
export const nobodyIsLeft = async (bench: Bench) =>
  must(bench, "places after the last stream", await until(async () => (await taken(bench)) === 0));

const jobsOf = (store: Store) => store.jobs ?? `${store.table}s`;

const both = ({ databases }: Bench, { context }: Store, work: (db: PgQueryable, side: Side) => Promise<unknown>) =>
  Promise.all(sides.map((side) => work(databases.on(side, context), side)));

/** A job, on both sides. */
export const begin = (bench: Bench, store: Store, n: number, account: string = accounts.owner) =>
  both(bench, store, async (db) => {
    const of = store.idOf(n);
    await store.beside?.begin(db, of, "running", account);
    await insert(db, jobsOf(store), {
      job_id: of,
      job_kind: kind,
      status: "running",
      progress: { phase: "running", completed: 1, total: 3, message: null, returnedAttempts: 0 },
      // Nothing takes it.
      next_eligible_at: ago(-365 * day),
      created_at: ago(hour),
      updated_at: ago(hour),
      ...store.owned(of, account),
    });
  });

/** Adds events from `from` on, on both sides. */
export const add = (bench: Bench, store: Store, n: number, from: number, all: readonly unknown[]) =>
  both(bench, store, (db) =>
    db.query(
      `INSERT INTO ${store.table}_events (job_id, sequence, event_name, snapshot, created_at)
        SELECT $1, $2::int + at - 1, 'status', said, now()
        FROM jsonb_array_elements($3::jsonb) WITH ORDINALITY AS of(said, at)`,
      [store.idOf(n), from, JSON.stringify(all)],
    ),
  );

/** Ends a job on both sides, with the event that says so or without one. The event comes first: a worker stores both at once. */
export async function end(bench: Bench, store: Store, n: number, status: string, last?: number) {
  const of = store.idOf(n);
  if (last !== undefined) await add(bench, store, n, last, [snapshot(last, status)]);
  await both(bench, store, async (db) => {
    await db.query(`UPDATE ${jobsOf(store)} SET status = $2 WHERE job_id = $1`, [of, status]);
    await store.beside?.end(db, of, status);
  });
}

export const forget = (bench: Bench, store: Store) =>
  both(bench, store, async (db) => {
    await db.query(`DELETE FROM ${jobsOf(store)} WHERE job_kind = $1`, [kind]);
    await store.beside?.forget(db);
  });

/** Streams of jobs that are over, which are whole answers. */
export async function ended(bench: Bench, store: Store) {
  const { compare, at } = bench;
  const { name, by, other } = store;
  const same = (told: string, ask: Ask) => compare.same(told, 200, ask, { told: events });
  await begin(bench, store, 1);
  await add(bench, store, 1, 1, range(1, 120));
  await end(bench, store, 1, "completed", 121);
  // What comes behind the end is never told.
  await add(bench, store, 1, 122, range(122, 2));
  const path = pathOf(store, 1);
  const { native } = await same(`all of a ${name}`, at(path, by));
  const told = native.text.match(/^id: \d+$/gmu)?.length;
  must(bench, `all of a ${name}`, told === 121, `tells ${told}`);
  for (const last of ["1", "119", "120", "job:120", "120:x", "", " 7 ", "1e2", "-1", "0x10", "2147483647"])
    await same(`a ${name} after ${last}`, at(path, by, after(last)));
  await same(`a ${name} after a cursor`, at(`${path}?cursor=118`, by));
  await same(`a ${name} after a header and a cursor`, at(`${path}?cursor=2`, by, after(118)));
  if (other !== undefined) await compare.same(`another's ${name}`, 404, at(path, other));
  const head = await compare.alone(`the head of a ${name}`, "native", at(path, by, { method: "HEAD" }));
  must(bench, `the head of a ${name}`, head.status === 200 && head.text === "", `is ${head.status}`);

  // Too much was missed, by number and by size.
  await begin(bench, store, 2);
  await add(bench, store, 2, 1, range(1, 320));
  const missed = await same(`much of a ${name}`, at(pathOf(store, 2), by));
  must(bench, `much of a ${name}`, missed.native.text.includes("event: sync.required"));
  await end(bench, store, 2, "failed", 321);
  await same(`the rest of a ${name}`, at(pathOf(store, 2), by, after(100)));

  if (!store.isBrief) {
    await begin(bench, store, 3);
    const large = { ...snapshot(1, "running"), note: "é".repeat(100_000) };
    await add(bench, store, 3, 1, [large, large, large, large]);
    const largest = await same(`the large events of a ${name}`, at(pathOf(store, 3), by));
    const cut = largest.native.text.includes("id: 4\nevent: sync.required");
    must(bench, `the large events of a ${name}`, cut);
  }
  await nobodyIsLeft(bench);
  await forget(bench, store);
}

/** Streams of jobs that go on. `key` is what their places are counted by. */
export async function goingOn(bench: Bench, store: Store, key: string) {
  const { at, compare } = bench;
  const { name, by } = store;
  const endedWell = async (told: string, open: Awaited<ReturnType<typeof watchBoth>>) => {
    const over = await Promise.all(sides.map((side) => open[side].over));
    must(bench, told, over.join() === "ended,ended", over.join());
  };
  await begin(bench, store, 4);
  await add(bench, store, 4, 1, range(1, 2));
  const open = await watchBoth(bench, at(pathOf(store, 4), by));
  const told = (last: number) =>
    until(() => sides.every((side) => open[side].text().includes(`id: ${last}\nevent: status\n`)));
  must(bench, `${name}: what there was`, await told(2));
  for (let n = 3; n <= 5; n += 1) {
    await add(bench, store, 4, n, range(n, 1));
    must(bench, `${name}: what is new, ${n}`, await told(n));
  }
  must(bench, `${name}: two places`, (await taken(bench, key)) === 2);
  await end(bench, store, 4, "completed", 6);
  await endedWell(`${name}: its end`, open);
  const [typescript, native] = sides.map((side) => events({ text: open[side].text() }));
  compare.note(`${name}: all of it`, compare.twins.difference(typescript!, native!));

  // One that ends without an event ends the stream too.
  await begin(bench, store, 5);
  const silent = await watchBoth(bench, at(pathOf(store, 5), by));
  await end(bench, store, 5, "failed");
  await endedWell(`${name}: an end without an event`, silent);
  const nothing = sides.every((side) => silent[side].text() === "");
  must(bench, `${name}: nothing told`, nothing);
  await nobodyIsLeft(bench);
  await forget(bench, store);
}

/** Without the platform's own database every stream is the TypeScript API's. */
export async function uncounted(bench: Bench, stores: readonly Store[], beside?: () => Promise<unknown>) {
  await bench.restart({ PLATFORM_CONTROL_DATABASE_URL: "" });
  for (const store of stores)
    await bench.compare.same(`relayed: a ${store.name}`, 404, bench.at(missing(store), store.by), { relayed: true });
  await beside?.();
  await bench.restart();
}
