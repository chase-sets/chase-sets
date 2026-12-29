import { setTimeout as pause } from "node:timers/promises";
import { everyCaller, type Bench } from "./bench";
import { id, insert, type CallerName } from "./callers";
import type { Answer } from "./compare";
import { sides } from "./databases";
import { expected } from "./payments-reads";
import { during, policyChanges, type Kind } from "./policy-changes";
import { besidePolicies } from "./settlement-changes";
import { ago, day, hour } from "./times";

type Line = Readonly<Record<string, unknown>>;
type Told = Line & Readonly<{ value: Line; history: readonly Line[] }>;

const operator: CallerName = "platform admin";
const theirWords = 'Tr\u00e8s \u{1f409} \\ "quietly"';
/** The two policies and a third, and the documents of each by what is special about them. */
const keys = {
  clearance: "settlement.clearance-window",
  bounds: "settlement.payout-bounds",
  other: "settlement.payout-fee",
} as const;
const documents = {
  clearance: id("pol", 1),
  clearanceBefore: id("pol", 2),
  clearanceNext: id("pol", 3),
  clearanceOff: id("pol", 4),
  bounds: id("pol", 5),
  other: id("pol", 6),
} as const;
/** The document of a policy with a write path of its own, which no other route may touch. */
const proof = "settlement-staging-proof-credit-7806-ac6";

const days = (what: string) => `${what} clearance days must be a whole number of days between 0 and 30.`;
const none = (field: string) => `Policy value '${field}' must be a number.`;
const decimal = (what: string) => `${what} must be a valid decimal.`;
const noText = "Cannot convert object to primitive value";
/** It has no text and no number. */
const odd = { toString: 1 };
const launched = { baseClearanceDays: 2, extendedClearanceDays: 7, highValueThresholdAmount: "250.00" };
const least = "Extended clearance days must be at least the base clearance days.";

const clearance: Kind = {
  name: "clearance",
  path: "/clearance-policy",
  key: keys.clearance,
  needs: "payouts.manage",
  document: documents.clearance,
  first: "baseClearanceDays",
  body: { baseClearanceDays: 3, extendedClearanceDays: 9, highValueThresholdAmount: "100" },
  value: { baseClearanceDays: 3, extendedClearanceDays: 9, highValueThresholdAmount: "100" },
  nothing: null,
  wrong: [
    [{ baseClearanceDays: -1 }, days("Base")],
    [{ baseClearanceDays: 31, extendedClearanceDays: 31 }, days("Base")],
    [{ baseClearanceDays: "2.5" }, days("Base")],
    [{ baseClearanceDays: "two" }, none("baseClearanceDays")],
    [{ baseClearanceDays: [1, 2], extendedClearanceDays: "x" }, none("baseClearanceDays")],
    [{ baseClearanceDays: 31, extendedClearanceDays: "Infinity" }, none("extendedClearanceDays")],
    [{ baseClearanceDays: "x", extendedClearanceDays: odd }, noText],
    [{ baseClearanceDays: "x", highValueThresholdAmount: odd }, noText],
    [{ extendedClearanceDays: 31 }, days("Extended")],
    [{ extendedClearanceDays: 2 }, least],
    [{ extendedClearanceDays: null }, least],
    ...["", "-1", "1.005", "1e2", "$5", "10000000000", ".5", [1, 2], true].map(
      (highValueThresholdAmount) => [{ highValueThresholdAmount }, decimal("High-value threshold amount")] as const,
    ),
  ],
  values: [
    {
      baseClearanceDays: " 0x2 ",
      extendedClearanceDays: ["7"],
      highValueThresholdAmount: " 0250.5 ",
      more: theirWords,
    },
    { baseClearanceDays: true, extendedClearanceDays: 30, highValueThresholdAmount: 9_999_999_999.99 },
    { baseClearanceDays: null, extendedClearanceDays: "-0", highValueThresholdAmount: null },
    {},
  ],
};

const bounds: Kind = {
  name: "bounds",
  path: "/payout-bounds-policy",
  key: keys.bounds,
  needs: "payouts.manage",
  document: documents.bounds,
  first: "minimumAmount",
  body: { minimumAmount: "5.00", maximumAmount: "10000.00" },
  value: { currencyCode: "usd", minimumAmount: "5.00", maximumAmount: "10000.00" },
  nothing: "Payout maximum amount must be greater than zero.",
  wrong: [
    [{ maximumAmount: "0" }, "Payout maximum amount must be greater than zero."],
    [{ maximumAmount: null }, "Payout maximum amount must be greater than zero."],
    [{ maximumAmount: "4.99" }, "Payout minimum amount must not exceed the payout maximum amount."],
    [{ minimumAmount: "10000.01" }, "Payout minimum amount must not exceed the payout maximum amount."],
    [{ minimumAmount: "x", maximumAmount: "x" }, decimal("Payout minimum amount")],
    [{ minimumAmount: "x", maximumAmount: odd }, noText],
    [{ minimumAmount: odd }, noText],
    ...["", "-1", "1.005", "1e2", "10000000000", {}].map(
      (maximumAmount) => [{ maximumAmount }, decimal("Payout maximum amount")] as const,
    ),
  ],
  values: [
    { currencyCode: "eur", minimumAmount: 5, maximumAmount: [" 010.5"], more: theirWords },
    { minimumAmount: null, maximumAmount: 9_999_999_999.99 },
    { maximumAmount: "0.01" },
  ],
};

