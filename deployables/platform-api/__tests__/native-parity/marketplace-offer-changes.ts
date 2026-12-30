import type { Bench } from "./bench";
import { accounts, id, insert } from "./callers";
import { sides } from "./databases";
import { applied } from "./freshness";
import {
  buyerPolicies,
  match,
  matches,
  payment,
  policy,
  seen,
  submitted,
  submittedOne,
} from "./marketplace-offer-reads";
import {
  activated,
  buyerPolicy,
  consentStream,
  deactivated,
  offer,
  offers,
  policies,
  tellConsent,
  type Told,
} from "./marketplace-offers";
import { raw, type Row } from "./marketplace-words";
import * as reads from "./payments-reads";
import { ago, day } from "./times";

export const everywhere = async ({ databases }: Bench, sql: string, values: readonly unknown[] = []) => {
  for (const side of sides) await databases.on(side, "marketplace").query(sql, [...values]);
};

/** Puts one document of a policy in force alone, or none. The TypeScript API keeps one for up to a second. */
export async function inForce(bench: Bench, policyKey: string, value: unknown) {
  const document = id("pol", 7);
  await everywhere(bench, "DELETE FROM platform_policy_documents WHERE policy_key = $1 OR document_id = $2", [
    policyKey,
    document,
  ]);
  if (value !== null)
    for (const side of sides)
      await insert(bench.databases.on(side, "marketplace"), "platform_policy_documents", {
        document_id: document,
        policy_key: policyKey,
        context_name: "marketplace",
        schema_summary: "parity",
        status: "active",
        value,
        effective_from: ago(day),
        created_at: ago(day),
        updated_at: ago(day),
      });
  await new Promise((resolve) => setTimeout(resolve, 1_100));
}

const copy = "marketplace-catalog-item-projection";
/** All that Catalog said of its items is with Marketplace. */
export async function catalogTold(bench: Bench) {
  await everywhere(
    bench,
    `INSERT INTO event_projection_group_generations (target_context_name, projection_name, state, updated_at)
      VALUES ('marketplace', $1, 'active', now())
      ON CONFLICT (target_context_name, projection_name) DO UPDATE SET state = 'active', rebuilding_generation = NULL`,
    [copy],
  );
  await applied(bench, "marketplace", "catalog", 900_000, [[copy, 4]]);
}

/** Why Marketplace may not have heard all of a card yet, each with what says so and what ends it. */
type Untold = readonly [name: string, begins: string, ends: string, params: readonly unknown[]];

const told = (name: string, table: string, column: string, [open, ended]: [string, string], by: string, key: string) =>
  [
    name,
    `UPDATE ${table} SET ${column} = ${open} WHERE ${by} = $1`,
    `UPDATE ${table} SET ${column} = ${ended} WHERE ${by} = $1`,
    [key],
  ] as const;

const stopped = (state: string, catalogItem: string): Untold => [
  `a card whose events are ${state}`,
  `INSERT INTO event_projection_blocked_streams (projection_key, stream_id, first_blocked_global_position,
      first_blocked_stream_version, last_seen_global_position, state, updated_at)
    VALUES ($1, $2, 900000, 2, 900000, '${state}', now())`,
  "DELETE FROM event_projection_blocked_streams WHERE projection_key = $1 AND stream_id = $2",
  [`${copy}:catalog:v4`, `catalog.item-${catalogItem}`],
];

export const untold = (catalogItem: string): readonly Untold[] => [
  told(
    "a card nobody published",
    "marketplace_catalog_items",
    "status",
    ["'draft'", "'active'"],
    "catalog_item_id",
    catalogItem,
  ),
  told(
    "cards that are read anew",
    "event_projection_group_generations",
    "state",
    ["'failed'", "'active'"],
    "projection_name",
    copy,
  ),
  told(
    "cards that were lost",
    "event_projection_recovery_markers",
    "last_global_position",
    ["899999", "900000"],
    "projection_key",
    `${copy}:catalog:v4`,
  ),
  stopped("blocked", catalogItem),
  stopped("retrying", catalogItem),
];

/** A card Marketplace has nothing of. */
export const unheard = (catalogItem: string): Untold => [
  "a card nobody told of",
  "UPDATE marketplace_catalog_items SET catalog_item_id = $2 WHERE catalog_item_id = $1",
  "UPDATE marketplace_catalog_items SET catalog_item_id = $1 WHERE catalog_item_id = $2",
  [catalogItem, `${catalogItem}_away`],
];

