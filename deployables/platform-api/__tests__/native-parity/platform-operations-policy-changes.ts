import type { JsonValue } from "@chase-sets/primitives/json";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import { createPostgresEventStore, type PgPoolClient } from "@chase-sets/event-core-postgres";
import { everyCaller, type Bench } from "./bench";
import { accounts, id } from "./callers";
import type { Answer, Ask, AskOf } from "./compare";
import { sides, type Side } from "./databases";
import { after } from "./freshness";
import * as held from "./identity-attempts";
import { expected } from "./payments-reads";
import { align, crowd, deaths, dies, gaps, leaves, stored, times } from "./platform-operations-feedback";
import { deadlinesValue, documents, keys, launchHours, limitsValue, theirWords } from "./platform-operations-fixtures";
import { operator, paths } from "./platform-operations-reads";

type Line = Readonly<Record<string, unknown>>;
type Data = Readonly<Record<string, JsonValue>>;
type Door = "front" | "back";
type Made = Readonly<{ id: string; version: number }>;

const context = "platform-operations";
const kinds = ["limits", "deadlines"] as const;
type Kind = (typeof kinds)[number];

const everywhere = async ({ databases }: Bench, sql: string, values: readonly unknown[] = []) => {
  for (const side of sides) await databases.on(side, context).query(sql, [...values]);
};

/** A window of its own for each case, so that no two of them meet. */
const during = (year: number) => ({
  status: "active",
  effectiveFrom: `${year}-01-01T00:00:00Z`,
  effectiveUntil: `${year + 1}-01-01T00:00:00Z`,
});
const rule = { max: 3, windowMs: 5_000, disabled: true };
const said: Readonly<Record<Kind, Line>> = {
  limits: { incidentMultiplier: 2, surfaces: { "parity.one": rule } },
  deadlines: { flows: launchHours },
};
const good = (kind: Kind, year: number): Line => ({ ...said[kind], ...during(year) });

const post = ({ at }: Bench, kind: Kind, body: unknown) => at(paths[kind], operator, { method: "POST", body });
const put = ({ at }: Bench, kind: Kind, one: string, body: unknown) =>
  at(`${paths[kind]}/${one}`, operator, { method: "PUT", body });

/** Looks at what the native side says of a refusal, beside whether both say the same. */
async function refused(bench: Bench, name: string, ask: AskOf, message: string, door: Door = "front") {
  const { native } = await bench.compare.same(name, 400, ask, { door });
  says(bench, name, native, message);
}
function says({ compare }: Bench, name: string, answer: Answer, message: string) {
  const { error } = answer.json<{ error?: Line }>();
  compare.note(name, error?.message === message ? null : `is refused with ${String(error?.message)}`);
}
const unmade = "Policy document must be created before it can be revised.";
const covered = (one: string, kind: Kind) =>
  `Active policy document ${one} already covers policy '${keys[kind]}' for that effective window.`;

const flow = (name: string, hours: unknown) => ({ flows: { ...launchHours, [name]: hours } });
const surface = (name: string, given: unknown) => ({ surfaces: { [name]: given } });
/** It has no text and no number. */
const odd = { toString: 1 };
const range = "Rate-limit incident multiplier must be between 0.1 and 10.";
const whole = (field: string, words: string, most: string) =>
  `Rate-limit policy '${field}' for surface 'a' must be a whole number ${words} ${most}.`;