const kinds = [clearance, bounds];
const policies = policyChanges("settlement", operator, kinds, besidePolicies);
export const { writers, histories, heldUp, failures, races } = policies;

const everywhere = async ({ databases }: Bench, sql: string, values: readonly unknown[] = []) => {
  for (const side of sides) await databases.on(side, "settlement").query(sql, [...values]);
};
/** The TypeScript API reads a policy again only when what it knows of it is a second old. */
const forgotten = () => pause(1_100);
const source = (answer: Answer) => {
  const { source: from, document_id } = answer.json<Line>();
  return [from, document_id];
};

async function written(bench: Bench) {
  const document = (documentId: string, policyKey: string, value: unknown, change: Line = {}): Line => ({
    document_id: documentId,
    policy_key: policyKey,
    context_name: "settlement",
    schema_summary: "{ more }",
    status: "active",
    value: JSON.stringify(value),
    effective_from: ago(10 * day),
    effective_until: null,
    created_at: ago(20 * day),
    updated_at: ago(5 * day),
    stream_version: 1,
    ...change,
  });
  const revision = (n: number | string, documentId: string, policyKey: string, change: Line = {}): Line => ({
    history_id: n,
    event_id: `evt_${n}`,
    document_id: documentId,
    policy_key: policyKey,
    event_type: "revised",
    actor_user_id: id("usr", 9),
    status: "active",
    value: JSON.stringify({ b: 1.5, a: [theirWords, null] }),
    effective_from: ago(10 * day),
    effective_until: null,
    recorded_at: ago(5 * day),
    ...change,
  });
  const inForce = { baseClearanceDays: "3", extendedClearanceDays: [8], highValueThresholdAmount: " 99.5 ", more: 1 };
  const rows = [
    document(documents.clearance, keys.clearance, inForce, { effective_until: ago(-day) }),
    document(documents.clearanceBefore, keys.clearance, [], { effective_from: ago(11 * day) }),
    document(documents.clearanceNext, keys.clearance, {}, { effective_from: ago(-day) }),
    document(documents.clearanceOff, keys.clearance, [], { effective_from: ago(day), status: "inactive" }),
    document(documents.bounds, keys.bounds, { minimumAmount: 7, maximumAmount: "0500.5", more: theirWords }),
    document(documents.other, keys.other, { more: theirWords }),
  ];
  const revisions = [
    revision(1_081, documents.clearance, keys.clearance, { recorded_at: ago(8 * day), event_type: "created" }),
    // Two of one time are told by their numbers, not by the text of those.
    revision(1_090, documents.clearance, keys.clearance),
    revision(10_000, documents.clearance, keys.clearance, { effective_until: ago(day) }),
    revision("9007199254740993", documents.clearance, keys.clearance, { recorded_at: ago(hour), value: '"a text"' }),
    revision(1_111, documents.bounds, keys.bounds, { status: "inactive" }),
  ];
  for (const side of sides) {
    const db = bench.databases.on(side, "settlement");
    for (const row of rows) await insert(db, "platform_policy_documents", row);
    for (const row of revisions) await insert(db, "platform_policy_document_history", row);
  }
}

/** Both policies as they are set, and each document of them with its revisions. */
export async function told(bench: Bench) {
  const { compare, at } = bench;
  for (const { name, path } of kinds) {
    const { native } = await compare.same(`the ${name} at launch`, 200, at(path, operator));
    expected(bench, `the ${name} at launch`, native, () => source(native), ["fallback", null]);
  }
  await written(bench);
  await forgotten();
  const revisions = (answer: Answer) => answer.json<Told>().history.map(({ history_id }) => history_id);
  const history = ["9007199254740993", "10000", "1090", "1081"];
  for (const [{ name, path, document }, value] of [
    [clearance, { baseClearanceDays: 3, extendedClearanceDays: 8, highValueThresholdAmount: "99.50" }],
    [bounds, { currencyCode: "usd", minimumAmount: "7.00", maximumAmount: "500.50" }],
  ] as const) {
    const { native } = await compare.same(`the ${name} in force`, 200, at(path, operator));
    expected(bench, `the ${name} in force`, native, () => source(native), ["policy", document]);
    expected(bench, `what the ${name} is`, native, () => native.json<Told>().value, value);
    if (name === "clearance") expected(bench, `how it came to be`, native, () => revisions(native), history);
    await compare.same(`the ${name} by any query`, 200, at(`${path}?at=2020-01-01&limit=ten`, operator));
    for (const [which, one] of Object.entries(documents)) {
      const status = which.startsWith(name) ? 200 : 404;
      await compare.same(`the document ${which} of ${name}`, status, at(`${path}/${one}`, operator));
    }
    for (const one of ["pol_nobody", `%20${document}`, document.toLowerCase(), keys.clearance, proof])
      await compare.same(`no document ${one} of ${name}`, 404, at(`${path}/${one}`, operator));
  }
}

