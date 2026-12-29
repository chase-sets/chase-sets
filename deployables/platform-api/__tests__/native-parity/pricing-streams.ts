import { everyCaller, type Bench } from "./bench";
import { accounts, id, insert, type CallerName } from "./callers";
import type { Ask } from "./compare";
import { sides, type Side } from "./databases";
import { dryRuns, dryRun, runOf } from "./pricing-dry-runs";
import { upload } from "./pricing-fixtures";
import { bulk, job, summary } from "./pricing-reads";
import { jobPath } from "./pricing-recommendations";
import { askOf, events, taken, until, watch, watchBoth, type Watched } from "./streams";
import { ago, day, hour } from "./times";

const missing = {
  bulk: `${bulk}/jobs/${id("job", 999)}/events`,
  recommendations: `${jobPath}/${id("job", 999)}/events`,
  "dry run": `${dryRuns}/${id("rdr", 999)}/events`,
} as const;
type Store = keyof typeof missing;
const stores = Object.keys(missing) as readonly Store[];

const tables = {
  bulk: "pricing_bulk_reprice",
  recommendations: "pricing_recommendation",
  "dry run": "pricing_repricing_dry_run",
} as const satisfies Record<Store, string>;
const idOf = (store: Store, n: number) =>
  store === "dry run"
    ? `repricing-dry-run:00000000-0000-4000-8000-${String(9_000 + n).padStart(12, "0")}`
    : id("job", 950 + n);
const pathOf = (store: Store, n: number) =>
  ({
    bulk: `${bulk}/jobs/${idOf(store, n)}/events`,
    recommendations: `${jobPath}/${idOf(store, n)}/events`,
    "dry run": `${dryRuns}/${idOf(store, n)}/events`,
  })[store];

const perKey = 6;
const keyOf = (account: string) => `account:${account}`;

/** What a job's event says. Its texts are those an event stream has to keep on one line. */
const snapshot = (n: number, status: string) => ({
  status,
  jobId: `job ${n}`,
  progress: { completed: n, message: 'It says:\n\n"id: 7"\r\né 🐉\u2028', ratio: 0.1 + n, none: null },
});

const both = (work: (side: Side) => Promise<unknown>) => Promise.all(sides.map(work));

/** A job of one of the three stores, on both sides, and the run it is of. */
async function begin({ databases }: Bench, store: Store, n: number, status = "running", of: string = accounts.owner) {
  await both(async (side) => {
    const db = databases.on(side, "pricing");
    const jobId = idOf(store, n);
    if (store === "dry run")
      await insert(db, "pricing_repricing_dry_runs", {
        dry_run_id: jobId,
        seller_account_id: of,
        body: {},
        body_hash: "b".repeat(64),
        status,
        requested_at: ago(hour),
        updated_at: ago(hour),
      });
    await insert(db, `${tables[store]}_jobs`, {
      job_id: jobId,
      job_kind: "watched-by-parity",
      status,
      payload: { accountId: of, sellerAccountId: of, dryRunId: jobId, action: "refresh", rowCount: 3 },
      progress: { phase: status, completed: 1, total: 3, message: null, returnedAttempts: 0 },
      event_context: {},
      // Nothing takes it.
      next_eligible_at: ago(-365 * day),
      created_at: ago(hour),
      updated_at: ago(hour),
    });
  });
}

/** Adds events from `from` on, on both sides. */
const add = ({ databases }: Bench, store: Store, n: number, from: number, all: readonly unknown[]) =>
  both((side) =>
    databases.on(side, "pricing").query(
      `INSERT INTO ${tables[store]}_job_events (job_id, sequence, event_name, snapshot, created_at)
        SELECT $1, $2::int + at - 1, 'status', said, now()
        FROM jsonb_array_elements($3::jsonb) WITH ORDINALITY AS of(said, at)`,
      [idOf(store, n), from, JSON.stringify(all)],
    ),
  );

