import { createPostgresEventStore } from "@chase-sets/event-core-postgres";
import type { PgPoolClient } from "@chase-sets/event-core-postgres";
import { keysOf, sameKept, throwAway } from "./agent-call-logs";
import { busy, call, expected, same, wrong } from "./agent-calls";
import { forget as forgetKeys, sameKeys } from "./agent-kept-keys";
import { during, throughMemberships } from "./agent-operators";
import { content, freed, internal, invalid, is, nobody, unavailable, underSettings, without } from "./agent-reads";
import { atOnce, type Bench } from "./bench";
import { accounts, id, type CallerName } from "./callers";
import { strike } from "./collections-failures";
import type { Answer, Answers, Ask, Door } from "./compare";
import { sides, type Side } from "./databases";
import * as held from "./identity-attempts";
import { align, context, count } from "./ordering-writes";
import { context as by } from "./user-history";

export { logs } from "./agent-reads";

type Row = Readonly<Record<string, unknown>>;
type Headers = Readonly<Record<string, string>>;
type Given = Row | ((side: Side) => Row);

const create = "ordering.create-postage-policy";
const revise = "ordering.revise-postage-policy";
const activate = "ordering.activate-postage-policy";
const retire = "ordering.retire-postage-policy";
const clone = "ordering.clone-postage-policy";

/** What an operator agrees to, in the words of each. */
const sentences = {
  [create]: "Create Postage Policy.",
  [revise]: "Revise Postage Policy.",
  [activate]: "Activate Postage Policy.",
  [retire]: "Retire Postage Policy.",
  [clone]: "Clone Postage Policy.",
} as const;
type Change = keyof typeof sentences;
const changes = Object.keys(sentences) as readonly Change[];

const doors = ["front", "back"] as const satisfies readonly Door[];
const unknown =
  "The outcome of the call with this idempotency key is unknown. Look up whether it took effect. The key will not run it again.";
const inProgress = "A matching MCP tool call is already in progress. Retry later.";
const overtaken = "Expected stream version does not match current version.";
const missing = "Postage policy not found.";

const nowhere = id("opp", 9_999);
const begins = "2026-01-01T00:00:00.000Z";
const terms = {
  label: "What agents send by",
  policyVersion: "agents-1",
  maxLetterUnits: 8,
  maxLetterWeightOunces: 3.5,
  maxLetterThicknessInches: 0.25,
  maxLetterDeclaredValueAmount: 50,
  letterEnvelopeWeightOunces: 0.4,
  parcelPackagingWeightOunces: 2,
};
const lists = {
  parcelRequiredShippingOptions: ["expedited", "priority"],
  letterRequiredPhysicalFlags: [],
  parcelRequiredPhysicalFlags: ["rigid", "metal"],
  signatureRequiredShippingOptions: ["priority"],
  signatureRequiredPhysicalFlags: ["metal"],
};
/** Each with arguments that fit, about no policy that is there. */
const ofNothing: Readonly<Record<Change, Row>> = {
  [create]: { ...terms, label: " " },
  [revise]: { id: nowhere, ...terms },
  [activate]: { id: nowhere, activationReason: "It is time." },
  [retire]: { id: nowhere, retirementReason: "It is over." },
  [clone]: { id: nowhere },
};

let asked = 0;
/** The platform admin operates the platform from the first phase on, by what the stream of their membership says. */
const operator = ({ fixture }: Bench) => fixture.callers["platform admin"].headers;
/** One change under a key of its own, whose arguments may be others on each side. */
function asks(tool: Change, given: Given, headers: Headers) {
  const own = { idempotencyKey: `postage ${(asked += 1)}`, confirmed: true, confirmationText: sentences[tool] };
  return (side: Side): Ask => call(tool, { ...own, ...(typeof given === "function" ? given(side) : given) }, headers);
}

/**
 * Asks for a change, and again at the other host. `wanted` is what it tells, the words it is refused in, or null for a
 * refusal in whatever words both have. The second answer is the first, and nothing more is stored.
 */
