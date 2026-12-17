import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { bootstrapContextDatabase, seedApiModuleIfEmpty } from "@chase-sets/bounded-context-runtime";
import {
  closeMultiContextTestPools,
  createMultiContextTestDatabaseUrls,
  createMultiContextTestPools,
  ensureMultiContextTestDatabases,
  resetMultiContextTestSchemas,
} from "@chase-sets/bounded-context-runtime/test-support";
import type { PgTransactionalPool } from "@chase-sets/event-core-postgres";
import { productionLikeDataProfiles } from "@chase-sets/platform-runtime/api";
import { module as publicPresenceModule } from "../index";

const adminDatabaseUrl = process.env.TEST_DATABASE_URL;
if (!adminDatabaseUrl && process.env.CI) {
  throw new Error("TEST_DATABASE_URL is required for database-backed tests in CI.");
}
const describeDb = adminDatabaseUrl ? describe : describe.skip;

// Written out independently of the migration under test: the id it is registered under and the
// rows the previous release's every-boot seed wrote, value for value.
const retirementMigrationId = "20261217_public_presence_promo_bar_retire_unbacked_seed_claims";
const insertPreviousReleaseShippingClaim = `INSERT INTO public_presence_promo_bar_messages
  (id, title, description, href, link_label, tone, is_active, display_order, created_at, updated_at)
  VALUES ('pbm_seed_shipping_credit', 'Earn 5% toward shipping on all orders.',
    'Shipping credit stays visible before checkout so budget card orders are easier to compare.',
    '/order-protection', 'Order protection', 'success', true, 10, now(), now())`;
const insertPreviousReleaseFeeClaim = `INSERT INTO public_presence_promo_bar_messages
  (id, title, description, href, link_label, tone, is_active, display_order, created_at, updated_at)
  VALUES ('pbm_seed_beta_listing_fees', '0% seller fees on beta listings.',
    'Beta-created listings keep 0% seller fees until they sell.',
    '/sales-fees', 'Seller fees', 'info', true, 20, now(), now())`;
const insertOperatorAnnouncement = `INSERT INTO public_presence_promo_bar_messages
  (id, title, description, href, link_label, tone, is_active, display_order, created_at, updated_at)
  VALUES ('pbm_operator_launch_week', 'Launch week starts Monday.', NULL, '/help', 'Help', 'info', true, 5,
    now() - interval '2 days', now() - interval '1 day')`;

type StoredRow = Readonly<{
  id: string;
  title: string;
  description: string | null;
  href: string | null;
  link_label: string | null;
  tone: string;
  is_active: boolean;
  display_order: number;
  starts_at: string | null;
  ends_at: string | null;
  created_at: string;
  updated_at: string;
}>;

