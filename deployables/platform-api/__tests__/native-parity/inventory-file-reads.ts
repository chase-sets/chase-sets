import { everyCaller, type Bench } from "./bench";
import { accounts } from "./callers";
import { asked, batches, batchId, elsewhere, jobId, jobs, runId, runs } from "./inventory-files";
import { ended, goingOn, jobId as watchedId, missing, uncounted, type Store } from "./job-streams";
import { expected, unread } from "./payments-reads";

type Line = Readonly<Record<string, unknown>>;

export const files = "/import-batches";
export const file = (n: number, query = "") => `${files}/${batchId(n)}${query}`;
export const job = (n: number) => `${files}/jobs/${jobId(n)}`;
export const records = "/switching-tools";
export const record = (n: number, more = "") => `${records}?run=${runId(n)}${more}`;

const watched: Store = {
  name: "import",
  context: "inventory",
  table: "inventory_import_batch_job",
  idOf: watchedId,
  path: (of) => `${files}/jobs/${of}/events`,
  by: "owner",
  other: "stranger",
  owned: (_, account) => ({ payload: { accountId: account }, event_context: asked(1, account) }),
};

/** Only who asked for an import may watch it. */
export async function streams(bench: Bench) {
  const { compare, at } = bench;
  await everyCaller(bench, "inventory.view", [["GET", missing(watched), 404]]);
  for (const name of ["failed", "ambiguous"] as const)
    await compare.same(`the stream of an import: ${name}`, 200, at(`${job(jobs[name])}/events`, "owner"));
  for (const name of ["ofAnotherMember", "ofStranger", "ofAnotherTenant", "withoutContext", "withoutAudit"] as const)
    await compare.same(`the stream of an import: ${name}`, 404, at(`${job(jobs[name])}/events`, "owner"));
  await ended(bench, watched);
  await goingOn(bench, watched, `account:${accounts.owner}`);
  await uncounted(bench, [watched]);
}

export async function imports(bench: Bench) {
  const { compare, at } = bench;
  type Items = Readonly<{ items: readonly Line[]; total: number; count: number }>;
  const { native } = await compare.same("the owner's files", 200, at(files, "owner"));
  const states = () => native.json<Items>().items.map((one) => one.status);
  // The replaced one is not listed. One of a connector never tells that it is over.
  expected(bench, "the owner's files", native, states, [
    "partial",
    "ready-to-commit",
    "expired",
    "committed",
    "failed-safe",
    "validating",
    "committing",
    "ready-to-commit",
    "uploaded",
    "ambiguous",
  ]);
  for (const [query, right] of [
    ["?limit=3&offset=9", [1, 10, 1]],
    ["?offset=10", [0, 10, 0]],
    ["?limit=0&offset=-2", [1, 10, 1]],
    ["?limit=1000", [10, 10, 10]],
  ] as const) {
    const { native } = await compare.same(`files${query}`, 200, at(`${files}${query}`, "owner"));
    const shown = () => {
      const { items, total, count } = native.json<Items>();
      return [items.length, total, count];
    };
    expected(bench, `files${query}`, native, shown, right);
  }
  await compare.same("another's files", 200, at(files, "stranger"));
  await compare.same("no files", 200, at(files, "recovery"));
  await compare.same("where files may come from", 200, at(`${files}/sources`, "owner"));

  type Told = Readonly<{
    status: string;
    can_commit: boolean;
    commit_ready_count: number;
    held_count: number;
    unpriced_count: number;
    rows: readonly Line[];
  }>;
  for (const [name, right] of [
    ["partial", ["partial", true, 4, 1, 1, 9]],
    ["fromList", ["ready-to-commit", false, 0, 0, 0, 1]],
    ["expired", ["expired", false, 2, 0, 0, 0]],
    ["committed", ["committed", false, 0, 0, 0, 0]],
    ["failed", ["failed-safe", false, 2, 0, 0, 0]],
    ["validating", ["validating", false, 2, 0, 0, 0]],
    ["committing", ["committing", false, 2, 0, 0, 0]],
    ["ambiguous", ["ambiguous", false, 2, 0, 0, 0]],
    ["uploaded", ["uploaded", false, 0, 0, 0, 0]],
    ["replacedShadow", ["ready-to-commit", false, 0, 0, 0, 0]],
    ["shadow", ["ready-to-commit", false, 0, 1, 0, 2]],
  ] as const) {
    const { native } = await compare.same(`a file: ${name}`, 200, at(file(batches[name]), "owner"));
    const told = () => {
      const one = native.json<Told>();
      return [one.status, one.can_commit, one.commit_ready_count, one.held_count, one.unpriced_count, one.rows.length];
    };
    expected(bench, `a file: ${name}`, native, told, right);
  }
  for (const query of ["?limit=2", "?limit=2&offset=7", "?offset=9", "?limit=1e1", "?offset="])
    await compare.same(`rows by ${query}`, 200, at(file(batches.partial, query), "owner"));
  for (const query of [
    "?limit=0",
    "?limit=101",
    "?limit=",
    "?limit=1.5",
    "?limit=x",
    "?offset=-1",
    "?offset=9007199254740992",
  ]) {
    await compare.same(`rows by ${query}`, 400, at(file(batches.partial, query), "owner"));
    await compare.same(`rows of no file by ${query}`, 400, at(file(999, query), "owner"));
  }
  for (const [name, path, caller] of [
    ["another's", file(batches.ofStranger), "owner"],
    ["the owner's", file(batches.partial), "stranger"],
    ["none", file(999), "owner"],
    ["an odd one", `${files}/%F0%9F%90%89`, "owner"],
  ] as const)
    await compare.same(`a file: ${name}, asked by ${caller}`, 404, at(path, caller));

  for (const name of ["failed", "validating", "committing", "ambiguous"] as const)
    await compare.same(`work on a file: ${name}`, 200, at(job(jobs[name]), "owner"));
  await compare.same("a member's own work", 200, at(job(jobs.ofAnotherMember), "manager"));
  await compare.same("another's own work", 200, at(job(jobs.ofStranger), "stranger"));
  for (const name of ["ofAnotherMember", "ofStranger", "ofAnotherTenant"] as const)
    await compare.same(`work on a file: ${name}`, 404, at(job(jobs[name]), "owner"));
  await compare.same("the owner's work, asked by a member", 404, at(job(jobs.failed), "manager"));
  await compare.same("no work", 404, at(job(999), "owner"));
  await compare.same("work nobody is said to have asked for", 404, at(job(jobs.withoutContext), "owner"));
  await compare.same("work without an audit", 404, at(job(jobs.withoutAudit), "owner"));
}

