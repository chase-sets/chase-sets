import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { buildTransportEvent } from "@chase-sets/event-core/test-support";
import { toTransportEvent } from "@chase-sets/event-core/transport";
import type { PgQueryable, PgTransactionalPool } from "@chase-sets/event-core-postgres";
import {
  closeMultiContextTestPools,
  createMultiContextTestDatabaseUrls,
  createMultiContextTestPools,
  ensureMultiContextTestDatabases,
  resetMultiContextTestSchemas,
} from "@chase-sets/bounded-context-runtime/test-support";
import { composeModuleSchemaSql } from "@chase-sets/bounded-context-runtime";
import { createBootstrapContext } from "../../../api";
import type { UserId } from "@chase-sets/primitives/typed-ids";
import { module as identityModule } from "../../../index";
import { createIdentityServices } from "../../../support/runtime-support/services";
import { DENY_ALL_CAPABILITY_ADMINISTRATION_AUTHORITY } from "../../account-capabilities/api/authority";
import { buildUserProjectionHandlers } from "./projection";

const databaseBaseUrl = process.env.TEST_DATABASE_URL;
if (!databaseBaseUrl && process.env.CI) {
  throw new Error("TEST_DATABASE_URL is required for database-backed tests in CI.");
}
const describeDb = databaseBaseUrl ? describe : describe.skip;

const VERIFIED_AT = "2026-06-12T12:00:00.000Z";
type Step = readonly ["add" | "verify", "first" | "second"];

