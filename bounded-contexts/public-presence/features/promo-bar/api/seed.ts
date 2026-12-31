import type { BcSchemaMigration, BcSeedOptions, EnvironmentDataProfile } from "@chase-sets/bounded-context-module";
import type { PgQueryable } from "@chase-sets/event-core-postgres";
import type { PromoBarMessageTone } from "./contracts";

const defaultProfiles: readonly EnvironmentDataProfile[] = [
  "critical-bootstrap",
  "catalog-integration-bootstrap",
  "scenario-seed",
];

export type PromoBarSeedMessage = Readonly<{
  id: string;
  title: string;
  description: string;
  href: string;
  linkLabel: string;
  tone: PromoBarMessageTone;
  displayOrder: number;
}>;

/**
 * Local and development fixtures only. Production bootstrap publishes no announcement; operators
 * author live ones. Each line restates a published help article and states no number it does not.
 */
export const publicPresencePromoBarScenarioMessages: readonly PromoBarSeedMessage[] = [
  {
    id: "pbm_scenario_shipping_allowance",
    title: "Checkout shows any earned shipping allowance before you pay.",
    description: "See the shipping method, estimate, and items from the same seller before payment.",
    href: "/help/getting-started/frequently-asked-questions#how-does-shipping-work",
    linkLabel: "How shipping works",
    tone: "success",
    displayOrder: 10,
  },
  {
    id: "pbm_scenario_seller_fees",
    title: "See your sales fee before you confirm a listing.",
    description: "Confirming a listing locks the fee terms you saw.",
    href: "/sales-fees",
    linkLabel: "Seller fees",
    tone: "info",
    displayOrder: 20,
  },
];

/**
 * The two announcements every boot used to publish and re-activate, exactly as seeded. No
 * published term backs their claims, so a database that still shows them unchanged turns them off
 * once; any operator edit, including a schedule, leaves the row alone.
 */
export const legacyPublicPresencePromoBarSeedMessages: readonly PromoBarSeedMessage[] = [
  {
    id: "pbm_seed_shipping_credit",
    title: "Earn 5% toward shipping on all orders.",
    description: "Shipping credit stays visible before checkout so budget card orders are easier to compare.",
    href: "/order-protection",
    linkLabel: "Order protection",
    tone: "success",
    displayOrder: 10,
  },
  {
    id: "pbm_seed_beta_listing_fees",
    title: "0% seller fees on beta listings.",
    description: "Beta-created listings keep 0% seller fees until they sell.",
    href: "/sales-fees",
    linkLabel: "Seller fees",
    tone: "info",
    displayOrder: 20,
  },
];

export type StoredPromoBarRow = Readonly<{
  id: string;
  title: string;
  description: string | null;
  href: string | null;
  link_label: string | null;
  tone: string;
  is_active: boolean;
  display_order: number;
  starts_at: unknown;
  ends_at: unknown;
  updated_at_text: string;
}>;

export function isUnchangedLegacyPromoBarRow(row: StoredPromoBarRow): boolean {
  const seeded = legacyPublicPresencePromoBarSeedMessages.find((message) => message.id === row.id);
  return (
    seeded !== undefined &&
    row.is_active &&
    row.title === seeded.title &&
    row.description === seeded.description &&
    row.href === seeded.href &&
    row.link_label === seeded.linkLabel &&
    row.tone === seeded.tone &&
    Number(row.display_order) === seeded.displayOrder &&
    row.starts_at === null &&
    row.ends_at === null
  );
}

/** Turns off the legacy announcements nobody changed. Returns the ids it deactivated. */
export async function deactivateUnchangedLegacyPromoBarMessages(db: PgQueryable): Promise<string[]> {
  const result = await db.query<StoredPromoBarRow>(
    `SELECT id, title, description, href, link_label, tone, is_active, display_order, starts_at, ends_at,
            updated_at::text AS updated_at_text
       FROM public_presence_promo_bar_messages
      WHERE id = ANY($1::text[])
      ORDER BY id
      FOR UPDATE`,
    [legacyPublicPresencePromoBarSeedMessages.map((message) => message.id)],
  );
  const deactivated: string[] = [];
  for (const row of result.rows.filter(isUnchangedLegacyPromoBarRow)) {
    // The row lock holds inside the migration transaction; the updated_at match also refuses a
    // row an operator changed since the read when this runs outside one.
    const updated = await db.query(
      `UPDATE public_presence_promo_bar_messages
          SET is_active = false,
              updated_at = now()
        WHERE id = $1
          AND is_active
          AND updated_at::text = $2`,
      [row.id, row.updated_at_text],
    );
    if (updated.rowCount) deactivated.push(row.id);
  }
  return deactivated;
}

/**
 * Runs once per database through the schema migration ledger, on every environment's bootstrap
 * before seeding. Running once lets an operator turn a legacy announcement back on afterwards.
 */
export const promoBarLegacySeedMigrations: readonly BcSchemaMigration[] = [
  {
    migrationId: "20261217_public_presence_promo_bar_retire_unbacked_seed_claims",
    description:
      "Turn off the two seeded promo bar announcements whose shipping-credit and beta-fee claims no published term supports, only where an operator never changed them.",
    statements: [],
    dataStep: async (db) => {
      await db.query("SET LOCAL lock_timeout = '5s'");
      await deactivateUnchangedLegacyPromoBarMessages(db);
    },
    // The schema has no announcement of its own; the seeds that make some run after it.
    emptyDatabaseStatements: [],
  },
];

function profileEnabled(options: BcSeedOptions | undefined, profile: EnvironmentDataProfile) {
  return (options?.enabledDataProfiles ?? defaultProfiles).includes(profile);
}

/**
 * Seeds the local and development announcements. A reseed restores fixture copy, tone and order
 * but never `is_active`, so an operator's on/off choice stands.
 */
export async function seedPublicPresencePromoBarMessages(db: PgQueryable, options?: BcSeedOptions): Promise<void> {
  if (!profileEnabled(options, "scenario-seed")) {
    console.log("Public Presence promo bar seed skipped for selected data profiles.");
    return;
  }

  for (const message of publicPresencePromoBarScenarioMessages) {
    await db.query(
      `INSERT INTO public_presence_promo_bar_messages (
         id,
         title,
         description,
         href,
         link_label,
         tone,
         is_active,
         display_order,
         created_at,
         updated_at
       )
       VALUES ($1, $2, $3, $4, $5, $6, true, $7, now(), now())
       ON CONFLICT (id) DO UPDATE
       SET title = excluded.title,
           description = excluded.description,
           href = excluded.href,
           link_label = excluded.link_label,
           tone = excluded.tone,
           display_order = excluded.display_order,
           updated_at = now()`,
      [
        message.id,
        message.title,
        message.description,
        message.href,
        message.linkLabel,
        message.tone,
        message.displayOrder,
      ],
    );
  }
}
