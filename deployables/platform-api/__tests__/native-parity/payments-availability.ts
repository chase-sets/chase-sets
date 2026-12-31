import type { EventStoreContext } from "@chase-sets/event-core/storage";
import { createPostgresEventStore } from "@chase-sets/event-core-postgres";
import type { JsonObject } from "@chase-sets/primitives/json";
import type { PlatformApiContextName } from "../../src/config";
import type { Bench } from "./bench";
import { accounts, id, insert, type CallerName } from "./callers";
import { sides } from "./databases";
import { under } from "./environment";
import { canFund } from "./payments-reads";
import { ago, day, hour } from "./times";

type Line = Readonly<Record<string, unknown>>;
type Told = Readonly<{ available: boolean; reason?: string; maximumAmount?: string; rollingRemainingAmount?: string }>;

const on = { SETTLEMENT_PREPAID_BALANCE_ENABLED: "true" };
/** The TypeScript API keeps a policy for a second. */
const forgotten = () => new Promise((resolve) => setTimeout(resolve, 1_100));

const everywhere = async (
  { databases }: Bench,
  context: PlatformApiContextName,
  sql: string,
  values: readonly unknown[] = [],
) => {
  for (const side of sides) await databases.on(side, context).query(sql, [...values]);
};

/** What an account is told, and what it had to be told. */
async function is({ compare, at }: Bench, name: string, right: string, caller: CallerName = "owner") {
  const { native } = await compare.same(name, 200, at(canFund, caller));
  if (native.status !== 200) return;
  const { reason, maximumAmount, rollingRemainingAmount } = native.json<Told>();
  const told = reason ?? `${maximumAmount} of ${rollingRemainingAmount}`;
  compare.note(name, told === right ? null : `says ${told}, not ${right}`);
}

const key = "identity.payments-terms-active-version";
const stream = `platform-policy.consent-activation-authority-${key}`;
const activatedAt = "2026-12-01T00:00:00.000Z";
const activation = (version: string) => ({ version, documentId: "pol_1", activatedAt, actorUserId: "usr_1" });
const terms = {
  registered: { registration: { contextName: "identity", schemaSummary: "text", registeredAt: activatedAt } },
  activated: { activation: activation("v2") },
  replaced: { previousVersion: "v2", activation: activation("v3") },
  deactivated: { deactivation: { deactivatedVersion: "v3", deactivatedAt: activatedAt, actorUserId: "usr_1" } },
} as const satisfies Readonly<Record<string, JsonObject>>;

/** What the authority of the Payments Terms says next, on both sides. */
async function say({ databases }: Bench, kind: string, payload: JsonObject, after: number) {
  for (const side of sides)
    await createPostgresEventStore({ pool: databases.on(side, "identity") }).appendToStream({
      streamId: stream,
      expectedVersion: after || "no_stream",
      context: {
        tenantId: "tnt_identity",
        audit: { performedByUserId: id("usr", 9), forAccountId: accounts.platform },
      } as unknown as EventStoreContext,
      events: [
        { eventType: `platform-policy.consent-activation-authority.${kind}`, payload: { policyKey: key, ...payload } },
      ],
    });
}

const launched = {
  minimumAmount: "5.00",
  maximumAmount: "500.00",
  rollingThirtyDayMaximumAmount: "2000.00",
  rollingWindowDays: 30,
  allowedCurrencies: ["usd"],
  allowedMethods: ["card"],
};

