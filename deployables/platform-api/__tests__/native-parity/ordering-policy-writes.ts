import { createPostgresEventStore, type PgPoolClient } from "@chase-sets/event-core-postgres";
import { atOnce, type Bench } from "./bench";
import type { Ask, AskOf } from "./compare";
import { sides, type Side } from "./databases";
import * as fresh from "./freshness";
import * as held from "./identity-attempts";
import { policy } from "./ordering-fixtures";
import { inForce, postage } from "./ordering-reads";
import { align, audit, context, count, everywhere, refused } from "./ordering-writes";
import { tell } from "./ordering-writes-fixtures";
import { expected } from "./payments-reads";
import { strike } from "./collections-failures";

type Line = Readonly<Record<string, unknown>>;
type Door = "front" | "back";
type Made = Readonly<{ id: string; version: number }>;
/** A request for what each side made itself. */
type Own = (side: Side) => Ask;

const operator = "platform admin";
const preview = `${postage}/preview`;
const noText = { toString: 1 };
const terms = {
  policyVersion: "postage-parity",
  maxLetterUnits: 8,
  maxLetterWeightOunces: 3.5,
  maxLetterThicknessInches: 0.25,
  maxLetterDeclaredValueAmount: 50,
  letterEnvelopeWeightOunces: 0.4,
  parcelPackagingWeightOunces: 2,
  parcelRequiredShippingOptions: ["expedited", "priority"],
  letterRequiredPhysicalFlags: [],
  parcelRequiredPhysicalFlags: ["rigid", "metal"],
  signatureRequiredShippingOptions: [],
  signatureRequiredDeclaredValueAmount: 250,
  signatureRequiredPhysicalFlags: [],
  insuranceRequiredDeclaredValueAmount: null,
};
/** In force today, and for long. */
const good = { ...terms, label: "Letters", effectiveFrom: "2026-01-01T00:00:00Z", effectiveUntil: "2099-01-01" };

const post = ({ at }: Bench, path: string, body?: unknown) => at(path, operator, { method: "POST", body });
const put = ({ at }: Bench, path: string, body: unknown) => at(path, operator, { method: "PUT", body });

/** Makes a policy on both sides, and tells how each side's own is asked for. */
async function make(bench: Bench, name: string, by: unknown, door: Door = "front") {
  const ask = typeof by === "function" ? (by as Own) : post(bench, postage, by);
  const made = await bench.compare.same(name, 201, ask, { door });
  const own = (side: Side) => `${postage}/${made[side].json<Made>().id}`;
  return {
    own,
    revise:
      (change: unknown): Own =>
      (side) =>
        put(bench, own(side), change),
    /** Activates, copies or retires it. */
    act:
      (what: "activate" | "clone" | "retire", change?: unknown): Own =>
      (side) =>
        post(bench, `${own(side)}/${what}`, change),
  };
}

/** Makes a change on both sides, after which the policy has `right` events. */
async function version(bench: Bench, name: string, right: number, ask: AskOf, door: Door = "front") {
  const { native } = await bench.compare.same(name, 200, ask, { door });
  expected(bench, name, native, () => native.json<Made>().version, right);
}
const not = async (bench: Bench, name: string, message: string, ask: AskOf, door: Door = "front") => {
  const { native } = await bench.compare.same(name, 400, ask, { door });
  const told = native.json<{ error?: { message: string } }>().error?.message;
  bench.compare.note(name, told === message ? null : `is refused with ${told}`);
};

