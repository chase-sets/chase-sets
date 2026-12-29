import { atOnce, everyCaller, type Bench } from "./bench";
import { strike, type Caught } from "./collections-failures";
import type { Answer, Ask, Door } from "./compare";
import { sides, type Side } from "./databases";
import { count } from "./discovery-alerts";
import { feeds } from "./discovery-shopping-fixtures";
import { operator, syncJob, told } from "./discovery-shopping";
import type { Woken } from "./woken";

const shopping = "/google-shopping";
const [all, due, sent] = [
  `${shopping}/sync-jobs`,
  `${shopping}/maintenance/sync-jobs`,
  `${shopping}/diagnostics/refresh-jobs`,
] as const;
const [jobs, events, rows] = [
  "discovery_google_shopping_sync_jobs",
  "discovery_google_shopping_sync_job_events",
  "discovery_google_shopping_feed_rows",
] as const;

const post = ({ at }: Bench, path: string, body?: unknown): Ask => at(path, operator, { method: "POST", body });
type Job = Readonly<{ jobId: string; progress: Readonly<{ total: number }> }>;
type Told = Partial<Job> & Readonly<{ job?: Job | null }>;
const jobOf = (answer: Answer) => {
  const body = answer.json<Told>();
  return (body.jobId ? body : body.job) as Job | null;
};

export async function writers(bench: Bench) {
  await everyCaller(bench, "google-shopping.manage", [
    ["POST", all, 202],
    ["POST", sent, 202],
    // Every row there is, so that its answer tells of no time.
    ["POST", due, 400, { body: { refreshWindowDays: 1e9 } }],
  ]);
}

const odd = { valueOf: 1, toString: 1 };

export const requested = (woken: Woken) => async (bench: Bench) => {
  const { compare, at, databases } = bench;
  const before = await count(bench, jobs);
  for (const path of [all, due, sent]) await compare.same(`${path} of null`, 500, post(bench, path, "null"));
  for (const path of [all, sent])
    await compare.same(`${path} of a size that is no number`, 500, post(bench, path, { batchSize: odd }));
  for (const name of ["limit", "refreshWindowDays"])
    await compare.same(`a ${name} that is no number`, 500, post(bench, due, { [name]: odd }));
  for (const days of [1e9, 1e300, "1e9"])
    await compare.same(`what is due in ${days} days`, 400, post(bench, due, { refreshWindowDays: days }));
  await compare.alone(
    "what is due before the first year",
    "native",
    post(bench, due, { refreshWindowDays: 750_000 }),
    "front",
    400,
  );
  const refused = (await count(bench, jobs)) - before;
  compare.note("refused jobs", refused === 0 ? null : `added ${refused}`);

  const asked = [
    ["every row", all, undefined, feeds.total],
    ["every row, of no JSON", all, "{", feeds.total],
    ["every row, of a list", all, [], feeds.total],
    ["every row, of a text", all, '"live"', feeds.total],
    ["every row, live", all, { mode: "live", batchSize: 7 }, feeds.total],
    ["every row, by a word nobody knows", all, { mode: "Live", batchSize: " 0x10 " }, feeds.total],
    ["every row, too many at a time", all, { batchSize: 9_999 }, feeds.total],
    ["every row, half at a time", all, { batchSize: 0.5 }, feeds.total],
    ["every row, one and a half at a time", all, { batchSize: [1.5] }, feeds.total],
    ["every row, none at a time", all, { batchSize: 0 }, feeds.total],
    ["every row, all at a time", all, '{"batchSize":1e999}', feeds.total],
    ["what was sent", sent, {}, feeds.sent],
    ["what was sent, live", sent, { mode: "live", batchSize: "3", requestedByUserId: "nobody" }, feeds.sent],
    ["what is due", due, {}, 3],
    ["what is due, live", due, { mode: "live" }, 3],
    ["what is due, one at most", due, { limit: 1 }, 1],
    ["what is due, two at most", due, { limit: "2.9" }, 2],
    ["what is due in five days", due, { refreshWindowDays: 5 }, 4],
    ["what is due in a day", due, { refreshWindowDays: 1, limit: -1 }, 12],
    ["what is due in no days", due, { refreshWindowDays: 0 }, 3],
  ] as const;
  const heard = await woken(bench, async () => {
    for (const [name, path, body, total] of asked) {
      const answers = await compare.same(`a job for ${name}`, 202, post(bench, path, body), { told });
      const found = jobOf(answers.native)?.progress.total;
      compare.note(`a job for ${name}`, found === total ? null : `is for ${found}, not ${total}`);
      // Either host tells of it.
      const own = (side: Side) => at(syncJob("").replace("job_", jobOf(answers[side])!.jobId), operator);
      for (const door of ["front", "back"] as const satisfies readonly Door[])
        await compare.same(`the job for ${name}, by ${door}`, 200, own, { door });
    }
  });
  compare.note("the workers", heard.native.length === asked.length ? null : `are woken ${heard.native.length} times`);
  for (const [n, notice] of heard.typescript.entries())
    compare.note(`the workers, ${n}`, compare.twins.difference(notice, heard.native[n] ?? ""));

  // Nothing goes to Google, so nothing is due, and a sync is of no rows.
  const everywhere = async (sql: string) => {
    for (const side of sides) await databases.on(side, "discovery").query(sql);
  };
  await everywhere(`CREATE TABLE parity_feed_rows AS TABLE ${rows}`);
  await everywhere(`DELETE FROM ${rows}`);
  const none = await compare.same("a job for nothing that is due", 200, post(bench, due, {}), { told });
  compare.note("a job for nothing that is due", jobOf(none.native) === null ? null : "is added");
  for (const path of [all, sent]) await compare.same(`${path} without rows`, 202, post(bench, path, {}));
  await everywhere(`INSERT INTO ${rows} SELECT * FROM parity_feed_rows`);
  await everywhere("DROP TABLE parity_feed_rows");
};