/** The terms in force decide before anything else does, and nobody can have agreed to them. */
async function agreements(bench: Bench) {
  const { compare, at } = bench;
  const refused = "funding_payments_terms_required";
  const open = "500.00 of 2000.00";
  for (const [n, [kind, right]] of (
    [
      ["registered", open],
      ["activated", refused],
      ["replaced", refused],
      ["deactivated", open],
    ] as const
  ).entries()) {
    await say(bench, kind, terms[kind], n);
    await is(bench, `terms that are ${kind}`, right);
  }
  await is(bench, "terms of an account nobody knows", "funding_account_not_in_good_standing", "stranger");
  // A history nobody writes tells nobody that the terms are not in force.
  await say(bench, "deactivated", terms.deactivated, 4);
  for (const caller of ["owner", "stranger"] as const)
    await compare.same(`terms nobody can read, for ${caller}`, 500, at(canFund, caller));
  await everywhere(bench, "identity", "DELETE FROM event_store_events WHERE stream_id = $1", [stream]);
  await everywhere(bench, "identity", "DELETE FROM event_store_streams WHERE stream_id = $1", [stream]);
  await is(bench, "terms nobody registered", open);
}

async function limits(bench: Bench) {
  const document = "wallet-funding-limits";
  for (const side of sides)
    await insert(bench.databases.on(side, "payments"), "platform_policy_documents", {
      document_id: document,
      policy_key: "payments.wallet-funding-limits",
      context_name: "payments",
      schema_summary: "",
      status: "active",
      value: JSON.stringify(launched),
      effective_from: ago(day),
      created_at: ago(day),
      updated_at: ago(day),
    });
  const invalid = "funding_limits_invalid";
  for (const [name, change, right] of [
    ["launched", {}, "500.00 of 2000.00"],
    ["low", { maximumAmount: "7.50", rollingThirtyDayMaximumAmount: "20.00" }, "7.50 of 20.00"],
    ["the least there can be", { minimumAmount: "0.01", maximumAmount: "0.01" }, "0.01 of 2000.00"],
    ["the most", { rollingThirtyDayMaximumAmount: "99999999.99" }, "500.00 of 99999999.99"],
    ["for no currency", { allowedCurrencies: [] }, "funding_currency_not_allowed"],
    ["for no method", { allowedMethods: [] }, "funding_method_not_allowed"],
    ["for nothing", { allowedCurrencies: [], allowedMethods: [] }, "funding_currency_not_allowed"],
    ["out of order", { minimumAmount: "500.01" }, invalid],
    ["past the window", { maximumAmount: "2000.01" }, invalid],
    ["of nothing", { minimumAmount: "0.00" }, invalid],
    ["a number", { minimumAmount: 5 }, invalid],
    ["short", { minimumAmount: "5.0" }, invalid],
    ["for a week", { rollingWindowDays: 7 }, invalid],
    ["for a window in words", { rollingWindowDays: "30" }, invalid],
    ["for euros", { allowedCurrencies: ["eur"] }, invalid],
    ["for two methods", { allowedMethods: ["card", "card"] }, invalid],
    ["with more", { note: 1 }, invalid],
  ] as const satisfies readonly (readonly [string, Line, string])[]) {
    await everywhere(bench, "payments", "UPDATE platform_policy_documents SET value = $2 WHERE document_id = $1", [
      document,
      JSON.stringify({ ...launched, ...change }),
    ]);
    await forgotten();
    await is(bench, `limits ${name}`, right);
  }
  await everywhere(bench, "payments", "DELETE FROM platform_policy_documents WHERE document_id = $1", [document]);
  await forgotten();
}

/** What was asked for in the last thirty days counts, whether or not it was paid. */
async function used(bench: Bench) {
  let n = 0;
  const reserve = async (amount: string, change: Line = {}) => {
    n += 1;
    for (const side of sides)
      await insert(bench.databases.on(side, "payments"), "payments_wallet_funding_creation_reservations", {
        funding_id: id("wfp", 900 + n),
        account_id: accounts.owner,
        requested_amount: amount,
        created_at: ago(hour),
        ...change,
      });
  };
  await reserve("1999.00", { released: true });
  await reserve("1999.00", { created_at: ago(30 * day + hour) });
  await reserve("1999.00", { account_id: accounts.stranger });
  await is(bench, "nothing that counts", "500.00 of 2000.00");
  await reserve("1000.00", { created_at: ago(30 * day - hour) });
  for (const [amount, right] of [
    ["499.99", "500.00 of 500.01"],
    ["0.02", "499.99 of 499.99"],
    ["494.99", "5.00 of 5.00"],
    ["0.01", "funding_rolling_limit_exceeded"],
    ["9000.00", "funding_rolling_limit_exceeded"],
  ] as const) {
    await reserve(amount);
    await is(bench, `${amount} more`, right);
  }
  await everywhere(
    bench,
    "payments",
    "DELETE FROM payments_wallet_funding_creation_reservations WHERE funding_id >= $1",
    [id("wfp", 900)],
  );
}

