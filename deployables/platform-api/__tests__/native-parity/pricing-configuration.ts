import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import {
  createPostgresConfigurationEpochStore,
  EVENT_STORE_MAX_PAYLOAD_BYTES,
  openRequestTerminalInTransaction,
  ownerPredicateKey,
  readOwnerPredicateSealInTransaction,
  reserveOwnerPredicateInTransaction,
  withConfigurationEpochTransaction,
} from "@chase-sets/event-core-postgres";
import type { JsonObject as Json } from "@chase-sets/primitives/json";
import type { PlatformApiContextName } from "../../src/config";
import { atOnce, type Bench } from "./bench";
import { accounts, id } from "./callers";
import { strike, type Caught } from "./collections-failures";
import type { Answer, AskOf, Door } from "./compare";
import { sides, type Side } from "./databases";
import { blocking, committing, inserted } from "./identity-attempts";
import { dryRuns, runOf } from "./pricing-dry-runs";
import { health, told as withoutHashes } from "./pricing-health";
import { body, everyRule, halt, policies, policy, requests } from "./pricing-policies";
import { aimed, goal, listingIds, made, refusedBodies, saying } from "./pricing-run-requests";
import { words } from "./pricing-words";
import { count } from "./pricing-writes";

type Who = "owner" | "stranger";
type Receipt = Readonly<{ requestedRevision: number; status: string; state?: Json }>;

/** The policy of a seller who has no other, and who changes it here. */
const own = policy("of a stranger");
const streamOf = (policyId: string) => `pricing.repricing-policy-${policyId}`;
const ownStream = streamOf(id("rpp", 24));
const haltStream = `pricing.repricing-halt-${accounts.stranger}`;
const about = (stream: string) => `stream_id = '${stream}'`;

/** A change, by the name its seller gives it. */
const ask = ({ at }: Bench, path: string, key: string | undefined, of: unknown = {}, caller: Who = "stranger") =>
  at(path, caller, { method: "POST", body: of, headers: key === undefined ? {} : { "idempotency-key": key } });

const must = ({ compare }: Bench, name: string, is: unknown, expected: unknown) =>
  compare.note(name, is === expected ? null : `is ${String(is)}, not ${String(expected)}`);

const everywhere = async (
  { databases }: Bench,
  context: "pricing" | "marketplace",
  sql: string,
  values: (side: Side) => readonly unknown[] = () => [],
) => {
  for (const side of sides) await databases.on(side, context).query(sql, [...values(side)]);
};

/** How many requests there are, and how many events. */
const kept = async (bench: Bench) =>
  (
    await Promise.all(
      ["pricing_repricing_configuration_requests", "event_store_events"].map((table) => count(bench, table)),
    )
  ).join();

const versionOf = async ({ databases }: Bench, stream: string) =>
  Number(
    (
      await databases.on("native", "pricing").query<{
        version: string;
      }>("SELECT current_version::text AS version FROM event_store_streams WHERE stream_id = $1", [stream])
    ).rows[0]!.version,
  );

/** The revision a seller is told of a policy, which a change without an event moves too. */
const revisionOf = async (bench: Bench) => {
  const { rows } = await bench.databases.on("native", "pricing").query<{
    revision: number;
  }>("SELECT installed_revision AS revision FROM pricing_repricing_configuration_heads WHERE key = $1", [`pricing.repricing-policy:${accounts.stranger}:${id("rpp", 24)}`]);
  return rows[0]?.revision ?? versionOf(bench, ownStream);
};

/** Asks for a change once at one door and then at both, which is answered the same and changes nothing more. */
async function settled(
  bench: Bench,
  name: string,
  of: AskOf,
  { status = 200, again = status, door = "front" }: Readonly<{ status?: number; again?: number; door?: Door }> = {},
) {
  const answers = await bench.compare.same(name, status, of, { door });
  const before = await kept(bench);
  for (const next of ["front", "back"] as const) await bench.compare.same(`${name}, again`, again, of, { door: next });
  must(bench, `what is kept of ${name}`, await kept(bench), before);
  return answers;
}

const looked = async (
  { compare, at }: Bench,
  when: string,
  paths: readonly string[] = [own, policies, halt, requests],
) => {
  for (const path of paths) await compare.same(`${path} ${when}`, 200, at(path, "stranger"));
};