const crowded = 12;

/** Many jobs at once, half of them at either host. */
export async function crowds(bench: Bench) {
  const { compare } = bench;
  const [before, said] = [await count(bench, jobs), await count(bench, events)];
  const asks = Array.from({ length: crowded }, (_, n) => post(bench, [all, due, sent][n % 3]!, {}));
  const answers = await atOnce(bench, "jobs at once", [202], asks);
  const ids = [...new Set(answers.map((answer) => jobOf(answer)!.jobId))];
  compare.note("jobs at once", ids.length === crowded ? null : `are ${ids.length}`);
  const added = [(await count(bench, jobs)) - before, (await count(bench, events)) - said];
  compare.note("jobs at once", added.every((count) => count === crowded) ? null : `stored ${added}`);
  const first = `sequence = 1 AND job_id IN (${ids.map((id) => `'${id}'`).join(", ")})`;
  const firsts = await count(bench, events, first);
  compare.note("their events", firsts === crowded ? null : `begin ${firsts} times`);
}

/** The host dies before a job is committed, or as it is, and the operator asks again. */
export async function failures(bench: Bench) {
  const { compare } = bench;
  const counts = () => Promise.all([count(bench, jobs), count(bench, events)]);
  const lost: Caught = { table: events, on: `BEFORE INSERT ON ${events}`, when: "true" };
  const stored: Caught = {
    table: events,
    on: `AFTER INSERT ON ${events} DEFERRABLE INITIALLY DEFERRED`,
    when: "true",
    kind: "CONSTRAINT",
  };
  for (const path of [all, due])
    for (const isStored of [false, true]) {
      const name = `${isStored ? "as" : "before"} a job is stored, ${path}`;
      const before = await counts();
      await strike(bench, "discovery", name, post(bench, path, {}), isStored ? stored : lost, isStored);
      // All of a job is there, or nothing.
      const after = await counts();
      const isWhole = after.every((count, n) => count - before[n]! === Number(isStored));
      compare.note(name, isWhole ? null : `stored ${before} and then ${after}`);
      await compare.alone(`${name}, again`, "native", post(bench, path, {}), "front", 202);
    }
}