/** What cannot be made or changed stores nothing, and says why in the same words. */
export async function refusals(bench: Bench) {
  const { compare } = bench;
  const { own, act } = await make(bench, "one to refuse changes of", good);
  const before = await count(bench);
  const parts: readonly Line[] = [
    { label: " \u00a0\ufeff" },
    { label: null },
    { label: noText },
    { policyVersion: "" },
    { policyVersion: null },
    { policyVersion: noText },
    { effectiveFrom: "" },
    { effectiveFrom: "soon" },
    { effectiveFrom: "2026-02-30" },
    { effectiveUntil: "later" },
    { effectiveUntil: "2026-01-01T00:00:00Z" },
    { effectiveUntil: "2026-01-01T01:00:00+01:00" },
    { effectiveUntil: "2025-12-31T23:59:59.999Z" },
    ...["maxLetterUnits", "maxLetterWeightOunces", "maxLetterThicknessInches"].flatMap((field) =>
      [0, "", null, undefined, -1, "x", [1, 2], noText].map((value) => ({ [field]: value })),
    ),
    ...["maxLetterDeclaredValueAmount", "letterEnvelopeWeightOunces", "parcelPackagingWeightOunces"].flatMap((field) =>
      [-0.01, "x", {}, noText].map((value) => ({ [field]: value })),
    ),
    ...["signatureRequiredDeclaredValueAmount", "insuranceRequiredDeclaredValueAmount"].flatMap((field) =>
      [-1, "x", noText].map((value) => ({ [field]: value })),
    ),
    ...["parcelRequiredShippingOptions", "signatureRequiredShippingOptions"].flatMap((field) =>
      [["overnight"], ["priority", " "], [null], "priority,Priority", [noText]].map((value) => ({ [field]: value })),
    ),
    ...["letterRequiredPhysicalFlags", "parcelRequiredPhysicalFlags", "signatureRequiredPhysicalFlags"].flatMap(
      (field) => [["foil"], [["metal", "rigid"]], "metal rigid", ["rigid", ""]].map((value) => ({ [field]: value })),
    ),
    // Of two things that are wrong, one is told.
    { label: "", policyVersion: "" },
    { maxLetterUnits: 0, parcelRequiredShippingOptions: ["x"], effectiveUntil: "later" },
    { signatureRequiredPhysicalFlags: ["x"], signatureRequiredDeclaredValueAmount: -1 },
  ];
  for (const [what, ask] of [
    ["made", (body: unknown): AskOf => post(bench, postage, body)],
    [
      "changed",
      (body: unknown): AskOf =>
        (side) =>
          put(bench, own(side), body),
    ],
  ] as const) {
    for (const [name, body, status] of [
      ["no JSON", "{", 500],
      ["no body", "", 500],
      ["null", "null", 400],
      ["a list", [], 400],
      ["a text", '"x"', 400],
      ["nothing", {}, 400],
    ] as const)
      await compare.same(`a policy ${what} of ${name}`, status, ask(body));
    for (const part of parts)
      await compare.same(`a policy ${what} with ${JSON.stringify(part)}`, 400, ask({ ...good, ...part }));
  }
  for (const [what, field] of [
    ["activate", "activationReason"],
    ["retire", "retirementReason"],
    ["clone", "label"],
  ] as const) {
    for (const body of ["null", { [field]: " " }, { [field]: noText }])
      await compare.same(`${what} with ${JSON.stringify(body)}`, 400, act(what, body));
  }
  await bench.sync();
  for (const change of [
    { label: "" },
    { effectiveFrom: "soon" },
    { effectiveFrom: noText },
    { effectiveFrom: "2026-01-01", effectiveUntil: "2025-01-01" },
  ])
    await compare.same(`a copy with ${JSON.stringify(change)}`, 400, act("clone", change));

  // Nothing is known of these but their rows, or nothing at all.
  const row = policy(1);
  await everywhere(
    bench,
    `INSERT INTO ordering_postage_policy_pages (policy_id, label, status, policy_version, payload, effective_from,
        created_by_user_id, created_at, updated_at)
      VALUES ($1, 'Row', 'draft', 'row', $2, '2020-01-01', 'usr_1', '2020-01-01', '2020-01-01')`,
    [row, JSON.stringify(terms)],
  );
  const unmade = (done: string) => `Postage policy must be created before it can be ${done}.`;
  for (const none of [row, policy(99), "none", "%F0%9F%90%89"]) {
    const path = `${postage}/${none}`;
    await refused(bench, `${none} is changed`, put(bench, path, good), unmade("revised"));
    await refused(bench, `${none} is activated`, post(bench, `${path}/activate`, {}), unmade("activated"));
    await refused(bench, `${none} is retired`, post(bench, `${path}/retire`), unmade("retired"));
    if (none !== row)
      await refused(bench, `${none} is copied`, post(bench, `${path}/clone`, {}), "Postage policy not found.");
  }
  await align(bench);
  const after = await count(bench);
  compare.note("what was refused", after === before ? null : `stored ${after - before}`);
  // A row is enough for a copy.
  await make(bench, "a copy of a row", () => post(bench, `${postage}/${row}/clone`, { effectiveFrom: "2026-01-01" }));
}