/** What is not even a request to change something. */
export async function refused(bench: Bench) {
  const { compare } = bench;
  const before = await kept(bench);
  const revise = `${own}/revise`;
  const wrong = refusedBodies.filter(([, of]) => !(of !== null && typeof of === "object" && "replacingPolicyId" in of));
  const named = (name: unknown) => ({ ...body, name });
  for (const [name, of] of [
    ...wrong,
    ["no name", named(undefined)],
    ["nothing as a name", named(null)],
    ["a blank name", named(" \u00a0\ufeff")],
    ["a name that is a number", named(5)],
    ["no name and no rule", { ...body, name: "", rules: [] }],
  ] as const)
    await compare.same(`a policy with ${name}`, 400, ask(bench, revise, undefined, of));
  for (const [name, status, path, of, caller] of [
    ["what is no JSON of no policy", 404, `${policies}/${id("rpp", 999)}/revise`, "{"],
    ["another's policy", 404, `${policy("plain")}/revise`, "{"],
    ["one that is another's by its stream", 404, `${policy("listed for another")}/revise`, body, "owner"],
    ["nothing", 400, revise, ""],
    ["another's policy to pause", 404, `${policy("plain")}/pause`, {}],
    ["one to resume that is another's by its stream", 404, `${policy("listed for another")}/resume`, {}, "owner"],
    ["another's policy to delete", 404, `${policy("plain")}/delete`, "{"],
    ["terms of no policy", 404, `${policies}/${id("rpp", 999)}/shipping-terms`, "{"],
    // A deleted policy stays as it was.
    ["a deleted policy to pause", 400, `${policy("deleted")}/pause`, {}, "owner"],
    ["a deleted policy to resume", 400, `${policy("deleted")}/resume`, {}, "owner"],
    ["a deleted policy to revise", 400, `${policy("deleted")}/revise`, body, "owner"],
  ] as const satisfies readonly (readonly [string, number, string, unknown, Who?])[])
    await compare.same(`a change of ${name}`, status, ask(bench, path, undefined, of, caller));

  const revision = await revisionOf(bench);
  const terms = { revision, ruleIndex: 0, enabled: true, threshold: "9.50" };
  for (const [name, status, of] of [
    ["nothing", 400, {}],
    ["no body", 400, ""],
    ["null", 400, "null"],
    ["a list", 400, []],
    ["more than there is", 400, { ...terms, more: 1 }],
    ["no revision", 400, { ...terms, revision: 0 }],
    ["a revision as text", 400, { ...terms, revision: "4" }],
    ["half a rule", 400, { ...terms, ruleIndex: 0.5 }],
    ["a rule before the first", 400, { ...terms, ruleIndex: -1 }],
    ["a rule after the last", 400, { ...terms, ruleIndex: 9 }],
    ["whether they hold as text", 400, { ...terms, enabled: "true" }],
    ["a blank threshold", 400, { ...terms, threshold: " " }],
    ["a long threshold", 400, { ...terms, threshold: "1".repeat(17) }],
    ["a threshold that is a number", 400, { ...terms, threshold: 9.5 }],
    ["a threshold that is no amount", 400, { ...terms, threshold: "9.505" }],
    ["a threshold below nothing", 400, { ...terms, threshold: "-9.50" }],
    ["one cost of two", 400, { ...terms, costBelow: "1.00" }],
    ["a cost that is no amount", 400, { ...terms, costBelow: "1.00", costAbove: "x" }],
    ["costs without a threshold", 400, { ...terms, threshold: undefined, costBelow: "1.00", costAbove: "2.00" }],
    ["one threshold for several", 400, { ...terms, ruleIndex: 5 }],
    ["one threshold for those of founders", 400, { ...terms, ruleIndex: 6 }],
    ["no threshold where there is none", 400, { ...terms, ruleIndex: 8, threshold: undefined }],
    ["an earlier revision", 409, { ...terms, revision: revision - 1 }],
    ["a later revision", 409, { ...terms, revision: revision + 1 }],
  ] as const)
    await compare.same(`terms of shipping with ${name}`, status, ask(bench, `${own}/shipping-terms`, undefined, of));

  for (const of of ["", "{", "null", [], {}, { engaged: "true" }, { engaged: 1 }, { engaged: null }])
    await compare.same(`a halt of ${JSON.stringify(of)}`, 400, ask(bench, halt, undefined, of));

  const of = (dryRunId: unknown, name: unknown = "Neu") => ({ dryRunId, name });
  for (const [name, status, given, caller = "owner"] of [
    ["what is no JSON", 400, "{"],
    ["null", 409, "null"],
    ["no run", 409, { name: "Neu" }],
    ["a run without a name", 409, of("")],
    ["a run that is a number", 409, of(5)],
    ["no name", 400, { dryRunId: runOf("done") }],
    ["a blank name", 400, of(runOf("done"), " \ufeff")],
    ["a name that is a number", 400, of(runOf("done"), 5)],
    ["a run nobody asked for", 404, of("repricing-dry-run:none")],
    ["another's run", 404, of(runOf("of a stranger"))],
    ["a run without a job", 404, of(runOf("without a job"))],
    ["a run with another's job", 404, of(runOf("with another's job"))],
    ["a run that is not done", 409, of(runOf("running"))],
    ["a run that failed", 409, of(runOf("failed"))],
    ["a run whose job failed", 409, of(runOf("failed by its job"))],
    ["a run that is used up", 409, of(runOf("used up"))],
    ["a run that is not of its body", 409, of(runOf("done"))],
  ] as const satisfies readonly (readonly [string, number, unknown, Who?])[])
    await compare.same(`a policy of ${name}`, status, ask(bench, policies, undefined, given, caller));

  for (const [name, key] of [
    ["blank", ""],
    ["too long", "k".repeat(201)],
  ] as const) {
    await compare.same(`a halt by a key that is ${name}`, 409, ask(bench, halt, key, { engaged: true }));
    await compare.same(`a pause by a key that is ${name}`, 409, ask(bench, `${own}/pause`, key));
  }
  must(bench, "what is kept of what is refused", await kept(bench), before);
}

/** Has a run on each side that is done. */
async function ran(bench: Bench, name: string, of: Json, summary: Json = {}) {
  const answers = await bench.compare.same(name, 202, bench.at(dryRuns, "stranger", { method: "POST", body: of }));
  return done(bench, (side) => answers[side].json<{ dryRunId: string }>().dryRunId, summary);
}
async function done(bench: Bench, run: (side: Side) => string, summary: Json = {}) {
  const told = {
    listingsEvaluated: 9,
    outcomes: { skipped: 9 },
    skipReasons: {},
    flags: {},
    deltaBuckets: {},
    ...summary,
  };
  const looked = { capturedAt: new Date().toISOString(), population: { listingCount: 9 }, currencies: {} };
  await everywhere(
    bench,
    "pricing",
    `UPDATE pricing_repricing_dry_runs SET status = 'completed', completed_at = now(), summary = $2, health = $3
      WHERE dry_run_id = $1`,
    (side) => [run(side), JSON.stringify(told), JSON.stringify(looked)],
  );
  await everywhere(
    bench,
    "pricing",
    "UPDATE pricing_repricing_dry_run_jobs SET status = 'completed' WHERE job_id = $1",
    (side) => [run(side)],
  );
  return run;
}

/** Bodies whose event is as large as one can be, and so much larger. */
async function longest(bench: Bench, key: string) {
  const named = (name: string) => ({ ...body, name });
  await bench.compare.same("a policy with a short name", 200, ask(bench, `${own}/revise`, key, named("x")));
  const { rows } = await bench.databases.on("native", "pricing").query<{
    payload: Json;
  }>("SELECT payload FROM event_store_events WHERE stream_id = $1 ORDER BY stream_version DESC LIMIT 1", [ownStream]);
  const room = EVENT_STORE_MAX_PAYLOAD_BYTES - Buffer.byteLength(JSON.stringify(rows[0]!.payload));
  return (more: number) => named("x".repeat(1 + room + more));
}