/** Who may read each of them. */
export const readers = (bench: Bench) =>
  everyCaller(
    bench,
    "payouts.platform.view",
    kinds.flatMap(
      ({ path, document }) =>
        [
          ["GET", path, 200],
          ["GET", `${path}/${document}`, 200],
          ["GET", `${path}/pol_nobody`, 404],
        ] as const,
    ),
  );

/** What a document may hold, and what each route then answers. */
const values = [
  ["a list", 400, [], []],
  ["a text", 400, "a", "a"],
  ["nothing", 400, null, null],
  ["no part of it", 400, {}, {}],
  ["too little", 400, { ...launched, baseClearanceDays: -1 }, { minimumAmount: "-1", maximumAmount: "1" }],
  ["too much", 400, { ...launched, extendedClearanceDays: 31 }, { minimumAmount: "2", maximumAmount: "1" }],
  ["the wrong way round", 400, { ...launched, baseClearanceDays: 8 }, { minimumAmount: "0", maximumAmount: "0" }],
  ["another kind", 400, { ...launched, baseClearanceDays: "x" }, { currencyCode: "eur", ...bounds.body }],
  ["what is no amount", 400, { ...launched, highValueThresholdAmount: "1.005" }, { minimumAmount: "1" }],
  [
    "what has no text",
    500,
    { ...launched, highValueThresholdAmount: { toString: 1 } },
    { minimumAmount: "1", maximumAmount: { toString: 1 } },
  ],
  [
    "odd ways to say it",
    200,
    { baseClearanceDays: true, extendedClearanceDays: "0b100", highValueThresholdAmount: 1_000 },
    { currencyCode: " USD ", minimumAmount: 0, maximumAmount: [[1.5]] },
  ],
] as const;

/** What is in force changes, and with it what each route tells. */
export async function inForce(bench: Bench) {
  const { compare, at } = bench;
  const change = (one: string, set: string, ...given: readonly unknown[]) =>
    everywhere(bench, `UPDATE platform_policy_documents SET ${set} WHERE document_id = $1`, [one, ...given]);
  for (const [title, status, ...held] of values) {
    for (const [n, { document }] of kinds.entries()) await change(document, "value = $2", JSON.stringify(held[n]));
    await forgotten();
    for (const { name, path, document } of kinds) {
      await compare.same(`${name} of ${title}`, status, at(path, operator));
      // A document is told as it is stored, whatever that is.
      await compare.same(`a document of ${name}: ${title}`, 200, at(`${path}/${document}`, operator));
    }
  }
  // Of two that hold at one time the one that begins last does.
  await change(documents.clearanceOff, "status = 'active', value = $2", JSON.stringify(launched));
  await forgotten();
  const { native } = await compare.same("the one that begins last", 200, at(clearance.path, operator));
  expected(bench, "the one that begins last", native, () => source(native), ["policy", documents.clearanceOff]);
  await everywhere(bench, "UPDATE platform_policy_documents SET status = 'inactive'");
  await forgotten();
  for (const { name, path } of kinds) {
    const { native } = await compare.same(`no ${name} in force`, 200, at(path, operator));
    expected(bench, `no ${name} in force`, native, () => source(native), ["fallback", null]);
  }
}

/** What cannot be set stores nothing, and the document of the proof is nobody's to change here. */
export async function refusals(bench: Bench) {
  const { at } = bench;
  await policies.refusals(bench);
  for (const { name, path, body, wrong } of kinds) {
    const put = (given: unknown) => at(`${path}/${proof}`, operator, { method: "PUT", body: given });
    const refused = (what: string, given: unknown, message: string) =>
      policies.refused(bench, `the proof by the route of the ${name}: ${what}`, put(given), message);
    await refused("a good body", { ...body, ...during(2_040) }, "proof_policy_invalid");
    // Before whether it is such a policy, and after what nobody can read.
    await refused("a wrong one", { ...body, ...wrong[0]![0] }, "proof_policy_invalid");
    await refused("one without a text", { highValueThresholdAmount: odd, maximumAmount: odd }, noText);
  }
}

/** One host sets, changes and ends what the other did, and what no event can hold is refused. */
export async function across(bench: Bench) {
  await policies.across(bench);
  // Spaces around an amount are kept, and an event holds only so many.
  await policies.most(bench, clearance, (length) => ({
    ...clearance.body,
    ...during(2_071),
    highValueThresholdAmount: `${" ".repeat(2 * length)}1`,
  }));
}
