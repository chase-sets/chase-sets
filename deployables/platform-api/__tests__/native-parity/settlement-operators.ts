import type { EventStoreContext } from "@chase-sets/event-core/storage";
import { createPostgresEventStore, type PgPoolClient } from "@chase-sets/event-core-postgres";
import { atOnce, everyCaller, type Bench } from "./bench";
import { accounts, id, insert, type CallerName } from "./callers";
import { strike, trap, type Caught } from "./collections-failures";
import type { Answer } from "./compare";
import { sides, type Side } from "./databases";
import * as held from "./identity-attempts";
import { expected } from "./payments-reads";
import { failed, held as seeded, payout } from "./settlement-fixtures";
import { joins, parts, whileUnknown } from "./settlement-members";
import { hold } from "./settlement-reads";
import { ago, day, hour, minute } from "./times";
import { crowded, deaths, times, writesIn } from "./writes";

type Line = Readonly<Record<string, unknown>>;

const operator: CallerName = "platform admin";
const run = "/payouts/reconciliation/run";
const { align, stored, dies, gaps } = writesIn("settlement");
const placed = "settlement.payout-review-hold.placed";
const released = "settlement.payout-review-hold.released";
const conflict = "Expected stream version does not match current version.";
const look = { reason: "Look at it." };

type Verb = "POST" | "DELETE";
const decide = ({ at }: Bench, account: string, method: Verb, body: unknown = look) =>
  at(`/accounts/${account}/payout-review-hold`, operator, { method, body });

/** Who may hold an account, and who may ask for a run. */
export const callers = (bench: Bench) =>
  everyCaller(bench, "payout-review-holds.manage", [
    ["POST", hold(200), 400],
    ["POST", hold(200), 201, { body: look }],
    ["POST", hold(200), 200, { body: look }],
    ["DELETE", hold(200), 400],
    ["POST", run, 202, { needs: "payouts.reconcile" }],
  ]);

/** Both do this, and store an event only where something is decided. */
async function does(bench: Bench, name: string, account: string, method: Verb, right: Line, body?: unknown) {
  const { compare, at } = bench;
  const before = await stored(bench);
  const status = right.outcome === "placed" ? 201 : 200;
  const { native } = await compare.same(name, status, decide(bench, account, method, body));
  expected(bench, name, native, () => native.json(), right);
  const more = (await stored(bench)) - before;
  compare.note(name, more === (right.outcome === "noop" ? 0 : 1) ? null : `stored ${more} events`);
  await compare.same(`${name}, then`, 200, at(`/accounts/${account}/payout-review-hold`, operator));
}
async function refused(bench: Bench, name: string, account: string, method: Verb, body: unknown, message: string) {
  const { compare } = bench;
  const before = await stored(bench);
  const { native } = await compare.same(name, 400, decide(bench, account, method, body));
  const said = native.json<Readonly<{ error: Line }>>().error;
  compare.note(name, said?.message === message ? null : `says ${String(said?.message)}`);
  compare.note(name, (await stored(bench)) === before ? null : "stored something");
  await align(bench);
}

const noReason = "Payout review hold reason must be 1\u2013500 characters.";
const noReference = "Payout review hold sourceReference is invalid.";
const noAccount = "Payout review hold stream requires an account id.";