/** What a seller changes, each at one host, with what they ask again at both. */
export async function changed(bench: Bench) {
  const { compare, at } = bench;
  const revise = `${own}/revise`;
  const revisions: readonly (readonly [name: string, body: unknown])[] = [
    ["every rule", { ...body, rules: everyRule, more: words }],
    // What was stored names the members of a rule in another order.
    ["every rule once more", { ...body, rules: everyRule }],
    [
      "spaces and more",
      {
        ...saying({
          currencyCode: " eur ",
          floor: { mode: "absolute", amount: " 01.50 ", more: 1 },
          offset: { mode: "nothing", amount: "\ufeff-0" },
          rounding: { mode: "up", more: { b: 1, a: 2 } },
          terminal: { kind: "pause", reason: ` ${words} `, more: 1 },
          more: 1,
        }),
        name: ` ${words}\u2028`,
        scope: { ...listingIds("lst_b ", "lst_\u{1F409}", "lst_\uff5e", "lst_a", "lst_b"), more: 1 },
        excludedListingIds: [`${words}`, " lst_9", "lst_10", "lst_9"],
        maxChangesPerDay: 5e2,
        type: "PauseRepricingPolicy",
        pausedAt: "2026-12-01",
        revisedAt: "2026-12-01",
      },
    ],
    ["numbers with a part", JSON.stringify(body).replace('"maxChangesPerDay":5', '"maxChangesPerDay":5.0')],
    ["less than nothing by nothing", JSON.stringify(body).replace("-1.5", "-0.0")],
    [
      "a goal and its maker",
      made(aimed(goal("target-horizon", { horizonDays: 30 }) as Json), {
        kind: "goal",
        ...(goal("target-horizon", { horizonDays: 30 }) as Json),
      }),
    ],
    ["no maker any more", aimed(goal("target-horizon", { horizonDays: 30 }) as Json)],
    ["a maker that is not its own", { ...made(body, { kind: "hand" }), name: "Hand" }],
    ["one rule", body],
  ];
  for (const [n, [name, of]] of revisions.entries()) {
    const before = await versionOf(bench, ownStream);
    await settled(bench, `a policy with ${name}`, ask(bench, revise, `revise ${n}`, of), {
      door: n % 2 ? "back" : "front",
    });
    must(bench, `the events of a policy with ${name}`, (await versionOf(bench, ownStream)) - before, 1);
  }
  await looked(bench, "after its revisions");

  // A name is of one request, whatever is asked by it later.
  const [first] = revisions;
  for (const door of ["front", "back"] as const)
    for (const [name, path, of] of [
      ["with another body", revise, body],
      ["to pause", `${own}/pause`, {}],
      ["to halt", halt, { engaged: true }],
      ["for terms", `${own}/shipping-terms`, { revision: 1, ruleIndex: 0, enabled: true, threshold: "9.50" }],
    ] as const)
      await compare.same(`a name that is taken, ${name}`, 409, ask(bench, path, "revise 0", of), { door });
  await compare.same(
    "another seller's by the same name",
    200,
    ask(bench, halt, "revise 0", { engaged: true }, "owner"),
  );
  await compare.same("the first of all", 200, ask(bench, revise, "revise 0", first![1]));

  const terms = async (name: string, of: Json, status = 200) => {
    const given = { revision: await revisionOf(bench), ruleIndex: 0, enabled: true, ...of };
    return settled(bench, `terms of shipping ${name}`, ask(bench, `${own}/shipping-terms`, `terms ${name}`, given), {
      status,
    });
  };
  await terms("by orders", { threshold: " 50 " });
  await terms("that do not hold", { enabled: false });
  await terms("with costs", { threshold: "49.99", costBelow: "-1.25", costAbove: "4" });
  await terms("that are the same", { threshold: "49.99", costBelow: "-1.25", costAbove: "4" });
  await looked(bench, "with terms");
  const point = JSON.stringify({ revision: 0, ruleIndex: 0, enabled: true, threshold: "12.00" });
  // The last of them was no event, so its revision is past the version of the stream.
  const now = await revisionOf(bench);
  const version = await versionOf(bench, ownStream);
  must(bench, "a revision past the events", now > version, true);
  const late = { revision: version, ruleIndex: 0, enabled: true, threshold: "12.00" };
  await compare.same("terms for the version", 409, ask(bench, `${own}/shipping-terms`, undefined, late));
  await settled(
    bench,
    "terms of shipping by numbers with a part",
    ask(
      bench,
      `${own}/shipping-terms`,
      "terms with a part",
      point.replace('"revision":0', `"revision":${now}.0`).replace('"ruleIndex":0', '"ruleIndex":0.0'),
    ),
    { door: "back" },
  );

  for (const [n, [name, path, of]] of (
    [
      ["a pause", `${own}/pause`, "{"],
      ["a pause of what is paused", `${own}/pause`, undefined],
      ["a halt", halt, { engaged: true, more: 1 }],
      ["a halt of what is halted", halt, { engaged: true }],
      ["a policy that is resumed under a halt", `${own}/resume`, {}],
      ["the end of a halt", halt, { engaged: false }],
      ["the end of no halt", halt, { engaged: false }],
      ["a policy that goes on", `${own}/resume`, {}],
    ] as const
  ).entries())
    await settled(bench, name, ask(bench, path, `turn ${n}`, of), { door: n % 2 ? "front" : "back" });
  for (const [name, key] of [
    // Its two bytes are two characters of a header.
    ["the longest name", "\u00e9".repeat(100)],
    ["a name of spaces inside", "a  b"],
    ["a name that is a number", "0"],
  ] as const)
    await settled(bench, `a pause by ${name}`, ask(bench, `${own}/pause`, key));
  // Without a name each is a request of its own.
  for (const door of ["front", "back"] as const)
    await compare.same("a policy that is resumed by no name", 200, ask(bench, `${own}/resume`, undefined), { door });
  await looked(bench, "when it goes on");

  // What waited is overtaken.
  const resuming = `${policy("resuming")}/pause`;
  await settled(bench, "a policy whose requests waited", ask(bench, resuming, "at last", {}, "owner"));
  await compare.same("a policy whose requests waited, told", 200, at(policy("resuming"), "owner"));

  // What no event holds is refused before anything waits for it.
  const before = await kept(bench);
  const [rule] = body.rules;
  const rounding = { mode: "none", "\u0000": 1 };
  const unstorable: readonly (readonly [string, unknown])[] = [
    ["a name no column can hold", { ...body, name: "a\u0000b" }],
    ["an id no column can hold", { ...body, scope: listingIds("lst_\u0000") }],
    [
      "a member no column can hold",
      { ...body, rules: [{ ...rule, directive: { ...(rule!.directive as Json), rounding } }] },
    ],
    ["too much for an event", { ...body, name: "\u00e9".repeat(40_000) }],
    ["too many ids", { ...body, excludedListingIds: Array.from({ length: 9_000 }, (_, n) => `lst_${n}`) }],
    ["too much of what no column can hold", { ...body, name: "\u0000".repeat(40_000) }],
  ];
  for (const [name, of] of unstorable)
    await settled(bench, `a policy with ${name}`, ask(bench, revise, name, of), { status: 400 });
  // This host cannot read such a body, and does not say why.
  const half = ask(bench, revise, undefined, { ...body, name: "a\ud83db" });
  await compare.same("a policy with half a character", 400, half, { told: () => "" });
  must(bench, "what is kept of what no event holds", await kept(bench), before);

  // Its key was never taken.
  const long = await longest(bench, "too much for an event");
  await settled(bench, "a byte too many", ask(bench, revise, "a byte too many", long(1)), { status: 400 });
  await settled(bench, "as much as an event holds", ask(bench, revise, "as much as an event holds", long(0)));
  await settled(bench, "a usual policy again", ask(bench, revise, "a usual policy again", body));
}