describeDb("promo bar legacy claim retirement on the deployment bootstrap", () => {
  let pools: Readonly<Record<"public-presence", PgTransactionalPool>>;
  const pool = () => pools["public-presence"];

  beforeAll(async () => {
    const urls = createMultiContextTestDatabaseUrls(
      adminDatabaseUrl!,
      ["public-presence"],
      "public_presence_promo_bar_retirement",
    );
    await ensureMultiContextTestDatabases(adminDatabaseUrl!, urls);
    pools = createMultiContextTestPools(urls);
  });

  beforeEach(async () => resetMultiContextTestSchemas(pools));
  afterAll(async () => closeMultiContextTestPools(pools));

  /** The schema a database had before this release: every migration except the retirement. */
  async function bootstrapPreviousRelease() {
    const migrations = publicPresenceModule.schemaMigrations ?? [];
    expect(migrations.map((migration) => migration.migrationId)).toContain(retirementMigrationId);
    await bootstrapContextDatabase(
      {
        ...publicPresenceModule,
        schemaMigrations: migrations.filter((migration) => migration.migrationId !== retirementMigrationId),
      },
      pool(),
    );
  }

  /** What a production boot runs per context: schema bootstrap, then the selected-profile seed. */
  async function bootstrapProduction() {
    await bootstrapContextDatabase(publicPresenceModule, pool());
    await seedApiModuleIfEmpty(publicPresenceModule, pool(), undefined, {
      enabledDataProfiles: productionLikeDataProfiles,
      environmentName: "production",
    });
  }

  async function rows(): Promise<Record<string, StoredRow>> {
    const result = await pool().query<StoredRow>(
      `SELECT id, title, description, href, link_label, tone, is_active, display_order,
              starts_at::text AS starts_at, ends_at::text AS ends_at,
              created_at::text AS created_at, updated_at::text AS updated_at
         FROM public_presence_promo_bar_messages
        ORDER BY id`,
    );
    return Object.fromEntries(result.rows.map((row) => [row.id, row]));
  }

  async function ledgerCount() {
    const result = await pool().query<{ count: string }>(
      "SELECT count(*)::text AS count FROM bounded_context_schema_migrations WHERE migration_id = $1",
      [retirementMigrationId],
    );
    return Number(result.rows[0]?.count);
  }

  it("turns off both unchanged claims once and leaves an operator's later re-activation standing", async () => {
    await bootstrapPreviousRelease();
    await pool().query(insertPreviousReleaseShippingClaim);
    await pool().query(insertPreviousReleaseFeeClaim);
    await pool().query(insertOperatorAnnouncement);
    const before = await rows();

    await bootstrapProduction();

    const retired = await rows();
    expect(Object.keys(retired)).toEqual([
      "pbm_operator_launch_week",
      "pbm_seed_beta_listing_fees",
      "pbm_seed_shipping_credit",
    ]);
    for (const id of ["pbm_seed_beta_listing_fees", "pbm_seed_shipping_credit"]) {
      const { is_active: _wasActive, updated_at: _wasUpdated, ...content } = before[id]!;
      expect(retired[id]).toMatchObject({ ...content, is_active: false });
    }
    expect(retired.pbm_operator_launch_week).toEqual(before.pbm_operator_launch_week);
    expect(await ledgerCount()).toBe(1);

    await pool().query(
      `UPDATE public_presence_promo_bar_messages
          SET is_active = true, updated_at = now()
        WHERE id = 'pbm_seed_shipping_credit'`,
    );
    const reactivated = await rows();

    await bootstrapProduction();

    expect(await rows()).toEqual(reactivated);
    expect(reactivated.pbm_seed_shipping_credit).toMatchObject({ is_active: true });
    expect(await ledgerCount()).toBe(1);
  });

  it.each([
    ["edited its copy", "SET title = 'Shipping allowance appears before checkout.'"],
    ["scheduled it", "SET starts_at = now() + interval '1 day'"],
    ["re-ordered it", "SET display_order = 15"],
    ["re-linked it", "SET href = '/help/buying/order-protection'"],
    ["already turned it off", "SET is_active = false"],
  ])("leaves a legacy claim alone when an operator %s", async (_change, assignment) => {
    await bootstrapPreviousRelease();
    await pool().query(insertPreviousReleaseShippingClaim);
    await pool().query(insertPreviousReleaseFeeClaim);
    await pool().query(insertOperatorAnnouncement);
    await pool().query(
      `UPDATE public_presence_promo_bar_messages ${assignment}, updated_at = now() WHERE id = 'pbm_seed_shipping_credit'`,
    );
    const before = await rows();

    await bootstrapProduction();

    const after = await rows();
    expect(after.pbm_seed_shipping_credit).toEqual(before.pbm_seed_shipping_credit);
    expect(after.pbm_operator_launch_week).toEqual(before.pbm_operator_launch_week);
    const { is_active: _wasActive, updated_at: _wasUpdated, ...unchangedFee } = before.pbm_seed_beta_listing_fees!;
    expect(after.pbm_seed_beta_listing_fees).toMatchObject({ ...unchangedFee, is_active: false });
    expect(Object.keys(after)).toHaveLength(3);
    expect(await ledgerCount()).toBe(1);
  });
});
