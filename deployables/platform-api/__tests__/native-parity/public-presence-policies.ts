import { createCommercialTermsPublicPolicySources } from "@chase-sets/commercial-terms/server";
import { createPlatformOperationsPublicPolicySources } from "@chase-sets/platform-operations/server";
import { createSettlementPublicPolicySources } from "@chase-sets/settlement/server";
import type { Bench } from "./bench";
import { insert } from "./callers";
import type { Answer } from "./compare";
import { sides } from "./databases";
import { theirWords, type Row } from "./public-presence-fixtures";
import { elsewhere, operator, paths } from "./public-presence-reads";
import { ago, day } from "./times";

type Owner = "commercial-terms" | "settlement" | "platform-operations";
type Told = Readonly<{
  values: Readonly<Record<string, Readonly<{ effectiveFrom: string | null; upcoming: readonly unknown[] }>>>;
}>;

const [marketplace, checkout, clearance, bounds, fee, limits, deadlines] = [
  "commercial-terms.marketplace-sales-fee-schedule",
  "commercial-terms.checkout-processing-fee",
  "settlement.clearance-window",
  "settlement.payout-bounds",
  "settlement.payout-fee",
  "platform-operations.rate-limits",
  "platform-operations.support-deadlines",
];
const keys = [marketplace, checkout, clearance, bounds, fee, limits, deadlines] as const;
type Key = (typeof keys)[number];
const ownerOf = (key: Key) => key!.split(".")[0] as Owner;

/** What each policy says while nobody has set it, which is where a value to store starts from. */
async function launched() {
  const none = { query: async () => ({ rows: [], rowCount: 0 }) } as never;
  const sources = [
    ...createCommercialTermsPublicPolicySources(none),
    ...createSettlementPublicPolicySources(none),
    ...createPlatformOperationsPublicPolicySources(none),
  ];
  const at = ago(0);
  return new Map(
    await Promise.all(
      sources.map(async ({ policyKey, read }) => [policyKey, (await read(at)).current.value as Row] as const),
    ),
  );
}
type Launched = Awaited<ReturnType<typeof launched>>;
const changed = (launch: Launched, key: Key, change: Row): Row => ({ ...launch.get(key!), ...change });

/** A value of each, written in every way it may be, with something in it that is not for visitors. */
const inForce = (launch: Launched): ReadonlyMap<Key, unknown> => {
  const received = launch.get(deadlines!)!["product-not-received"] as Row;
  return new Map<Key, unknown>([
    [marketplace, changed(launch, marketplace, { label: theirWords, marketplaceSalesFeePercentageBps: "0x23c" })],
    [checkout, changed(launch, checkout, { base: { percentageBps: "325", fixedAmount: "0.45" } })],
    [clearance, changed(launch, clearance, { baseClearanceDays: ["3"], extendedClearanceDays: 10 })],
    [bounds, changed(launch, bounds, { minimumAmount: 8.1, maximumAmount: "20000" })],
    [fee, changed(launch, fee, { label: theirWords, percentageBps: 123, fixedAmount: "0.05" })],
    [
      limits,
      {
        incidentMultiplier: "2",
        surfaces: { "public-presence.waitlist.submit": { max: 5, windowMs: 123_000 }, [theirWords]: { max: 23 } },
      },
    ],
    [deadlines, changed(launch, deadlines, { "product-not-received": { ...received, sellerResponseHours: [["40"]] } })],
  ]);
};

const table = "platform_policy_documents";
const run = async ({ databases }: Bench, owner: Owner, sql: string, values: readonly unknown[] = []) => {
  for (const side of sides) await databases.on(side, owner).query(sql, [...values]);
};
const idOf = (tag: string, key: Key) => `${tag}:${key}`;

/** What is in force, what comes after it twice, and all that must not be taken for either. */
async function store({ databases }: Bench, key: Key, current: unknown, next: unknown) {
  const owner = ownerOf(key);
  const add = async (tag: string, value: unknown, from: number, until: number | null, change: Row = {}) => {
    const row = {
      document_id: idOf(tag, key),
      policy_key: key,
      context_name: owner,
      schema_summary: "{}",
      status: "active",
      value,
      effective_from: ago(from),
      effective_until: until === null ? null : ago(until),
      created_at: ago(20 * day),
      updated_at: ago(5 * day),
      ...change,
    };
    for (const side of sides) await insert(databases.on(side, owner), table, row);
  };
  const same = ago(5 * day);
  await add("z-current", current, 2 * day, -day, { updated_at: same });
  await add("next", next, -day, -2 * day);
  await add("last", current, -2 * day, null);
  await add("a-tie", [], 2 * day, -day, { updated_at: same });
  await add("zz-older", [], 2 * day, -day, { updated_at: ago(6 * day) });
  await add("previous", [], 9 * day, 2 * day);
  await add("inactive", [], day, null, { status: "inactive" });
  await add("other", [], day, null, { policy_key: "parity.not-public" });
}

const forget = async (bench: Bench) => {
  for (const owner of ["commercial-terms", "settlement", "platform-operations"] as const)
    await run(bench, owner, `DELETE FROM ${table} WHERE document_id LIKE '%:%'`);
};