/** Policies that are made of what was run. */
export async function created(bench: Bench) {
  const { compare, at } = bench;
  // A run is not used up by a policy that cannot be kept.
  const unused = await ran(bench, "a run for no policy", body);
  const before = await kept(bench);
  const named =
    (name: string): AskOf =>
    (side) =>
      ask(bench, policies, "no policy", { dryRunId: unused(side), name });
  for (const [name, of] of [
    ["a name no column can hold", "a\u0000b"],
    ["too long a name", "x".repeat(66_000)],
  ] as const)
    await settled(bench, `a policy of a run with ${name}`, named(of), { status: 400 });
  must(bench, "what is kept of no policy", await kept(bench), before);
  await settled(bench, "a policy of that run", named("Doch"), { status: 201 });
  const revised = { ...body, rules: everyRule, scope: listingIds("lst_2", "lst_1") };
  for (const [n, [name, of]] of (
    [
      ["a run", body],
      ["a run with every rule", revised],
      [
        "a run with its maker",
        made(aimed(goal("cash-target", { amount: 100, days: 30 }) as Json), {
          kind: "goal",
          ...(goal("cash-target", { amount: 100, days: 30 }) as Json),
        }),
      ],
    ] as const
  ).entries()) {
    const run = await ran(bench, `${name}, asked for`, of as Json);
    const given =
      (change: Json = {}) =>
      (side: Side) =>
        ask(bench, policies, `create ${n}`, { dryRunId: run(side), name: ` ${words} ${n} `, ...change });
    const door = n % 2 ? "back" : "front";
    const answers = await settled(bench, `a policy of ${name}`, given(), { status: 201, door });
    const path = (side: Side, what = "") =>
      `${policies}/${String(answers[side].json<Receipt>().state!.policyId)}${what && `/${what}`}`;
    for (const door of ["front", "back"] as const) {
      await compare.same(`a policy of ${name} by another name`, 409, given({ name: "Anders" }), { door });
      const again = (side: Side) => ask(bench, policies, undefined, { dryRunId: run(side), name: words });
      await compare.same(`a second policy of ${name}`, 409, again, { door });
    }
    const change = (what: string, of?: unknown) => (side: Side) => ask(bench, path(side, what), `${what} of ${n}`, of);
    await settled(bench, `a pause of the policy of ${name}`, change("pause"), { door });
    await settled(bench, `another body of the policy of ${name}`, change("revise", { ...body, maxChangesPerDay: 7 }));
    if (n === 1) continue;
    await settled(bench, `the end of the policy of ${name}`, change("delete"), { door });
    const twice = (side: Side) => ask(bench, path(side, "delete"), `once more ${n}`);
    await settled(bench, `another end of the policy of ${name}`, twice);
    await compare.same(`a policy of ${name} that has ended`, 400, (side) => ask(bench, path(side, "pause"), undefined));
  }
  for (const path of [policies, requests]) await compare.same(`${path} with those`, 200, at(path, "stranger"));
}

/** Marketplace decides on prices of the account from now on, and is asked before what is in force changes. */
async function followed({ databases }: Bench) {
  const identity = "SELECT store_id, incarnation FROM event_configuration_store_identity";
  type Identity = Readonly<{ store_id: string; incarnation: string }>;
  for (const side of sides) {
    const [pool, marketplace] = [databases.on(side, "pricing"), databases.on(side, "marketplace")];
    const sourceIncarnation = (await pool.query<Identity>(identity)).rows[0]!.incarnation;
    const { store_id: storeId, incarnation } = (await marketplace.query<Identity>(identity)).rows[0]!;
    const consumer = { storeId, incarnation };
    const epochs = createPostgresConfigurationEpochStore({
      pool,
      sourceIncarnation,
      consumers: [{ identity: consumer, pool: marketplace }],
      readCanonicalCreation: async () => ({ kind: "CREATED", sourceIncarnation, keyCreationEpoch: 0 }),
    });
    await epochs.registerConsumer(`repricing-account/${accounts.stranger}`, consumer);
  }
}

/** Marketplace has no such table meanwhile. */
async function without(bench: Bench, table: string, during: () => Promise<unknown>) {
  await everywhere(bench, "marketplace", `ALTER TABLE ${table} RENAME TO ${table}_away`);
  await during();
  await everywhere(bench, "marketplace", `ALTER TABLE ${table}_away RENAME TO ${table}`);
}

/** Marketplace cannot say that it knows, so a change waits for it and is finished at either host. */
export async function heldUp(bench: Bench) {
  const { compare } = bench;
  await followed(bench);
  const pause = `${own}/pause`;
  const resume = `${own}/resume`;
  for (const [n, table] of ["event_configuration_guard_history", "event_configuration_store_identity"].entries()) {
    const [here, there] = n ? (["back", "front"] as const) : (["front", "back"] as const);
    const named = (name: string) => `${name} without ${table}`;
    const engaged = ask(bench, halt, named("a halt"), { engaged: true });
    const released = ask(bench, halt, named("the end of a halt"), { engaged: false });
    const paused = ask(bench, pause, named("a pause"));
    const version = await versionOf(bench, ownStream);
    await without(bench, table, async () => {
      await settled(bench, named("a halt"), engaged, { status: 202, door: here });
      await settled(bench, named("a pause"), paused, { status: 202, door: there });
      await looked(bench, named("while it waits"));
      await settled(bench, named("the end of a halt"), released, { status: 202, door: there });
      await compare.same(named("a halt that is overtaken"), 409, engaged, { door: there });
    });
    must(bench, named("the events of what waits"), await versionOf(bench, ownStream), version);
    // What one host began the other goes on with.
    await settled(bench, `${named("the end of a halt")}, after all`, released, { door: here });
    await settled(bench, `${named("a pause")}, after all`, paused, { door: here });
    await compare.same(`${named("a halt that is overtaken")}, after all`, 409, engaged, { door: here });
    must(bench, named("the events of what waited"), await versionOf(bench, ownStream), version + 1);
    await settled(bench, named("a policy that goes on"), ask(bench, resume, named("a policy that goes on")));
    await looked(bench, `${named("")} after all`);
  }

  // One that does not answer is not waited for.
  const slow = ask(bench, pause, "a pause while nobody answers");
  await blocking(
    bench,
    (client) => client.query("LOCK TABLE event_configuration_journal_heads IN ACCESS EXCLUSIVE MODE"),
    () => compare.same("a pause while nobody answers", 202, slow),
    "marketplace",
  );
  await settled(bench, "a pause nobody answered, after all", slow, { door: "back" });
  const held = ask(bench, resume, "a policy somebody else changes");
  await blocking(
    bench,
    (client) =>
      client.query("SELECT pg_advisory_xact_lock(hashtextextended('pricing_configuration:' || $1::text, 0))", [
        `pricing.repricing-policy:${accounts.stranger}:${id("rpp", 24)}`,
      ]),
    () => compare.same("a policy somebody else changes for long", 409, held),
    "pricing",
  );
  await settled(bench, "a policy somebody else changed, after all", held);
}

const [nul, half] = ["\\u0000", "\\ud83d"];
const journals = "event_configuration_guard_history";
const requested = "pricing_repricing_configuration_requests";
const heads = "pricing_repricing_configuration_heads";
const hashed = (prepared: string) => `encode(sha256(convert_to(${prepared}, 'UTF8')), 'hex')`;
const waiting = "Wartet";

/** A change that waits and that no event holds, as an earlier release has kept it. */
async function left(bench: Bench, name: string, change: AskOf, spoiled: string) {
  await without(bench, journals, () => bench.compare.same(`${name}, asked for`, 202, change));
  const own = `SELECT key, requested_revision, replace(prepared, '${waiting}', $2) AS prepared FROM ${requested}
    WHERE request_key = $1`;
  await everywhere(
    bench,
    "pricing",
    `UPDATE ${requested} AS request SET prepared = own.prepared, prepared_hash = ${hashed("own.prepared")}
      FROM (${own}) AS own WHERE request.key = own.key AND request.requested_revision = own.requested_revision`,
    () => [name, spoiled],
  );
  must(bench, `what waits with ${name}`, await waitingOf(bench), 1);
}

