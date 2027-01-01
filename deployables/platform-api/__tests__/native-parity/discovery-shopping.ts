import { everyCaller, type Bench } from "./bench";
import { accounts, id } from "./callers";
import { readable, type Answer, type Answers } from "./compare";
import { sides } from "./databases";
import { feeds } from "./discovery-shopping-fixtures";
import { ended, goingOn, jobId, missing, uncounted, type Store } from "./job-streams";
import { day } from "./times";

type Lines = readonly Readonly<Record<string, unknown>>[];

const shopping = "/google-shopping";
export const feedRows = (query = "") => `${shopping}/feed-rows?${query}`;
export const maintenance = (query = "") => `${shopping}/maintenance/preview?${query}`;
export const diagnostics = (query = "") => `${shopping}/diagnostics/snapshot?${query}`;
export const syncJob = (name: string) => `${shopping}/sync-jobs/job_${name}`;
export const operator = "platform admin";

/** A text with the time its window begins at moved to when it was asked, which is when it ends. */
export function whenAsked(text: string) {
  const [, days] = /"refreshWindowDays":(\d+)/u.exec(text) ?? [];
  const ended = (began: string) => new Date(Date.parse(began) + Number(days) * day).toISOString();
  return text.replace(/(?<="refreshCutoff":")[^"]+/gu, ended);
}
export const told = ({ text }: Answer) => readable(whenAsked(text));

/** What was expected of an answer that is the same on both sides. */
function expected<Body>(
  { compare }: Bench,
  name: string,
  { native }: Answers,
  wanted: string,
  tell: (body: Body) => readonly unknown[],
) {
  if (native.status !== 200) return;
  const found = tell(native.json<Body>()).join();
  compare.note(name, found === wanted ? null : `is ${found}, not ${wanted}`);
}

type FeedRows = Readonly<{ limit: number; refreshWindowDays: number; summary: Record<string, number>; rows: Lines }>;

export async function shoppingRows(bench: Bench) {
  const { compare, at } = bench;
  const { total, eligible, excluded, failed, disapproved, pendingDelete, stale, nearingRefresh } = feeds;
  const all = await compare.same("what goes to Google", 200, at(feedRows(), operator), { told });
  expected<FeedRows>(
    bench,
    "what goes to Google",
    all,
    [
      ...[total, eligible, excluded, excluded, failed, disapproved, pendingDelete, stale, nearingRefresh],
      ...[feeds.pendingDiagnostics, 100, 25],
    ].join(),
    ({ summary: of, limit, refreshWindowDays }) => [
      ...[of.totalRows, of.eligibleRows, of.excludedRows, of.attentionRows, of.failedRows, of.disapprovedRows],
      ...[of.pendingDeleteRows, of.staleRows, of.nearingRefreshRows, of.pendingDiagnosticsRows],
      ...[limit, refreshWindowDays],
    ],
  );
  for (const [query, count] of [
    ["filter=all", total],
    ["filter=eligible", eligible],
    ["filter=excluded", excluded],
    ["filter=failed", failed],
    ["filter=disapproved", disapproved],
    ["filter=pending-delete", pendingDelete],
    ["filter=nearing-refresh", nearingRefresh],
    ["filter=nearing-refresh&refreshWindowDays=5", 2],
    ["filter=nearing-refresh&refreshWindowDays=1.9", 10],
    ["filter=nearing-refresh&refreshWindowDays=700000", 0],
    ["filter=stale", stale],
    ["filter=pending-diagnostics", feeds.pendingDiagnostics],
    ["filter=ELIGIBLE", total],
    ["filter=&filter=failed", total],
    ["filter=failed&filter=all", failed],
    ["search=parity", total],
    ["search=+PARITY-SELLER%EF%BB%BF", 15],
    ["search=shopping_offer%251", 7],
    ["search=product_1", 10],
    ["search=%25", 15],
    ["search=%5C", 0],
    ["search=%27--", 0],
    ["search=&search=nothing", total],
    ["search=%F0%9F%90%89", 0],
    [`search=${id("lst", 20).toLowerCase()}`, 1],
    ["search=parity-seller&filter=excluded", 3],
    ["search=parity-seller&filter=nearing-refresh&refreshWindowDays=5&limit=1", 1],
    ["limit=3", 3],
    ["limit=2.9", 2],
    ["limit=0.5", 1],
    ["limit=0", total],
    ["limit=-1", total],
    ["limit=0x10", 16],
    ["limit=%201e1%20", 10],
    ["limit=ten", total],
    ["limit=Infinity", total],
    ["limit=9999", total],
    ["limit=&limit=3", total],
    ["%6Cimit=2&limit=3", 2],
    ["refreshWindowDays=0.5", total],
    ["refreshWindowDays=0", total],
    ["refreshWindowDays=-3", total],
    ["refreshWindowDays=many", total],
  ] as const) {
    const name = `what goes to Google with ${query}`;
    const answers = await compare.same(name, 200, at(feedRows(query), operator), { told });
    expected<FeedRows>(bench, name, answers, String(count), ({ rows }) => [rows.length]);
  }
}

type Preview = Readonly<{ mode: string; cleanup: Lines; refresh: Lines; total: number }>;