/** What an operator decides, on what somebody else did before. */
export async function decided(bench: Bench) {
  await align(bench);
  for (const [name, n, version, isHeld] of [
    ["placed", seeded.placed, 1, true],
    ["released", seeded.released, 2, false],
    ["migrated", seeded.migrated, 1, true],
    ["odd", seeded.odd, 2, true],
    ["undecided", 201, 0, false],
  ] as const) {
    const account = id("acc", n);
    const first = version + (isHeld ? 0 : 1);
    const outcome = isHeld ? "noop" : "placed";
    await does(bench, `hold one that is ${name}`, account, "POST", { outcome, version: first });
    await does(bench, `hold one that is ${name} again`, account, "POST", { outcome: "noop", version: first });
    const free = { outcome: "released", version: first + 1 };
    await does(bench, `release one that was ${name}`, account, "DELETE", free, {
      reason: "Done.",
      sourceReference: "x",
    });
    await does(bench, `release one that was ${name} again`, account, "DELETE", { ...free, outcome: "noop" });
  }
  // The first decision may be a release, which nothing older can undo.
  await does(bench, "release one nobody held", id("acc", 202), "DELETE", { outcome: "released", version: 1 });

  const account = id("acc", 203);
  for (const method of ["POST", "DELETE"] as const) {
    for (const [body, message] of [
      ["", noReason],
      ["{", noReason],
      ["null", "Cannot read properties of null (reading 'reason')"],
      ["[]", noReason],
      ['"Look."', noReason],
      [{}, noReason],
      [{ reason: null }, noReason],
      [{ reason: 5 }, noReason],
      [{ reason: ["Look."] }, noReason],
      [{ reason: " \t\n\u00a0\ufeff" }, noReason],
      [{ reason: `${"\u{1f409}".repeat(250)}.` }, noReason],
      [{ reason: "", sourceReference: "" }, noReason],
      [{ ...look, sourceReference: "" }, noReference],
      [{ ...look, sourceReference: " " }, noReference],
      [{ ...look, sourceReference: 5 }, noReference],
      [{ ...look, sourceReference: false }, noReference],
      [{ ...look, sourceReference: ["x"] }, noReference],
      [{ reason: "Look\0" }, "Failed to append events to Postgres event store."],
    ] as const)
      await refused(bench, `${method} of ${JSON.stringify(body)}`, account, method, body, message);
    const long = { ...look, sourceReference: "x".repeat(70_000) };
    await bench.compare.same(`${method} of more than an event holds`, 400, decide(bench, account, method, long));
    await align(bench);
  }
  await refused(bench, "an account of spaces", "%20%20", "POST", look, noAccount);
  await refused(
    bench,
    "an account of spaces and no body to read",
    "%20",
    "POST",
    "null",
    "Cannot read properties of null (reading 'reason')",
  );
  await refused(bench, "another way to write a held account", `%20${id("acc", 200)}`, "POST", {}, noReason);

  const words = {
    reason: ` ${"\u{1f409}".repeat(250)} `,
    sourceReference: " case \u201cR\u00fanir\u201d ",
    source: "risk-alert",
    accountId: "x",
  };
  await does(bench, "the longest reason", account, "POST", { outcome: "placed", version: 1 }, words);
  await does(bench, "what is no account id", "x", "POST", { outcome: "placed", version: 1 });
  // Spaces around it are no part of an account.
  await does(bench, "an account with a space before it", "%20spaced", "POST", { outcome: "placed", version: 1 });
  await does(bench, "the same once more", "spaced%20", "POST", { outcome: "noop", version: 1 });
  await does(bench, "the same without the space", "spaced", "DELETE", { outcome: "released", version: 2 });
  await does(bench, "the same with it", "%20spaced", "DELETE", { outcome: "noop", version: 2 });
}