const max = whole("max", "between 1 and", "1000000");
const wide = whole("windowMs", "of milliseconds between 1000 and", "86400000");
const none = (field: string) => `Policy value '${field}' must be a number.`;
const noText = "Cannot convert object to primitive value";
const noObject = "Support deadline policy value must be an object.";
const hours = (what: string) => `'${what} hours must be a whole number of hours between 4 and 336.`;
/** What would do but for one part of it, and what is said of that. */
const wrong: Readonly<Record<Kind, readonly (readonly [Line, string])[]>> = {
  limits: [
    [{ incidentMultiplier: 0 }, range],
    [{ incidentMultiplier: "" }, range],
    [{ incidentMultiplier: "10.01" }, range],
    [{ incidentMultiplier: [1, 2] }, none("incidentMultiplier")],
    [{ incidentMultiplier: "many", ...surface("a", { max: "ten" }) }, none("incidentMultiplier")],
    [{ incidentMultiplier: odd }, noText],
    [surface("a", { max: 0 }), max],
    [surface(" a ", { max: "1.5" }), max],
    [surface("a", { max: 1_000_001 }), max],
    [surface("a", { max: false }), max],
    [surface("a", { max: odd }), noText],
    [{ surfaces: { a: { max: "ten" }, b: { max: odd } } }, noText],
    [{ surfaces: { a: { max: 0 }, b: { windowMs: "x", max: "Infinity" } } }, none("max")],
    // JavaScript walks a name that is a place in a list before the others.
    [{ surfaces: { a: { max: "ten" }, "01": { max: "ten" }, "10": { windowMs: "ten" } } }, none("windowMs")],
    [surface("a", { windowMs: 999 }), wide],
    [surface("a", { windowMs: 86_400_001 }), wide],
    [surface("a", { windowMs: odd }), noText],
    [surface(" \t", rule), "Rate-limit policy surface keys must be non-empty."],
  ],
  deadlines: [
    ...[undefined, null, [], "x", 7].map((flows) => [{ flows }, noObject] as const),
    [{ flows: {} }, "Support deadline policy value is missing an entry for 'product-not-received'."],
    [flow("refund-status", []), "Support deadline policy value is missing an entry for 'refund-status'."],
    [
      flow("product-damaged", { sellerResponseHours: null, supportReviewHours: 24 }),
      hours("product-damaged' seller response"),
    ],
    [flow("refund-status", { supportReviewHours: 3 }), hours("refund-status' support review")],
    [flow("refund-status", { supportReviewHours: "336.5" }), hours("refund-status' support review")],
    [flow("refund-status", { supportReviewHours: odd }), noText],
    [
      flow("refund-status", { sellerResponseHours: 8, supportReviewHours: 8 }),
      "'refund-status' has no seller-response phase; its seller response hours must stay null (a structural property of the flow, not a tunable dial).",
    ],
    [
      flow("refund-status", { supportReviewHours: 8, postDeliveryOpenWindowDays: 31 }),
      "'refund-status' post-delivery open window is compiled flow behavior.",
    ],
  ],
};
/** Times something cannot begin or end at, for either policy. */
const windows: readonly (readonly [Line, string])[] = [
  [{ effectiveFrom: "" }, "Policy effective-from must be an ISO timestamp."],
  [{ effectiveFrom: "soon" }, "Policy effective-from must be an ISO timestamp."],
  [{ effectiveUntil: "later" }, "Policy effective-until must be an ISO timestamp."],
  [{ effectiveUntil: "2040-01-01T00:00:00Z" }, "Policy effective-until must be after effective-from."],
  [{ effectiveUntil: "2040-01-01T01:00:00+01:00" }, "Policy effective-until must be after effective-from."],
];

/** Of what is in force only the two documents the others are read against, from now until 2028. */
async function settled(bench: Bench) {
  const both = [documents.limits, documents.deadlines];
  await everywhere(
    bench,
    "UPDATE platform_policy_documents SET status = 'inactive' WHERE policy_key <> $1 AND document_id <> ALL($2)",
    [keys.other, both],
  );
  await everywhere(
    bench,
    "UPDATE platform_policy_documents SET status = 'active', effective_until = '2028-01-01' WHERE document_id = ANY($1)",
    [both],
  );
}

/** What cannot be set stores nothing, and says why in the same words. */
export async function refusals(bench: Bench) {
  const { compare } = bench;
  await settled(bench);
  const before = await stored(bench);
  for (const kind of kinds) {
    const first = kind === "limits" ? "surfaces" : "flows";
    for (const [what, ask] of [
      ["made", (body: unknown) => post(bench, kind, body)],
      ["changed", (body: unknown) => put(bench, kind, documents[kind], body)],
    ] as const) {
      const name = `${kind} ${what}`;
      for (const body of ["", "{", '{"status":}']) await compare.same(`${name} of ${body}`, 500, ask(body));
      await refused(bench, `${name} of null`, ask("null"), `Cannot read properties of null (reading '${first}')`);
      for (const [part, message] of [...wrong[kind], ...windows]) {
        const body = { ...good(kind, 2_040), ...part };
        await refused(bench, `${name} with ${JSON.stringify(part)}`, ask(body), message);
      }
      // What says nothing is in force from now on, and for the limits that is a policy.
      for (const body of ["[]", '"x"', "7", "{}"])
        await refused(
          bench,
          `${name} of ${body}`,
          ask(body),
          kind === "deadlines" ? noObject : what === "made" ? covered(documents.limits, kind) : unmade,
        );
    }
    // Nothing is known of this one but its row.
    await refused(bench, `${kind} without a history`, put(bench, kind, documents[kind], good(kind, 2_040)), unmade);
    for (const none of ["none", "%F0%9F%90%89", `%20${documents[kind]}`, documents[kind].toLowerCase()])
      await refused(bench, `${kind}: no such one as ${none}`, put(bench, kind, none, good(kind, 2_040)), unmade);
    // The native host leaves a path with a zero to the TypeScript API.
    await compare.same(`${kind}: a zero`, 400, put(bench, kind, "pol%00", good(kind, 2_040)), { relayed: true });
    const now = { ...said[kind], status: "Inactive" };
    await refused(bench, `${kind}: one more from now on`, post(bench, kind, now), covered(documents[kind], kind));
  }
  compare.note("what was refused", (await stored(bench)) === before ? null : "was stored");
}

