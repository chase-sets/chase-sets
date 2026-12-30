import { request as httpRequest } from "node:http";
import type { JsonValue } from "@chase-sets/primitives/json";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import { createPostgresEventStore, type PgPoolClient } from "@chase-sets/event-core-postgres";
import { atOnce, everyCaller, type Bench } from "./bench";
import { accounts, id, insert } from "./callers";
import { holding, trap, until, type Caught } from "./collections-failures";
import {
  accountRows,
  agreements,
  authenticityValue,
  checkoutValue,
  noted,
  policies,
  publishedValue,
  schedules,
} from "./commercial-terms-fixtures";
import {
  agreement,
  allAgreements,
  allSchedules,
  authenticity,
  checkout,
  operator,
  options,
  policy,
  schedule,
} from "./commercial-terms-reads";
import { send, type Ask, type AskOf } from "./compare";
import { sides, type Side } from "./databases";
import { after } from "./freshness";
import { publicHost } from "./hosts";
import * as held from "./identity-attempts";
import { expected } from "./payments-reads";
import { ago, day } from "./times";

type Line = Readonly<Record<string, unknown>>;
type Door = "front" | "back";
type Made = Readonly<{ id: string; version: number }>;

const context = "commercial-terms";
const preview = "/resolutions/preview";
const stored = (bench: Bench, side?: Side) => held.events(bench, side, context);
const align = (bench: Bench) => held.align(bench, context);

const everywhere = async ({ databases }: Bench, sql: string, values: readonly unknown[] = []) => {
  for (const side of sides) await databases.on(side, context).query(sql, [...values]);
};

/** A window of its own for each case, so that no two of them meet. */
const during = (year: number) => ({
  status: "active",
  effectiveFrom: `${year}-01-01T00:00:00Z`,
  effectiveUntil: `${year + 1}-01-01T00:00:00Z`,
});
const terms = {
  label: "Fees",
  marketplaceSalesFeePercentageBps: 700,
  marketplaceSalesFeeFixedAmount: "0.2",
  shippingAllowancePercentageBps: 400,
};
const bands = authenticityValue.bands.filter(({ category }) => category === "any");
/** What makes one of each kind, and its path. */
const kinds = (year: number) =>
  [
    [allSchedules, { ...terms, ...during(year), accountType: "business" }],
    [allAgreements, { ...terms, ...during(year), accountId: accounts.owner }],
    [checkout, { ...checkoutValue, ...during(year) }],
    [authenticity, { ...authenticityValue, bands, ...during(year) }],
  ] as const;

const post = ({ at }: Bench, path: string, body: unknown) => at(path, operator, { method: "POST", body });
const put = ({ at }: Bench, path: string, body: unknown) => at(path, operator, { method: "PUT", body });

/** Makes one on both sides, and tells how each side's own is changed. */
async function make(bench: Bench, name: string, path: string, body: unknown, door: Door = "front") {
  const made = await bench.compare.same(name, 201, post(bench, path, body), { door });
  return (change: unknown): AskOf =>
    (side) =>
      put(bench, `${path}/${made[side].json<Made>().id}`, change);
}

/** Looks at what the native side says of a refusal. */
async function refused(bench: Bench, name: string, ask: AskOf, message: string, door: Door = "front") {
  const { native } = await bench.compare.same(name, 400, ask, { door });
  const { error } = native.json<{ error: Line }>();
  bench.compare.note(name, error.message === message ? null : `is refused with ${String(error.message)}`);
}

const unmade = "Policy document must be created before it can be revised.";
const moved = "This policy was changed a moment ago. Look at it again, then repeat your change.";
const meets = {
  [allSchedules]:
    "Another active schedule already covers this account type on some of these dates. Change the dates, or end that schedule first.",
  [allAgreements]:
    "Another active agreement already covers this account on some of these dates. Change the dates, or end that agreement first.",
} as const;