async function change(
  bench: Bench,
  name: string,
  tool: Change,
  given: Given,
  wanted: Row | string | null,
  stored = wanted === null || typeof wanted === "string" ? 0 : 1,
) {
  const ask = asks(tool, given, operator(bench));
  const here = doors[asked % 2]!;
  const before = await count(bench);
  const answers = await same(bench.compare, name, 200, ask, { door: here });
  is(bench, `${name}: its events`, (await count(bench)) - before, stored);
  const words = wrong(answers);
  if (wanted === null) {
    if (words === null || words.startsWith(internal)) bench.compare.note(name, `is told ${words}`);
  } else expected(bench, name, answers, typeof wanted === "string" ? wanted : null);
  if (typeof wanted === "object" && wanted !== null) {
    const says = content(answers) ?? {};
    for (const [part, value] of Object.entries(wanted)) is(bench, `${name}: its ${part}`, says[part], value);
    is(bench, `${name}: its id`, says.policyId, says.id);
  }
  const again = await same(bench.compare, `${name}, again`, 200, ask, { door: here === "front" ? "back" : "front" });
  is(bench, `${name}, again: its words`, wrong(again), words);
  is(bench, `${name}, again: its events`, (await count(bench)) - before, stored);
  await align(bench);
  return answers;
}

type Told = Readonly<{ result?: Readonly<{ structuredContent?: Row }> }>;
const idOf = (answers: Answers, side: Side) => answers[side].json<Told>().result?.structuredContent?.id as string;
const its =
  (answers: Answers, more: Row = {}) =>
  (side: Side) => ({ id: idOf(answers, side), ...more });

/** Compares and throws away what both sides kept of the calls and of their keys. */
async function kept(bench: Bench, name: string, calls: number, keys: number) {
  await sameKept(bench, `what was kept of ${name}`, calls);
  await sameKeys(bench, `the keys of ${name}`, keys, true);
}

async function granted({ databases }: Bench) {
  const [membershipId, userId, accountId] = [id("mbr", 9), id("usr", 9), accounts.platform];
  const payload = { membershipId, userId, accountId, roleKey: "platform-admin" };
  for (const side of sides)
    await createPostgresEventStore({ pool: databases.on(side, "identity") }).appendToStream({
      streamId: `identity.membership-${membershipId}`,
      expectedVersion: "any",
      context: by(userId),
      events: [{ eventType: "identity.membership.granted", payload }],
    });
}

/** Whoever does not operate the platform is told nothing of what these do. */
export async function everybody(bench: Bench) {
  const before = await count(bench);
  for (const name of Object.keys(bench.fixture.callers) as CallerName[]) {
    const { headers, may } = bench.fixture.callers[name];
    for (const tool of changes) {
      const what = `${tool} for ${name}`;
      const answers = await same(bench.compare, what, may === null ? 401 : 200, asks(tool, ofNothing[tool], headers));
      expected(bench, what, answers, may === null ? nobody : unavailable);
    }
  }
  is(bench, "the events of who may not", await count(bench), before);
  await sameKept(bench, "what was kept of every caller", 50);
  await granted(bench);
}

/** What does not fit a schema, what is not agreed to, and what is refused before a policy is looked for. */
export async function misfits(bench: Bench) {
  for (const tool of changes) {
    const fits: Row = { ...ofNothing[tool], ...(tool === create || tool === revise ? lists : {}) };
    for (const [name, given] of [
      ["more than it takes", { ...fits, more: 1 }],
      ["a try", { ...fits, dryRun: true }],
      ["nothing but its key", {}],
      ...Object.keys(fits).map((odd) => [`another kind of ${odd}`, { ...fits, [odd]: { no: 1 } }] as const),
      ...Object.keys(fits).map((none) => [`null for its ${none}`, { ...fits, [none]: null }] as const),
    ] as const) {
      const what = `${tool} given ${name}`;
      const answers = await same(bench.compare, what, 200, asks(tool, given, operator(bench)));
      if (!wrong(answers)?.startsWith(invalid)) bench.compare.note(what, `says ${wrong(answers)}`);
    }
    for (const [name, given] of [
      ["other words", { confirmationText: "Yes." }],
      ["no yes", { confirmed: false }],
    ] as const)
      await change(bench, `${tool} with ${name}`, tool, { ...fits, ...given }, null);
    if (tool === create) continue;
    for (const odd of ["", " ", "nothing", id("ord", 1), nowhere.toUpperCase()])
      await change(bench, `${tool} of ${JSON.stringify(odd)}`, tool, { ...fits, id: odd }, "id must start with opp_.");
    await change(bench, `${tool} of what is not there`, tool, fits, null);
  }
  // The id is looked at before what is asked of it, and that before the policy.
  const blank = { parcelRequiredPhysicalFlags: [" "], letterRequiredPhysicalFlags: [""] };
  const first = "letterRequiredPhysicalFlags must contain strings.";
  await change(bench, "no id and blank names", revise, { ...terms, ...blank, id: "odd" }, "id must start with opp_.");
  await change(bench, "blank names of what is not there", revise, { ...terms, ...blank, id: nowhere }, first);
  await change(bench, "blank names and no label", create, { ...terms, ...blank, label: " " }, first);
  for (const [tool, name] of [
    [activate, "activationReason"],
    [retire, "retirementReason"],
  ] as const)
    await change(bench, `${tool} for no reason`, tool, { id: nowhere, [name]: "\ufeff " }, `${name} is required.`);
  await kept(bench, "misfits", 100, 20);
}