export async function switching(bench: Bench) {
  const { compare, at } = bench;
  type Told = Readonly<{
    status: string;
    activation: Readonly<{ blockers: readonly string[] }>;
    comparison?: Readonly<{ differenceCount: number; groupCount: number; units: unknown }>;
  }>;
  const asks = async (
    name: string,
    path: string,
    right: readonly unknown[],
    caller: "owner" | "stranger" | "recovery" = "owner",
  ) => {
    const { native } = await compare.same(name, 200, at(path, caller));
    const told = () => {
      const { status, activation, comparison } = native.json<Told>();
      return [status, activation.blockers.length, comparison?.differenceCount ?? null, comparison?.groupCount ?? null];
    };
    expected(bench, name, native, told, right);
    compare.note(name, native.headers["cache-control"] === "no-store" ? null : "may be stored");
    return native;
  };
  // The places of the record, and the one it does not name.
  const groups = 2 + elsewhere + 1;
  const last = await asks("the last record", records, ["review", 2, 30, groups]);
  expected(bench, "the last record's units", last, () => last.json<Told>().comparison?.units, {
    agreeingUnits: 7,
    agree: 7,
    differ: 2,
    duplicated: 2,
    unresolved: 26,
    expected: 96,
    available: 8,
  });
  await asks("a record that is asked for", record(runs.whole), ["review", 2, 30, groups]);
  await asks("a record in capitals", `${records}?run=${runId(runs.whole).toUpperCase()}`, ["review", 2, 30, groups]);
  for (const more of [
    "&offset=25",
    "&groupOffset=25",
    "&offset=25&groupOffset=10",
    "&offset=10000000",
    "&offset=",
    "&offset=1e1",
  ])
    await asks(`a page by ${more}`, record(runs.whole, more), ["review", 2, 30, groups]);
  await asks("a record that is not whole", record(runs.inParts), ["partial", 1, null, null]);
  await asks("a file", record(runs.ofFile), ["review", 4, 4, 1]);
  await asks("a file that agrees", record(runs.agreeing), ["file-compared", 2, 0, 1]);
  await asks("a record without stock", record(runs.withoutStock), ["no-baseline", 3, 3, 3]);
  await asks("a record that agrees", records, ["matched", 1, 0, 1], "stranger");
  await asks("no record", records, ["empty", 1, null, null], "recovery");

  for (const [name, path, caller] of [
    ["another's", record(runs.ofStranger), "owner"],
    ["the owner's", record(runs.whole), "stranger"],
    ["none", record(999), "owner"],
    ["none at all", record(999), "recovery"],
  ] as const)
    await compare.same(`a record: ${name}, asked by ${caller}`, 404, at(path, caller));
  for (const query of [
    "run=",
    "run=1",
    `run=${runId(1).replace("-4", "-7")}`,
    `run=${runId(1)}x`,
    "offset=-1",
    "offset=10000001",
    "offset=1.5",
    "groupOffset=x",
    "groupOffset=-1",
  ])
    await compare.same(`a record by ${query}`, 400, at(`${records}?${query}`, "owner"));
  await unread(bench, "a record with fewer rows than it says", at(record(runs.short), "owner"), 500);
}