/** A policy from its first draft to its end, by both hosts. */
export async function life(bench: Bench) {
  const { compare, at } = bench;
  const first = await make(bench, "a draft", good);
  await version(bench, "a draft that is changed too early to be listed", 2, first.revise({ ...good, label: "Two" }));
  await version(bench, "a draft that is changed behind", 3, first.revise({ ...good, label: "Three" }), "back");
  await not(bench, "a copy of one that is not listed", "Postage policy not found.", first.act("clone", {}));
  await bench.sync();
  await compare.same("nothing is in force", 200, at(inForce(), operator));
  await version(bench, "the first in force", 4, first.act("activate", { activationReason: " It begins " }));
  await version(bench, "the first in force, again", 5, first.act("activate"), "back");
  await bench.sync();
  await compare.same("the first is in force", 200, at(inForce(), operator));

  const second = await make(bench, "a second one", { ...good, label: "Second" }, "back");
  await version(bench, "the second in force", 2, second.act("activate", "{"));
  await not(bench, "the first is over", "Retired postage policies cannot be activated.", first.act("activate", {}));
  await not(
    bench,
    "the first is over, behind",
    "Retired postage policies cannot be revised.",
    first.revise(good),
    "back",
  );
  await not(bench, "the first is over, once more", "Postage policy is already retired.", first.act("retire", {}));
  await bench.sync();
  await compare.same("the second is in force", 200, at(inForce(), operator));
  await compare.same("the first and its history", 200, (side) => at(first.own(side), operator));
  const now = await compare.same("the second and its history", 200, (side) => at(second.own(side), operator));
  expected(bench, "the second", now.native, () => now.native.json<{ status: string }>().status, "active");

  // One is replaced by the other host, and is active for the one that replaced it.
  const third = await make(bench, "a third one", first.act("clone", ""));
  await version(bench, "the third in force behind", 2, third.act("activate", { activationReason: 5 }), "back");
  await bench.sync();
  const copy = await make(
    bench,
    "a copy with words of its own",
    third.act("clone", {
      label: ["a", "b"],
      effectiveFrom: " 2026-02-01T00:00Z ",
      effectiveUntil: " 2098-01-01 ",
      more: 1,
    }),
  );
  await version(bench, "a policy that is taken back", 2, copy.act("retire", { retirementReason: "Not needed" }));
  await version(bench, "the one in force, in force again", 3, third.act("activate"));
  await version(bench, "the one in force is taken back", 4, third.act("retire"), "back");
  await bench.sync();
  await compare.same("nothing is in force any more", 200, at(inForce(), operator));
  for (const door of ["front", "back"] as const)
    await compare.same("all of them", 200, at(postage, operator), {
      door,
      // They are listed by when they changed, and each side has times of its own.
      told: ({ json }) => {
        const { items, total } = json<{ items: readonly Line[]; total: number }>();
        const known = items.map(({ label, status, policy_version, payload }) =>
          JSON.stringify([label, status, policy_version, payload]),
        );
        return JSON.stringify([total, known.sort()]);
      },
    });
}