/** Nothing of the account waits any more, and its prices are decided on again. */
async function freed(bench: Bench, after: string) {
  must(bench, `what waits after ${after}`, await waitingOf(bench), 0);
  must(bench, `the account after ${after}`, await closed(bench), "APPLIED");
  await looked(bench, `after ${after}`);
}

/** What no event holds and waits all the same is taken away by the next change of the account. */
export async function cleared(bench: Bench) {
  const { compare } = bench;
  const revised = { ...body, name: waiting };
  const halted = (key: string, engaged: boolean) => ask(bench, halt, key, { engaged });
  const run = await ran(bench, "a run for another policy", body);
  const others = await compare.same("another policy", 201, (side) =>
    ask(bench, policies, "another policy", { dryRunId: run(side), name: "Andere" }),
  );
  const paused: AskOf = (side) =>
    ask(bench, `${policies}/${String(others[side].json<Receipt>().state!.policyId)}/pause`, "another policy's pause");

  const changes: readonly (readonly [name: string, spoiled: string, by: AskOf | null])[] = [
    ["a revision with no character, before a halt", nul!, halted("after no character", true)],
    ["a revision with half a character, before another policy's pause", half!, paused],
    ["a revision that is too large, before the end of a halt", "x".repeat(70_000), halted("after too much", false)],
    [
      "a revision with no character, before another",
      nul!,
      ask(bench, `${own}/revise`, "after no character of it", { ...body, name: "Neu" }),
    ],
    ["a revision with half a character, before itself", half!, null],
  ];
  for (const [n, [name, spoiled, by]] of changes.entries()) {
    const change = ask(bench, `${own}/revise`, name, revised);
    await left(bench, name, change, spoiled);
    await looked(bench, `with ${name}`);
    await settled(bench, `what follows ${name}`, by ?? change, {
      status: by ? 200 : 409,
      door: n % 2 ? "back" : "front",
    });
    await compare.same(`${name}, again`, 409, change);
    await freed(bench, name);
  }

  const next = await ran(bench, "a run after one", body);
  const policiesOf: readonly (readonly [name: string, by: AskOf | null, status: number])[] = [
    ["a new policy, before a halt", halted("after a policy", true), 200],
    ["a new policy, before itself", null, 409],
    [
      "a new policy, before another",
      (side) => ask(bench, policies, "after another policy", { dryRunId: next(side), name: "Danach" }),
      201,
    ],
  ];
  for (const [name, by, status] of policiesOf) {
    const used = await ran(bench, `a run for ${name}`, body);
    const change: AskOf = (side) => ask(bench, policies, name, { dryRunId: used(side), name: waiting });
    await left(bench, name, change, nul!);
    await settled(bench, `what follows ${name}`, by ?? change, { status });
    // The run is used up, so another has to show what the policy would do now.
    await compare.same(`${name}, again`, 409, change);
    await freed(bench, name);
  }

  // What could not be taken away is looked at again.
  const longer = await ran(bench, "a run that waits longer", body);
  for (const [name, change] of [
    ["a revision that waits longer", ask(bench, `${own}/revise`, "a revision that waits longer", revised)],
    [
      "a policy that waits longer",
      (side) => ask(bench, policies, "a policy that waits longer", { dryRunId: longer(side), name: waiting }),
    ],
  ] as const satisfies readonly (readonly [string, AskOf])[]) {
    await left(bench, name, change, nul!);
    const end = halted(`the end of a halt with ${name}`, false);
    await without(bench, journals, async () => {
      for (const door of ["front", "back"] as const) await compare.same(`a halt with ${name}`, 202, end, { door });
      await looked(bench, `while ${name}`);
    });
    await settled(bench, `the end of a halt with ${name}, after all`, end);
    await freed(bench, name);
  }

  // One that cannot be read holds up nothing else. It is behind more of them than are read at a time.
  const last = "a revision nobody can read";
  await left(bench, last, ask(bench, `${own}/revise`, last, revised), nul!);
  const more = 205;
  const prepared = JSON.stringify({ append: { streamId: "none", events: [] }, state: {} });
  const many = `'pricing.repricing-activation:${accounts.stranger}:' || n`;
  const each = `FROM generate_series(1, ${more}) AS n`;
  for (const sql of [
    `INSERT INTO ${heads} (key, seller_account_id, creation_revision, requested_revision, installed_revision)
      SELECT ${many}, '${accounts.stranger}', 0, 1, 0 ${each}`,
    `INSERT INTO ${requested} (key, requested_revision, request_key, fingerprint, prepared, prepared_hash, receipt,
        seller_account_id)
      SELECT ${many}, 1, 'many ' || n, '{}', '${prepared}', ${hashed(`'${prepared}'`)}, jsonb_build_object(
        'requestKey', 'many ' || n, 'requestedRevision', 1, 'status', 'accepted-pending'), '${accounts.stranger}'
      ${each}`,
    `UPDATE ${requested} SET prepared_hash = 'none' WHERE request_key = '${last}'`,
  ])
    await everywhere(bench, "pricing", sql);
  await compare.same("a halt with what nobody can read", 200, halted("a halt with what nobody can read", true));
  must(bench, "what waits with what nobody can read", await waitingOf(bench), more + 1);
  const isTold = bench.hosts.logs().includes("pricing.repricing-configuration.clear-failed");
  must(bench, "the log of what nobody can read", isTold, true);
  await everywhere(
    bench,
    "pricing",
    `UPDATE ${requested} SET prepared_hash = ${hashed("prepared")} WHERE request_key = '${last}'`,
  );
  await compare.same("the end of a halt behind many", 200, halted("the end of a halt behind many", false));
  must(bench, "what waits of many", await waitingOf(bench), more);
  for (const table of [requested, heads])
    await everywhere(bench, "pricing", `DELETE FROM ${table} WHERE key IN (SELECT ${many} ${each})`);
  await compare.same("a usual policy after all", 200, ask(bench, `${own}/revise`, "a usual policy after all", body));
  await freed(bench, "all of it");
}

const account = ownerPredicateKey("repricing-account", accounts.stranger);