/** What everyone is told, and nothing of it that a visitor must not see. */
async function told(bench: Bench, name: string, holds: (values: Told["values"]) => boolean) {
  const { compare, at } = bench;
  const { native } = await compare.same(
    name,
    200,
    at(`${paths.policies}?asOf=1999-01-01&policyKey=internal`, "nobody"),
  );
  if (native.status !== 200) return;
  compare.note(name, holds(native.json<Told>().values) ? null : "has other values");
  compare.note(name, native.text.includes(JSON.stringify(theirWords).slice(1, -1)) ? "tells what is not public" : null);
}
const says = ({ status, json }: Answer) => (status === 200 ? undefined : json<{ error: Row }>().error.message);

export async function policies(bench: Bench) {
  const { compare, at } = bench;
  const launch = await launched();
  compare.note("the policies", launch.size === keys.length ? null : `${launch.size} are told`);
  const set = inForce(launch);
  const every = (values: Told["values"], is: (one: Told["values"][string]) => boolean) =>
    Object.keys(values).length > keys.length && Object.values(values).every(is);

  await forget(bench);
  await told(bench, "policies nobody has set", (values) =>
    every(values, (one) => one.effectiveFrom === null && one.upcoming.length === 0),
  );
  for (const key of keys) await store(bench, key, set.get(key), launch.get(key!));
  await told(bench, "policies that are set", (values) =>
    every(values, (one) => one.effectiveFrom !== null && one.upcoming.length === 2),
  );
  for (const caller of ["owner", operator] as const)
    await compare.same(`the policies, for ${caller}`, 200, at(paths.policies, caller));
  for (const key of keys)
    await run(bench, ownerOf(key), `UPDATE ${table} SET effective_until = $2 WHERE document_id = $1`, [
      idOf("z-current", key),
      ago(day),
    ]);
  await run(bench, "settlement", `UPDATE ${table} SET status = 'inactive' WHERE document_id LIKE ANY($1)`, [
    ["a-tie:%", "zz-older:%", "previous:%"],
  ]);
  for (const owner of ["commercial-terms", "platform-operations"] as const)
    await run(bench, owner, `DELETE FROM ${table} WHERE document_id LIKE ANY($1)`, [
      ["a-tie:%", "zz-older:%", "previous:%"],
    ]);
  await told(bench, "policies that have ended", (values) =>
    every(values, (one) => one.effectiveFrom === null && one.upcoming.length === 2),
  );
  await forget(bench);
}

/** One document that is no such policy: some are refused in words, and at others both hosts fail. */
export async function unreadable(bench: Bench) {
  const { compare, at } = bench;
  const launch = await launched();
  const set = inForce(launch);
  await forget(bench);
  for (const key of keys) await store(bench, key, set.get(key), launch.get(key!));
  const received = launch.get(deadlines!)!["product-not-received"] as Row;
  for (const [title, key, tag, value, status] of [
    ["a sales fee without its parts", marketplace, "z-current", { label: " " }, 400],
    ["a hold longer than the longest", clearance, "z-current", { baseClearanceDays: 20 }, 400],
    ["a payout fee that is too high", fee, "z-current", { fixedAmount: "5.01" }, 400],
    ["a payout fee to come that is too high", fee, "last", { fixedAmount: "5.01" }, 400],
    ["payouts from more than they go to", bounds, "next", { minimumAmount: "3.00", maximumAmount: "2.00" }, 400],
    ["no time for a case", deadlines, "z-current", null, 400],
    ["requests by none to come", limits, "next", { incidentMultiplier: 0 }, 400],
    ["days no number can be made of", clearance, "z-current", { baseClearanceDays: [1, { toString: null }] }, 500],
    [
      "hours no number can be made of",
      deadlines,
      "z-current",
      { "product-not-received": { ...received, sellerResponseHours: { toString: null } } },
      500,
    ],
    ["a fee for no way to pay", checkout, "z-current", { methodAdjustments: [] }, 500],
  ] as const) {
    const change = (to: unknown) =>
      run(bench, ownerOf(key), `UPDATE ${table} SET value = $2 WHERE document_id = $1`, [
        idOf(tag, key),
        JSON.stringify(to),
      ]);
    await change(value === null ? {} : changed(launch, key, value));
    const { native } = await compare.same(title, status, at(paths.policies, "nobody"));
    if (status === 500)
      compare.note(title, says(native) === "Internal server error." ? null : "says why it could not be read");
    await change(tag === "next" ? launch.get(key!) : set.get(key));
  }
  const name = (from: string, to: string) => run(bench, "settlement", `ALTER TABLE ${from} RENAME TO ${to}`);
  await name(table, "gone");
  try {
    const { native } = await compare.same("an owner that cannot be read", 500, at(paths.policies, "nobody"));
    compare.note("an owner that cannot be read", says(native) === "Internal server error." ? null : "says why");
  } finally {
    await name("gone", table);
  }
  await told(bench, "the policies again", (values) => Object.keys(values).length > keys.length);
  await forget(bench);
}

/** Many who ask at once, each of whom takes several connections in turn. */
export async function together(bench: Bench) {
  const { compare, at } = bench;
  await Promise.all(
    Array.from({ length: 24 }, (_, n) =>
      compare.same(`the policies, asked beside others ${n}`, 200, elsewhere(at(paths.policies, "nobody"))),
    ),
  );
}