/** How one would send this or that. Nothing is stored. */
export async function previews(bench: Bench) {
  const { compare } = bench;
  const before = await count(bench);
  const flags = ["rigid", "bendable", "metal", "jumbo", "irregular", "foil"];
  const strict = { ...terms, signatureRequiredShippingOptions: ["standard"], signatureRequiredPhysicalFlags: "jumbo" };
  for (const [name, body, status = 200] of [
    ["a letter", { policy: terms }],
    ["the policy itself", terms],
    ["nothing", {}],
    ["a list", []],
    ["a text", '"x"'],
    ["a policy that is a list", { ...terms, policy: [] }],
    ["a policy that is a text", { ...terms, policy: "x" }],
    ["a policy that is null", { ...terms, policy: null }],
    [
      "a policy of texts",
      { policy: { ...terms, maxLetterUnits: "8", parcelRequiredPhysicalFlags: " metal, rigid,," } },
    ],
    ["a policy that needs a signature", { policy: strict }],
    ["a policy nobody could make", { policy: { ...terms, maxLetterUnits: -1, policyVersion: " x " } }],
    [
      "a policy that insures",
      { policy: { ...terms, insuranceRequiredDeclaredValueAmount: "20" }, itemSubtotalAmount: "20" },
    ],
    [
      "no value that needs a signature",
      { policy: { ...terms, signatureRequiredDeclaredValueAmount: "" }, itemSubtotalAmount: 900 },
    ],
    ...[0, 1, 8, 9, 100, 2.5, -1, "3", "x", [4], true, null].map(
      (quantity) => [`${JSON.stringify(quantity)} of it`, { policy: terms, quantity }] as const,
    ),
    ...["standard", "expedited", "priority", "overnight", "", 5, null].map(
      (shippingOption) => [`by ${JSON.stringify(shippingOption)}`, { policy: terms, shippingOption }] as const,
    ),
    ...["0", "49.99", "50", "50.004", "50.005", 50.01, "250", "1e3", "x", "", " 60 ", "-5", [300]].map(
      (itemSubtotalAmount) =>
        [`worth ${JSON.stringify(itemSubtotalAmount)}`, { policy: terms, itemSubtotalAmount }] as const,
    ),
    ...flags.map((flag) => [`${flag}`, { policy: terms, physicalFlags: [flag] }] as const),
    ["all flags", { policy: terms, physicalFlags: flags.join(" , ") }],
    ["flags that are none", { policy: terms, physicalFlags: [null, 5] }],
    ...["unitLengthInches", "unitWidthInches", "unitHeightInches", "unitWeightOunces"].flatMap((field) =>
      [0, -1, 0.1, 0.333, 12, "7.77", "x", "", null].map(
        (value) => [`${field} ${JSON.stringify(value)}`, { policy: terms, quantity: 3, [field]: value }] as const,
      ),
    ),
    ["a parcel of much", { policy: terms, quantity: 1_000_000, unitHeightInches: 1e300, unitWeightOunces: 1e300 }],
    ["no text", { policy: terms, shippingOption: noText }, 400],
    ["no text for a number", { policy: terms, quantity: noText }, 400],
    ["no text for a flag", { policy: terms, physicalFlags: [noText] }, 400],
    ["no text in a policy", { policy: { ...terms, policyVersion: noText } }, 400],
    ["null", "null", 400],
    ["no JSON", "{", 500],
    ["no body", "", 500],
  ] as readonly (readonly [string, unknown, number?])[])
    await compare.same(`a policy that is tried: ${name}`, status, post(bench, preview, body));
  // JavaScript takes a number without an end, which JSON does not have.
  const endless = post(bench, preview, '{"quantity":1e999}');
  await compare.alone("a policy that is tried: more than there can be", "typescript", endless, "front", 200);
  await compare.alone("a policy that is tried: more than there can be", "native", endless, "front", 500);
  compare.note("what was tried", (await count(bench)) === before ? null : "was stored");
}

/** What is too large to store, what PostgreSQL does not take, and how a time may be written. */
export async function limits(bench: Bench) {
  const { compare } = bench;
  const before = await count(bench);
  await compare.same("too long a label", 400, post(bench, postage, { ...good, label: "é".repeat(33_000) }));
  const zero = post(bench, postage, { ...good, label: "a\u0000b" });
  await refused(bench, "a label with a zero", zero, "Failed to append events to Postgres event store.");
  await align(bench);
  compare.note("what cannot be stored", (await count(bench)) === before ? null : "was stored");
  // A byte below the limit is stored, and the one above is not.
  const sized = (length: number) => post(bench, postage, { ...good, label: "x".repeat(length) });
  const { native } = await compare.same("the size of an event", 400, sized(65_536));
  const told = /is (\d+) bytes/u.exec(native.text)?.[1];
  const fits = 65_536 - (Number(told) - 65_536);
  await compare.same("one that is a byte larger", 400, sized(fits + 1));
  await compare.same("the largest event", 201, sized(fits));

  for (const from of [
    "2026-01-01",
    "2026-02-01T10:00",
    "2026-03-01 10:00:00.123456Z",
    "2026-05-01T24:00:00Z",
    "2026-07-01T00:00:00-03:30",
    " 2026-08-01T00:00:00Z ",
    5,
    null,
  ])
    await make(bench, `from ${JSON.stringify(from)}`, { ...good, effectiveFrom: from });
  const words = {
    label: ' \u{1f409} "\\ \u2028é ',
    more: 1,
    effectiveUntil: " \t",
    signatureRequiredDeclaredValueAmount: 1e21,
  };
  const odd = await make(bench, "a policy of odd words", { ...good, ...words });
  await version(
    bench,
    "a policy with numbers in words",
    2,
    odd.revise({
      ...good,
      maxLetterUnits: " 0x10 ",
      maxLetterWeightOunces: 1e-7,
      insuranceRequiredDeclaredValueAmount: "1e2",
    }),
  );
  await bench.sync();
  await compare.same("what became of odd words", 200, (side) => bench.at(odd.own(side), operator));
}

