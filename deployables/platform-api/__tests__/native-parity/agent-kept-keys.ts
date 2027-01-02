import { sameKept, keysOf } from "./agent-call-logs";
import { busy, call, expected, holder, nobody, same, unavailable, wrong } from "./agent-calls";
import { during, minted, throughMemberships } from "./agent-operators";
import { atOnce, type Bench } from "./bench";
import { accounts, id } from "./callers";
import { strike, type Caught } from "./collections-failures";
import type { Answer, Answers, Ask, Door } from "./compare";
import { sides, type Side } from "./databases";
import { count } from "./discovery-alerts";
import { feeds } from "./discovery-shopping-fixtures";

type Headers = Readonly<Record<string, string>>;
type Row = Readonly<Record<string, unknown>>;
type Job = Readonly<{ jobId: string; progress: Readonly<{ total: number }> }>;
type Told = Readonly<{ result?: Readonly<{ structuredContent?: Partial<Job> & Readonly<{ job?: Job | null }> }> }>;

const full = "discovery.enqueue-google-shopping-dry-run-full-sync";
const diagnostics = "discovery.enqueue-google-shopping-diagnostics-refresh";
const maintenance = "discovery.enqueue-google-shopping-dry-run-maintenance-sync";
/** What an operator agrees to, in the words of each. */
const sentences = {
  [full]: "Enqueue Google Shopping Dry-Run Full Sync.",
  [diagnostics]: "Enqueue Google Shopping Diagnostics Refresh.",
  [maintenance]: "Enqueue Google Shopping Dry-Run Maintenance Sync.",
} as const;
/** What somebody says instead. */
const said = "Somebody's own words.";
type Sync = keyof typeof sentences;
const syncs = Object.keys(sentences) as readonly Sync[];
const jobs = "discovery_google_shopping_sync_jobs";
const events = "discovery_google_shopping_sync_job_events";
const rows = "discovery_google_shopping_feed_rows";
const doors = ["front", "back"] as const satisfies readonly Door[];

const internal = "Internal server error.";
export const unknown =
  "The outcome of the call with this idempotency key is unknown. Look up whether it took effect. The key will not run it again.";
const tooOld =
  "This idempotency key was used before and its answer is no longer kept. Look up what that call did. The key will not run it again.";
export const inProgress = "A matching MCP tool call is already in progress. Retry later.";
export const otherArguments = "Idempotency key was already used with different MCP tool arguments.";

let keys = 0;
/** A key nobody has used, which is no UUID. */
const key = () => `kept key ${(keys += 1)}`;
const given = (tool: Sync, change: Row = {}): Row => ({
  idempotencyKey: key(),
  confirmed: true,
  confirmationText: sentences[tool],
  ...change,
});
/** The owner operates the platform from the first phase on, by what the stream of their membership says. */
const operator = ({ fixture }: Bench) => fixture.callers.owner.headers;
const asks = (bench: Bench, tool: Sync, change: Row = {}, headers: Headers = operator(bench)) =>
  call(tool, given(tool, change), headers);

const jobIn = (answer: Answer) => {
  const { result } = answer.json<Told>();
  const told = result?.structuredContent;
  return (told?.jobId ? told : told?.job) as Job | null | undefined;
};
const jobOf = (answers: Answers, side: Side = "native") => jobIn(answers[side])?.jobId;
const found = ({ compare }: Bench, name: string, is: unknown, wanted: unknown) =>
  compare.note(name, is === wanted ? null : `is ${String(is)}, not ${String(wanted)}`);

/**
 * What stands under each key is the same on both sides, and is then thrown away. Where a call names what each side made
 * (`isMinted`), its digest is another one on each.
 */