/** While that is so. */
export async function whileUntold(bench: Bench, [, begins, ends, params]: Untold, meanwhile: () => Promise<void>) {
  await everywhere(bench, begins, [...params]);
  await meanwhile();
  await everywhere(bench, ends, [...params]);
}

/** Pages of offers nobody can count, and offers no command stores. */
export async function unreadOffers(bench: Bench) {
  const { compare, at } = bench;
  for (const path of [submitted, matches])
    for (const query of ["limit=ten", "limit=250.5", "limit=Infinity", "offset=1.5", "offset=Infinity"])
      await compare.same(`${path} by ${query}`, 400, at(`${path}?${query}`, "owner"));
  const change = (column: string, value: unknown, n: number) =>
    everywhere(bench, `UPDATE marketplace_offer_pages SET ${column} = $1 WHERE offer_id = $2`, [value, offer(n)]);
  const { graded, dear } = offers;
  await change("selected_options", "[null]", graded);
  for (const [name, path, caller] of [
    ["the list", submitted, "stranger"],
    ["the offer", submittedOne(graded), "stranger"],
    ["the open offer", seen(graded), "owner"],
    ["the matches", matches, "owner"],
    ["the match", match(graded), "owner"],
  ] as const)
    await reads.unread(bench, `${name} with an option that is none`, at(path, caller), 500);
  for (const options of ['["text", 1]', "[[]]"]) {
    await change("selected_options", options, graded);
    await compare.same(`a match with the options ${options}`, 200, at(match(graded), "owner"));
  }
  await change("selected_options", JSON.stringify(raw), graded);
  // So much more than the listing asks for that how much is told as the largest whole number there is.
  await change("price_amount", "9999999999.99", dear);
  for (const path of [matches, match(dear)])
    await compare.same(`${path} at a price far too high`, 200, at(path, "owner"));
  await change("price_amount", "99999.99", dear);
  await compare.same("the matches at the price before", 200, at(matches, "owner"));
}

/** Events that cannot be read, of an offer and of a policy. Neither hides the others. */
export async function unreadPolicies(bench: Bench) {
  const { compare, at } = bench;
  const event = (stream: string, version: number, change: string) =>
    everywhere(bench, `UPDATE event_store_events SET ${change} WHERE stream_id = $1 AND stream_version = $2`, [
      stream,
      version,
    ]);
  const payload = (path: string, value: string) => `payload = jsonb_set(payload, '{${path}}', '${value}')`;
  const ofOffer = (n: number) => `marketplace.offer-${offer(n)}`;
  const ofPolicy = (n: number) => `marketplace.offer-policy-${buyerPolicy(n)}`;
  const listed = at(buyerPolicies, "stranger");
  const { native: before } = await compare.same("every policy before", 200, listed);
  const count = (answer: typeof before) => answer.json<{ items: readonly Row[] }>().items.length;
  const { whole, accepted } = offers;
  const { stopped, shown } = policies;
  for (const [name, stream, version, wrong, right] of [
    ["an offer with a gap", ofOffer(whole), 2, "stream_version = 3", "stream_version = 2"],
    [
      "an offer renamed",
      ofOffer(whole),
      2,
      "event_type = 'marketplace.offer.renamed'",
      "event_type = 'marketplace.offer.price-updated'",
    ],
    [
      "an offer priced in another kind",
      ofOffer(whole),
      1,
      payload("priceAmount", "15"),
      payload("priceAmount", '"15.00"'),
    ],
    ["a policy with a gap", ofPolicy(shown), 2, "stream_version = 3", "stream_version = 2"],
    ["a policy by nobody", ofPolicy(shown), 1, payload("actorUserId", '""'), payload("actorUserId", '"usr_1"')],
    [
      "a policy of no currency",
      ofPolicy(shown),
      2,
      payload("terms,currency", '"eur"'),
      payload("terms,currency", '"EUR"'),
    ],
  ] as const) {
    await event(stream, version, wrong);
    const isOffer = stream === ofOffer(whole);
    await compare.same(`${name}: those of it`, 200, at(`${buyerPolicies}?offerId=${offer(whole)}`, "stranger"));
    await compare.same(`${name}: the policy`, isOffer ? 200 : 409, at(policy(shown), "stranger"));
    const { native } = await compare.same(`${name}: every policy`, 200, listed);
    reads.expected(bench, `${name}: every policy`, native, () => count(native), count(before) - (isOffer ? 0 : 1));
    // It asks for none of them.
    await compare.same(`${name}: another policy`, 200, at(policy(policies.draft), "stranger"));
    await event(stream, wrong === "stream_version = 3" ? 3 : version, right);
    await compare.same(`${name}, read again`, 200, at(policy(shown), "stranger"));
  }
  const sold = at(`${buyerPolicies}?offerId=${offer(accepted)}`, "stranger");
  await compare.same("an accepted offer's policies", 200, sold);
  for (const [path, wrong, right] of [
    ["listingEvidenceSnapshot,evidence,0,sortOrder", "1", "0"],
    ["listingEvidenceSnapshot,schemaVersion", "2", "1"],
    ["sellerNetUnitAmount", '"13.5"', '"13.50"'],
    ["acceptedAt", '"2026-12-02"', '"2026-12-02T00:00:00Z"'],
  ] as const) {
    await event(ofOffer(accepted), 2, payload(path, wrong));
    const { native } = await compare.same(`the policies of one accepted with another ${path}`, 200, sold);
    const versions = () => native.json<{ offerVersions: Row }>().offerVersions;
    reads.expected(bench, `the policies of one accepted with another ${path}`, native, versions, {});
    await event(ofOffer(accepted), 2, payload(path, right));
  }
  await compare.same("an accepted offer's policies again", 200, sold);
  await compare.same("a policy that ended", 200, at(policy(stopped), "stranger"));
}

