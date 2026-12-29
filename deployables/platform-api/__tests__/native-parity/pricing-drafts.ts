import type { Bench } from "./bench";
import { accounts, id, insert } from "./callers";
import { sides } from "./databases";
import { policies } from "./pricing-policies";
import { words } from "./pricing-words";
import { post } from "./pricing-writes";
import { ago, day, hour } from "./times";

export const preset = `${policies}/presets/compile`;
export const scoped = `${policies}/scope-preview`;

/** What each preset comes to. */
export async function presets(bench: Bench) {
  const { compare } = bench;
  const good = {
    preset: "premium",
    name: words,
    currencyCode: "USD",
    floor: { mode: "absolute", amount: "1.00" },
    knob: 5,
    scope: { kind: "all-listings" },
  };
  const { knob: _, ...withoutKnob } = good;
  for (const [name, body] of [
    ["no body", ""],
    ["no JSON", "{"],
    ["null", "null"],
    ["a list", []],
    ["a text", '"x"'],
    ["nothing", {}],
    ["no knob", withoutKnob],
    ["a name nobody knows", { ...good, preset: "toString" }],
    ["a name that is a list", { ...good, preset: ["premium"] }],
    ["a knob as text", { ...good, knob: "5" }],
    ["a knob below its range", { ...good, knob: -0.5 }],
    ["a knob above its range", { ...good, knob: 30.01 }],
    ["an age it does not have", { ...good, ageDays: 45 }],
    ["an age that is nothing", { ...good, preset: "slow-stock", ageDays: null }],
    ["an age of half a day", { ...good, preset: "slow-stock", ageDays: 45.5 }],
    ["an age too low", { ...good, preset: "slow-stock", ageDays: 13 }],
    ["an age too high", { ...good, preset: "slow-stock", ageDays: 181 }],
    ["no name", { ...good, name: null }],
    ["a currency that is a number", { ...good, currencyCode: 840 }],
    ["no floor", { ...good, floor: null }],
    ["a floor nobody knows", { ...good, floor: { mode: "none" } }],
    ["no scope", { ...good, scope: null }],
    ["a scope nobody knows", { ...good, scope: { kind: "everything" } }],
    ["a scope without its categories", { ...good, scope: { kind: "catalog-filter", listingIds: [] } }],
    ["a scope without its listings", { ...good, scope: { kind: "listing-set", listingIds: "lst_1" } }],
  ] as const)
    await compare.same(`a preset with ${name}`, 400, post(bench, preset, body));
  for (const [name, body] of [
    ["as it is", good],
    ["with more", { ...good, more: 1, floor: { mode: "absolute", more: { b: 1, a: [words, null] } } }],
    ["with nothing of a name", { ...good, name: "", currencyCode: "" }],
    ["at its least", { ...good, knob: 0 }],
    ["at less than nothing by nothing", JSON.stringify(good).replace('"knob":5', '"knob":-0.0')],
    ["at its most", { ...good, knob: 30 }],
    ["by a small part", { ...good, knob: 1e-7 }],
    ["by a number with a part", JSON.stringify(good).replace('"knob":5', '"knob":5.0')],
    ["of the market", { ...good, preset: "track-market", knob: -25 }],
    ["of the lowest", { ...good, preset: "beat-lowest", knob: 0.1 + 0.2 }],
    ["of the lowest at nothing", { ...good, preset: "beat-lowest", knob: 0 }],
    ["of old stock", { ...good, preset: "slow-stock" }],
    ["of old stock of an age", { ...good, preset: "slow-stock", knob: 12.5, ageDays: 14 }],
    ["of old stock of the most", { ...good, preset: "slow-stock", knob: 0, ageDays: 180 }],
    ["of categories", { ...good, scope: { kind: "catalog-filter", categoryIds: ["b", 1, null], more: words } }],
    ["of no listings", { ...good, scope: { listingIds: [], kind: "listing-set" } }],
    ["by its cost", { ...good, floor: { mode: "cost-basis-plus-margin", marginPercent: 1e21 } }],
  ] as const)
    await compare.same(`a preset ${name}`, 200, post(bench, preset, body));
}

type Told = Readonly<{
  matching: number;
  governed: number;
  shadowedBy: readonly unknown[];
  takenFrom: readonly unknown[];
}>;

