import { Hono } from "hono";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { bootstrapContextDatabase } from "@chase-sets/bounded-context-runtime";
import { buildTransportEvent } from "@chase-sets/event-core/test-support";
import type { PgQueryable, PgTransactionalPool } from "@chase-sets/event-core-postgres";
import {
  closeMultiContextTestPools,
  createMultiContextTestDatabaseUrls,
  createMultiContextTestPools,
  ensureMultiContextTestDatabases,
  resetMultiContextTestSchemas,
} from "@chase-sets/bounded-context-runtime/test-support";
import { module as authModule } from "../../index";
import { registerMagicLinkRoutes } from "../api-support/magic-link-routes";
import { registerPasswordRoutes } from "../api-support/password-routes";
import { registerPhoneCodeRoutes } from "../api-support/phone-code-routes";
import type { AuthApiEnv } from "../api-support/support";
import { createAuthServices } from "../runtime-support/services";
import {
  buildAuthIdentityAccountProjectionHandlers,
  buildAuthIdentityMembershipProjectionHandlers,
  buildAuthIdentityUserProjectionHandlers,
  createAuthBootstrapContext,
} from "./identity-projection";
import { upsertPasswordCredential } from "./store";

const { identityWrites } = vi.hoisted(() => ({
  identityWrites: {
    readContactProof: vi.fn(async () => ({ proven: true, contactMethods: [] })),
    verifyEmailContactMethod: vi.fn(async () => ({ ok: true })),
    verifyPhoneContactMethod: vi.fn(async () => ({ ok: true })),
    enableSmsCode: vi.fn(async () => ({ ok: true })),
  },
}));
vi.mock("@chase-sets/identity/server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@chase-sets/identity/server")>()),
  createIdentityAuthRequestClient: () => identityWrites,
}));

const databaseBaseUrl = process.env.TEST_DATABASE_URL;
if (!databaseBaseUrl && process.env.CI) {
  throw new Error("TEST_DATABASE_URL is required for database-backed tests in CI.");
}
const describeDb = databaseBaseUrl ? describe : describe.skip;

const VERIFIED_AT = "2026-06-12T12:00:00.000Z";
type Step = readonly ["add" | "verify", "first" | "second"];