/** What a policy can say, whether it is new, changed or copied. */
const said: readonly (readonly [name: string, given: Row, words: string | null])[] = [
  ["a beginning and an end", { effectiveFrom: ` ${begins} `, effectiveUntil: " 2099-01-01T00:00:00Z " }, null],
  ["no end", { effectiveFrom: begins, effectiveUntil: null }, null],
  ["a blank end", { effectiveFrom: begins, effectiveUntil: " " }, null],
  ["every list", { ...lists, effectiveFrom: begins }, null],
  ["names beside spaces, and twice", { parcelRequiredPhysicalFlags: [" metal ", "metal"] }, null],
  [
    "values from which something is needed",
    { signatureRequiredDeclaredValueAmount: 250.5, insuranceRequiredDeclaredValueAmount: 0 },
    null,
  ],
  ["no such values", { signatureRequiredDeclaredValueAmount: null, insuranceRequiredDeclaredValueAmount: null }, null],
  ["texts beside spaces", { label: " Winter\n", policyVersion: " v2 " }, null],
  ["no label", { label: " " }, "Policy label is required."],
  ["no version", { policyVersion: "\u00a0" }, "Policy version is required."],
  ["a blank beginning", { effectiveFrom: " " }, "Effective from is required."],
  ["an odd beginning", { effectiveFrom: "soon" }, "Effective from must be an ISO timestamp."],
  ["an odd end", { effectiveFrom: begins, effectiveUntil: "later" }, "Effective until must be an ISO timestamp."],
  [
    "an end at its beginning",
    { effectiveFrom: begins, effectiveUntil: begins },
    "Effective until must be after effective from.",
  ],
  ["no units", { maxLetterUnits: 0 }, "Max letter units must be greater than zero."],
  ["less than no value", { maxLetterDeclaredValueAmount: -1 }, "Max letter declared value must be zero or greater."],
  [
    "a flag nobody knows",
    { parcelRequiredPhysicalFlags: ["foil"] },
    "Parcel-required physical flag includes an unsupported value.",
  ],
  [
    "a signature from less than nothing",
    { signatureRequiredDeclaredValueAmount: -0.5 },
    "Signature-required declared value must be zero or greater.",
  ],
];

export async function made(bench: Bench) {
  for (const [name, given, words] of said)
    await change(
      bench,
      `a policy with ${name}`,
      create,
      { ...terms, ...given },
      words ?? { version: 1, status: "draft" },
    );
  const one = await change(bench, "a policy", create, { ...terms, ...lists }, { version: 1, status: "draft" });
  let version = 1;
  for (const [name, given, words] of said)
    await change(
      bench,
      `a policy that now has ${name}`,
      revise,
      its(one, { ...terms, ...given }),
      words ?? { version: (version += 1), status: "revised" },
    );
  await change(bench, "a copy of what is not shown yet", clone, its(one), missing);
  await bench.sync();
  const copy = { version: 1, status: "draft" };
  const unnamed = await change(bench, "a copy", clone, its(one), copy);
  for (const [name, given, words] of [
    [
      "its own name and times",
      { label: " Spring ", effectiveFrom: begins, effectiveUntil: "2099-01-01T00:00:00Z" },
      copy,
    ],
    ["no end", { effectiveUntil: null }, copy],
    ["no name", { label: " " }, "Policy label is required."],
    ["an odd beginning", { effectiveFrom: "soon" }, "Effective from must be an ISO timestamp."],
    ["a name that turns the text", { label: "a\u202eb" }, copy],
  ] as const)
    await change(bench, `a copy with ${name}`, clone, its(one, given), words);
  await change(bench, "a copy that is over", retire, its(unnamed, { retirementReason: " Not needed. " }), {
    version: 2,
    status: "retired",
  });
  await kept(bench, "policies", 90, 45);
}