/** What cannot be made or changed stores nothing, and says why in the same words. */
export async function refusals(bench: Bench) {
  const { compare, databases } = bench;
  await everywhere(bench, "DELETE FROM commercial_terms_account_pages");
  for (const side of sides)
    for (const row of accountRows) await insert(databases.on(side, context), "commercial_terms_account_pages", row);
  const before = await stored(bench);
  const noText = { toString: 1 };
  /** For every one of them. */
  const always: readonly (readonly [string, unknown, number?])[] = [
    ["no JSON", "{", 500],
    ["no body", "", 500],
    ["null", "null"],
    ["a list", []],
    ["a text", '"x"'],
    ["nothing", {}],
  ];
  /** For what would do but for one part of it. */
  const parts: readonly Line[] = [
    { effectiveFrom: null },
    { effectiveFrom: 2_040 },
    { effectiveFrom: "soon" },
    { effectiveUntil: "later" },
    { effectiveUntil: "2040-01-01T00:00:00Z" },
    { effectiveUntil: "2039-12-31T23:59:59.999Z" },
    { effectiveUntil: "2040-01-01T01:00:00+01:00" },
    { status: "Active" },
    { status: null },
    { status: noText },
  ];
  const ofTerms: readonly Line[] = [
    { label: " \u00a0\ufeff" },
    { label: null },
    { label: noText },
    { marketplaceSalesFeePercentageBps: "8.5" },
    { marketplaceSalesFeePercentageBps: -1 },
    { marketplaceSalesFeePercentageBps: 10_001 },
    { marketplaceSalesFeePercentageBps: "many" },
    { marketplaceSalesFeePercentageBps: [1, 2] },
    { marketplaceSalesFeePercentageBps: noText },
    { marketplaceSalesFeeFixedAmount: "" },
    { marketplaceSalesFeeFixedAmount: "-0.01" },
    { marketplaceSalesFeeFixedAmount: "0.001" },
    { marketplaceSalesFeeFixedAmount: "10000000000" },
    { marketplaceSalesFeeFixedAmount: true },
    { shippingAllowancePercentageBps: "x" },
    { shippingAllowancePercentageBps: 0.5 },
    { shippingAllowancePercentageBps: 10_001 },
    { shippingAllowancePercentageBps: noText },
  ];
  const [adjustment, band] = [checkoutValue.methodAdjustments[0], bands[0]];
  const own: Readonly<Record<string, readonly Line[]>> = {
    [allSchedules]: [...ofTerms, { accountType: "Business" }, { accountType: null }, { accountType: noText }],
    [allAgreements]: [
      ...ofTerms,
      { shippingAllowancePercentageBps: "" },
      { shippingAllowancePercentageBps: true },
      { shippingAllowancePercentageBps: [5] },
      { accountId: null },
      { accountId: id("usr", 1) },
      { accountId: id("acc", 77) },
      { accountId: "acc_" },
      { accountId: "acc_\u0000" },
      { accountId: "acc_1 2" },
      { accountId: noText },
    ],
    [checkout]: [
      { base: null },
      { base: 5 },
      { base: { percentageBps: 1, fixedAmount: noText } },
      { enabledJurisdictions: "us" },
      { enabledJurisdictions: [7] },
      { methodAdjustments: null },
      { methodAdjustments: [null] },
      { methodAdjustments: [adjustment, adjustment] },
      { methodAdjustments: [{ ...adjustment, paymentMethodCategory: "cash" }] },
      { methodAdjustments: [{ ...adjustment, percentageBpsDelta: "x" }] },
    ],
    [authenticity]: [
      { optInThresholdAmount: null },
      { optInThresholdAmount: noText },
      { bands: null },
      { bands: [] },
      { bands: [null] },
      { bands: [band, band] },
      { bands: [{ ...band, category: "raw" }] },
      { bands: [{ ...band, category: undefined }] },
      { bands: [{ ...band, percentageBps: null, capAmount: "x" }] },
    ],
  };
  const documents: Readonly<Record<string, string>> = {
    [allSchedules]: schedule(schedules.held),
    [allAgreements]: agreement(agreements.ofOwner),
    [checkout]: policy(checkout, "checkout"),
    [authenticity]: policy(authenticity, "authenticity"),
  };
  for (const [path, body] of kinds(2_040)) {
    const asks = [
      ["made", (given: unknown) => post(bench, path, given)],
      ["changed", (given: unknown) => put(bench, documents[path]!, given)],
    ] as const;
    for (const [what, ask] of asks) {
      for (const [name, given, status = 400] of always)
        await compare.same(`${path} ${what} of ${name}`, status, ask(given));
      for (const part of [...parts, ...own[path]!])
        await compare.same(`${path} ${what} with ${JSON.stringify(part)}`, 400, ask({ ...body, ...part }));
    }
    // Nothing is known of these but their rows.
    await refused(bench, `${path} without a history`, put(bench, documents[path]!, body), unmade);
    for (const none of ["none", "%F0%9F%90%89", schedules.held.toLowerCase()])
      await compare.same(`${path}: no such one as ${none}`, 400, put(bench, `${path}/${none}`, body));
    // The native host leaves a path with a zero to the TypeScript API.
    await compare.same(`${path}: a zero`, 400, put(bench, `${path}/%00`, body), { relayed: true });
  }
  const [[, scheduled], [, agreed]] = kinds(2_040);
  for (const one of [schedules.odd, schedules.untyped, schedules.bare, id("cag", agreements.running)])
    await compare.same(`a schedule of no known type, ${one}`, 400, put(bench, schedule(one), scheduled));
  for (const one of ["ofUnknown", "ofNobody"] as const)
    await compare.same(`an agreement ${one}`, 400, put(bench, agreement(agreements[one]), agreed));
  // This is the path of one agreement to whoever changes it.
  await refused(bench, "the accounts to agree with", put(bench, options, agreed), "Agreement not found.");
  compare.note("what was refused", (await stored(bench)) === before ? null : "was stored");
}