/** Nobody decides about an account they belong to, nor while that is not known. */
export async function ofTheirOwn(bench: Bench) {
  const { compare } = bench;
  const isRefused = async (name: string, status: number, code: string, account: string, body: unknown = look) => {
    for (const method of ["POST", "DELETE"] as const) {
      const before = await stored(bench);
      const { native } = await compare.same(`${method}: ${name}`, status, decide(bench, account, method, body));
      expected(bench, `${method}: ${name}`, native, () => native.json<{ error: Line }>().error.code, code);
      compare.note(`${method}: ${name}`, (await stored(bench)) === before ? null : "stored something");
    }
  };
  const own = "authorization_forbidden";
  await isRefused("the account they are signed in to", 403, own, accounts.platform);
  await isRefused("the same with a space before it", 403, own, `%20${accounts.platform}`);
  await isRefused("no reason for their own", 403, own, accounts.platform, {});
  await isRefused("null for their own", 400, "validation_failed", accounts.platform, "null");
  const [undecided, left] = [id("acc", 212), id("acc", 213)];
  const isHeld = id("acc", seeded.placed);
  for (const account of [undecided, isHeld]) {
    await joins(bench, 9, account);
    await isRefused(`another account of theirs, ${account}`, 403, own, account);
    await isRefused(`the same with spaces, ${account}`, 403, own, `%20${account}%20`);
    await parts(bench, 9, account);
  }
  await joins(bench, 9, left, "revoked");
  await does(bench, "an account they left", left, "POST", { outcome: "placed", version: 1 });
  await whileUnknown(bench, 9, async (why, isKnown) => {
    if (!isKnown) await isRefused(`an account ${why}`, 503, "operator_accounts_unavailable", undecided);
    await isRefused(`the account they are signed in to ${why}`, 403, own, accounts.platform);
  });
  // They are signed in to an account, so an answer without it is not all of them.
  await parts(bench, 9, accounts.platform);
  await joins(bench, 9, undecided);
  await isRefused("while their own is not among them", 503, "operator_accounts_unavailable", isHeld);
  await parts(bench, 9, undecided);
  await joins(bench, 9, accounts.platform);
  await does(bench, "when all is known", undecided, "POST", { outcome: "placed", version: 1 });
}

/** Somebody else decides first, the database fails, or the host dies. */
export async function failures(bench: Bench) {
  const { compare, databases } = bench;
  const [first, second, third] = [id("acc", 204), id("acc", 205), id("acc", 206)] as const;
  const stream = (account: string) => `settlement.payout-review-hold-${account}`;
  const meanwhile = (kind: string) => (client: PgPoolClient, side: Side) =>
    createPostgresEventStore({ pool: databases.on(side, "settlement") }).appendToStreamsInTransaction(client, [
      {
        streamId: stream(first),
        expectedVersion: kind === placed ? 1 : 2,
        context: {
          tenantId: "tnt_identity",
          audit: { performedByUserId: id("usr", 9), forAccountId: accounts.platform },
        } as unknown as EventStoreContext,
        events: [
          {
            eventType: kind,
            payload: {
              factSchemaVersion: 1,
              accountId: first,
              reason: "Me.",
              source: "operator",
              sourceReference: null,
            },
          },
        ],
      },
    ]);
  await does(bench, "before the wait", first, "DELETE", { outcome: "released", version: 1 });
  // It is decided again on what the other left.
  for (const [kind, method, version] of [
    [placed, "POST", 2],
    [released, "DELETE", 3],
  ] as const) {
    const name = `${method} behind somebody else's`;
    await held.blocking(
      bench,
      meanwhile(kind),
      async (release) => {
        const answer = compare.same(name, 200, decide(bench, first, method));
        await held.waiting(bench, "settlement");
        await release();
        const { native } = await answer;
        expected(bench, name, native, () => native.json(), { outcome: "noop", version });
      },
      "settlement",
    );
    await align(bench);
  }

  const [event, commit] = deaths(released);
  // The TypeScript route answers its caller for the database too.
  const undo = await Promise.all(sides.map((side) => trap(databases.on(side, "settlement"), true, event[1])));
  await compare.alone("a database that fails", "typescript", decide(bench, second, "DELETE"), "front", 400);
  await compare.alone("a database that fails", "native", decide(bench, second, "DELETE"), "front", 500);
  for (const drop of undo) await drop();
  await align(bench);
  await dies(bench, event, decide(bench, second, "DELETE"), 400);
  await does(bench, "again after a death", second, "DELETE", { outcome: "released", version: 1 });
  await dies(bench, commit, decide(bench, third, "DELETE"), 400);
  await does(bench, "again after a late death", third, "DELETE", { outcome: "noop", version: 1 });
}