/** Somebody decides on a price of the account by what is in force. */
async function deciding({ databases }: Bench, name: string, status: "OPEN" | "COMMITTED" | "ABORTED" | null) {
  for (const side of sides) {
    const marketplace = databases.on(side, "marketplace");
    const { rows } = await marketplace.query<{ store_id: string; incarnation: string }>(
      "SELECT store_id, incarnation FROM event_configuration_store_identity",
    );
    const consumer = { storeId: rows[0]!.store_id, incarnation: rows[0]!.incarnation, requestId: `parity ${name}` };
    const [target, commandFingerprint] = [{ price: 1.5, name }, "parity"];
    const reservation = await withConfigurationEpochTransaction(databases.on(side, "pricing"), async (client) => {
      const input = {
        reservationId: `parity ${name}`,
        operationId: `parity ${name}`,
        ownerStreamId: account,
        purpose: "parity",
        resourceKey: account,
        consumer,
        seal: (await readOwnerPredicateSealInTransaction(client, account))!,
        target,
        commandFingerprint,
      };
      await reserveOwnerPredicateInTransaction(client, input);
      return input;
    });
    if (status === null) continue;
    await withConfigurationEpochTransaction(marketplace, (client) =>
      openRequestTerminalInTransaction(client, {
        consumerStoreId: consumer.storeId,
        consumerIncarnation: consumer.incarnation,
        requestId: consumer.requestId,
        commandFingerprint,
        target,
        reservations: [reservation],
        preparationDeadline: "2099-01-01T00:00:00.000Z",
      }),
    );
    await marketplace.query("UPDATE event_request_terminals SET status = $1 WHERE request_id = $2", [
      status,
      consumer.requestId,
    ]);
  }
}

/** A price that is being decided on by the policy is given up before the policy changes. */
export async function decided(bench: Bench) {
  const { compare } = bench;
  const outcome = async (name: string) => {
    for (const side of sides) {
      const { rows } = await bench.databases.on(side, "pricing").query<{
        outcome: string | null;
      }>("SELECT release_status AS outcome FROM event_owner_stream_reservations WHERE reservation_id = $1", [`parity ${name}`]);
      const expected = name === "taken" ? "COMMITTED" : "ABORTED";
      compare.note(`a price that is ${name}`, rows[0]?.outcome === expected ? null : `is ${rows[0]?.outcome}`);
    }
  };
  for (const [n, [name, status]] of (
    [
      ["prepared", "OPEN"],
      ["taken", "COMMITTED"],
      ["given up", "ABORTED"],
      ["prepared again", "OPEN"],
    ] as const
  ).entries()) {
    await deciding(bench, name, status);
    const [path, of] = n % 2 ? [`${own}/resume`, {}] : [`${own}/pause`, {}];
    await settled(bench, `a change while a price is ${name}`, ask(bench, path, `while ${name}`, of), {
      door: n === 3 ? "back" : "front",
    });
    await outcome(name);
  }
  // Nobody knows what becomes of it, so nothing changes.
  await deciding(bench, "unknown", null);
  const change = ask(bench, `${own}/pause`, "while unknown");
  for (const door of ["front", "back"] as const)
    await compare.same("a change while a price is unknown", 409, change, { door });
  await everywhere(
    bench,
    "pricing",
    `UPDATE event_owner_stream_reservations SET status = 'RELEASED', release_status = 'ABORTED', released_at = now()
      WHERE status = 'OPEN'`,
  );
  await settled(bench, "a change once a price is known", change);
  await compare.same("a policy that goes on after that", 200, ask(bench, `${own}/resume`, "after unknown"));
}

type Target = Readonly<{ target: Readonly<{ version: number; bodyHash: string }> }>;
type Run = Readonly<{ bodyHash: string; body: Readonly<{ rules: readonly Readonly<{ directive: Json }>[] }> }>;