export async function sameKeys(bench: Bench, name: string, least = 1, isMinted = false) {
  const { compare, databases } = bench;
  const control = databases.control();
  const on = (side: Side) =>
    ({ query: (text: string) => control.query(text.replaceAll("KEYS", keysOf(side))) }) as never;
  // What an answer says as text is compared wherever somebody is told it.
  const kept = await compare.rows(
    name,
    on,
    `SELECT (to_jsonb(kept) - 'updated_at' - 'expires_at' - 'response'${isMinted ? " - 'request_hash'" : ""} || jsonb_build_object(
        'lives', expires_at - updated_at, 'refusal', response #> '{result,isError}', 'words',
        CASE WHEN response #> '{result,isError}' IS NOT NULL THEN response #> '{result,content}' END,
        'members', response - 'result', 'told', regexp_replace(
          (response #> '{result,structuredContent}')::text, '"refreshCutoff": "[^"]+"', '"refreshCutoff": ""')))::text AS row
      FROM KEYS kept ORDER BY created_at, key`,
  );
  compare.note(name, kept >= least ? null : `only ${kept} keys are kept`);
  await forget(bench);
}

export async function forget({ databases }: Bench) {
  for (const side of sides) await databases.control().query(`DELETE FROM ${keysOf(side)}`);
}

export async function everybody(bench: Bench) {
  const { compare, fixture } = bench;
  for (const [name, { headers, may }] of Object.entries(fixture.callers))
    for (const tool of syncs) {
      const its = `${tool} for ${name}`;
      const answers = await same(compare, its, may === null ? 401 : 200, asks(bench, tool, {}, headers));
      expected(bench, its, answers, may === null ? nobody : unavailable);
    }
  const none = await bench.databases.control().query(`SELECT FROM ${keysOf("native")}`);
  found(bench, "the keys of who may not", none.rows.length, 0);
  await throughMemberships(bench, async (when, callers, operates) => {
    for (const [name, headers] of Object.entries(callers))
      for (const tool of when === during ? syncs : ([full] as const)) {
        const its = `${tool} for the ${name} ${when}`;
        const may = operates && name !== "agent without operations" && name !== "agent that reads";
        expected(bench, its, await same(compare, its, 200, asks(bench, tool, {}, headers)), may ? null : unavailable);
      }
  });
  await sameKept(bench, "what was kept of every caller", 50);
  await sameKeys(bench, "the keys of every caller", 15);
}

/** What is refused before a key counts, and what a tool refuses once it does. */
export async function misfits(bench: Bench) {
  const { compare } = bench;
  const invalid = "Invalid MCP tool arguments.";
  const before = await count(bench, jobs);
  for (const tool of syncs)
    for (const [name, change] of [
      ["no key", { idempotencyKey: undefined }],
      ["a key that is a number", { idempotencyKey: 5 }],
      ["no sentence", { confirmationText: undefined }],
      ["a live sync", { mode: "live" }],
      ["a mode of spaces", { mode: " " }],
      ["a number in a text", tool === maintenance ? { limit: "1" } : { batchSize: "1" }],
      ["half a number", tool === maintenance ? { refreshWindowDays: 1.5 } : { batchSize: 1.5 }],
      ["more than it takes", { rows: 1 }],
    ] as const) {
      const its = `${tool} given ${name}`;
      const answers = await same(compare, its, 200, asks(bench, tool, change));
      found(bench, its, wrong(answers)?.startsWith(invalid), true);
    }
  const long = "\u{1f600}".repeat(100);
  for (const [name, change, words] of [
    ["an empty key", { idempotencyKey: "" }, "An idempotency key is required for this MCP tool."],
    ["a key of spaces", { idempotencyKey: " \ufeff\n" }, "An idempotency key is required for this MCP tool."],
    ["a long key", { idempotencyKey: `${long}a` }, "The idempotency key must be 200 characters or fewer."],
    ["a key in lines", { idempotencyKey: "a\nb" }, "The idempotency key contains characters that cannot be used."],
    [
      "a key with a zero",
      { idempotencyKey: "a\u0000b" },
      "The idempotency key contains characters that cannot be used.",
    ],
    ["a key and no yes", { idempotencyKey: "", confirmed: false }, "Confirmation is required for this MCP tool."],
    ["another sentence", { confirmationText: said }, `Confirmation text must exactly match '${sentences[full]}'.`],
  ] as const)
    expected(bench, name, await same(compare, name, 200, asks(bench, full, change)), words);
  found(bench, "the jobs of misfits", await count(bench, jobs), before);
  expected(
    bench,
    "a key as long as may be",
    await same(compare, "a key as long as may be", 200, asks(bench, full, { idempotencyKey: ` ${long} ` })),
    null,
  );

  // A tool's own refusal is what its key stands for from then on.
  for (const [tool, change, words] of [
    [full, { batchSize: 0 }, "batchSize must be a positive integer."],
    [diagnostics, { batchSize: -1 }, "batchSize must be a positive integer."],
    [maintenance, { limit: 0, refreshWindowDays: 0 }, "limit must be a positive integer."],
    [maintenance, { refreshWindowDays: 0 }, "refreshWindowDays must be a positive integer."],
    [maintenance, { refreshWindowDays: 36_501 }, "refreshWindowDays must be at most 36500."],
  ] as const) {
    const its = `${tool} given ${JSON.stringify(change)}`;
    const ask = asks(bench, tool, change);
    for (const door of ["front", "back", "front"] as const)
      expected(bench, `${its}, by ${door}`, await same(compare, `${its}, by ${door}`, 200, ask, { door }), words);
  }
  found(bench, "the jobs of all misfits", await count(bench, jobs), before + 1);
  await sameKept(bench, "what was kept of misfits", 40);
  await sameKeys(bench, "the keys of misfits", 6);
}