/** Ends a job on both sides, with the event that says so or without one. The event comes first: a worker stores both at once. */
const end = async (bench: Bench, store: Store, n: number, status: string, last?: number) => {
  if (last !== undefined) await add(bench, store, n, last, [snapshot(last, status)]);
  await both(async (side) => {
    const db = bench.databases.on(side, "pricing");
    await db.query(`UPDATE ${tables[store]}_jobs SET status = $2 WHERE job_id = $1`, [idOf(store, n), status]);
    if (store === "dry run")
      await db.query("UPDATE pricing_repricing_dry_runs SET status = $2 WHERE dry_run_id = $1", [
        idOf(store, n),
        status,
      ]);
  });
};

async function forget({ databases }: Bench) {
  await both(async (side) => {
    const db = databases.on(side, "pricing");
    for (const store of stores)
      await db.query(`DELETE FROM ${tables[store]}_jobs WHERE job_kind = 'watched-by-parity'`);
    await db.query("DELETE FROM pricing_repricing_dry_runs WHERE body_hash = $1", ["b".repeat(64)]);
  });
}

const range = (from: number, count: number) => Array.from({ length: count }, (_, n) => snapshot(from + n, "running"));
const after = (last: string | number) => ({ headers: { "last-event-id": String(last) } });
const must = ({ compare }: Bench, name: string, holds: boolean, told = "does not hold") =>
  compare.note(name, holds ? null : told);

/** Streams of jobs that are over, which are whole answers. */
export async function ended(bench: Bench) {
  const { compare, at } = bench;
  await everyCaller(bench, "pricing.view", [
    ["GET", missing.recommendations, 404],
    ["GET", missing["dry run"], 404],
  ]);
  await everyCaller(bench, "listings.manage", [["GET", missing.bulk, 404]]);
  const same = (name: string, ask: Ask) => compare.same(name, 200, ask, { told: events });

  for (const name of ["done", "unsure", "stopped", "without a message"])
    await same(`an upload that was ${name}, without events`, at(`${job(name)}/events`, "owner"));
  await compare.same("another's upload", 404, at(`${job("of a stranger")}/events`, "owner"));
  for (const name of ["of a stranger", "without a job", "with another's job"])
    await compare.same(`a dry run ${name}`, 404, at(`${dryRun(name)}/events`, "owner"));
  for (const name of ["done", "failed by its job"])
    await same(`a dry run that is ${name}, without events`, at(`${dryRun(name)}/events`, "owner"));

  for (const store of stores) {
    await begin(bench, store, 1);
    await add(bench, store, 1, 1, range(1, 120));
    await end(bench, store, 1, "completed", 121);
    // What comes behind the end is never told.
    await add(bench, store, 1, 122, range(122, 2));
    const path = pathOf(store, 1);
    const { native } = await same(`all of a ${store}`, at(path, "owner"));
    const told = native.text.match(/^id: \d+$/gmu)?.length;
    must(bench, `all of a ${store}`, told === 121, `tells ${told}`);
    for (const last of ["1", "119", "120", "job:120", "120:x", "", " 7 ", "1e2", "-1", "0x10", "2147483647"])
      await same(`a ${store} after ${last}`, at(path, "owner", after(last)));
    await same(`a ${store} after a cursor`, at(`${path}?cursor=118`, "owner"));
    await same(`a ${store} after a header and a cursor`, at(`${path}?cursor=2`, "owner", after(118)));
    await compare.same(`another's ${store}`, 404, at(path, "stranger"));
    const head = await compare.alone(`the head of a ${store}`, "native", at(path, "owner", { method: "HEAD" }));
    must(bench, `the head of a ${store}`, head.status === 200 && head.text === "", `is ${head.status}`);

    // Too much was missed, by number and by size.
    await begin(bench, store, 2);
    await add(bench, store, 2, 1, range(1, 320));
    const missed = await same(`much of a ${store}`, at(pathOf(store, 2), "owner"));
    must(bench, `much of a ${store}`, missed.native.text.includes("event: sync.required"));
    await end(bench, store, 2, "failed", 321);
    await same(`the rest of a ${store}`, at(pathOf(store, 2), "owner", after(100)));
  }
  for (const store of ["bulk", "recommendations"] as const) {
    await begin(bench, store, 3);
    const large = { ...snapshot(1, "running"), note: "é".repeat(100_000) };
    await add(bench, store, 3, 1, [large, large, large, large]);
    const { native } = await same(`the large events of a ${store}`, at(pathOf(store, 3), "owner"));
    must(bench, `the large events of a ${store}`, native.text.includes("id: 4\nevent: sync.required"));
  }
  await compare.same("a stream by a second name", 200, at(`${job("done")}/events?cursor=x`, "manager"), {
    told: events,
  });
  must(bench, "places after the last stream", await until(async () => (await taken(bench)) === 0));
  await forget(bench);
}