/** One host changes what the other made, before and after it is in the tables. */
export async function across(bench: Bench) {
  const { compare } = bench;
  for (const [path, body] of kinds(2_050)) {
    const change = await make(bench, `${path}: made in front`, path, body);
    const version = async (name: string, ask: AskOf, right: number, door: Door = "front") => {
      const { native } = await compare.same(name, 200, ask, { door });
      expected(bench, name, native, () => native.json<Made>().version, right);
    };
    const ended = { ...body, status: "inactive", effectiveUntil: null };
    if (path === allSchedules || path === allAgreements) {
      // Its history has it already, the table does not, and only what the table has is changed.
      const none = path === allSchedules ? "Schedule not found." : "Agreement not found.";
      for (const door of ["front", "back"] as const) {
        await refused(bench, `${path}: made again, ${door}`, post(bench, path, body), meets[path], door);
        await refused(bench, `${path}: changed too early, ${door}`, change(body), none, door);
      }
      await bench.sync();
      for (const door of ["front", "back"] as const)
        await version(`${path}: changed to what it is, ${door}`, change(body), door === "front" ? 2 : 3, door);
      await version(`${path}: ended behind`, change(ended), 4, "back");
      // The table still has it in force.
      await refused(bench, `${path}: made in its place too early`, post(bench, path, body), meets[path]);
      await bench.sync();
      const next = await make(bench, `${path}: made in its place`, path, body);
      await refused(bench, `${path}: begun again beside it`, change(body), meets[path]);
      await bench.sync();
      await version(`${path}: the other one ended`, next(ended), 2);
      await bench.sync();
      await version(`${path}: begun again`, change(body), 5);
    } else {
      await version(`${path}: changed behind`, change(body), 2, "back");
      await version(`${path}: ended in front`, change(ended), 3);
      // Nobody can tell yet what was put in force beside it.
      await refused(bench, `${path}: begun again too early`, change(body), moved);
      await bench.sync();
      await version(`${path}: begun again`, change(body), 4);
    }
    await bench.sync();
    // Now the table has it as well.
    for (const door of ["front", "back"] as const) {
      await compare.same(`${path}: made again when it is known, ${door}`, 400, post(bench, path, body), { door });
      await version(
        `${path}: changed again, ${door}`,
        change(body),
        door === "front" ? 5 + index(path) : 6 + index(path),
        door,
      );
    }
    // A fee is put in force only beside what the page shows as it is.
    if (index(path) === 0)
      await refused(
        bench,
        `${path}: made while its page is behind`,
        post(bench, path, { ...body, ...during(2_051) }),
        moved,
      );
    await align(bench);
    await bench.sync();
    // Two that only touch do not meet.
    await make(bench, `${path}: the year after`, path, { ...body, ...during(2_051) });
    await make(bench, `${path}: one that is not in force`, path, { ...body, status: "inactive" });
    await bench.sync();
  }
  // A fee is changed by its own route only.
  const fees = kinds(2_054).slice(2);
  for (const [n, [path, body]] of fees.entries()) {
    const made = await compare.same(`${path}: one for the other route`, 201, post(bench, path, body));
    const [other, change] = fees[1 - n]!;
    const wrong: AskOf = (side) =>
      put(bench, `${other}/${made[side].json<Made>().id}`, { ...change, status: "inactive" });
    for (const door of ["front", "back"] as const)
      await refused(bench, `${other}: a document of the other fee, ${door}`, wrong, unmade, door);
  }
  const [[, scheduled], [, agreed]] = kinds(2_052);
  const { shippingAllowancePercentageBps: _, ...without } = agreed;
  await make(bench, "an agreement without an allowance", allAgreements, without);
  const odd = {
    ...scheduled,
    ...during(2_053),
    status: "inactive",
    more: 1,
    label: ' \u{1f409} "\\ \u2028é ',
    effectiveUntil: " \t",
  };
  await make(bench, "a schedule of odd words", allSchedules, { ...odd, effectiveFrom: "2053-06-01 12:00:00.25+0530" });
  for (const [amount, name] of [
    ["100", "an example"],
    ["nothing", "an example of no amount"],
    [" ", "an example left empty"],
    [5, "an example that is no text"],
  ] as const)
    await make(bench, `a schedule with ${name}`, allSchedules, {
      ...scheduled,
      status: "inactive",
      previewAmount: amount,
    });
}
/** A schedule and an agreement were changed once more than a fee. */
const index = (path: string) => (path === allSchedules || path === allAgreements ? 1 : 0);