/** A sync is asked for once under a key, at whichever host. */
export async function repeated(bench: Bench) {
  const { compare, fixture } = bench;
  for (const [name, tool, change, total] of [
    ["every row", full, {}, feeds.total],
    ["every row, a few at a time", full, { batchSize: 7, mode: "dry-run" }, feeds.total],
    ["every row, too many at a time", full, { batchSize: 9_999 }, feeds.total],
    ["what was sent", diagnostics, {}, feeds.sent],
    ["what was sent, one at a time", diagnostics, { batchSize: 1 }, feeds.sent],
    ["what is due", maintenance, {}, 3],
    ["what is due, one at most", maintenance, { limit: 1 }, 1],
    ["what is due in a day", maintenance, { refreshWindowDays: 1 }, 12],
    ["what is due in a hundred years", maintenance, { refreshWindowDays: 36_500 }, null],
  ] as const) {
    const before = await count(bench, jobs);
    const ask = asks(bench, tool, change);
    const told: (string | undefined)[] = [];
    for (const door of keys % 2 ? (["front", "back", "front"] as const) : (["back", "front", "back"] as const)) {
      const answers = await same(compare, `${name}, by ${door}`, 200, ask, { door });
      expected(bench, `${name}, by ${door}`, answers, null);
      told.push(jobOf(answers));
      if (total !== null) found(bench, `the rows of ${name}`, jobIn(answers.native)?.progress.total, total);
    }
    found(bench, `the jobs told for ${name}`, new Set(told).size, 1);
    if (total !== null) found(bench, `the jobs of ${name}`, await count(bench, jobs), before + 1);
  }

  const own = given(maintenance, { limit: 2, refreshWindowDays: 5 });
  const first = await same(compare, "a sync under a key", 200, call(maintenance, own, operator(bench)));
  const once = async (name: string, tool: Sync, args: Row, words: string | null, isSame: boolean) => {
    const before = await count(bench, jobs);
    for (const door of doors) {
      const answers = await same(compare, `${name}, by ${door}`, 200, call(tool, args, operator(bench)), { door });
      expected(bench, `${name}, by ${door}`, answers, words);
      if (words === null) found(bench, `${name}: its job`, jobOf(answers) === jobOf(first), isSame);
    }
    found(bench, `${name}: its jobs`, await count(bench, jobs), before + Number(words === null && !isSame));
  };
  await once("in another order", maintenance, Object.fromEntries(Object.entries(own).reverse()), null, true);
  await once(
    "with spaces around its key",
    maintenance,
    { ...own, idempotencyKey: ` ${String(own.idempotencyKey)}\n` },
    null,
    true,
  );
  await once("with another number", maintenance, { ...own, limit: 3 }, otherArguments, false);
  await once(
    "with spaces in its sentence",
    maintenance,
    { ...own, confirmationText: `${sentences[maintenance]} ` },
    otherArguments,
    false,
  );
  await once("with its mode said", maintenance, { ...own, mode: "dry-run" }, otherArguments, false);
  await once("for another sync", full, given(full, { idempotencyKey: own.idempotencyKey }), null, false);
  // Somebody who may not is told so, whatever the key stands for.
  const theirs = await same(compare, "by another", 200, call(maintenance, own, fixture.callers.viewer.headers));
  expected(bench, "by another", theirs, unavailable);

  // A request too long for this host is carried out by the TypeScript API, under the same key.
  for (const isLongFirst of [true, false]) {
    const short = asks(bench, maintenance, { limit: 4 });
    const long = { ...short, body: { ...(short.body as Row), beside: "x".repeat(70_000) } };
    const before = await count(bench, jobs);
    const told: (string | undefined)[] = [];
    for (const isLong of [isLongFirst, !isLongFirst]) {
      const its = `a ${isLong ? "long" : "short"} request${isLong === isLongFirst ? "" : ", again"}`;
      const answers = await same(compare, its, 200, isLong ? long : short, { relayed: isLong });
      expected(bench, its, answers, null);
      told.push(jobOf(answers));
    }
    found(bench, "the job of a long request", told[0], told[1]);
    found(bench, "the jobs of a long request", await count(bench, jobs), before + 1);
  }

  // Nothing goes to Google, so nothing is due. That is what the key stands for then, whatever is due later.
  const everywhere = async (sql: string) => {
    for (const side of sides) await bench.databases.on(side, "discovery").query(sql);
  };
  await everywhere(`CREATE TABLE parity_feed_rows AS TABLE ${rows}`);
  await everywhere(`DELETE FROM ${rows}`);
  const nothing = asks(bench, maintenance);
  for (const isLater of [false, true]) {
    if (isLater) await everywhere(`INSERT INTO ${rows} SELECT * FROM parity_feed_rows`);
    const its = `a sync of nothing${isLater ? ", later" : ""}`;
    const answers = await same(compare, its, 200, nothing);
    expected(bench, its, answers, null);
    found(bench, its, jobIn(answers.native), null);
  }
  await everywhere("DROP TABLE parity_feed_rows");
  await sameKept(bench, "what was kept of repetitions", 40);
  await sameKeys(bench, "the keys of repetitions", 14);
}