const leaveAll = (streams: readonly Watched[]) => streams.forEach(({ leave }) => leave());

/** Streams of jobs that go on. */
export async function goingOn(bench: Bench) {
  const { at } = bench;
  for (const store of stores) {
    await begin(bench, store, 4);
    await add(bench, store, 4, 1, range(1, 2));
    const ask = at(pathOf(store, 4), "owner");
    const open = await watchBoth(bench, ask);
    const told = (last: number) =>
      until(() => sides.every((side) => open[side].text().includes(`id: ${last}\nevent: status\n`)));
    must(bench, `${store}: what there was`, await told(2));
    for (let n = 3; n <= 5; n += 1) {
      await add(bench, store, 4, n, range(n, 1));
      must(bench, `${store}: what is new, ${n}`, await told(n));
    }
    must(bench, `${store}: two places`, (await taken(bench, keyOf(accounts.owner))) === 2);
    await end(bench, store, 4, "completed", 6);
    const over = await Promise.all(sides.map((side) => open[side].over));
    must(
      bench,
      `${store}: its end`,
      over.every((how) => how === "ended"),
      over.join(),
    );
    const [typescript, native] = sides.map((side) => events({ text: open[side].text() }));
    bench.compare.note(`${store}: all of it`, bench.compare.twins.difference(typescript!, native!));

    // One that ends without an event ends the stream too.
    await begin(bench, store, 5);
    const silent = await watchBoth(bench, at(pathOf(store, 5), "owner"));
    await end(bench, store, 5, "failed");
    const both = await Promise.all(sides.map((side) => silent[side].over));
    must(
      bench,
      `${store}: an end without an event`,
      both.every((how) => how === "ended"),
      both.join(),
    );
    must(
      bench,
      `${store}: nothing told`,
      sides.every((side) => silent[side].text() === ""),
    );
  }
  must(bench, "places after the last stream", await until(async () => (await taken(bench)) === 0));
  await forget(bench);
}

