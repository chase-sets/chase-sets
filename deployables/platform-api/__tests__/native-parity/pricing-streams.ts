import { everyCaller, type Bench } from "./bench";
import { accounts, id, insert, type CallerName } from "./callers";
import type { Ask } from "./compare";
import { sides } from "./databases";
import {
  add,
  begin,
  end,
  ended as endedOf,
  forget,
  goingOn as goingOnOf,
  jobId,
  missing,
  must,
  nobodyIsLeft,
  pathOf,
  range,
  uncounted as uncountedOf,
  type Store,
} from "./job-streams";
import { dryRun, dryRuns, runOf } from "./pricing-dry-runs";
import { upload } from "./pricing-fixtures";
import { bulk, job, summary } from "./pricing-reads";
import { jobPath } from "./pricing-recommendations";
import { askOf, events, taken, until, watch, watchBoth, type Watched } from "./streams";
import { ago, hour } from "./times";

const ofPricing = {
  context: "pricing",
  idOf: jobId,
  by: "owner",
  other: "stranger",
  owned: (_: string, accountId: string) => ({
    payload: { accountId, action: "refresh", rowCount: 3 },
    event_context: {},
  }),
} as const;
const uploads: Store = {
  ...ofPricing,
  name: "bulk",
  table: "pricing_bulk_reprice_job",
  path: (of) => `${bulk}/jobs/${of}/events`,
};
const recommendations: Store = {
  ...ofPricing,
  name: "recommendations",
  table: "pricing_recommendation_job",
  path: (of) => `${jobPath}/${of}/events`,
};
const hash = "b".repeat(64);
/** A job of these is found by the run it is of. */
const runs: Store = {
  ...ofPricing,
  name: "dry run",
  isBrief: true,
  table: "pricing_repricing_dry_run_job",
  idOf: (n) => `repricing-dry-run:00000000-0000-4000-8000-${String(9_000 + n).padStart(12, "0")}`,
  path: (of) => `${dryRuns}/${of}/events`,
  owned: (of, sellerAccountId) => ({ payload: { sellerAccountId, dryRunId: of }, event_context: {} }),
  beside: {
    begin: (db, of, status, account) =>
      insert(db, "pricing_repricing_dry_runs", {
        dry_run_id: of,
        seller_account_id: account,
        body: {},
        body_hash: hash,
        status,
        requested_at: ago(hour),
        updated_at: ago(hour),
      }),
    end: (db, of, status) =>
      db.query("UPDATE pricing_repricing_dry_runs SET status = $2 WHERE dry_run_id = $1", [of, status]),
    forget: (db) => db.query("DELETE FROM pricing_repricing_dry_runs WHERE body_hash = $1", [hash]),
  },
};
const stores = [uploads, recommendations, runs];

const perKey = 6;
const keyOf = (account: string) => `account:${account}`;

/** Streams of jobs that are over, which are whole answers. */
export async function ended(bench: Bench) {
  const { compare, at } = bench;
  await everyCaller(bench, "pricing.view", [
    ["GET", missing(recommendations), 404],
    ["GET", missing(runs), 404],
  ]);
  await everyCaller(bench, "listings.manage", [["GET", missing(uploads), 404]]);
  const same = (name: string, ask: Ask) => compare.same(name, 200, ask, { told: events });

  for (const name of ["done", "unsure", "stopped", "without a message"])
    await same(`an upload that was ${name}, without events`, at(`${job(name)}/events`, "owner"));
  await compare.same("another's upload", 404, at(`${job("of a stranger")}/events`, "owner"));
  for (const name of ["of a stranger", "without a job", "with another's job"])
    await compare.same(`a dry run ${name}`, 404, at(`${dryRun(name)}/events`, "owner"));
  for (const name of ["done", "failed by its job"])
    await same(`a dry run that is ${name}, without events`, at(`${dryRun(name)}/events`, "owner"));
  await same("a stream by a second name", at(`${job("done")}/events?cursor=x`, "manager"));

  for (const store of stores) await endedOf(bench, store);
}

const leaveAll = (streams: readonly Watched[]) => streams.forEach(({ leave }) => leave());

/** Streams of jobs that go on. */
export async function goingOn(bench: Bench) {
  for (const store of stores) await goingOnOf(bench, store, keyOf(accounts.owner));
}

/** Places are counted together, whichever host a stream is open on. */
export async function counted(bench: Bench) {
  const { compare, at, databases, hosts } = bench;
  await begin(bench, uploads, 6);
  await begin(bench, uploads, 7, accounts.stranger);
  const ask = at(pathOf(uploads, 6), "owner");
  const others = at(pathOf(uploads, 7), "stranger");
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
  await nobodyIsLeft(bench);
  await forget(bench, uploads);
}

/** A stream goes on from where it was, on another host, and nothing is told twice or left out. */
export async function reconnected(bench: Bench) {
  await begin(bench, uploads, 8);
  await add(bench, uploads, 8, 1, range(1, 3));
  const ask = bench.at(pathOf(uploads, 8), "owner");
  const first = await watch(bench.ports().native.front, ask);
  must(bench, "before the release", await until(() => first.text().includes("id: 3\n")));
  await bench.restart();
  must(bench, "the end at the release", (await first.over) === "ended");
  const ids = (text: string) => [...text.matchAll(/^id: (\d+)$/gmu)].map((found) => found[1]!);
  const last = ids(first.text()).at(-1)!;
  await add(bench, uploads, 8, 4, range(4, 2));
  const ports = bench.ports();
  const second = await watch(ports.native.front, { ...ask, headers: { ...ask.headers, "last-event-id": last } });
  must(bench, "after the release", await until(() => second.text().includes("id: 5\n")));
  second.leave();
  const third = await watch(ports.native.back, { ...ask, headers: { ...ask.headers, "last-event-id": "5" } });
  await end(bench, uploads, 8, "completed", 6);
  await third.over;
  const all = [first, second, third].flatMap((stream) => ids(stream.text())).join();
  must(bench, "all of it once", all === "1,2,3,4,5,6", all);
  await nobodyIsLeft(bench);
  await forget(bench, uploads);
}

/** Who may no longer read a job loses its stream within a minute. The TypeScript API goes on. */
export async function signedOut(bench: Bench) {
  const { compare, databases, at } = bench;
  const auth = databases.on("native", "auth");
  await begin(bench, runs, 9);
  const path = pathOf(runs, 9);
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
  await nobodyIsLeft(bench);
  await forget(bench, runs);
}

export const uncounted = (bench: Bench) =>
  uncountedOf(bench, stores, async () => {
    for (const [name, path] of [
      ["an upload", `${bulk}/jobs/${upload("done")}/events`],
      ["a dry run", `${dryRuns}/${runOf("done")}/events`],
    ] as const)
      await bench.compare.same(`relayed: ${name}`, 200, bench.at(path, "owner"), { relayed: true });
  });