/** What a buyer allowed as no command stores it, times that are none, and another consent text. */
export async function otherPayments(bench: Bench) {
  const { compare, at, databases } = bench;
  const allowed = at(payment, "stranger");
  const change = (column: string, value: unknown) =>
    everywhere(bench, `UPDATE marketplace_offer_payment_authorizations SET ${column} = $1 WHERE account_id = $2`, [
      value,
      accounts.stranger,
    ]);
  for (const [column, wrong, right] of [
    ["state", "open", "active"],
    ["generation", -1, 3],
    ["instrument_category", "cash", "card"],
    ["instrument_category", null, "card"],
    ["instrument_id", "p".repeat(129), "pm_1"],
    ["consent_version", "v1", "offer-automatic-charge-v1"],
    ["latest_held_order_id", "", null],
  ] as const) {
    await change(column, wrong);
    await compare.same(`what is allowed with the ${column} ${String(wrong).slice(0, 10)}`, 400, allowed);
    await change(column, right);
  }
  await change("state", "revoked");
  const revoked = await compare.same("what is allowed no longer", 200, allowed);
  reads.expected(bench, "what is allowed no longer", revoked.native, () => revoked.native.json<Row>().state, "revoked");
  await change("state", "active");
  await compare.same("what is allowed, read again", 200, allowed);
  for (const time of ["infinity", "-infinity", "0099-12-31T23:59:59.999999Z"]) {
    await everywhere(
      bench,
      "UPDATE marketplace_buyer_payment_instruments SET removed_at = $1 WHERE account_id = $2 AND instrument_id = 'pm_1'",
      [time, accounts.stranger],
    );
    await compare.same(`a card that is removed at ${time}`, 200, allowed);
  }

  const inForce = async (name: string, right: string | null) => {
    const { native } = await compare.same(name, 200, allowed);
    const told = () => native.json<{ policyActivation: Row }>().policyActivation.version;
    reads.expected(bench, name, native, told, right);
  };
  let after = 2;
  const tell = async (...history: readonly Told[]) => {
    for (const side of sides) await tellConsent(databases.on(side, "marketplace"), after, history);
    after += history.length;
  };
  const version = "offer-automatic-charge-v1";
  await inForce("the text in force", version);
  await tell(deactivated(version));
  await inForce("no text in force", null);
  await tell(activated("offer-automatic-charge-v2"));
  await inForce("a text nobody published", null);
  await tell(deactivated("offer-automatic-charge-v2"), activated(version));
  await inForce("the text in force again", version);
  const last = (set: string) =>
    everywhere(bench, `UPDATE event_store_events SET ${set} WHERE stream_id = $1 AND stream_version = $2`, [
      consentStream,
      after,
    ]);
  for (const [name, wrong, right] of [
    [
      "of no kind",
      "event_type = 'platform-policy.consent-activation-authority.renamed'",
      "event_type = 'platform-policy.consent-activation-authority.activated'",
    ],
    [
      "by nobody",
      "payload = jsonb_set(payload, '{activation,actorUserId}', '\"\"')",
      "payload = jsonb_set(payload, '{activation,actorUserId}', '\"usr_1\"')",
    ],
  ] as const) {
    await last(wrong);
    await reads.unread(bench, `a text ${name}`, allowed, 500);
    await last(right);
  }
  await inForce("the text that can be read again", version);
}
