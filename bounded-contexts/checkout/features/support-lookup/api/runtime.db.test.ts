import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { bootstrapContextDatabase } from "@chase-sets/bounded-context-runtime";
import {
  closeMultiContextTestPools,
  createMultiContextTestDatabaseUrls,
  createMultiContextTestPools,
  ensureMultiContextTestDatabases,
  resetMultiContextTestSchemas,
} from "@chase-sets/bounded-context-runtime/test-support";
import type { PgTransactionalPool } from "@chase-sets/event-core-postgres";
import { module as checkoutModule } from "../../../index";
import { sellListConfirmationSupportReference } from "../../sell-list/read-model/support-reference";
import { lookupCheckoutSupportReference } from "./runtime";

const databaseUrl = process.env.TEST_DATABASE_URL;
if (!databaseUrl && process.env.CI) throw new Error("TEST_DATABASE_URL is required for the support lookup proof.");
const describeDb = databaseUrl ? describe : describe.skip;

describeDb("checkout support lookup on stored confirmations", () => {
  let pools: Readonly<Record<"checkout", PgTransactionalPool>>;
  beforeAll(async () => {
    const urls = createMultiContextTestDatabaseUrls(databaseUrl!, ["checkout"], "checkout_support_lookup");
    await ensureMultiContextTestDatabases(databaseUrl!, urls);
    pools = createMultiContextTestPools(urls);
  });
  beforeEach(async () => {
    await resetMultiContextTestSchemas(pools);
    await bootstrapContextDatabase(checkoutModule, pools.checkout);
  });
  afterAll(async () => {
    if (pools) await closeMultiContextTestPools(pools);
  });

  it.each(["slc_chk_01ARZ3NDEKTSV4RRFFQ69G5FAV", "slc_chk_01arz3ndektsv4rrffq69g5fav", "slc_chk_sell_1"])(
    "finds confirmation %s by the reference its seller is shown",
    async (confirmationId) => {
      await pools.checkout.query(
        `INSERT INTO checkout_sell_list_confirmation_pages (seller_account_id, confirmation_id, confirmed_at)
         VALUES ('acc_seller', $1, '2026-12-30T00:00:00Z'), ('acc_other', 'slc_chk_01ARZ3NDEKTSV4RRFFQ69G5FAW', now())`,
        [confirmationId],
      );
      const supportReference = sellListConfirmationSupportReference(confirmationId);

      await expect(lookupCheckoutSupportReference(pools.checkout, supportReference)).resolves.toMatchObject({
        type: "sell-list-confirmation",
        supportReference,
        confirmedAt: new Date("2026-12-30T00:00:00Z"),
      });
    },
  );
});