/** A caller who names what was just made reads it, or is told to come back. */
export async function readBack(bench: Bench) {
  const { compare, databases } = bench;
  const { own } = await make(bench, "one to read back", good);
  const sql = "SELECT max(global_position)::text AS last FROM event_store_events";
  const position = Number((await databases.on("native", context).query<{ last: string }>(sql)).rows[0]!.last);
  const read = (side: Side) => fresh.after(bench, own(side), { [context]: position }, operator);
  await compare.same("read back too early", 503, read);
  await bench.sync();
  await compare.same("read back", 200, read);
}

const streamOf = (path: string) => `ordering.postage-policy-${path.split("/").at(-1)!}`;
const activated = "ordering.postage-policy.activated";
/** As an operator's change is stored, without asking what else is in force. */
const activation = (path: string) =>
  [activated, { policyId: path.split("/").at(-1)!, activatedByUserId: "usr_1", activationReason: "Alone" }] as const;

/** One policy replaces those in force, whatever their page says and whoever else is at it. */
export async function activations(bench: Bench) {
  const { compare, databases } = bench;
  const letters = (label: string, change: Line = {}) => ({ ...good, label, ...change });
  const pair = async (name: string) =>
    [await make(bench, `${name}: old`, letters("old")), await make(bench, `${name}: new`, letters("new"))] as const;
  type Policy = Awaited<ReturnType<typeof make>>;
  /** What became of these on each side, by their own events. */
  const are = async (name: string, right: string, ...policies: readonly Policy[]) => {
    for (const side of sides) {
      const { rows } = await databases.on(side, context).query<{ kinds: string }>(
        `SELECT coalesce((SELECT split_part(event_type, '.', 3) FROM event_store_events
            WHERE stream_id = asked.stream AND event_type <> 'ordering.postage-policy.revised'
            ORDER BY stream_version DESC LIMIT 1), 'none') AS kinds
          FROM unnest($1::text[]) WITH ORDINALITY AS asked(stream, at) ORDER BY at`,
        [policies.map(({ own }) => streamOf(own(side)))],
      );
      const found = rows.map(({ kinds }) => kinds).join();
      compare.note(`${name}, ${side}`, found === right ? null : `are ${found}`);
    }
  };
  /** Tells both sides that a policy is in force, beside those that are. */
  const alone = async (policy: Policy, version: number) => {
    for (const side of sides)
      await tell(databases.on(side, context), streamOf(policy.own(side)), [activation(policy.own(side))], version);
  };

  // A try that is overtaken uses up positions where TypeScript already stored events for streams before the one
  // that moved. These were made first, so their streams are looked at before any other.
  const early = await make(bench, "one that is first", letters("early"));
  const [never, last] = await pair("one that is always overtaken");

  // The table does not show one of them as active before it is synchronized.
  const [first, second] = await pair("one that is not shown");
  await bench.sync();
  await version(bench, "the first of two", 2, first.act("activate"));
  await version(bench, "the second of two, before the first is shown", 2, second.act("activate"), "back");
  await are("one that is not shown", "retired,activated", first, second);
  await bench.sync();
  const before = await count(bench);
  await version(bench, "the second, again", 3, second.act("activate"));
  compare.note("one that is in force again", (await count(bench)) - before === 1 ? null : "changed another");

  // Two are in force, and others are not: one begins later, one is over, one was moved and one is a draft.
  const [one, two] = await pair("two in force");
  const later = await make(bench, "one that begins later", letters("later", { effectiveFrom: "2098-01-01" }));
  const over = await make(bench, "one that is over", letters("over", { effectiveUntil: "2026-01-02" }));
  const moved = await make(bench, "one that is moved", letters("moved"));
  const returned = await make(bench, "one that is moved back", letters("back", { effectiveUntil: "2026-01-02" }));
  const draft = await make(bench, "one that is a draft", letters("draft", { effectiveUntil: null }));
  for (const policy of [one, two, later, over, moved, returned]) await alone(policy, 1);
  await version(bench, "a time that is over", 3, moved.revise(letters("moved", { effectiveUntil: "2026-01-02" })));
  await version(bench, "a time without an end", 3, returned.revise(letters("back", { effectiveUntil: null })));
  await align(bench);
  await bench.sync();
  const all = [second, one, two, returned, later, over, moved, draft];
  const stored = await count(bench);
  const three = await make(bench, "one for all of them", letters("three"));
  const right = "retired,retired,retired,retired,activated,activated,activated,created";
  await version(bench, "one instead of four", 2, three.act("activate", { activationReason: "For all" }));
  await are("those that were in force and those that were not", right, ...all);
  compare.note("one instead of four", (await count(bench)) - stored === 6 ? null : "is not six events");

  // One that cannot be in force leaves the others as they are.
  await bench.sync();
  const still = await count(bench);
  const retired = "Retired postage policies cannot be activated.";
  for (const door of ["front", "back"] as const)
    await not(bench, "one that is retired", retired, one.act("activate"), door);
  await refused(
    bench,
    "one that is not there",
    post(bench, `${postage}/${policy(98)}/activate`),
    "Postage policy must be created before it can be activated.",
  );
  await not(
    bench,
    "one without a reason",
    "Activation reason is required.",
    draft.act("activate", { activationReason: "" }),
  );
  const zero = "Failed to append events to Postgres event store.";
  await not(bench, "one with a zero", zero, draft.act("activate", { activationReason: "a\u0000b" }));
  await compare.same(
    "one with too long a reason",
    400,
    draft.act("activate", { activationReason: "x".repeat(66_000) }),
  );
  await align(bench);
  compare.note("what cannot be in force", (await count(bench)) === still ? null : "changed something");
  await are("those beside one that is refused", "activated,retired,created", three, one, draft);

  // Another activation is first. It is seen when all is read again, and its policy retired.
  const late = await make(bench, "one that is overtaken", letters("late"));
  await bench.sync();
  await held.blocking(
    bench,
    (client: PgPoolClient, side: Side) => {
      const [eventType, payload] = activation(early.own(side));
      return createPostgresEventStore({ pool: databases.on(side, context) }).appendToStreamsInTransaction(client, [
        { streamId: streamOf(early.own(side)), expectedVersion: 1, context: audit, events: [{ eventType, payload }] },
      ]);
    },
    async (release) => {
      const asked = version(bench, "one that is overtaken", 2, late.act("activate"));
      await held.waiting(bench, context);
      await release();
      await asked;
    },
    context,
  );
  await align(bench);
  await are("one that is overtaken", "retired,retired,activated", three, early, late);

  // Others are always first. Four times are borne, and the fifth is told.
  await bench.sync();
  for (const [name, times, policy] of [
    ["overtaken four times", 4, last],
    ["overtaken five times", 5, never],
  ] as const) {
    // The stream gets a version of its own just before it is locked, in the transaction that then fails.
    for (const side of sides)
      await databases.on(side, context).query(`
        CREATE SEQUENCE parity_overtaken;
        CREATE FUNCTION parity_overtake() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER AS $$
        BEGIN
          IF nextval('parity_overtaken') <= ${times} THEN
            UPDATE event_store_streams SET current_version = current_version + 1 WHERE stream_id = NEW.stream_id;
          END IF;
          RETURN NEW;
        END $$;
        CREATE TRIGGER parity_overtake BEFORE INSERT ON event_store_streams
          FOR EACH ROW WHEN (NEW.stream_id = '${streamOf(policy.own(side))}') EXECUTE FUNCTION parity_overtake()`);
    if (times < 5) await version(bench, name, 2, policy.act("activate"));
    else await not(bench, name, "Expected stream version does not match current version.", policy.act("activate"));
    for (const side of sides) {
      const sql = "SELECT last_value::text AS tries FROM parity_overtaken";
      const { tries } = (await databases.on(side, context).query<{ tries: string }>(sql)).rows[0]!;
      compare.note(`${name}, ${side}`, tries === "5" ? null : `was tried ${tries} times`);
    }
    await everywhere(bench, "DROP TRIGGER parity_overtake ON event_store_streams");
    await everywhere(bench, "DROP FUNCTION parity_overtake()");
    await everywhere(bench, "DROP SEQUENCE parity_overtaken");
    await align(bench);
  }
  await are("one that is always overtaken", "retired,activated,created", late, last, never);

  // Several at once at the native host. Each retires the one before it, and one stays.
  const rivals: Policy[] = [];
  for (let n = 0; n < 4; n += 1) rivals.push(await make(bench, `rival ${n}`, letters(`rival ${n}`)));
  await bench.sync();
  const asks = rivals.map((rival) => rival.act("activate")("native"));
  await atOnce(bench, "several in force at once", [200], asks);
  const { rows } = await databases.on("native", context).query<{ stream: string }>(
    `SELECT stream_id AS stream FROM event_store_events
      WHERE event_type = $1 AND stream_id = ANY($2) ORDER BY global_position`,
    [activated, rivals.map(({ own }) => streamOf(own("native")))],
  );
  const inOrder = rows.map(({ stream }) => rivals.find(({ own }) => streamOf(own("native")) === stream)!);
  compare.note("several at once", inOrder.length === rivals.length ? null : `were stored ${inOrder.length} times`);
  // The other side does the same in that order.
  for (const rival of inOrder)
    await compare.alone("several, on the other side", "typescript", rival.act("activate")("typescript"), "front", 200);
  await align(bench);
  await are("several at once", "retired,retired,retired,retired,activated", last, ...inOrder);

  // The host dies before the commit or during it, and the caller asks again.
  let now = inOrder.at(-1)!;
  for (const [name, caught, isStored] of [
    ["before it is in force", held.inserted, false],
    ["as it is in force", held.committing, true],
  ] as const) {
    const next = await make(bench, `one for a host that dies ${name}`, letters(name));
    await bench.sync();
    const ask = next.act("activate", { activationReason: name });
    await strike(bench, context, name, ask("native"), caught(activated), isStored);
    if (isStored) await compare.alone(`the other side ${name}`, "typescript", ask("typescript"), "front", 200);
    await align(bench);
    await are(`what was left ${name}`, isStored ? "retired,activated" : "activated,created", now, next);
    // Asked for again, it is in force once more and nothing else changes.
    for (const [n, door] of (["front", "back"] as const).entries())
      await version(bench, `asked for again ${name}, ${door}`, (isStored ? 3 : 2) + n, ask, door);
    await are(`what came of it ${name}`, "retired,activated", now, next);
    now = next;
  }
  await bench.sync();
  for (const side of sides) {
    const sql =
      "SELECT count(*)::int AS active FROM ordering_postage_policy_pages WHERE status = 'active' AND effective_from <= now() AND (effective_until IS NULL OR effective_until > now())";
    const { active } = (await databases.on(side, context).query<{ active: number }>(sql)).rows[0]!;
    compare.note(`the policies in force, ${side}`, active === 1 ? null : `are ${active}`);
  }
}

