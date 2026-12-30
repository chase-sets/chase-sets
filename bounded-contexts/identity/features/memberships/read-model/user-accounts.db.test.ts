import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  closeMultiContextTestPools,
  createMultiContextTestDatabaseUrls,
  createMultiContextTestPools,
  ensureMultiContextTestDatabases,
  resetMultiContextTestSchemas,
} from "@chase-sets/bounded-context-runtime/test-support";
import { buildTransportEvent } from "@chase-sets/event-core/test-support";
import type { PgTransactionalPool } from "@chase-sets/event-core-postgres";
import { buildMembershipProjectionHandlers } from "./projection";
import { identityMembershipSchemaSql } from "./schema";
import { createIdentityUserAccountsReader } from "./user-accounts";

const databaseBaseUrl = process.env.TEST_DATABASE_URL;
if (!databaseBaseUrl && process.env.CI) {
  throw new Error("TEST_DATABASE_URL is required for the user accounts database proof in CI.");
}
const describeDb = databaseBaseUrl ? describe : describe.skip;
const contextNames = ["identity"] as const;

describeDb("the accounts a person belongs to", () => {
  let pools: Readonly<Record<(typeof contextNames)[number], PgTransactionalPool>>;

  beforeAll(async () => {
    const databaseUrls = createMultiContextTestDatabaseUrls(databaseBaseUrl!, contextNames, "identity_user_accounts");
    await ensureMultiContextTestDatabases(databaseBaseUrl!, databaseUrls);
    pools = createMultiContextTestPools(databaseUrls);
  });

  beforeEach(async () => {
    await resetMultiContextTestSchemas(pools);
    await pools.identity.query(identityMembershipSchemaSql);
  });

  afterAll(async () => {
    await closeMultiContextTestPools(pools);
  });

  it("are all of theirs, without the ones they left and without other people's", async () => {
    const handlers = buildMembershipProjectionHandlers(pools.identity);
    let position = 0;
    const apply = async (type: string, membershipId: string, streamVersion: number, data: Record<string, unknown>) => {
      position += 1;
      await handlers[type]!(
        buildTransportEvent(type, data, {
          streamId: `identity.membership-${membershipId}`,
          streamVersion,
          globalPosition: String(position),
        }),
      );
    };
    const grant = (membershipId: string, userId: string, accountId: string) =>
      apply("identity.membership.granted", membershipId, 1, { membershipId, userId, accountId, roleKey: "owner" });
    await grant("mbr_1", "usr_operator", "acc_platform");
    await grant("mbr_2", "usr_operator", "acc_shop");
    await grant("mbr_3", "usr_operator", "acc_left");
    await grant("mbr_4", "usr_other", "acc_other");
    await apply("identity.membership.revoked", "mbr_3", 2, {});

    const reader = createIdentityUserAccountsReader(pools.identity);
    expect(await reader.listAccountIdsForUser("usr_operator")).toEqual(["acc_platform", "acc_shop"]);
    expect(await reader.listAccountIdsForUser("usr_nobody")).toEqual([]);
  });
});