const audit = {
  tenantId: "tnt_identity",
  audit: { performedByUserId: id("usr", 9), forAccountId: accounts.platform },
} as unknown as EventStoreContext;
type Told = Readonly<{ eventType: string; payload: Readonly<Record<string, JsonValue>> }>;
const tell = async ({ databases }: Bench, streamId: string, events: readonly Told[], expectedVersion = 0) => {
  for (const side of sides)
    await createPostgresEventStore({ pool: databases.on(side, context) }).appendToStream({
      streamId,
      expectedVersion: expectedVersion || "no_stream",
      context: audit,
      events: [...events],
    });
};

/** Documents that were made before all policies were kept alike, and histories nobody writes. */
export async function histories(bench: Bench) {
  const { compare } = bench;
  const window = { ...during(2_060) };
  const given = { ...terms, marketplaceSalesFeeFixedAmount: "0.20", ...window };
  const [scheduleId, agreementId] = [id("cts", 60), id("cag", 60)];
  const old = (
    of: string,
    fields: Readonly<Record<string, string>>,
    more: Readonly<Record<string, string>>,
  ): Told[] => [
    { eventType: `commercial-terms.${of}.created`, payload: { ...given, ...fields, ...more } },
    { eventType: `commercial-terms.${of}.revised`, payload: { ...given, ...fields, label: "Fees, changed" } },
  ];
  await tell(
    bench,
    `commercial-terms.schedule-${scheduleId}`,
    old("schedule", { scheduleId }, { accountType: "business" }),
  );
  await tell(
    bench,
    `commercial-terms.agreement-${agreementId}`,
    old("agreement", { agreementId }, { accountId: accounts.owner }),
  );
  await bench.sync();
  const [[, scheduled], [, agreed]] = kinds(2_060);
  for (const [name, path, body] of [
    ["an old schedule", schedule(scheduleId), scheduled],
    ["an old agreement", `${allAgreements}/${agreementId}`, agreed],
  ] as const) {
    for (const [door, right] of [
      ["front", 3],
      ["back", 4],
      ["front", 5],
    ] as const) {
      const { native } = await compare.same(`${name}, ${door} ${right}`, 200, put(bench, path, body), { door });
      expected(bench, name, native, () => native.json<Made>().version, right);
    }
    await bench.sync();
    await compare.same(`${name} that was changed`, 200, bench.at(path, operator));
  }
  for (const [path, body] of kinds(2_060).slice(0, 2))
    await refused(bench, `${path}: beside an old one`, post(bench, path, body), meets[path as keyof typeof meets]);

  // What no host wrote is not told to anyone as if the caller could mend it.
  const odd = async (name: string, ask: Ask) => {
    await compare.alone(name, "typescript", ask, "front", 400);
    await compare.alone(name, "native", ask, "front", 500);
  };
  await tell(
    bench,
    `commercial-terms.agreement-${agreementId}`,
    [{ eventType: "commercial-terms.parity.odd", payload: {} }],
    5,
  );
  await odd("an event nobody writes", put(bench, `${allAgreements}/${agreementId}`, agreed));
  await tell(bench, "commercial-terms.policy-window-commercial-terms.schedule.personal", [
    {
      eventType: "commercial-terms.policy-window.recorded",
      payload: { documentId: "cts_odd", status: "active", effectiveFrom: "soon", effectiveUntil: null },
    },
  ]);
  await odd(
    "a time nobody writes",
    post(bench, allSchedules, { ...scheduled, ...during(2_061), accountType: "personal" }),
  );
}