/** What a key stands for that was used before, as the row under it says. */
export async function known(bench: Bench) {
  const { compare, databases } = bench;
  const before = await count(bench, jobs);
  let used = 0;
  for (const [name, change, words, others] of [
    ["one under way", "status = 'pending', response = NULL, expires_at = NULL", inProgress, otherArguments],
    [
      "one under way for almost two minutes",
      "status = 'pending', response = NULL, updated_at = now() - interval '100 seconds'",
      inProgress,
      otherArguments,
    ],
    [
      "one that never ended",
      "status = 'pending', response = NULL, updated_at = now() - interval '121 seconds'",
      unknown,
      otherArguments,
    ],
    ["one that ended without an answer", "response = NULL", unknown, otherArguments],
    ["one that ended with nothing", "response = 'null'", unknown, otherArguments],
    ["one that ended almost a week ago", "updated_at = now() - interval '167 hours'", null, otherArguments],
    ["one that ended a week ago", "updated_at = now() - interval '7 days'", tooOld, otherArguments],
    [
      "one that never ended a week ago",
      "status = 'pending', response = NULL, updated_at = now() - interval '7 days'",
      unknown,
      otherArguments,
    ],
    ["one whose time is over", "expires_at = now() - interval '1 day'", null, otherArguments],
  ] as const) {
    const args = given(diagnostics, { batchSize: 3 });
    const first = await same(compare, `${name}, at first`, 200, call(diagnostics, args, operator(bench)));
    used += 1;
    for (const side of sides)
      await databases
        .control()
        .query(`UPDATE ${keysOf(side)} SET ${change} WHERE created_at = (SELECT max(created_at) FROM ${keysOf(side)})`);
    for (const door of doors) {
      const again = await same(compare, `${name}, by ${door}`, 200, call(diagnostics, args, operator(bench)), { door });
      expected(bench, `${name}, by ${door}`, again, words);
      if (words === null) found(bench, `${name}: its job`, jobOf(again), jobOf(first));
      const other = call(diagnostics, { ...args, batchSize: 4 }, operator(bench));
      const its = `${name}, asked for otherwise by ${door}`;
      expected(bench, its, await same(compare, its, 200, other, { door }), others);
    }
  }
  found(bench, "the jobs of keys that were used", await count(bench, jobs), before + used);
  await sameKept(bench, "what was kept of keys that were used", 30);
  await forget(bench);
}