describeDb("who holds a contact method", () => {
  let pools: Readonly<Record<"identity", PgTransactionalPool>>;
  let pool: PgTransactionalPool;

  beforeAll(async () => {
    const urls = createMultiContextTestDatabaseUrls(databaseBaseUrl!, ["identity"], "identity_contact_holder");
    await ensureMultiContextTestDatabases(databaseBaseUrl!, urls);
    pools = createMultiContextTestPools(urls);
    pool = pools.identity;
  });
  beforeEach(async () => {
    await resetMultiContextTestSchemas(pools);
    await pool.query(composeModuleSchemaSql(identityModule));
    for (const who of ["first", "second"]) {
      await project(who, "created", { userId: `usr_${who}`, primaryEmail: null });
    }
  });
  afterAll(async () => {
    if (pools) await closeMultiContextTestPools(pools);
  });

  async function project(who: string, type: string, data: Record<string, unknown>, db: PgQueryable = pool) {
    const names = { displayName: who, givenName: who, familyName: who };
    const event = `identity.user.${type}`;
    await buildUserProjectionHandlers(db)[event]!(
      buildTransportEvent(event, type === "created" ? { ...names, ...data } : data, {
        streamId: `identity.user-usr_${who}`,
      }),
    );
  }

  describe.each([
    ["email", "identity_user_emails", "email", "held@example.test"],
    ["phone", "identity_user_phones", "phone", "+15555550100"],
  ] as const)("%s", (contactMethodType, table, column, value) => {
    const step = ([action, who]: Step, db?: PgQueryable) =>
      action === "add"
        ? project(who, "contact-method-added", { contactMethodId: `ctm_${who}`, contactMethodType, value }, db)
        : project(who, "contact-method-verified", { contactMethodId: `ctm_${who}`, verifiedAt: VERIFIED_AT }, db);
    const held = async () =>
      (await pool.query(`SELECT user_id, is_verified FROM ${table} WHERE ${column} = $1`, [value])).rows;

    it.each<readonly [string, readonly Step[], "first" | "second", boolean]>([
      [
        "the first to add it, while neither is verified",
        [
          ["add", "first"],
          ["add", "second"],
        ],
        "first",
        false,
      ],
      [
        "a verified holder, when another user adds it",
        [
          ["add", "first"],
          ["verify", "first"],
          ["add", "second"],
        ],
        "first",
        true,
      ],
      [
        "a verified holder, when another user verifies it",
        [
          ["add", "first"],
          ["verify", "first"],
          ["add", "second"],
          ["verify", "second"],
        ],
        "first",
        true,
      ],
      [
        "the user who verifies it, when the holder never did",
        [
          ["add", "first"],
          ["add", "second"],
          ["verify", "second"],
        ],
        "second",
        true,
      ],
      [
        "the user who verified it first, when both do",
        [
          ["add", "first"],
          ["add", "second"],
          ["verify", "second"],
          ["verify", "first"],
        ],
        "second",
        true,
      ],
    ])("belongs to %s, and again when rebuilt", async (_who, steps, holder, verified) => {
      const expected = [{ user_id: `usr_${holder}`, is_verified: verified }];
      for (const each of steps) await step(each);
      expect(await held()).toEqual(expected);

      await pool.query("TRUNCATE identity_users, identity_user_emails, identity_user_phones");
      for (const who of ["first", "second"])
        await project(who, "created", { userId: `usr_${who}`, primaryEmail: null });
      for (const each of steps) await step(each);
      expect(await held()).toEqual(expected);
    });

    it("stays with its holder after every statement of the holder's own change", async () => {
      await step(["add", "first"]);
      const holders: unknown[] = [];
      const watched = {
        query: async (sql: string, values?: readonly unknown[]) => {
          const result = await pool.query(sql, values as unknown[]);
          holders.push((await held()).map((row) => row.user_id));
          return result;
        },
      } as unknown as PgQueryable;
      await step(["verify", "first"], watched);
      expect(holders.length).toBeGreaterThan(1);
      expect(holders).toEqual(holders.map(() => ["usr_first"]));
    });

    it.each(["another addition", "a registration"])(
      "belongs to whichever was recorded first when an addition and %s find it free at the same moment",
      async (other) => {
        const services = createIdentityServices(pool, {
          capabilityAdministrationAuthority: DENY_ALL_CAPABILITY_ADMINISTRATION_AUTHORITY,
        });
        const { users, eventStore } = services;
        const context = createBootstrapContext();
        const names = { displayName: "Synthetic", givenName: "Synthetic", familyName: "User" };
        const send = (userId: string, command: Parameters<typeof users.commandHandler>[0]["command"]) =>
          users.commandHandler({ streamId: `identity.user-${userId}`, command, context });
        const add = (userId: string) =>
          send(userId, { type: "AddContactMethod", contactMethodId: `ctm_${userId}`, contactMethodType, value });
        const create = (userId: string, type: "email" | "phone", own: string) =>
          send(userId, {
            type: "CreateUser",
            userId: userId as UserId,
            ...names,
            primaryContactMethod: { type, value: own },
          });
        const lookUp = () => (column === "email" ? users.getUserByEmail(value) : users.getUserByPhone(value));
        const events = async () => eventStore!.readAll({ limit: 100 });
        const replay = async () => {
          await pool.query("TRUNCATE identity_users, identity_user_emails, identity_user_phones");
          for (const event of await events()) {
            await buildUserProjectionHandlers(pool)[event.eventType]?.(toTransportEvent(event));
          }
        };

        await create("usr_added", "email", "added@example.test");
        if (other === "another addition") await create("usr_other", "email", "other@example.test");
        await replay();
        expect(await Promise.all([lookUp(), lookUp()])).toEqual([null, null]);
        await Promise.all([
          add("usr_added"),
          other === "another addition" ? add("usr_other") : create("usr_other", contactMethodType, value),
        ]);

        const recorded = (await events()).filter((event) => JSON.stringify(event.payload).includes(value));
        expect(recorded).toHaveLength(2);
        const [holder, loser] = recorded.map((event) => event.streamId.replace("identity.user-", ""));
        await replay();
        expect((await lookUp())?.user_id).toBe(holder);

        // Both keep it on their own record, so either can still prove it: the first to do so has it for good.
        for (const userId of [loser!, holder!]) {
          const method = (await users.getUserState(userId))!.contactMethods.find((each) => each.value === value)!;
          await send(userId, {
            type: "VerifyContactMethod",
            contactMethodId: method.contactMethodId,
            verifiedAt: VERIFIED_AT,
          });
          await replay();
          expect((await lookUp())?.user_id).toBe(loser);
        }
      },
    );
  });
});