const crowd = 12;

/** One policy is changed by many at once, and the host dies as it is. */
export async function crowds(bench: Bench) {
  const { compare } = bench;
  const one = await make(bench, "one for many", good);
  const before = await count(bench);
  const change = one.revise({ ...good, label: "At once" });
  const asks = Array.from({ length: crowd }, () => change("native"));
  const answers = await atOnce(bench, "one that many change", [200, 400], asks);
  const versions = answers.filter(({ status }) => status === 200).map((answer) => answer.json<Made>().version);
  const inOrder = versions.sort((left, right) => left - right).every((is, n) => is === n + 2);
  compare.note("one that many change", inOrder && versions.length > 0 ? null : versions.join());
  const more = (await count(bench)) - before;
  compare.note("what many changed", more === versions.length ? null : `is ${more} events`);
  // The other side gets as many events of its own.
  for (const _ of versions) await compare.alone("the other side", "typescript", change("typescript"), "front", 200);
  await align(bench);

  for (const [name, kind, isStored] of [
    ["before it is made", held.inserted, false],
    ["as it is made", held.committing, true],
  ] as const) {
    const ask = (await make(bench, `one for a host that dies ${name}`, good)).act("retire", { retirementReason: name });
    await strike(bench, context, name, ask("native"), kind("ordering.postage-policy.retired"), isStored);
    if (isStored) await compare.alone(`the other side ${name}`, "typescript", ask("typescript"), "front", 200);
    await align(bench);
    if (!isStored) await version(bench, `asked for again ${name}`, 2, ask);
    for (const door of ["front", "back"] as const)
      await not(bench, `asked for again after ${name}, ${door}`, "Postage policy is already retired.", ask, door);
  }
}