describeDb("who holds a contact method", () => {
  let pools: Readonly<Record<"auth", PgTransactionalPool>>;
  let pool: PgTransactionalPool;

  beforeAll(async () => {
    const urls = createMultiContextTestDatabaseUrls(databaseBaseUrl!, ["auth"], "auth_contact_holder");
    await ensureMultiContextTestDatabases(databaseBaseUrl!, urls);
    pools = createMultiContextTestPools(urls);
    pool = pools.auth;
  });
  beforeEach(async () => {
    await resetMultiContextTestSchemas(pools);
    await bootstrapContextDatabase(authModule, pool);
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
    await buildAuthIdentityUserProjectionHandlers(db)[event]!(
      buildTransportEvent(event, type === "created" ? { ...names, ...data } : data, {
        streamId: `identity.user-usr_${who}`,
      }),
    );
  }

  describe.each([
    ["email", "auth_identity_user_emails", "email", "held@example.test"],
    ["phone", "auth_identity_user_phones", "phone", "+15555550100"],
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

      // The projection rebuilds by replaying over the rows it has; an empty copy ends the same way.
      for (const clear of [false, true]) {
        if (clear)
          await pool.query("TRUNCATE auth_identity_users, auth_identity_user_emails, auth_identity_user_phones");
        for (const who of ["first", "second"])
          await project(who, "created", { userId: `usr_${who}`, primaryEmail: null });
        for (const each of steps) await step(each);
        expect(await held()).toEqual(expected);
      }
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

    it("signs in only its holder after two users add it at the same moment, until the other one verifies it", async () => {
      const [holder, loser] = ["first", "second"] as const;
      const services = createAuthServices(pool);
      const app = new Hono<AuthApiEnv>();
      app.use("*", async (c, next) => {
        c.set("actor", null);
        c.set("context", createAuthBootstrapContext());
        await next();
      });
      for (const register of [registerPasswordRoutes, registerMagicLinkRoutes, registerPhoneCodeRoutes])
        register(app, services);
      let requests = 0;
      const post = async (path: string, body: unknown) => {
        requests += 1;
        const response = await app.request(path, {
          method: "POST",
          headers: { "Content-Type": "application/json", "x-forwarded-for": `198.51.100.${requests}` },
          body: JSON.stringify(body),
        });
        return { status: response.status, body: await response.json() };
      };
      for (const who of [holder, loser]) {
        await project(who, "contact-method-added", {
          contactMethodId: `ctm_own_${who}`,
          contactMethodType: "email",
          value: `${who}@example.test`,
        });
        await buildAuthIdentityAccountProjectionHandlers(pool)["identity.account.created"]!(
          buildTransportEvent(
            "identity.account.created",
            { accountId: `acc_${who}`, name: who, displayName: who, accountType: "personal" },
            { streamId: `identity.account-acc_${who}` },
          ),
        );
        await buildAuthIdentityMembershipProjectionHandlers(pool)["identity.membership.granted"]!(
          buildTransportEvent(
            "identity.membership.granted",
            { membershipId: `mbr_${who}`, accountId: `acc_${who}`, userId: `usr_${who}`, roleKey: "owner" },
            { streamId: `identity.membership-mbr_${who}` },
          ),
        );
        await upsertPasswordCredential(pool, {
          credentialId: `crd_${who}`,
          userId: `usr_${who}`,
          secretHash: await services.auth.hashPassword(`Synthetic-${who}-123!`),
        });
      }
      const signedIn = (who: string) => ({
        status: 200,
        body: expect.objectContaining({
          type: "session-started",
          session: expect.objectContaining({ user_id: `usr_${who}`, account_id: `acc_${who}` }),
        }),
      });
      const password = (email: string, who: string) =>
        post("/password-sign-in", { email, password: `Synthetic-${who}-123!` });
      /** Asks for a link or a code sent to the shared address or number, and returns what opening it answers. */
      const request = async () => {
        if (contactMethodType === "email") {
          await post("/magic-link/request", { email: value });
          const sent = await pool.query<{ delivery_token: string }>(
            "SELECT delivery_token FROM identity_magic_link_tokens ORDER BY created_at DESC LIMIT 1",
          );
          return () => post("/magic-link/consume", { token: sent.rows[0]!.delivery_token });
        }
        const { tokenId } = (await post("/phone-code/request", { phone: value })).body;
        const sent = await pool.query<{ delivery_code: string }>(
          "SELECT delivery_code FROM identity_phone_code_tokens WHERE token_id = $1",
          [tokenId],
        );
        return () => post("/phone-code/consume", { tokenId, phone: value, code: sent.rows[0]!.delivery_code });
      };
      const expectOnly = async (reached: string, other: string) => {
        expect(await (await request())()).toEqual(signedIn(reached));
        if (contactMethodType === "email") {
          expect(await password(value, reached)).toEqual(signedIn(reached));
          expect((await password(value, other)).status).toBe(401);
        }
        // What each one has alone still leads to that one.
        for (const who of [reached, other]) {
          expect(await password(`${who}@example.test`, who)).toEqual(signedIn(who));
          expect((await password(`${who}@example.test`, who === reached ? other : reached)).status).toBe(401);
        }
      };

      await step(["add", holder]);
      await step(["add", loser]);
      await expectOnly(holder, loser);

      const sentBefore = await request();
      await step(["verify", loser]);
      await expectOnly(loser, holder);
      // One sent earlier stays with the user it was sent for.
      expect(await sentBefore()).toEqual(signedIn(holder));
    });
  });
});