/** Places are counted together, whichever host a stream is open on. */
export async function counted(bench: Bench) {
  const { compare, at, databases, hosts } = bench;
  await begin(bench, "bulk", 6);
  await begin(bench, "bulk", 7, "running", accounts.stranger);
  const ask = at(pathOf("bulk", 6), "owner");
  const others = at(pathOf("bulk", 7), "stranger");
  const key = keyOf(accounts.owner);
  const full = (name: string, status = 429) => compare.same(name, status, ask);
  const freed = (left: number) => until(async () => (await taken(bench, key)) === left);
  const ports = () => bench.ports();

  const open: Watched[] = [];
  for (let n = 0; n < perKey; n += 1) {
    const { typescript, native } = ports();
    // The third way in is the TypeScript API behind the native host.
    open.push(await watch([typescript.front, native.front, native.back][n % 3]!, ask));
  }
  must(bench, "six streams", open.every(({ status }) => status === 200) && (await taken(bench, key)) === perKey);
  await full("a seventh stream");
  const another = await watch(ports().native.front, others);
  must(bench, "a stream of another account", another.status === 200, `is ${another.status}`);
  another.leave();
  // One goes away on the native host, and its place is free on every other.
  open[1]!.leave();
  must(bench, "a place that was left", await freed(perKey - 1));
  open[1] = await watch(ports().typescript.front, ask);
  must(bench, "a place taken again", open[1].status === 200, `is ${open[1].status}`);
  await full("a seventh stream again");
  leaveAll(open);
  must(bench, "no place left behind", await freed(0));

  // Everybody together, as a release sets it.
  await bench.restart({ REALTIME_MAX_ACTIVE_STREAMS: "2" });
  const few = [await watch(ports().typescript.front, others), await watch(ports().native.front, others)];
  await compare.alone("a third stream of everybody", "native", ask, "front", 429);
  leaveAll(few);
  must(bench, "no place of others left behind", await until(async () => (await taken(bench)) === 0));

  // They cannot be counted.
  const control = databases.control();
  await control.query("ALTER TABLE platform_realtime_stream_leases RENAME TO put_away");
  await full("streams nobody can count", 503);
  await control.query("ALTER TABLE put_away RENAME TO platform_realtime_stream_leases");

  // A release: the old host and the new one count together, and the old one gives back at once.
  await bench.restart();
  const next = await hosts.start();
  const old = await Promise.all([0, 1, 2].map(() => watch(ports().native.front, ask)));
  const fresh = await Promise.all([0, 1, 2].map(() => watch(next.port, ask)));
  must(bench, "places of two releases", (await taken(bench, key)) === perKey);
  for (const [name, host] of Object.entries({ old: bench.native(), new: next })) {
    const { status } = await askOf(host, ask);
    must(bench, `a seventh stream of the ${name} release`, status === 429, `is ${status}`);
  }
  const stopping = Date.now();
  await bench.restart();
  const over = await Promise.all(old.map((stream) => stream.over));
  must(
    bench,
    "the streams of a host that stops",
    over.every((how) => how === "ended"),
    over.join(),
  );
  must(bench, "the end of a host with streams", Date.now() - stopping < 10_000, `took ${Date.now() - stopping} ms`);
  must(bench, "the places of a host that stopped", (await taken(bench, key)) === 3);
  leaveAll(fresh);
  await next.stop("SIGTERM");

  // A host that is killed gives nothing back. Its places end by themselves.
  const short = { REALTIME_STREAM_LEASE_TTL_MS: "4000", REALTIME_STREAM_LEASE_RENEW_INTERVAL_MS: "1000" };
  const doomed = await hosts.start(short);
  const lost = await Promise.all(Array.from({ length: perKey }, () => watch(doomed.port, ask)));
  // Longer than a place lasts, so they are renewed.
  await new Promise((resolve) => setTimeout(resolve, 6_000));
  await full("a stream beside places that are renewed");
  await doomed.stop("SIGKILL");
  const killed = Date.now();
  await Promise.all(lost.map((stream) => stream.over));
  await full("a stream right after a host was killed");
  must(bench, "the places of a host that was killed", await freed(0));
  const took = Date.now() - killed;
  must(bench, "how long they lasted", took > 1_000 && took < 6_000, `${took} ms`);
  const again = await watchBoth(bench, ask);
  must(
    bench,
    "a stream after them",
    sides.every((side) => again[side].status === 200),
  );
  leaveAll(Object.values(again));
  must(bench, "places after the last stream", await until(async () => (await taken(bench)) === 0));
  await forget(bench);
}