/** The payouts of the operator's own account, and which of them a run looks at. */
const unfinished = 7;
async function owned({ databases }: Bench) {
  const open = { completed_at: null, provider_status: null };
  const late = { ...open, status: "requested", sent_at: null, provider_payout_reference: null };
  const rows = [
    payout(3_001, { ...open, status: "in-transit", updated_at: ago(3 * day) }),
    payout(3_002, { ...open, status: "in-transit", provider_payout_reference: null, updated_at: ago(2 * day) }),
    payout(3_003, { ...open, status: "in-transit", provider_payout_reference: "", updated_at: ago(2 * day) }),
    payout(3_004, { ...late, updated_at: ago(hour) }),
    payout(3_005, failed(4 * day)),
    payout(3_006, failed(5 * day, { provider_payout_reference: null })),
    payout(3_007, {
      ...open,
      status: "in-transit",
      provider_payout_reference: 'po_\u{1f409}"\\',
      updated_at: ago(day),
    }),
    // Not those.
    payout(3_008, { ...late, updated_at: ago(minute) }),
    payout(3_009),
    payout(3_010, failed(6 * day, { provider_transfer_reference: null })),
  ];
  for (const side of sides)
    for (const row of rows)
      await insert(databases.on(side, "settlement"), "settlement_payout_pages", {
        ...row,
        account_id: accounts.platform,
      });
}

const tables = ["jobs", "job_events", "work_units"].map((name) => `settlement_payout_reconciliation_${name}`);
const counts = ({ databases }: Bench, side: Side) =>
  Promise.all(
    tables.map(async (table) => {
      const { rows } = await databases.on(side, "settlement").query<{ count: string }>(`SELECT count(*) FROM ${table}`);
      return Number(rows[0]!.count);
    }),
  );
/** What a run adds to the three tables, on one side or on both. */
async function adds(
  bench: Bench,
  name: string,
  right: readonly number[],
  during: () => Promise<unknown>,
  on: readonly Side[] = sides,
) {
  const before = await Promise.all(on.map((side) => counts(bench, side)));
  await during();
  for (const [index, side] of on.entries()) {
    const after = await counts(bench, side);
    const more = after.map((count, table) => count - before[index]![table]!);
    bench.compare.note(
      name,
      String(more) === String(right) ? null : `${side} adds ${String(more)}, not ${String(right)}`,
    );
  }
}

/** A run adds a job with a piece of work for each payout. No worker is here to take it. */
export async function runs(bench: Bench) {
  const { compare, at } = bench;
  const ask = (body?: unknown) => at(run, operator, { method: "POST", body });
  const total = (answer: Answer) => answer.json<Readonly<{ progress: Readonly<{ total: number }> }>>().progress.total;
  const same = (name: string, body: unknown, right: number) =>
    adds(bench, name, [1, 1, right], async () => {
      const { native } = await compare.same(name, 202, ask(body));
      expected(bench, name, native, () => total(native), right);
      const { jobId } = native.json<{ jobId: string }>();
      await compare.alone(
        `${name}, read again`,
        "native",
        at(`/payouts/reconciliation/jobs/${jobId}`, operator),
        "front",
        200,
      );
    });
  await same("a run with nothing to look at", {}, 0);
  await owned(bench);
  for (const [body, right] of [
    [undefined, unfinished],
    ["{", unfinished],
    ["[]", unfinished],
    [7, unfinished],
    [{ limit: null }, unfinished],
    [{ limit: 3 }, 3],
    [{ limit: "0x2" }, 2],
    [{ limit: [4] }, 4],
    [{ limit: 0 }, 1],
    [{ limit: 0.5 }, 1],
    [{ limit: "" }, 1],
    [{ limit: -5 }, 1],
    [{ limit: 1e9 }, unfinished],
    [{ limit: "Infinity", accountId: accounts.owner }, unfinished],
  ] as const)
    await same(`a run of ${JSON.stringify(body)}`, body, right);
  for (const body of ["null", { limit: 2.5 }, { limit: "ten" }, { limit: {} }, { limit: { toString: 1 } }])
    await adds(bench, `no run of ${JSON.stringify(body)}`, [0, 0, 0], () =>
      compare.same(`no run of ${JSON.stringify(body)}`, 500, ask(body)),
    );
}