export async function shoppingMaintenance(bench: Bench) {
  const { compare, at } = bench;
  for (const [query, mode, cleanup, refresh] of [
    ["", "dry-run", 2, 1],
    ["mode=live", "live", 2, 1],
    ["mode=Live", "dry-run", 2, 1],
    ["mode=dry-run&mode=live", "dry-run", 2, 1],
    ["limit=1", "dry-run", 1, 0],
    ["limit=2", "dry-run", 2, 0],
    ["limit=0.5", "dry-run", 1, 0],
    ["limit=0", "dry-run", 2, 1],
    ["limit=3.9&refreshWindowDays=1", "dry-run", 2, 1],
    ["refreshWindowDays=5", "dry-run", 2, 2],
    ["refreshWindowDays=1", "dry-run", 2, 10],
    ["refreshWindowDays=0.9", "dry-run", 2, 1],
    ["refreshWindowDays=700000&limit=9999", "dry-run", 2, 0],
  ] as const) {
    const name = `what there is to do for Google with ${query}`;
    const answers = await compare.same(name, 200, at(maintenance(query), operator), { told });
    const wanted = [mode, cleanup, refresh, cleanup + refresh].join();
    expected<Preview>(bench, name, answers, wanted, (body) => [
      ...[body.mode, body.cleanup.length, body.refresh.length, body.total],
    ]);
  }
  for (const days of ["1e9", "1e300"])
    for (const path of [feedRows, maintenance])
      await compare.same(`${path("")} of ${days} days`, 400, at(path(`refreshWindowDays=${days}`), operator));
}

type Snapshot = Readonly<{ rows: Lines; launchImpact: Readonly<{ p0: boolean; p1: boolean; reasons: Lines }> }>;

export async function shoppingDiagnostics(bench: Bench) {
  const { compare, at } = bench;
  for (const [query, count, p0, p1, reasons] of [
    ["", feeds.sent, true, true, 3],
    ["limit=3", 3, false, false, 0],
    ["limit=4", 4, true, true, 2],
    ["limit=0.5", 1, false, false, 0],
    ["limit=ten", feeds.sent, true, true, 3],
    ["limit=9999&limit=1", feeds.sent, true, true, 3],
  ] as const) {
    const name = `what Google says with ${query}`;
    const answers = await compare.same(name, 200, at(diagnostics(query), operator));
    expected<Snapshot>(bench, name, answers, [count, p0, p1, reasons].join(), ({ rows, launchImpact: of }) => [
      ...[rows.length, of.p0, of.p1, of.reasons.length],
    ]);
  }
}

export async function shoppingJobs({ compare, at }: Bench) {
  for (const name of ["queued", "running", "completed", "failed", "text", "null"])
    await compare.same(`the job ${name}`, 200, at(syncJob(name), operator));
  for (const name of ["nothing", "Queued", "%F0%9F%90%89", "'--"])
    await compare.same(`the job ${name}`, 404, at(syncJob(name), operator));
}

/** Every operator reads every job. */
const watched: Store = {
  name: "job that sends it",
  context: "discovery",
  table: "discovery_google_shopping_sync_job",
  idOf: jobId,
  path: (of) => `${shopping}/sync-jobs/${of}/events`,
  by: operator,
  owned: () => ({ payload: {}, event_context: {} }),
};

export async function shoppingStreams(bench: Bench) {
  const { compare, at } = bench;
  await everyCaller(bench, "google-shopping.manage", [["GET", missing(watched), 404]]);
  for (const name of ["completed", "failed", "text", "null"])
    await compare.same(`the stream of the job ${name}`, 200, at(`${syncJob(name)}/events`, operator));
  await ended(bench, watched);
  await goingOn(bench, watched, `google-shopping:${accounts.platform}`);
  await uncounted(bench, [watched]);
}

/** What is asked for or stored in a form nobody can use. */
export async function shoppingUnread({ compare, databases, at }: Bench) {
  await compare.same("a search no row can match", 400, at(feedRows("search=%00"), operator));
  for (const path of [feedRows, maintenance])
    await compare.same("a window that ends before the first year", 400, at(path("refreshWindowDays=750000"), operator));

  const everywhere = async (sql: string, values: readonly unknown[]) => {
    for (const side of sides) await databases.on(side, "discovery").query(sql, [...values]);
  };
  const issues = (value: string) =>
    everywhere("UPDATE discovery_google_shopping_feed_rows SET diagnostic_issues = $1 WHERE row_id = $2", [
      value,
      "shopping-1",
    ]);
  await issues('"no JSON"');
  for (const path of [feedRows(), diagnostics()]) await compare.same("issues nobody can read", 500, at(path, operator));
  await compare.same("what there is to do beside them", 200, at(maintenance(), operator), { told });
  await issues('"5"');
  await compare.same("issues that are a number", 200, at(diagnostics(), operator));
  await issues("[]");

  const progress = (value: string) =>
    everywhere("UPDATE discovery_google_shopping_sync_jobs SET progress = $1 WHERE job_id = $2", [value, "job_text"]);
  await progress('"no JSON"');
  await compare.same("a job whose progress nobody can read", 500, at(syncJob("text"), operator));
  await progress("{}");
  await compare.same("a job whose progress is empty", 200, at(syncJob("text"), operator));
}