/** Who may set each of them. */
export async function writers(bench: Bench) {
  for (const [kind, needs, body] of [
    ["limits", "security.platform.manage", { incidentMultiplier: 0 }],
    ["deadlines", "support.platform.manage", {}],
  ] as const)
    await everyCaller(bench, needs, [
      ["POST", paths[kind], 400, { needs, body }],
      ["PUT", `${paths[kind]}/pol_nobody`, 400, { needs, body }],
    ]);
}

/** What is asked for, and what is then stored. */
const values: Readonly<Record<Kind, readonly Line[]>> = {
  limits: [
    limitsValue,
    {
      incidentMultiplier: " 0.5 ",
      surfaces: { b: { max: "0x10", windowMs: [2_000], disabled: "no" }, "10": {}, "9": null },
    },
    { surfaces: { "parity.none": { windowMs: null, disabled: 0 }, "": undefined, text: "x", list: [1] } },
    { incidentMultiplier: "3", surfaces: [1], more: theirWords },
  ],
  deadlines: [
    { flows: deadlinesValue },
    { flows: { ...launchHours, more: { b: [1, null, 1.5], a: theirWords } }, more: 1 },
    { flows: { "payment-problem": {}, ...launchHours, "10": 1, "9": "\u{1f409}" } },
  ],
};