/** One policy is in force at a time, and what is over stays over. */
export async function putInForce(bench: Bench) {
  const ofOne = async (name: string) => {
    const given = { ...terms, label: name, effectiveFrom: begins };
    return change(bench, name, create, given, { version: 1, status: "draft" });
  };
  const [one, other] = [await ofOne("one"), await ofOne("another")];
  await bench.sync();
  const why = { activationReason: " It is time. " };
  await change(bench, "one in force", activate, its(one, why), { version: 2, status: "active" });
  await bench.sync();
  await change(bench, "another in force", activate, its(other, why), { version: 2, status: "active" }, 2);
  // The table does not say yet that the first is over, and its stream does.
  await change(bench, "the first, once it is over", activate, its(one, why), null);
  await bench.sync();
  await change(bench, "one in force twice", activate, its(other, why), { version: 3, status: "active" });
  const over = { retirementReason: "It is over." };
  await change(bench, "one in force, revised", revise, its(other, { ...terms, effectiveFrom: begins }), {
    version: 4,
    status: "revised",
  });
  await change(bench, "one in force, over", retire, its(other, over), { version: 5, status: "retired" });
  await change(bench, "one that is over, over", retire, its(other, over), "Postage policy is already retired.");
  await change(
    bench,
    "one that is over, revised",
    revise,
    its(other, terms),
    "Retired postage policies cannot be revised.",
  );
  await bench.sync();
  await change(bench, "a copy of one that is over", clone, its(other), { version: 1, status: "draft" });
  await kept(bench, "policies in force", 20, 10);
}

/** Where a database fails, nobody knows what came of the change, and its key stays used. */
export async function failures(bench: Bench) {
  const one = await change(bench, "a policy", create, terms, { version: 1 });
  await bench.sync();
  for (const [name, tool, given] of [
    ["a copy", clone, its(one)],
    ["what is to be in force", activate, its(one, { activationReason: "Now." })],
  ] as const) {
    const ask = asks(tool, given, operator(bench));
    await without(bench, context, "ordering_postage_policy_pages", async () =>
      expected(bench, name, await same(bench.compare, `${name} that fails`, 200, ask), `${internal} ${unknown}`),
    );
    for (const door of doors)
      expected(bench, name, await same(bench.compare, `${name} that failed, ${door}`, 200, ask, { door }), inProgress);
  }
  for (const [name, tool, given] of [
    ["a label", create, { ...terms, label: "A\u0000B" }],
    ["an id", retire, { id: "opp_a\u0000b", retirementReason: "No." }],
    ["an id to copy", clone, { id: "opp_a\u0000b" }],
  ] as const) {
    const what = `${name} that no database takes`;
    expected(
      bench,
      what,
      await same(bench.compare, what, 200, asks(tool, given, operator(bench))),
      `${internal} ${unknown}`,
    );
  }
  await align(bench);
  await kept(bench, "failures", 7, 6);
}

/** Another change of the policy is stored while this one is made. */
export async function heldUp(bench: Bench) {
  const one = await change(bench, "a policy", create, terms, { version: 1 });
  const payload = (side: Side) => ({
    policyId: idOf(one, side),
    activatedByUserId: id("usr", 9),
    activationReason: "It was first.",
  });
  await held.blocking(
    bench,
    (client: PgPoolClient, side: Side) =>
      createPostgresEventStore({ pool: bench.databases.on(side, context) }).appendToStreamsInTransaction(client, [
        {
          streamId: `ordering.postage-policy-${idOf(one, side)}`,
          expectedVersion: 1,
          context: by(id("usr", 9)),
          events: [{ eventType: "ordering.postage-policy.activated", payload: payload(side) }],
        },
      ]),
    async (release) => {
      const ask = asks(retire, its(one, { retirementReason: "It is over." }), operator(bench));
      const answer = same(bench.compare, "one that is overtaken", 200, ask);
      await held.waiting(bench, context);
      await release();
      expected(bench, "one that is overtaken", await answer, overtaken);
    },
    context,
  );
  await align(bench);
  const over = { retirementReason: "It is over." };
  await change(bench, "one that was overtaken", retire, its(one, over), { version: 3, status: "retired" });
  await kept(bench, "who was not first", 3, 3);
}

/** Both sides have stored the same, in every column. */
export async function stored(bench: Bench) {
  const { compare, databases, sync } = bench;
  await sync();
  for (const [table, key] of [
    ["event_store_events", "global_position"],
    ["event_store_streams", "stream_id"],
    ["ordering_postage_policy_pages", "created_at, policy_id"],
    ["ordering_postage_policy_history", "history_id"],
  ] as const) {
    const on = (side: Side) => databases.on(side, context);
    const rows = await compare.rows(table, on, `SELECT to_jsonb(row)::text AS row FROM ${table} row ORDER BY ${key}`);
    compare.note(`${table} at all`, rows > 0 ? null : "none");
  }
}

