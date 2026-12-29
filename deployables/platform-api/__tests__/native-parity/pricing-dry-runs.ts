import type { EventStoreContext } from "@chase-sets/event-core/storage";
import type { PgQueryable } from "@chase-sets/event-core-postgres";
import type { Bench } from "./bench";
import { accounts, id, insert } from "./callers";
import { body, context, everyRule, policies } from "./pricing-policies";
import { ownWords, words } from "./pricing-words";
import { ago, day, hour, minute } from "./times";

type Row = Readonly<Record<string, unknown>>;
type Run = Readonly<{ change?: Row; job?: Row | null }>;

export const dryRuns = `${policies}/dry-runs`;
/** How many listings the run with the most of them was of. */
const listings = 110;
/** Runs asked for at one moment. */
const crowd = 24;
const summary = {
  listingsEvaluated: listings,
  outcomes: { changed: 3, skipped: 107 },
  skipReasons: { "within-tolerance": 1, 10: 2, 9: 1 },
  flags: {},
  deltaBuckets: { "under-1": 0.5 },
  withinTolerance: 1,
};
const done = { status: "completed", completed_at: ago(hour), summary } as const;
/** Runs, by what is special about each. */
const runs: Readonly<Record<string, Run>> = {
  done: {
    change: {
      ...done,
      health: { listings: 2, note: words, products: [null, { belowCost: 1 }] },
      cursor: { catalogItemId: id("cat", 9), productId: words },
    },
  },
  running: { change: { status: "running", replacing_policy_id: id("rpp", 21) }, job: { status: "running" } },
  "used up": { change: { ...done, consumed_at: ago(minute) } },
  failed: { change: { status: "failed" }, job: { status: "failed", error_message: words } },
  // Its job is what is told.
  "failed by its job": { change: { status: "running" }, job: { status: "failed" } },
  "failed by itself": { change: { status: "failed" } },
  "of a stranger": { change: { seller_account_id: accounts.stranger, ...done } },
  "without a job": { job: null },
  "with another's job": { job: { payload: { sellerAccountId: accounts.stranger } } },
  ...Object.fromEntries(
    Array.from({ length: crowd }, (_, n) => [`crowd ${n}`, { change: { requested_at: ago(2 * day) } }]),
  ),
};
const idOf = (n: number) => `repricing-dry-run:00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
export const runOf = (name: keyof typeof runs) => idOf(Object.keys(runs).indexOf(name) + 1);
export const dryRun = (name: keyof typeof runs) => `${dryRuns}/${runOf(name)}`;
const nobodys = `${dryRuns}/${idOf(999)}`;

type Engine = Readonly<{
  enqueueDryRun: (input: Row, by: EventStoreContext) => Promise<Readonly<{ dryRunId: string }> | null>;
}>;

/** `traces` are what a round made of a listing, one for each case, and `odd` is one as text. */
export async function seedDryRuns(db: PgQueryable, services: unknown, traces: readonly unknown[], odd: string) {
  for (const [index, { change = {}, job = {} }] of Object.values(runs).entries()) {
    const dryRunId = idOf(index + 1);
    const row = {
      dry_run_id: dryRunId,
      seller_account_id: accounts.owner,
      body: { ...body, rules: everyRule, name: words },
      body_hash: "a".repeat(64),
      status: "queued",
      requested_at: ago(day - index * minute),
      updated_at: ago(minute),
      ...change,
    };
    await insert(db, "pricing_repricing_dry_runs", row);
    if (job !== null)
      await insert(db, "pricing_repricing_dry_run_jobs", {
        job_id: dryRunId,
        job_kind: "repricing-dry-run",
        status: "completed",
        payload: { dryRunId, sellerAccountId: row.seller_account_id },
        progress: { phase: row.status },
        event_context: { audit: ownWords },
        // Nothing takes it.
        next_eligible_at: ago(-365 * day),
        created_at: ago(day),
        updated_at: ago(minute),
        ...job,
      });
  }
  const outcomes = ["changed", "skipped", "pause-requested", "notify-only"] as const;
  for (const [run, seller, count] of [
    ["done", accounts.owner, listings],
    ["of a stranger", accounts.stranger, 2],
    ["without a job", accounts.owner, 1],
  ] as const)
    for (let n = 0; n < count; n += 1)
      await insert(db, "pricing_repricing_dry_run_traces", {
        dry_run_id: idOf(Object.keys(runs).indexOf(run) + 1),
        seller_account_id: seller,
        listing_id: id("lst", 3_000 + n),
        outcome: outcomes[n % 7 === 0 ? 2 : n % 2],
        flags: "{}",
        trace: n === traces.length ? odd : JSON.stringify(traces[n % traces.length]),
      });
  // One as the TypeScript writes it, in front of all others.
  const { enqueueDryRun } = services as Engine;
  const asked = await enqueueDryRun(
    { sellerAccountId: accounts.owner, body: { ...body, rules: everyRule }, replacingPolicyId: id("rpp", 21) },
    context,
  );
  if (!asked) throw new Error("the dry run was not taken");
}

export async function previews({ compare, at }: Bench) {
  type Told = readonly Readonly<{ dryRunId: string; status: string }>[];
  const shown = async (name: string, query: string, count: number) => {
    const { native } = await compare.same(name, 200, at(`${dryRuns}${query}`, "owner"));
    const told = native.json<Told>();
    compare.note(name, told.length === count ? null : `are ${told.length}`);
    return told;
  };
  // All but the stranger's and the two that have no job of the owner's, with the one that was asked for
  // and the one of Pricing Health.
  const all = Object.keys(runs).length - 3 + 2;
  const [first] = await shown("the dry runs", "", 25);
  await shown("every dry run", "?limit=100", all);
  await shown("the last dry run", "?limit=1", 1);
  await shown("the dry runs by the first limit", "?limit=3&limit=x&a=1", 3);
  for (const caller of ["viewer", "stranger", "recovery"] as const)
    await compare.same(`the dry runs of a ${caller}`, 200, at(dryRuns, caller));
  const limits = ["0", "101", "-1", "007", "1.0", "1e1", "%201", "1%0A", "", "99999999999999999999999"];
  for (const limit of limits) {
    await compare.same(`the dry runs by a limit of ${limit}`, 400, at(`${dryRuns}?limit=${limit}`, "owner"));
    const traces = `${dryRun("done")}/traces?limit=${limit}`;
    await compare.same(`the listings of a dry run by a limit of ${limit}`, 400, at(traces, "owner"));
  }
  await compare.same("the dry runs by a limit without a value", 400, at(`${dryRuns}?limit`, "owner"));

  for (const [name, run] of Object.entries(runs)) {
    if (name.startsWith("crowd")) continue;
    const isOwn = !["of a stranger", "without a job", "with another's job"].includes(name);
    const { native } = await compare.same(`the dry run ${name}`, isOwn ? 200 : 404, at(dryRun(name), "owner"));
    if (!isOwn) continue;
    const { status } = native.json<Told[number]>();
    const expected = run.job?.status === "failed" ? "failed" : (run.change?.status ?? "queued");
    compare.note(`the dry run ${name}`, status === expected ? null : `is ${status}`);
  }
  await compare.same("a dry run as it was asked for", 200, at(`${dryRuns}/${first!.dryRunId}`, "owner"));
  await compare.same("a stranger's own dry run", 200, at(dryRun("of a stranger"), "stranger"));
  const escaped = `${dryRuns}/${encodeURIComponent(idOf(1))}`;
  await compare.same("a dry run by an address that escapes", 200, at(escaped, "owner"));
  await compare.same("no such dry run", 404, at(nobodys, "owner"));

  const traces = `${dryRun("done")}/traces`;
  const of = async (query: string, count: number) => {
    const name = `the listings of a dry run${query}`;
    const { native } = await compare.same(name, 200, at(`${traces}${query}`, "owner"));
    const told = native.json<readonly unknown[]>().length;
    compare.note(name, told === count ? null : `are ${told}`);
    return native.text;
  };
  const text = await of("", 100);
  for (const word of ['"shippingBenefit":', '"reason":"both"', '"estimatedGain":null'])
    compare.note("the listings of a dry run", text.includes(word) ? null : `have no ${word}`);
  await of(`?after=${id("lst", 3_099)}`, listings - 100);
  await of(`?after=${id("lst", 3_099)}&limit=3`, 3);
  await of("?after=", 100);
  await of("?after=zzz", 0);
  await of("?outcome=pause-requested", 16);
  await of("?outcome=changed&limit=5", 5);
  await of("?outcome=notify-only", 0);
  await of("?outcome=changed&outcome=nothing&limit=1", 1);
  for (const query of ["outcome=", "outcome", "outcome=Changed", "outcome=changed%20", "outcome=toString"])
    await compare.same(`the listings of a dry run by ${query}`, 400, at(`${traces}?${query}`, "owner"));
  await compare.same("a dry run of no listing", 200, at(`${dryRun("running")}/traces`, "owner"));
  await compare.same("the listings of a stranger's own", 200, at(`${dryRun("of a stranger")}/traces`, "stranger"));
  for (const [name, path] of [
    ["a stranger's", `${dryRun("of a stranger")}/traces`],
    ["one without a job", `${dryRun("without a job")}/traces`],
    ["no such one", `${nobodys}/traces`],
    ["no such one by a query that is refused", `${nobodys}/traces?limit=0`],
  ] as const)
    await compare.same(`the listings of a dry run: ${name}`, 404, at(path, "owner"));
}