/** A goal that is shown by a run, in force. */
export async function applied(bench: Bench) {
  const { compare, at } = bench;
  const [path, compared] = [`${health}/${id("rpp", 24)}/apply-goal`, `${health}/${id("rpp", 24)}/compare`];
  await compare.same("a policy with one rule", 200, ask(bench, `${own}/revise`, "before a goal", body));

  /** Has a run of each goal there is, and says how each is taken up. */
  const shown = async (summary: Json = {}) => {
    const made = await compare.same("goals to choose from", 202, ask(bench, compared, undefined, ""));
    const told = await compare.same(
      "the policy with its goals",
      200,
      at(`${health}?policyId=${id("rpp", 24)}`, "stranger"),
      { told: withoutHashes },
    );
    const { version, bodyHash } = told.native.json<Target>().target;
    type Runs = Readonly<{ runs: readonly Readonly<{ goalId: string; dryRunId: string }>[] }>;
    const choices: Record<string, (change?: Json) => (side: Side) => Json> = {};
    for (const [n, { goalId }] of made.native.json<Runs>().runs.entries()) {
      const run = (side: Side) => made[side].json<Runs>().runs[n]!.dryRunId;
      await done(bench, run, summary);
      const { native } = await compare.same(`the run of ${goalId}`, 200, (side) =>
        at(`${dryRuns}/${run(side)}`, "stranger"),
      );
      const own = native.json<Run>();
      const [anchor] = own.body.rules[0]!.directive.anchorChain as unknown as readonly Json[];
      choices[goalId] =
        (change = {}) =>
        (side) => ({
          dryRunId: run(side),
          targetRevision: version,
          targetBodyHash: bodyHash,
          candidateBodyHash: own.bodyHash,
          goalId,
          goalVersion: anchor!.goalVersion!,
          // In the order they are offered in, which is not the one they are stored in.
          parameters: Object.fromEntries(Object.entries(anchor!.parameters!).sort()),
          ...change,
        });
    }
    return choices;
  };
  const apply =
    (key: string | undefined, of: (side: Side) => unknown, caller?: Who): AskOf =>
    (side) =>
      ask(bench, path, key, of(side), caller);
  const reasons = async (name: string, reason: string, of: (side: Side) => unknown) => {
    const { native } = await compare.same(name, 409, apply(undefined, of));
    compare.note(name, native.text.includes(`"reason":"${reason}"`) ? null : `is told ${native.text}`);
  };

  const first = await shown();
  const [hold, cash] = [first["hold-value"]!, first["cash-target"]!];
  const before = await kept(bench);
  for (const [name, of] of [
    ["no body", ""],
    ["no JSON", "{"],
    ["null", "null"],
    ["a list", []],
    ["no run", { dryRunId: "" }],
    ["no revision", { targetRevision: 0 }],
    ["half a revision", { targetRevision: 1.5 }],
    ["a goal without its version", { goalVersion: null }],
    ["parameters in a list", { parameters: [] }],
    ["parameters as text", { parameters: { days: "30" } }],
  ] as const)
    await compare.same(
      `a goal with ${name}`,
      400,
      apply(undefined, (side) => (typeof of === "string" || Array.isArray(of) ? of : hold(of as Json)(side))),
    );
  await compare.same("a goal of no policy", 404, (side) =>
    ask(bench, path.replace(id("rpp", 24), id("rpp", 999)), undefined, hold()(side)),
  );
  await compare.same("a goal of another's policy", 404, apply(undefined, hold(), "owner"));
  await reasons("a goal for another revision", "policy_changed", hold({ targetRevision: 1 }));
  await reasons("a goal for another body", "policy_changed", hold({ targetBodyHash: "x" }));
  await reasons("a goal of no run", "candidate_not_found", hold({ dryRunId: "repricing-dry-run:none" }));
  await reasons("a goal of another's run", "candidate_not_found", hold({ dryRunId: runOf("done") }));
  await reasons("a goal of a run of nothing", "candidate_foreign", hold({ dryRunId: runOf("of a stranger") }));
  await reasons("a goal with another body", "candidate_body_mismatch", hold({ candidateBodyHash: "x" }));
  await reasons("a goal of a later version", "adoption_gate_refused", hold({ goalVersion: 2 }));
  await reasons("a goal with parameters", "adoption_gate_refused", hold({ parameters: { days: 1 } }));
  await reasons("a goal by the run of another", "candidate_stale", (side) => ({
    ...hold()(side),
    dryRunId: cash()(side).dryRunId,
    candidateBodyHash: cash()(side).candidateBodyHash,
  }));
  const change = (column: string, value: string) => (side: Side) =>
    bench.databases
      .on(side, "pricing")
      .query(`UPDATE pricing_repricing_dry_runs SET ${column} = ${value} WHERE dry_run_id = $1`, [
        hold()(side).dryRunId,
      ]);
  for (const [name, reason, column, value, usual] of [
    ["of a run that goes on", "candidate_incomplete", "status", "'running'", "'completed'"],
    ["of a run that is used up", "candidate_incomplete", "consumed_at", "now()", "NULL"],
    ["at its floor", "floor_binding_conflict", "summary", 'summary || \'{"flags":{"floor-binding":1}}\'', null],
    [
      "at the floor of its evidence",
      "floor_binding_conflict",
      "summary",
      'summary || \'{"flags":{"evidence-floor-binding":2}}\'',
      "summary || '{\"flags\":{}}'",
    ],
  ] as const) {
    for (const side of sides) await change(column, value)(side);
    await reasons(`a goal ${name}`, reason, hold());
    if (usual !== null) for (const side of sides) await change(column, usual)(side);
  }
  // A listing that is there no more.
  const trace =
    "INSERT INTO pricing_repricing_dry_run_traces (dry_run_id, seller_account_id, listing_id, outcome, flags, trace, health)";
  const gone = `${trace} VALUES ($1, $2, 'lst_gone', 'skipped', '{}', '{}', '{"listingId":"lst_gone","quantity":1}')`;
  await everywhere(bench, "pricing", gone, (side) => [hold()(side).dryRunId, accounts.stranger]);
  await reasons("a goal of what is there no more", "candidate_stale", hold());
  await everywhere(bench, "pricing", "DELETE FROM pricing_repricing_dry_run_traces WHERE dry_run_id = $1", (side) => [
    hold()(side).dryRunId,
  ]);
  must(bench, "what is kept of goals that are refused", await kept(bench), before);

  await compare.same("a halt before a goal", 200, ask(bench, halt, "a halt before a goal", { engaged: true }));
  await reasons("a goal under a halt", "halt_engaged", hold());
  await compare.same("the end of that halt", 200, ask(bench, halt, "the end of that halt", { engaged: false }));

  const { native } = await settled(bench, "a goal", apply(undefined, hold()));
  const told = native.json<Receipt & Readonly<{ revision: number }>>();
  must(bench, "the revision of a goal", told.revision, await versionOf(bench, ownStream));
  await compare.same("a goal by the usual name of another", 409, apply(undefined, hold({ more: 1 })));
  await reasons("another goal for what it was", "policy_changed", cash());
  await looked(bench, "with a goal");

  const second = await shown({ flags: { hopeless: 3 } });
  const again = second["hold-value"]!;
  await reasons("the goal there is", "no_change", again());
  const next = second["cash-target"]!;
  await settled(bench, "another goal, by a name", apply("another goal", next()), { door: "back" });
  await reasons("that goal by another name", "policy_changed", next());

  // A goal that waits is not taken up while prices are halted.
  const third = await shown();
  const waits = apply("a goal that waits", third["fixed-percentile"]!());
  const table = "event_configuration_guard_history";
  await everywhere(bench, "marketplace", `ALTER TABLE ${table} RENAME TO ${table}_away`);
  await settled(bench, "a goal that waits", waits, { status: 202 });
  await everywhere(bench, "marketplace", `ALTER TABLE ${table}_away RENAME TO ${table}`);
  await compare.same("a halt while it waits", 200, ask(bench, halt, "a halt while it waits", { engaged: true }));
  const version = await versionOf(bench, ownStream);
  await settled(bench, "a goal that waits for the end of a halt", waits, { status: 202 });
  must(bench, "the events of a goal that waits", await versionOf(bench, ownStream), version);
  await compare.same("the end of the halt it waits for", 200, ask(bench, halt, "it goes on", { engaged: false }));
  await settled(bench, "a goal that waited", waits, { door: "back" });
  must(bench, "the events of a goal that waited", await versionOf(bench, ownStream), version + 1);
  await looked(bench, "with the last goal");

  // A policy that is as large as can be has no room for a goal.
  const long = await longest(bench, "a policy before no goal");
  await compare.same("a policy with no room", 200, ask(bench, `${own}/revise`, "a policy with no room", long(0)));
  const none = await shown();
  await settled(bench, "a goal without room", apply("a goal without room", none["hold-value"]!()), { status: 400 });
  await compare.same("many rules", 200, ask(bench, `${own}/revise`, "after a goal", { ...body, rules: everyRule }));
}

/** Each digest of a journal is of the one before it and of its record, and the last one is its head's. */
export async function chained(
  { compare, databases }: Bench,
  only: readonly Side[] = sides,
  contexts: readonly PlatformApiContextName[] = ["pricing", "marketplace"],
) {
  type Journal = Readonly<{ key: string; sequence: number; digest: string; records: string[]; digests: string[] }>;
  for (const side of only)
    for (const context of contexts) {
      const { rows } = await databases.on(side, context).query<Journal>(
        `SELECT head.key, head.sequence::int, head.digest,
            array_agg(own.record::text ORDER BY own.sequence) AS records,
            array_agg(own.digest ORDER BY own.sequence) AS digests
          FROM event_configuration_journal_heads AS head
          JOIN event_configuration_guard_history AS own USING (role, key) GROUP BY head.role, head.key`,
      );
      compare.note(`the journals of ${context}`, rows.length > 0 ? null : "are none");
      for (const { key, sequence, digest, records, digests } of rows) {
        let last = "0".repeat(64);
        const made = records.map((record) => (last = createHash("sha256").update(last).update(record).digest("hex")));
        const isWhole = records.length === sequence && made.join() === digests.join() && last === digest;
        compare.note(`the journal of ${key} on ${side}`, isWhole ? null : "is broken");
      }
    }
}

const crowded = 12;
const waitingOf = (bench: Bench) =>
  count(
    bench,
    "pricing_repricing_configuration_heads",
    `seller_account_id = '${accounts.stranger}' AND installed_revision <> requested_revision`,
  );
/** Whether prices of the account may be decided on. */
const closed = async ({ databases }: Bench) => {
  const { rows } = await databases.on("native", "pricing").query<{ kind: string }>(
    `SELECT record->>'kind' AS kind FROM event_configuration_guard_history WHERE role = 'source' AND key = $1
      ORDER BY sequence DESC LIMIT 1`,
    [`repricing-account/${accounts.stranger}`],
  );
  return rows[0]?.kind;
};