/** What is too large to store, and what PostgreSQL does not take. */
export async function limits(bench: Bench) {
  const { compare } = bench;
  const before = await stored(bench);
  for (const [path, body] of kinds(2_070).slice(0, 2)) {
    await compare.same(`${path}: too much`, 400, post(bench, path, { ...body, label: "é".repeat(33_000) }));
    await refused(
      bench,
      `${path}: half a zero`,
      post(bench, path, { ...body, label: "a\u0000b" }),
      "Failed to append events to Postgres event store.",
    );
    await align(bench);
  }
  compare.note("what cannot be stored", (await stored(bench)) === before ? null : "was stored");
  // A byte below the limit is stored, and the one above is not.
  const [[, body]] = kinds(2_070);
  const sized = (length: number) =>
    post(bench, allSchedules, { ...body, status: "inactive", label: "x".repeat(length) });
  let [fits, not] = [60_000, 65_536];
  const { native } = await compare.same("the size of an event", 400, sized(not));
  const told = /is (\d+) bytes/u.exec(native.text)?.[1];
  fits = not - (Number(told) - 65_536);
  not = fits + 1;
  await compare.same("the largest event", 201, sized(fits));
  await compare.same("one that is a byte larger", 400, sized(not));

  // Many hours, minutes and zones, each stored as it was given.
  for (const [n, from] of [
    "2071-01-01",
    "2071-02-01T10:00",
    "2071-03-01 10:00:00.123456Z",
    "2071-04-01T10:00:00,5+02",
    "2071-05-01T24:00:00Z",
    "2071-07-01T00:00:00-0330",
  ].entries()) {
    const ask = post(bench, allSchedules, {
      ...body,
      effectiveFrom: from,
      effectiveUntil: `2071-${String(n + 1).padStart(2, "0")}-20`,
    });
    const { typescript, native } = await compare.ask(ask);
    const is = [typescript, native].map(({ status }) => status).join();
    compare.note(
      `from ${from}`,
      ["201,201", "400,400"].includes(is) ? null : `${is}: ${typescript.text} | ${native.text}`,
    );
    compare.note(`from ${from}`, compare.twins.difference(typescript.text, native.text));
  }
  // Each has its own words for a time that only JavaScript reads.
  for (const from of ["+002071-06-01T00:00:00Z", "2071", "June 1, 2071"])
    for (const side of sides)
      await compare.alone(
        `from ${from}`,
        side,
        post(bench, allSchedules, { ...body, effectiveFrom: from }),
        "front",
        400,
      );
}