const before = (table: string): Caught => ({ table, on: `BEFORE INSERT ON ${table}`, when: "true" });
const [jobs, events, units] = tables as [string, string, string];

/** The job, its first event and its pieces of work are stored together or not at all, on either host. */
export async function runsThatFail(bench: Bench) {
  const { compare, at, databases } = bench;
  const ask = at(run, operator, { method: "POST", body: { limit: 2 } });
  const committed: Caught = {
    table: jobs,
    on: `AFTER INSERT ON ${jobs} DEFERRABLE INITIALLY DEFERRED`,
    when: "true",
    kind: "CONSTRAINT",
  };
  for (const [name, write] of [
    ["no event", before(events)],
    ["no work", before(units)],
  ] as const) {
    const undo = await Promise.all(sides.map((side) => trap(databases.on(side, "settlement"), true, write)));
    await adds(bench, `a run that stores ${name}`, [0, 0, 0], () =>
      compare.same(`a run that stores ${name}`, 500, ask),
    );
    for (const drop of undo) await drop();
  }
  for (const [name, write, isStored, right] of [
    ["before its event is written", before(events), false, [0, 0, 0]],
    ["before its work is written", before(units), false, [0, 0, 0]],
    ["as it is committed", committed, true, [1, 1, 2]],
  ] as const) {
    await adds(bench, name, right, () => strike(bench, "settlement", name, ask, write, isStored), ["native"]);
    // The other side comes to the same where its database refuses the write, or takes the whole of it.
    const undo = isStored ? null : await trap(databases.on("typescript", "settlement"), true, write);
    const status = isStored ? 202 : 500;
    await adds(bench, name, right, () => compare.alone(name, "typescript", ask, "front", status), ["typescript"]);
    await undo?.();
    await compare.same(`${name}, again`, 202, ask);
  }
}

/** Many at once, half at either host. The two sides differ from here on. */
export async function races(bench: Bench) {
  const { compare, at } = bench;
  await align(bench);
  const outcomes = (answers: readonly Answer[]) =>
    answers.filter(({ status }) => status < 300).map((answer) => answer.json<{ outcome: string }>().outcome);
  const count = (all: readonly string[], one: string) => all.filter((outcome) => outcome === one).length;
  let before = await stored(bench);
  const one = id("acc", 207);
  const all = outcomes(
    await atOnce(
      bench,
      "one held by many",
      [200, 201],
      times(() => decide(bench, one, "POST")),
    ),
  );
  compare.note("one held by many", count(all, "placed") === 1 ? null : `is ${String(all)}`);
  compare.note("one held by many", (await stored(bench)) - before === 1 ? null : "stored more than one event");

  before = await stored(bench);
  const other = id("acc", 208);
  const mixed = await atOnce(
    bench,
    "one held and released by many",
    [200, 201, 400],
    times((n) => decide(bench, other, n % 3 === 0 ? "DELETE" : "POST")),
  );
  const did = outcomes(mixed);
  const changes = did.length - count(did, "noop");
  const more = (await stored(bench)) - before;
  compare.note(
    "one held and released by many",
    more === changes && more > 0 ? null : `${changes} changes, ${more} events`,
  );
  // One who was overtaken four times in a row is told so.
  for (const { status, text } of mixed)
    if (status === 400) compare.note("one overtaken", text.includes(conflict) ? null : `is told ${text}`);

  const ask = at(run, operator, { method: "POST", body: { limit: 2 } });
  await adds(
    bench,
    "many runs",
    [crowded, crowded, 2 * crowded],
    async () => {
      const answers = await atOnce(
        bench,
        "many runs",
        [202],
        times(() => ask),
      );
      const ids = new Set(answers.map((answer) => answer.json<{ jobId: string }>().jobId));
      compare.note("many runs", ids.size === answers.length ? null : "share an id");
    },
    ["native"],
  );
  await gaps(bench);
}