/** Many at once, half of them at either host. */
export async function crowds(bench: Bench) {
  const { compare, databases } = bench;
  const told = (answers: readonly Answer[], status: number) =>
    answers.filter((answer) => answer.status === status).length;
  const times = <T>(one: (n: number) => T) => Array.from({ length: crowded }, (_, n) => one(n));
  const settledAll = async (name: string) => {
    must(bench, `what still waits after ${name}`, await waitingOf(bench), 0);
    must(bench, `the account after ${name}`, await closed(bench), "APPLIED");
  };

  const version = await versionOf(bench, ownStream);
  const once = ask(bench, `${own}/pause`, "one pause many times");
  const same = await atOnce(
    bench,
    "one pause many times",
    [200, 202],
    times(() => once),
  );
  await compare.alone("one pause, after all", "native", once, "front", 200);
  must(bench, "the events of one pause", await versionOf(bench, ownStream), version + 1);
  compare.note("one pause many times", told(same, 200) > 0 ? null : "is nobody's");
  await settledAll("one pause");

  // A later request takes the place of one that waits, and both may be told so.
  for (let round = 0; round < 3; round += 1) {
    const asks = times((n) =>
      n % 3 === 2
        ? ask(bench, halt, `crowd ${round} ${n}`, { engaged: n % 2 === 0 })
        : ask(bench, `${own}/${n % 3 ? "pause" : "resume"}`, `crowd ${round} ${n}`),
    );
    const answers = await atOnce(bench, "many changes", [200, 202, 409], asks);
    compare.note("many changes", told(answers, 200) > 0 ? null : "nobody's was made");
    for (const one of asks) {
      const answer = await compare.alone("many changes, after all", "native", one, "front");
      const isKnown =
        answer.status === 200 || (answer.status === 409 && answer.text.includes("superseded-by-revision"));
      // One that was refused before it was kept may be overtaken in its turn, and is made now.
      compare.note("many changes, after all", isKnown ? null : `${answer.status} ${answer.text}`);
    }
    await settledAll("many changes");
  }

  const run = await ran(bench, "a run for many", body);
  const make = times((n) => ask(bench, policies, `many ${n}`, { dryRunId: run("native"), name: `Many ${n}` }));
  const policiesMade = await atOnce(bench, "one run many times", [201, 202, 409], make);
  must(bench, "one run many times", told(policiesMade, 201) + told(policiesMade, 202), 1);
  must(bench, "the policies of one run", await count(bench, "event_store_events", `payload->>'name' LIKE 'Many %'`), 1);
  await settledAll("one run");
  await chained(bench, ["native"]);
  const gaps = await databases.on("native", "pricing").query<{ count: string }>(
    `SELECT count(*) FROM (SELECT stream_id FROM event_store_events GROUP BY stream_id
        HAVING max(stream_version) <> count(*)
          OR max(stream_version) <> (SELECT current_version FROM event_store_streams s WHERE s.stream_id = event_store_events.stream_id)) AS gaps`,
  );
  must(bench, "gaps in a stream", Number(gaps.rows[0]!.count), 0);
}

const recorded: Caught = {
  table: "pricing_repricing_configuration_requests",
  on: "AFTER INSERT ON pricing_repricing_configuration_requests DEFERRABLE INITIALLY DEFERRED",
  when: "true",
  kind: "CONSTRAINT",
};
const journal = (kind: string): Caught => ({
  table: "event_configuration_guard_history",
  on: "AFTER INSERT ON event_configuration_guard_history DEFERRABLE INITIALLY DEFERRED",
  when: `NEW.record->>'kind' = '${kind}'`,
  kind: "CONSTRAINT",
});

/** The host dies at each step of a change, which is asked for again at either host. */
export async function failures(bench: Bench) {
  const { compare } = bench;
  const [paused, resumed] = ["pricing.repricing-policy.paused", "pricing.repricing-policy.resumed"];
  await compare.alone("a policy that goes on", "native", ask(bench, `${own}/resume`, "before it dies"), "front", 200);
  type Step = readonly [name: string, write: (event: string) => Caught, isStored: boolean, context?: "marketplace"];
  const steps: readonly Step[] = [
    ["before a change is kept", () => recorded, false],
    ["as a change is kept", () => recorded, true],
    ["before Marketplace knows", () => journal("CLOSED_THROUGH"), false, "marketplace"],
    ["as Marketplace knows", () => journal("CLOSED_THROUGH"), true, "marketplace"],
    ["before it is known that Marketplace knows", () => journal("RECEIPT"), false],
    ["as it is known that Marketplace knows", () => journal("RECEIPT"), true],
    ["before a change is in force", inserted, false],
    ["as a change is in force", committing, true],
  ];
  let n = 0;
  for (const [name, write, isStored, context] of steps)
    for (const door of ["front", "back"] as const) {
      const event = n % 2 ? resumed : paused;
      const change = ask(bench, `${own}/${n % 2 ? "resume" : "pause"}`, `${name} ${door}`);
      n += 1;
      const before = await versionOf(bench, ownStream);
      await strike(bench, context ?? "pricing", `${name}, ${door}`, change, write(event), isStored);
      const isMade = name === "as a change is in force";
      must(bench, `the events ${name}`, await versionOf(bench, ownStream), before + (isMade ? 1 : 0));
      const told = await compare.alone(`${name}, again`, "native", change, door, 200);
      for (const door of ["front", "back"] as const) {
        const again = await compare.alone(`${name}, once more`, "native", change, door, 200);
        // What was stored names its members in another order.
        const isSame = isDeepStrictEqual(again.json(), told.json());
        compare.note(`${name}, once more`, isSame ? null : `is ${again.text}, not ${told.text}`);
      }
      must(bench, `the events ${name}, after all`, await versionOf(bench, ownStream), before + 1);
      must(bench, `what still waits ${name}`, await waitingOf(bench), 0);
      must(bench, `the account ${name}`, await closed(bench), "APPLIED");
    }

  const run = await ran(bench, "a run for a host that dies", { ...body, maxChangesPerDay: 9 });
  const make = ask(bench, policies, "a policy as the host dies", { dryRunId: run("native"), name: "Einmal" });
  const policiesMade = () => count(bench, "event_store_events", "payload->>'name' = 'Einmal'");
  await strike(bench, "pricing", "before a policy is made", make, inserted("pricing.repricing-policy.created"), false);
  must(bench, "a policy that is not made", await policiesMade(), 0);
  await strike(bench, "pricing", "as a policy is made", make, committing("pricing.repricing-policy.created"), true);
  for (const door of ["front", "back"] as const)
    await compare.alone("a policy that is made", "native", make, door, 201);
  must(bench, "a policy that is made", await policiesMade(), 1);
  must(bench, "a halt that nobody changed", (await versionOf(bench, haltStream)) > 0, true);
  await chained(bench, ["native"]);
}