/** Which listings a scope has, and which policies price them. */
export async function scopes(bench: Bench) {
  const { compare, databases } = bench;
  const everywhere = async (sql: string, values: readonly unknown[] = []) => {
    for (const side of sides) await databases.on(side, "pricing").query(sql, [...values]);
  };
  const all = { kind: "all-listings" } as const;
  const listings = (...ids: readonly unknown[]) => ({ kind: "listing-set", listingIds: ids });
  const categories = (...ids: readonly unknown[]) => ({ kind: "catalog-filter", categoryIds: ids });
  for (const [name, status, body] of [
    ["no body", 400, ""],
    ["no JSON", 400, "{"],
    ["null", 400, "null"],
    ["a list", 400, []],
    ["a number", 400, "5"],
    ["nothing", 400, {}],
    ["no scope", 400, { scope: null }],
    ["a scope nobody knows", 400, { scope: { kind: "everything" } }],
    ["no categories", 400, { scope: categories() }],
    ["a category that is a number", 400, { scope: categories(1) }],
    ["a listing without a name", 400, { scope: listings("\u00a0\ufeff") }],
    ["exclusions that are nothing", 400, { scope: all, excludedListingIds: null }],
    ["exclusions that are blank", 400, { scope: all, excludedListingIds: ["lst_1", " "] }],
    ["no word of the policy it replaces", 400, { scope: all, replacingPolicyId: null }],
    // Which policy it is for is looked at before the scope.
    ["neither a policy nor a scope", 404, { replacingPolicyId: id("rpp", 999) }],
    ["another's policy", 404, { scope: all, replacingPolicyId: id("rpp", 24) }],
    ["a policy without a name", 404, { scope: all, replacingPolicyId: "" }],
    ["a listing no column can name", 500, { scope: listings("a\u0000b") }],
  ] as const)
    await compare.same(`a scope of ${name}`, status, post(bench, scoped, body));

  const of = [1_000, 1_001, 1_002, 1_003].map((n) => id("lst", n));
  const several = (ids: readonly string[]) => `{${ids.join(",")}}`;
  const [listing, category, latest] = [id("rpp", 8_001), id("rpp", 8_002), id("rpp", 8_003)];
  await everywhere("CREATE TABLE parity_statuses AS SELECT policy_id, status FROM pricing_repricing_policies");
  for (const side of sides) {
    const db = databases.on(side, "pricing");
    for (const [policy, change] of [
      [listing, { scope_kind: "listing-set", scope_listing_ids: several(of.slice(0, 2)), updated_at: ago(hour) }],
      [
        category,
        { scope_kind: "catalog-filter", scope_category_ids: several([id("cat", 7_001)]), updated_at: ago(day) },
      ],
      // Changed later than now, so it goes before any other of its kind.
      [latest, { scope_kind: "all-listings", excluded_listing_ids: several(of.slice(3)), updated_at: ago(-day) }],
    ] as const)
      await insert(db, "pricing_repricing_policies", {
        policy_id: policy,
        seller_account_id: accounts.owner,
        name: `${words} ${policy}`,
        status: "active",
        rules: "[]",
        max_changes_per_day: 5,
        created_at: ago(day),
        ...change,
      });
    await db.query(
      `INSERT INTO pricing_catalog_item_inputs AS item (catalog_item_id, title, status, category_ids, updated_at)
        VALUES ($1, $2, 'active', $3, $4)
        ON CONFLICT (catalog_item_id) DO UPDATE SET category_ids = item.category_ids || EXCLUDED.category_ids`,
      [id("cat", 52), words, [id("cat", 7_001)], ago(day)],
    );
  }
  const asked = [
    ["all listings", { scope: all }],
    ["all listings, with more", { scope: { ...all, listingIds: 5 }, more: words }],
    ["all listings but some", { scope: all, excludedListingIds: [of[0], of[2], of[2], "lst_nobody"] }],
    ["all listings of another policy", { scope: all, replacingPolicyId: id("rpp", 20) }],
    ["all listings of a policy that is gone", { scope: all, replacingPolicyId: id("rpp", 23) }],
    ["some listings", { scope: listings(of[0], of[2], of[2], "lst_nobody") }],
    ["listings nobody has", { scope: listings("lst_nobody") }],
    ["a category", { scope: categories(id("cat", 7_001)) }],
    ["a category without a listing", { scope: categories("cat_nobody") }],
    ["an odd name", { scope: listings(words, "\\ \u2028") }],
  ] as const;
  const seen = { governed: 0, shadowedBy: 0, takenFrom: 0 };
  const ask = async (when: string) => {
    for (const [name, body] of asked) {
      const { native } = await compare.same(`a scope of ${name}, ${when}`, 200, post(bench, scoped, body));
      const told = native.json<Told>();
      seen.governed += told.governed;
      seen.shadowedBy += told.shadowedBy.length;
      seen.takenFrom += told.takenFrom.length;
    }
  };
  await ask("halted");
  compare.note("a scope that is halted", seen.governed === 0 ? null : `has ${seen.governed}`);
  await everywhere("UPDATE pricing_repricing_halts SET engaged = false WHERE seller_account_id = $1", [accounts.owner]);
  await ask("released");
  await everywhere("UPDATE pricing_repricing_policies SET updated_at = $1 WHERE policy_id = $2", [
    ago(3 * day),
    latest,
  ]);
  await ask("with an older policy for all");
  await everywhere(
    "UPDATE pricing_repricing_policies SET status = 'paused' WHERE seller_account_id = $1 AND policy_id <> $2 AND status = 'active'",
    [accounts.owner, category],
  );
  await ask("with one policy");
  for (const [name, found] of Object.entries(seen)) compare.note(`scopes: ${name}`, found > 0 ? null : "is never told");
  await compare.same("a stranger's scope", 200, post(bench, scoped, { scope: all }, "stranger"));

  await everywhere("DELETE FROM pricing_repricing_policies WHERE policy_id = ANY ($1)", [[listing, category, latest]]);
  await everywhere(`UPDATE pricing_repricing_policies AS policy SET status = kept.status
    FROM parity_statuses AS kept WHERE kept.policy_id = policy.policy_id`);
  await everywhere("DROP TABLE parity_statuses");
  await everywhere("UPDATE pricing_repricing_halts SET engaged = true WHERE seller_account_id = $1", [accounts.owner]);
}