async function alone({ compare }: Bench, name: string, ask: Ask, door: Door = "front"): Promise<Answers> {
  const native = await compare.alone(name, "native", ask, door, 200);
  return { native, typescript: native };
}

/** One key changes something once, however many ask at once and whoever dies. */
export async function crowds(bench: Bench) {
  const words = (answer: Answer) => wrong({ native: answer, typescript: answer });
  const one = await change(bench, "a policy", create, terms, { version: 1 });
  const native = (tool: Change, given: Given) => asks(tool, given, operator(bench))("native");
  const revised = (label: string) => native(revise, its(one, { ...terms, label }));

  let before = await count(bench);
  await freed(bench);
  const once = revised("Once");
  const answers = await atOnce(
    bench,
    "one key many times",
    [200],
    Array.from({ length: 8 }, () => once),
  );
  const odd = answers.map(words).filter((it) => it !== null && it !== inProgress && it !== busy);
  is(bench, "what else is told of one key", odd, []);
  is(bench, "the events of one key", await count(bench), before + 1);

  const event = "ordering.postage-policy.revised";
  for (const isStored of [false, true]) {
    const name = `${isStored ? "as" : "before"} a policy is stored`;
    const dies = revised(name);
    before = await count(bench);
    await strike(bench, context, name, dies, isStored ? held.committing(event) : held.inserted(event), isStored);
    await freed(bench);
    is(bench, name, await count(bench), before + Number(isStored));
    for (const wanted of [inProgress, unknown]) {
      for (const door of doors)
        expected(bench, `${name}, ${door}`, await alone(bench, `${name}, ${door}`, dies, door), wanted);
      await bench.databases
        .control()
        .query(
          `UPDATE ${keysOf("native")} SET updated_at = updated_at - interval '2 minutes' WHERE status = 'pending'`,
        );
    }
    is(bench, `${name}, in the end`, await count(bench), before + Number(isStored));
  }

  before = await count(bench);
  await freed(bench);
  const over = () => native(retire, its(one, { retirementReason: "It is over." }));
  const ends = await atOnce(bench, "one policy under many keys", [200], Array.from({ length: 8 }, over));
  const refused = ends.map(words).filter((it) => it !== null);
  is(bench, "who ends one policy", ends.length - refused.length, 1);
  const known = [busy, overtaken, "Postage policy is already retired."];
  is(
    bench,
    "what the others are told",
    refused.filter((it) => !known.includes(it)),
    [],
  );
  is(bench, "the events of its end", await count(bench), before + 1);
  await throwAway(bench);
  await forgetKeys(bench);
}

/** A tool is answered here only while the route that does the same is. */
export async function settings(bench: Bench) {
  const policies = "/api/marketplace/admin/postage-policies";
  await underSettings(
    bench,
    Object.fromEntries(changes.map((tool) => [tool, asks(tool, ofNothing[tool], operator(bench))("native")])),
    [
      ["without Ordering", { PLATFORM_API_NATIVE_CONTEXTS: "agent-tools" }, changes],
      ["with every change left", { PLATFORM_API_NATIVE_EXCEPT: "ordering:writes" }, changes],
      ["with new policies left", { PLATFORM_API_NATIVE_EXCEPT: `POST ${policies}` }, [create]],
      ["with what is revised left", { PLATFORM_API_NATIVE_EXCEPT: `PUT ${policies}/{id}` }, [revise]],
    ],
  );
  await throwAway(bench);
  await forgetKeys(bench);
}

/** Whoever operates the platform, for as long as Identity says so. */
export async function operating(bench: Bench) {
  for (const side of sides)
    for (const table of ["event_store_events", "event_store_streams"])
      await bench.databases
        .on(side, "identity")
        .query(`DELETE FROM ${table} WHERE stream_id = $1`, [`identity.membership-${id("mbr", 9)}`]);
  await throughMemberships(bench, async (when, callers, isOperator) => {
    for (const [name, headers] of Object.entries(callers))
      for (const tool of when === during ? changes : ([retire] as const)) {
        const what = `${tool} for the ${name} ${when}`;
        const may = isOperator && name !== "agent without operations" && name !== "agent that reads";
        const answers = await same(bench.compare, what, 200, asks(tool, ofNothing[tool], headers));
        bench.compare.note(what, (wrong(answers) === unavailable) === !may ? null : `says ${wrong(answers)}`);
      }
  });
  await throwAway(bench);
  await forgetKeys(bench);
}