/** A call that finds no place has not used its key up. */
export async function places(bench: Bench) {
  const { compare, databases } = bench;
  const whom = { accountId: accounts.owner, actorId: id("usr", 1), clientAddress: "203.0.113.7" };
  const free = await holder(bench)(2, { ...whom, limitKind: "write", toolName: full });
  const ask = asks(bench, full);
  const before = await count(bench, jobs);
  expected(bench, "without a place", await same(compare, "without a place", 200, ask), busy);
  for (const side of sides) {
    const left = await databases.control().query(`SELECT FROM ${keysOf(side)}`);
    found(bench, `the keys of ${side} without a place`, left.rows.length, 0);
  }
  await free();
  expected(bench, "with a place again", await same(compare, "with a place again", 200, ask), null);
  found(bench, "the jobs of one that waited", await count(bench, jobs), before + 1);
  await sameKept(bench, "what was kept of places", 2);
  await sameKeys(bench, "the keys of places");
}

/** What fails here may have been done, so its key stays used. */
export async function failures(bench: Bench) {
  const { compare, databases } = bench;
  const move = async (from: string, to: string) => {
    for (const side of sides) await databases.on(side, "discovery").query(`ALTER TABLE ${from} RENAME TO ${to}`);
  };
  for (const tool of syncs) {
    const ask = asks(bench, tool);
    await move(rows, `${rows}_away`);
    const its = `${tool} that fails`;
    expected(bench, its, await same(compare, its, 200, ask), `${internal} ${unknown}`);
    await move(`${rows}_away`, rows);
    for (const door of doors)
      expected(bench, `${its}, by ${door}`, await same(compare, `${its}, by ${door}`, 200, ask, { door }), inProgress);
  }
  await sameKept(bench, "what was kept of failures", 3);
  await sameKeys(bench, "the keys of failures", 3);

  // An answer that cannot be kept is told all the same, and once.
  const control = databases.control();
  await control.query(`CREATE FUNCTION parity_unkept() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN RAISE EXCEPTION 'the parity test broke this write'; END $$`);
  for (const side of sides)
    await control.query(
      `CREATE TRIGGER parity_unkept BEFORE UPDATE ON ${keysOf(side)} FOR EACH ROW EXECUTE FUNCTION parity_unkept()`,
    );
  const ask = asks(bench, full);
  const before = await count(bench, jobs);
  expected(bench, "an answer nobody can keep", await same(compare, "an answer nobody can keep", 200, ask), null);
  for (const side of sides) await control.query(`DROP TRIGGER parity_unkept ON ${keysOf(side)}`);
  await control.query("DROP FUNCTION parity_unkept()");
  expected(bench, "it is asked for again", await same(compare, "it is asked for again", 200, ask), inProgress);
  found(bench, "the jobs of an answer nobody can keep", await count(bench, jobs), before + 1);
  await sameKeys(bench, "the keys of an answer nobody can keep");

  // Without the keys nothing is changed.
  for (const side of sides) await control.query(`ALTER TABLE ${keysOf(side)} RENAME TO parity_away`);
  await same(compare, "a sync whose key nobody can keep", 500, asks(bench, full));
  await control.query("ALTER TABLE parity_away RENAME TO platform_ucp_idempotency_records");
  await control.query("ALTER TABLE typescript.parity_away RENAME TO platform_ucp_idempotency_records");
  found(bench, "the jobs without keys", await count(bench, jobs), before + 1);
  await sameKept(bench, "what was kept without keys", 1);
}