/** A stream goes on from where it was, on another host, and nothing is told twice or left out. */
export async function reconnected(bench: Bench) {
  await begin(bench, "bulk", 8);
  await add(bench, "bulk", 8, 1, range(1, 3));
  const ask = bench.at(pathOf("bulk", 8), "owner");
  const first = await watch(bench.ports().native.front, ask);
  must(bench, "before the release", await until(() => first.text().includes("id: 3\n")));
  await bench.restart();
  must(bench, "the end at the release", (await first.over) === "ended");
  const ids = (text: string) => [...text.matchAll(/^id: (\d+)$/gmu)].map((found) => found[1]!);
  const last = ids(first.text()).at(-1)!;
  await add(bench, "bulk", 8, 4, range(4, 2));
  const ports = bench.ports();
  const second = await watch(ports.native.front, { ...ask, headers: { ...ask.headers, "last-event-id": last } });
  must(bench, "after the release", await until(() => second.text().includes("id: 5\n")));
  second.leave();
  const third = await watch(ports.native.back, { ...ask, headers: { ...ask.headers, "last-event-id": "5" } });
  await end(bench, "bulk", 8, "completed", 6);
  await third.over;
  const all = [first, second, third].flatMap((stream) => ids(stream.text())).join();
  must(bench, "all of it once", all === "1,2,3,4,5,6", all);
  must(bench, "places after the last stream", await until(async () => (await taken(bench)) === 0));
  await forget(bench);
}

/** Who may no longer read a job loses its stream within a minute. The TypeScript API goes on. */
export async function signedOut(bench: Bench) {
  const { compare, databases, at } = bench;
  const auth = databases.on("native", "auth");
  await begin(bench, "dry run", 9);
  const path = pathOf("dry run", 9);
  const by = async (caller: CallerName) => {
    const stream = await watch(bench.ports().native.front, at(path, caller));
    must(bench, `the stream of ${caller}`, stream.status === 200, `is ${stream.status}`);
    return stream;
  };
  const [kept, over, refused] = [await by("owner"), await by("viewer"), await by("manager")];
  const states = (user: string, role: string) =>
    Promise.all([
      auth.query("UPDATE auth_identity_users SET status = $2 WHERE user_id = $1", [id("usr", 2), user]),
      auth.query("UPDATE auth_identity_user_memberships SET role_key = $2 WHERE user_id = $1", [id("usr", 7), role]),
    ]);
  await states("suspended", "checkout-only");
  await compare.alone("a viewer who is gone", "native", at(summary, "viewer"), "front", 401);
  await compare.alone("a manager who may no longer", "native", at(summary, "manager"), "front", 403);
  const began = Date.now();
  const ends = await Promise.all([over.over, refused.over]);
  const took = Date.now() - began;
  must(
    bench,
    "the ends of both",
    ends.every((how) => how === "ended"),
    ends.join(),
  );
  must(bench, "how long they went on", took < 63_000, `${took} ms`);
  await states("active", "manager");
  // Theirs were looked at in the meantime as well, or will be.
  must(bench, "the owner's goes on", await until(() => kept.text().includes(": keepalive\n\n"), 20_000));
  const still = await Promise.race([kept.over, new Promise((resolve) => setTimeout(() => resolve("open"), 100))]);
  must(bench, "the owner's is open", still === "open", String(still));
  kept.leave();
  must(bench, "places after the last stream", await until(async () => (await taken(bench)) === 0));
  await forget(bench);
}

/** Without the platform's own database every stream is the TypeScript API's. */
export async function uncounted(bench: Bench) {
  const { compare, at } = bench;
  await bench.restart({ PLATFORM_CONTROL_DATABASE_URL: "" });
  for (const store of stores)
    await compare.same(`relayed: a ${store}`, 404, at(missing[store], "owner"), { relayed: true });
  await compare.same("relayed: an upload", 200, at(`${bulk}/jobs/${upload("done")}/events`, "owner"), {
    relayed: true,
  });
  await compare.same("relayed: a dry run", 200, at(`${dryRuns}/${runOf("done")}/events`, "owner"), { relayed: true });
  await bench.restart();
}