/** One host sets, changes and ends what the other did, before and after the page has it. */
export async function across(bench: Bench) {
  const { compare, at, databases } = bench;
  for (const kind of kinds) {
    const body = good(kind, 2_050);
    const made = await compare.same(`${kind}: made in front`, 201, post(bench, kind, body));
    const own = (side: Side) => made[side].json<Made>().id;
    const change =
      (given: unknown): AskOf =>
      (side) =>
        put(bench, kind, own(side), given);
    const version = async (name: string, ask: AskOf, right: number, door: Door = "front") => {
      const { native } = await compare.same(`${kind}: ${name}`, 200, ask, { door });
      expected(bench, name, native, () => native.json<Made>().version, right);
    };
    const ended = { ...body, status: "inactive", effectiveUntil: " " };
    // Its history has it already, and the page does not.
    await version("changed behind", change(body), 2, "back");
    await version("changed in front", change(body), 3);
    await bench.sync();
    for (const door of ["front", "back"] as const) {
      const again = await compare.same(`${kind}: made again, ${door}`, 400, post(bench, kind, body), { door });
      says(bench, `${kind}: made again, ${door}`, again.native, covered(own("native"), kind));
      const first = { ...body, effectiveUntil: null, effectiveFrom: "2049-12-31T23:59:59.999Z" };
      await compare.same(`${kind}: one without an end, ${door}`, 400, post(bench, kind, first), { door });
      await version(`its own window, ${door}`, change(body), door === "front" ? 4 : 5, door);
    }
    // Two that only touch do not meet, and one that is not in force meets nothing.
    await compare.same(`${kind}: the year after`, 201, post(bench, kind, good(kind, 2_051)));
    await compare.same(`${kind}: one that is not in force`, 201, post(bench, kind, ended));
    await version("ended behind", change(ended), 6, "back");
    await compare.same(`${kind}: made in its place too early`, 400, post(bench, kind, body));
    await bench.sync();
    const next = await compare.same(`${kind}: made in its place`, 201, post(bench, kind, body), { door: "back" });
    await bench.sync();
    const begun = await compare.same(`${kind}: begun again beside it`, 400, change(body));
    says(bench, `${kind}: begun again beside it`, begun.native, covered(next.native.json<Made>().id, kind));
    const over: AskOf = (side) => put(bench, kind, next[side].json<Made>().id, ended);
    await version("the other one ended", over, 2);
    await bench.sync();
    await version("begun again", change(body), 7);

    // Whoever reads what was just changed waits for it.
    const sql = "SELECT max(global_position)::text AS last FROM event_store_events";
    const position = Number((await databases.on("native", context).query<{ last: string }>(sql)).rows[0]!.last);
    const read = (side: Side) => after(bench, `${paths[kind]}/${own(side)}`, { [context]: position }, operator);
    await compare.same(`${kind}: read before its page`, 503, read);
    await bench.sync();
    const { native } = await compare.same(`${kind}: at last`, 200, read);
    const told = native.json<Line & { history: readonly Line[] }>();
    expected(bench, `${kind}: at last`, native, () => [told.status, told.history.length], ["active", 7]);

    for (const [n, value] of values[kind].entries()) {
      const [here, there]: readonly [Door, Door] = n % 2 ? ["back", "front"] : ["front", "back"];
      const name = `${kind}: value ${n}`;
      const full = { ...value, ...during(2_060 + n) };
      const one = await compare.same(name, 201, post(bench, kind, full), { door: here });
      const again: AskOf = (side) => put(bench, kind, one[side].json<Made>().id, { ...full, status: "inactive" });
      await compare.same(`${name} again`, 200, again, { door: there });
      await bench.sync();
      const page = (side: Side) => at(`${paths[kind]}/${one[side].json<Made>().id}`, operator);
      await compare.same(`the page of ${name}`, 200, page);
    }
    // From now on, where nothing says from when.
    const now = { ...said[kind], status: "inactive", effectiveFrom: 2_026, effectiveUntil: 5 };
    await compare.same(`${kind}: from now on`, 201, post(bench, kind, now));
  }
  // JavaScript takes this one for something else than a name.
  const proto = `{"surfaces":{"__proto__":{"max":"ten"},"a":{}},"status":"inactive","effectiveFrom":"2070-01-01"}`;
  await compare.same("a surface that is no name", 201, post(bench, "limits", proto));

  const before = await stored(bench);
  const full = (name: string) => ({ ...surface(name, rule), ...during(2_071) });
  await compare.same("a surface with a zero", 400, post(bench, "limits", full("a\0")));
  const deep = { flows: { ...launchHours, more: "\0" }, ...during(2_071) };
  await compare.same("deadlines with a zero", 400, post(bench, "deadlines", deep));
  await align(bench);
  const much = (length: number) => post(bench, "limits", full("é".repeat(length)));
  const { native } = await compare.same("more than an event may hold", 400, much(33_000));
  const bytes = Number(/is (\d+) bytes/u.exec(native.text)?.[1]);
  const least = 33_000 - Math.ceil((bytes - 65_536) / 2);
  compare.note("what cannot be stored", (await stored(bench)) === before ? null : "was stored");
  await compare.same("a little more than an event may hold", 400, much(least + 1));
  await compare.same("as much as an event may hold", 201, much(least));
  await bench.sync();
}

const audit = {
  tenantId: "tnt_identity",
  audit: { performedByUserId: id("usr", 9), forAccountId: accounts.platform },
} as unknown as EventStoreContext;
const revised = "platform-policy.document.revised";
type Told = Readonly<{ eventType: string; payload: Data }>;

/** Stores events of one document on both sides. */
async function tell({ databases }: Bench, one: string, events: readonly Told[], expectedVersion = 0) {
  for (const side of sides)
    await createPostgresEventStore({ pool: databases.on(side, context) }).appendToStream({
      streamId: `platform-policy.document-${one}`,
      expectedVersion: expectedVersion || "no_stream",
      context: audit,
      events: [...events],
    });
}

const own = (kind: Kind, one: string, year: number, change: Data = {}): Data => ({
  documentId: one,
  policyKey: keys[kind],
  ...(during(year) as Data),
  value: said[kind].flows === undefined ? (said[kind] as Data) : (launchHours as Data),
  actorUserId: id("usr", 9),
  ...change,
});
/** How many were made here. Each has an id of its own, the same on both sides, and a year. */
let made = 100;
async function begun(bench: Bench, kind: Kind) {
  const one = id("pol", (made += 1));
  const year = 2_000 + made;
  const payload = { ...own(kind, one, year), contextName: context, schemaSummary: "{ more }" };
  await tell(bench, one, [{ eventType: "platform-policy.document.created", payload }]);
  await bench.sync();
  return { one, body: good(kind, year), year };
}