/** The jobs of both sides are the same, in every column. */
export async function stored({ compare, databases }: Bench) {
  for (const [table, key] of [
    [jobs, "created_at, job_id"],
    [events, "created_at, job_id, sequence"],
  ] as const) {
    const on = (side: Side) => databases.on(side, "discovery");
    const kept = await compare.rows(table, on, `SELECT to_jsonb(row)::text AS row FROM ${table} row ORDER BY ${key}`);
    compare.note(table, kept > 20 ? null : `only ${kept} rows`);
  }
}

/** One key gives one job, however many ask at once and whoever dies. */
export async function crowds(bench: Bench) {
  const { compare, databases } = bench;
  const idsOf = (answers: readonly Answer[]) => new Set(answers.flatMap((answer) => jobIn(answer)?.jobId ?? []));
  const words = (answer: Answer) => wrong({ native: answer, typescript: answer });
  let before = await count(bench, jobs);
  const one = asks(bench, full);
  const once = await atOnce(
    bench,
    "one key many times",
    [200],
    Array.from({ length: 8 }, () => one),
  );
  found(bench, "the jobs told of one key", idsOf(once).size, 1);
  const odd = once.map(words).filter((told) => told !== null && told !== inProgress);
  found(bench, "what else is told of one key", odd.join(), "");
  found(bench, "the jobs of one key", await count(bench, jobs), before + 1);

  before = await count(bench, jobs);
  const many = Array.from({ length: 8 }, (_, n) => asks(bench, syncs[n % 3]!));
  const told = await atOnce(bench, "many keys at once", [200], many);
  const refused = told.map(words).filter((why) => why !== null && why !== busy);
  found(bench, "what else is told of many keys", refused.join(), "");
  found(bench, "the jobs of many keys", await count(bench, jobs), before + idsOf(told).size);
  for (const [n, ask] of many.entries())
    expected(bench, `the key ${n} again`, await alone(bench, `the key ${n} again`, ask), null);
  found(bench, "the jobs of many keys in the end", await count(bench, jobs), before + many.length);

  const lost: Caught = { table: events, on: `BEFORE INSERT ON ${events}`, when: "true" };
  const stored: Caught = {
    table: events,
    on: `AFTER INSERT ON ${events} DEFERRABLE INITIALLY DEFERRED`,
    when: "true",
    kind: "CONSTRAINT",
  };
  for (const isStored of [false, true]) {
    const name = `${isStored ? "as" : "before"} a job is stored`;
    const ask = asks(bench, full);
    before = await count(bench, jobs);
    await strike(bench, "discovery", name, ask, isStored ? stored : lost, isStored);
    found(bench, name, await count(bench, jobs), before + Number(isStored));
    for (const wanted of [inProgress, unknown]) {
      for (const door of doors)
        expected(bench, `${name}, ${door}`, await alone(bench, `${name}, ${door}`, ask, door), wanted);
      await databases
        .control()
        .query(
          `UPDATE ${keysOf("native")} SET updated_at = updated_at - interval '2 minutes' WHERE status = 'pending'`,
        );
    }
    found(bench, `${name}, in the end`, await count(bench, jobs), before + Number(isStored));
  }
  await forget(bench);
}

async function alone({ compare }: Bench, name: string, ask: Ask, door: Door = "front"): Promise<Answers> {
  const native = await compare.alone(name, "native", ask, door, 200);
  return { native, typescript: native };
}

/** No log holds a key, a secret or what somebody said. */
export async function logs({ compare, fixture, hosts }: Bench) {
  for (const [name, text] of [
    ["the logs", hosts.logs()],
    ["what was exported", hosts.exported()],
  ] as const)
    for (const [what, ones] of [
      ["a secret", fixture.secrets],
      ["the token of an operator", minted],
      ["a key", ["kept key"]],
      // Ours is in the reason of a refusal. Theirs is not.
      ["what somebody said instead of a sentence", [said]],
    ] as const)
      compare.note(name, ones.some((one) => text.includes(one)) ? `holds ${what}` : null);
  compare.note("the logs", hosts.logs().includes("could not be kept for repetitions") ? null : "do not tell of it");
}