/** What a sale would cost. */
export async function quotes(bench: Bench) {
  const { compare } = bench;
  await everywhere(
    bench,
    "UPDATE platform_policy_documents SET value = $2, effective_until = NULL WHERE document_id = $1",
    [policies.published, JSON.stringify(publishedValue)],
  );
  const ask = (body: unknown) => post(bench, preview, body);
  const good = { accountId: accounts.owner, amount: "10" };
  for (const [name, body, status = 200] of [
    ["one's own agreement", { ...good, accountId: accounts.owner }],
    ["an order", { ...good, scope: "order" }],
    ["the schedule", { ...good, accountId: accounts.recovery }],
    ["the schedule and its cap", { accountId: accounts.recovery, amount: "100000" }],
    ["an agreement without a cap", { ...good, amount: "100000" }],
    ["a cent", { ...good, accountId: accounts.recovery, amount: 0.01 }, 400],
    ["a dime", { ...good, accountId: accounts.recovery, amount: 0.1 }],
    ["a number", { ...good, amount: 12.5 }],
    ["an allowance of the schedule", { ...good, accountId: accounts.stranger }],
    ["two agreements at once", { amount: "10" }, 400],
    ["nothing", { ...good, accountId: accounts.recovery, amount: "0" }, 400],
    ["no amount", { accountId: accounts.owner }, 400],
    ["less than nothing", { ...good, amount: "-1" }, 400],
    ["an amount in words", { ...good, amount: "ten" }, 400],
    ["an amount like a formula", { ...good, amount: "1e3" }, 400],
    ["an amount without a text", { ...good, amount: { toString: 1 } }, 400],
    ["the most there can be", { ...good, amount: "9999999999.99" }],
    ["an account that was suspended", { ...good, accountId: accounts.suspended }, 400],
    ["an account of an odd type", { ...good, accountId: id("acc", 6) }, 400],
    ["an account nobody knows", { ...good, accountId: id("acc", 77) }, 400],
    ["no account", { ...good, accountId: "" }, 400],
    ["an account that is a number", { ...good, accountId: 7 }, 400],
    ["an account that is null", { ...good, accountId: null }, 400],
    ["an account with a zero", { ...good, accountId: "acc_\u0000" }, 400],
    ["long ago", { ...good, effectiveAt: "2020-01-01T00:00:00Z" }, 400],
    ["a time", { ...good, effectiveAt: ago(day) }],
    ["a time that is no text", { ...good, effectiveAt: 5 }],
    ["a time in words", { ...good, effectiveAt: "now" }],
    ["a time nobody can read", { ...good, effectiveAt: "whenever" }, 400],
    ["a time that is none", { ...good, effectiveAt: "2026-13-01" }, 400],
    ["a time with a zero", { ...good, effectiveAt: "2026\u0000" }, 400],
    ["a time that is empty", { ...good, effectiveAt: "" }, 400],
    ["null", "null", 400],
    ["a list", [], 400],
    ["no JSON", "{", 500],
    ["no body", "", 500],
  ] as const satisfies readonly (readonly [string, unknown, number?])[])
    await compare.same(`what a sale costs: ${name}`, status, ask(body));

  const zone = ask({ ...good, effectiveAt: "2026-07-01 14:00 Nowhere/Land" });
  for (const side of sides) await compare.alone("a zone nobody knows", side, zone, "front", 400);

  // While an account founds something it needs its own agreement, which asks for nothing.
  const window = (from: string | null, until: string | null) =>
    everywhere(
      bench,
      "UPDATE commercial_terms_account_pages SET founders_window_started_at = $2, founders_window_ends_at = $3 WHERE account_id = $1",
      [accounts.owner, from, until],
    );
  const [from, until] = ["2026-07-01T14:00:00Z", "2026-08-01T14:00:00.5Z"];
  await window(from, until);
  await everywhere(
    bench,
    "UPDATE platform_policy_documents SET effective_from = '2026-01-01' WHERE document_id = ANY($1)",
    [[policies.published, id("cag", agreements.ofOwner)]],
  );
  const at = async (status: number, effectiveAt: string) =>
    compare.same(`a founder at ${effectiveAt}`, status, ask({ ...good, effectiveAt }));
  await at(200, "2026-07-01T13:59:59.999Z");
  await at(400, "2026-07-01T14:00:00.000Z");
  await at(400, "2026-08-01T14:00:00.499Z");
  await at(200, "2026-08-01T14:00:00.500Z");
  await at(200, "2026-07-01");
  await at(400, "2026-07-02");
  await at(400, "2026-07-15 10:00:00+05:30");
  await at(400, "yesterday");
  const agreed = (fixed: string) =>
    everywhere(
      bench,
      "UPDATE platform_policy_documents SET value = value || jsonb_build_object('marketplaceSalesFeePercentageBps', 0, 'marketplaceSalesFeeFixedAmount', $2::text) WHERE document_id = $1",
      [id("cag", agreements.ofOwner), fixed],
    );
  await agreed("0");
  await at(400, "2026-07-15T00:00:00Z");
  await agreed("0.00");
  await at(200, "2026-07-15T00:00:00Z");
  await window(from, null);
  await at(200, "2026-07-15T00:00:00Z");
  await window(null, null);

  // A stored fee that cannot be read is nothing the caller can mend.
  await everywhere(
    bench,
    'UPDATE platform_policy_documents SET value = value || \'{"marketplaceSalesFeePercentageBps": "many"}\' WHERE document_id = $1',
    [policies.published],
  );
  await compare.alone("a fee nobody can read", "typescript", ask(good), "front", 400);
  await compare.alone("a fee nobody can read", "native", ask(good), "front", 500);
  await everywhere(bench, "UPDATE platform_policy_documents SET value = $2 WHERE document_id = $1", [
    policies.published,
    JSON.stringify({ ...publishedValue, marketplaceSalesFeeFixedAmount: "x" }),
  ]);
  await compare.same("a fixed fee that is none", 400, ask({ ...good, accountId: accounts.recovery }));
  await everywhere(bench, "UPDATE platform_policy_documents SET status = 'inactive' WHERE document_id = $1", [
    policies.published,
  ]);
  await compare.same("no schedule but an agreement", 200, ask(good));
  await compare.same("neither", 400, ask({ ...good, accountId: accounts.recovery }));
}