/** A document is changed by the route of its own policy, and one with a history nobody writes by none. */
export async function histories(bench: Bench) {
  const { compare } = bench;
  for (const [kind, other] of [
    ["limits", "deadlines"],
    ["deadlines", "limits"],
  ] as const) {
    const { one, year, body } = await begun(bench, kind);
    const before = await stored(bench);
    const name = `${kind} by the route of the ${other}`;
    const ask = put(bench, other, one, good(other, year));
    await refused(bench, name, ask, unmade);
    compare.note(name, (await stored(bench)) === before ? null : "was stored");
    await compare.same(`${kind} by their own route`, 200, put(bench, kind, one, body));

    // What no host wrote is not told to anyone as if the caller could mend it.
    await tell(bench, one, [{ eventType: "platform-operations.parity.odd", payload: {} }], 2);
    const strange = put(bench, kind, one, body);
    await compare.alone(`${kind}: an event nobody writes`, "typescript", strange, "front", 400);
    await compare.alone(`${kind}: an event nobody writes`, "native", strange, "front", 500);
  }
  await bench.sync();
}

/** Somebody else has the document a change is of, for a moment or for longer. */
export async function heldUp(bench: Bench) {
  const { compare, databases } = bench;
  for (const kind of kinds) {
    const { one, year, body } = await begun(bench, kind);
    const streamId = `platform-policy.document-${one}`;
    const row = (client: PgPoolClient) =>
      client.query("SELECT FROM event_store_streams WHERE stream_id = $1 FOR UPDATE", [streamId]);
    const beside = (client: PgPoolClient, side: Side) =>
      createPostgresEventStore({ pool: databases.on(side, context) }).appendToStreamsInTransaction(client, [
        {
          streamId,
          expectedVersion: 1,
          context: audit,
          events: [{ eventType: revised, payload: own(kind, one, year, { status: "inactive" }) }],
        },
      ]);
    for (const [name, hold, status] of [
      ["behind somebody else's", beside, 400],
      ["that waits for a moment", row, 200],
    ] as const) {
      await held.blocking(
        bench,
        hold,
        async (release) => {
          const answer = compare.same(`${kind}: a change ${name}`, status, put(bench, kind, one, body));
          await held.waiting(bench, context);
          await release();
          await answer;
        },
        context,
      );
      await align(bench);
    }
  }
  await bench.sync();
}

/** The host dies before or while a change is stored, and a caller leaves before the answer. */
export async function failures(bench: Bench) {
  const { compare } = bench;
  const again = async (name: string, ask: Ask, right: number) => {
    const { native } = await compare.same(name, 200, ask);
    expected(bench, name, native, () => native.json<Made>().version, right);
  };
  const all = deaths(revised);
  for (const [n, death] of all.entries()) {
    const kind = kinds[n % 2]!;
    const { one, body } = await begun(bench, kind);
    const ask = put(bench, kind, one, body);
    await dies(bench, death, ask, 400);
    await again(`changed after a death at ${death[0]}`, ask, death[2] ? 3 : 2);
  }
  const { one, body } = await begun(bench, "limits");
  const ask = put(bench, "limits", one, body);
  await leaves(bench, all[0][1], ask, 1);
  await again("changed after a caller left", ask, 3);
  await bench.sync();
}

/** Many at once, half of them at either host. Only what must hold afterwards is looked at. */
export async function races(bench: Bench) {
  const { compare } = bench;
  for (const kind of kinds) {
    const { one, body } = await begun(bench, kind);
    const changes = times(() => put(bench, kind, one, body));
    const answers = await crowd(bench, `${kind}: one changed many times`, [200, 400], changes, (done) => done);
    const versions = answers.filter(({ status }) => status === 200).map((answer) => answer.json<Made>().version);
    const inOrder = versions.sort((left, right) => left - right).every((version, n) => version === n + 2);
    compare.note(`${kind}: versions`, inOrder ? null : versions.join());
    const years = kind === "limits" ? 2_300 : 2_400;
    const many = times((n) => post(bench, kind, good(kind, years + n)));
    await crowd(bench, `${kind}: many are made`, [201], many, (done) => done);
  }
  await bench.sync();
  await gaps(bench);
}