/** Who can add funds, from the settings to the last cent. */
export async function told(bench: Bench) {
  const off = "funding_prepaid_balance_off";
  await is(bench, "nothing is set", off);
  for (const value of ["TRUE", "1", "false"])
    await under(bench, { SETTLEMENT_PREPAID_BALANCE_ENABLED: value }, () => is(bench, `the setting is ${value}`, off));

  await under(bench, on, async () => {
    const standing = "funding_account_not_in_good_standing";
    await is(bench, "an account Identity does not know", standing);
    for (const side of sides)
      await insert(bench.databases.on(side, "identity"), "identity_accounts", {
        account_id: accounts.owner,
        name: "owner",
        display_name: "owner",
        account_type: "personal",
        status: "suspended",
      });
    for (const [status, right] of [
      ["suspended", standing],
      ["closed", standing],
      ["Active", standing],
      ["active", "500.00 of 2000.00"],
    ] as const) {
      await everywhere(bench, "identity", "UPDATE identity_accounts SET status = $2 WHERE account_id = $1", [
        accounts.owner,
        status,
      ]);
      await is(bench, `an account that is ${status}`, right);
    }
    await is(bench, "another account", standing, "stranger");
    await agreements(bench);
    await limits(bench);
    await used(bench);
  });

  const closed = "funding_production_not_approved";
  const unlisted = "funding_account_not_allowlisted";
  const inactive = "funding_payments_terms_not_active";
  const approved = {
    ...on,
    DEPLOYMENT_ENVIRONMENT: "production",
    PRODUCTION_WALLET_FUNDING_APPROVED: "true",
    PRODUCTION_WALLET_FUNDING_REFERENCE: "parity",
  };
  const listed = (accountIds: string) => ({ ...approved, PRODUCTION_WALLET_FUNDING_ACCOUNT_ALLOWLIST: accountIds });
  for (const [name, settings, right] of [
    ["not approved", { ...on, DEPLOYMENT_ENVIRONMENT: "production" }, closed],
    ["not quite approved", { ...approved, PRODUCTION_WALLET_FUNDING_APPROVED: "yes" }, closed],
    ["approved by nobody", { ...approved, PRODUCTION_WALLET_FUNDING_REFERENCE: " " }, closed],
    ["off", { ...approved, SETTLEMENT_PREPAID_BALANCE_ENABLED: "" }, off],
    ["for others", listed(`${accounts.stranger}, ${accounts.recovery}`), unlisted],
    ["for this one too", listed(` ${accounts.stranger} ,,${accounts.owner} `), inactive],
    ["for nobody by name", listed(" , "), inactive],
    ["by its other name", { ...on, DEPLOYMENT_ENVIRONMENT: "", NODE_ENV: "production" }, closed],
    [
      "by its other name alone",
      { ...on, DEPLOYMENT_ENVIRONMENT: "staging", NODE_ENV: "production" },
      "500.00 of 2000.00",
    ],
  ] as const)
    await under(bench, settings, () => is(bench, `production ${name}`, right));
  await under(bench, approved, async () => {
    await is(bench, "production without terms", inactive);
    await say(bench, "registered", terms.registered, 0);
    await say(bench, "activated", terms.activated, 1);
    await is(bench, "production with terms", "funding_payments_terms_required");
  });
}