/** Who may change what, and who is told what a sale costs. */
export async function writers(bench: Bench) {
  for (const [path, one] of [
    [allSchedules, schedule(schedules.held)],
    [checkout, policy(checkout, "checkout")],
    [authenticity, policy(authenticity, "authenticity")],
  ] as const)
    await everyCaller(bench, "commercial-terms.manage", [
      ["POST", path, 400],
      ["PUT", one, 400],
    ]);
  await everyCaller(bench, "commercial-terms.agreements.manage", [
    ["POST", allAgreements, 400],
    ["PUT", agreement(agreements.ofOwner), 400],
  ]);
  await everyCaller(bench, "commercial-terms.view", [["POST", preview, 400]]);
}

/** A caller who names what was just changed reads it, or is told to come back. */
export async function readBack(bench: Bench) {
  const { compare, databases } = bench;
  const [[path, body]] = kinds(2_080);
  const { native } = await compare.same("one to read back", 201, post(bench, path, body));
  const made = native.json<Made>().id;
  const sql = "SELECT max(global_position)::text AS last FROM event_store_events";
  const position = Number((await databases.on("native", context).query<{ last: string }>(sql)).rows[0]!.last);
  const read = after(bench, schedule(made), { [context]: position }, operator);
  await compare.alone("read back too early", "native", read, "front", 503);
  await bench.sync();
  await compare.alone("read back", "native", read, "front", 200);
  compare.note("the events before", position > noted[context] ? null : "are all there are");
}

/** Somebody else has what a change needs, for a moment or for longer. */
export async function heldUp(bench: Bench) {
  const { compare, databases } = bench;
  const row = (stream: string) => (client: PgPoolClient) =>
    client.query("SELECT FROM event_store_streams WHERE stream_id = $1 FOR UPDATE", [stream]);
  const shared = "commercial-terms.policy-window-commercial-terms.schedule.business";
  const [[path, body]] = kinds(2_090);
  await held.blocking(
    bench,
    row(shared),
    async (release) => {
      const asked = make(bench, "a schedule that waits for another", path, body);
      await held.waiting(bench, context);
      await release();
      await asked;
    },
    context,
  );

  // Another one is first, and this one is decided again beside it.
  const beside = (year: number) => (client: PgPoolClient, side: Side) =>
    createPostgresEventStore({ pool: databases.on(side, context) }).appendToStreamsInTransaction(client, [
      {
        streamId: shared,
        expectedVersion: versions[side],
        context: audit,
        events: [
          {
            eventType: "commercial-terms.policy-window.recorded",
            payload: { documentId: `cts_${year}`, ...during(year) },
          },
        ],
      },
    ]);
  const versions = { typescript: 0, native: 0 };
  for (const [year, status] of [
    [2_091, 201],
    [2_092, 400],
  ] as const) {
    for (const side of sides) {
      const sql = "SELECT current_version::text AS version FROM event_store_streams WHERE stream_id = $1";
      const { rows } = await databases.on(side, context).query<{ version: string }>(sql, [shared]);
      versions[side] = Number(rows[0]!.version);
    }
    await held.blocking(
      bench,
      beside(status === 201 ? 2_095 : year),
      async (release) => {
        const ask = post(bench, path, { ...body, ...during(year) });
        const asked = compare.same(`a schedule behind another, ${year}`, status, ask);
        await held.waiting(bench, context);
        await release();
        await asked;
      },
      context,
    );
    await align(bench);
  }
}

const inserted = (event: string): Caught => ({
  table: "event_store_events",
  on: "BEFORE INSERT ON event_store_events",
  when: `NEW.event_type = '${event}'`,
});
const last = "platform-policy.document.created";

/** The host dies before or while a change is stored, and a caller leaves before the answer. */
export async function failures(bench: Bench) {
  const { compare, databases } = bench;
  const native = databases.on("native", context);
  for (const [n, [name, write, isStored]] of [
    ["the window", inserted("commercial-terms.policy-window.recorded"), false] as const,
    ["the document", inserted(last), false] as const,
    [
      "the commit",
      {
        ...inserted(last),
        kind: "CONSTRAINT",
        on: "AFTER INSERT ON event_store_events DEFERRABLE INITIALLY DEFERRED",
      } as const,
      true,
    ] as const,
  ].entries()) {
    const [[path, body]] = kinds(2_100 + n);
    const ask = post(bench, path, body);
    const undo = [await trap(native, !isStored, write)];
    if (!isStored) undo.push(await trap(databases.on("typescript", context), true, write));
    const other = await compare.alone(`the other side at ${name}`, "typescript", ask);
    compare.note(`the other side at ${name}`, (other.status === 201) === isStored ? null : `answered ${other.status}`);
    await holding(native, async (caught) => {
      const answer = send(bench.native().port, ask).then(
        ({ status }) => `answered ${status}`,
        () => null,
      );
      await caught();
      await bench.native().stop("SIGKILL");
      compare.note(`the caller of the host that died at ${name}`, await answer);
    });
    await until("the end of the write", async () => {
      const busy = await native.query<{ busy: boolean }>(
        "SELECT EXISTS (SELECT FROM pg_stat_activity WHERE usename = 'platform_api_native' AND datname = current_database() AND state <> 'idle') AS busy",
      );
      return busy.rows[0]?.busy === false;
    });
    for (const drop of undo) await drop();
    await bench.restart();
    await align(bench);
    if (!isStored) await make(bench, `made after a death at ${name}`, path, body);
    // What was stored and never answered is there, so there is no second one.
    await refused(bench, `made again after a death at ${name}`, ask, meets[allSchedules]);
    await refused(bench, `made again behind after a death at ${name}`, ask, meets[allSchedules], "back");
  }

  const [[, , [path, body]]] = [kinds(2_110)];
  const ask = post(bench, path, body);
  const before = await stored(bench);
  const undo = await trap(native, false, inserted(last));
  await holding(native, async (caught) => {
    const text = JSON.stringify(ask.body);
    const left = httpRequest({
      host: "127.0.0.1",
      port: bench.native().port,
      agent: false,
      method: "POST",
      path: ask.path,
      headers: {
        ...ask.headers,
        host: publicHost,
        "content-type": "application/json",
        "content-length": Buffer.byteLength(text),
      },
    });
    left.on("error", () => {});
    left.end(text);
    await caught();
    left.destroy();
    // Long enough for the host to see it.
    await new Promise((resolve) => setTimeout(resolve, 200));
  });
  await until("the change of a caller who left", async () => (await stored(bench)) === before + 1);
  await undo();
  await compare.alone("the same change on the other side", "typescript", ask, "front", 201);
}

const crowded = 12;

/** Many at once, half of them at either host. Only what must hold afterwards is looked at. */
export async function races(bench: Bench) {
  const { compare, databases } = bench;
  const must = (name: string, found: number, right: number) =>
    compare.note(name, found === right ? null : `${found}, not ${right}`);
  const crowd = async (name: string, status: number, asks: readonly Ask[], events: number) => {
    const before = await stored(bench);
    const answers = await atOnce(bench, name, [status, 400], asks);
    const made = answers.filter((answer) => answer.status === status);
    must(`${name}: events`, (await stored(bench)) - before, events * made.length);
    return made.map((answer) => answer.json<Made>());
  };
  for (const [path, body] of kinds(2_120).slice(0, 2)) {
    const same = Array.from({ length: crowded }, () => post(bench, path, body));
    const [one, ...more] = await crowd(`${path}: one many times`, 201, same, 2);
    must(`${path}: made`, one ? 1 + more.length : 0, 1);
    await bench.sync();
    const changes = Array.from({ length: crowded }, (_, n) =>
      put(bench, `${path}/${one?.id}`, { ...body, label: `At once ${n}` }),
    );
    const versions = (await crowd(`${path}: one changed many times`, 200, changes, 2)).map(({ version }) => version);
    compare.note(`${path}: changed`, versions.length > 0 ? null : "by nobody");
    const inOrder = versions.sort((left, right) => left - right).every((version, n) => version === n + 2);
    compare.note(`${path}: versions`, inOrder ? null : versions.join());
  }
  for (const [path, body] of kinds(2_121).slice(2)) {
    const { id: made } = (
      await compare.alone(`${path}: one`, "native", post(bench, path, body), "front", 201)
    ).json<Made>();
    const changes = Array.from({ length: crowded }, () => put(bench, `${path}/${made}`, body));
    const versions = (await crowd(`${path}: one changed many times`, 200, changes, 1)).map(({ version }) => version);
    const inOrder = versions.sort((left, right) => left - right).every((version, n) => version === n + 2);
    compare.note(`${path}: versions`, inOrder && versions.length > 0 ? null : versions.join());
  }
  const gaps = await databases.on("native", context).query<{ count: string }>(
    `SELECT count(*) FROM (SELECT stream_id FROM event_store_events GROUP BY stream_id
        HAVING max(stream_version) <> count(*)
          OR max(stream_version) <> (SELECT current_version FROM event_store_streams s WHERE s.stream_id = event_store_events.stream_id)) AS gaps`,
  );
  must("gaps in a stream", Number(gaps.rows[0]!.count), 0);
}
