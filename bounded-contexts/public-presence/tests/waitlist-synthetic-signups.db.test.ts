// @vitest-environment node
import { Hono } from "hono";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { bootstrapContextDatabase } from "@chase-sets/bounded-context-runtime";
import {
  closeMultiContextTestPools,
  createMultiContextTestDatabaseUrls,
  createMultiContextTestPools,
  ensureMultiContextTestDatabases,
  resetMultiContextTestSchemas,
} from "@chase-sets/bounded-context-runtime/test-support";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import { createInMemoryEventStore } from "@chase-sets/event-core/test-support";
import { toTransportEvent } from "@chase-sets/event-core/transport";
import type { PgTransactionalPool } from "@chase-sets/event-core-postgres";
import type { PolicyRuntime } from "@chase-sets/platform-policy/runtime";
import type { AccountId, TenantId, UserId } from "@chase-sets/primitives/typed-ids";
import { createAdminWaitlistRoutes, type PublicPresenceApiEnv } from "../api";
import { createWaitlistRuntime } from "../features/waitlist/api/runtime";
import { stableWaitlistSignupId } from "../features/waitlist/domain/common";
import { waitlistEmailPolicy } from "../features/waitlist/domain/email-policy";
import { isSyntheticWaitlistEmail } from "../features/waitlist/domain/synthetic-signup";
import { BETA_WAVE_LAUNCH_POLICY_VALUE } from "../features/waitlist/domain/wave-policy";
import { getWaitlistSignupCount, listWaveAdmissionCandidates } from "../features/waitlist/read-model/queries";
import { module as publicPresenceModule } from "../index";

const adminDatabaseUrl = process.env.TEST_DATABASE_URL;
if (!adminDatabaseUrl && process.env.CI) {
  throw new Error("TEST_DATABASE_URL is required for database-backed tests in CI.");
}
const describeDb = adminDatabaseUrl ? describe : describe.skip;

const context: EventStoreContext = {
  tenantId: "tnt_test" as TenantId,
  audit: { performedByUserId: "usr_operator" as UserId, forAccountId: "acc_test" as AccountId },
};
const openGates = {
  checkoutFailureRatePercent: 0,
  projectionsNearRealTime: true,
  supportWithinSoloOperatorCapacity: true,
};

const releaseCheck = "ops+smoke-production-1-1@chasesets.com";
const releaseChecks = ["ops+smoke@chasesets.com", releaseCheck, "ops+compose-smoke-run-1-1@chasesets.test"];
const lookalike = "devops+smoke@chasesets.com";

describeDb("release check signups on the waitlist", () => {
  let pools: Readonly<Record<"public-presence", PgTransactionalPool>>;
  const pool = () => pools["public-presence"];

  beforeAll(async () => {
    const urls = createMultiContextTestDatabaseUrls(
      adminDatabaseUrl!,
      ["public-presence"],
      "public_presence_waitlist_synthetic",
    );
    await ensureMultiContextTestDatabases(adminDatabaseUrl!, urls);
    pools = createMultiContextTestPools(urls);
  });

  beforeEach(async () => {
    await resetMultiContextTestSchemas(pools);
    await bootstrapContextDatabase(publicPresenceModule, pool());
  });
  afterAll(async () => closeMultiContextTestPools(pools));

  /**
   * Every row below is an ordinary recorded signup, written the way production's existing rows were.
   * The release checks sign up first and refer people, so they would lead every ranking.
   */
  async function waitlist() {
    const { eventStore, readAllEvents } = createInMemoryEventStore();
    let minute = 0;
    const runtime = createWaitlistRuntime({
      eventStore,
      checkpointStore: {} as never,
      db: pool(),
      publicOrigin: "https://public.example.test",
      inTransaction: () => Promise.reject(new Error("no choice is made here")),
      policies: {
        resolvePolicy: async ({ policyKey }: { policyKey: string }) => ({
          value:
            policyKey === waitlistEmailPolicy.policyKey
              ? { postalAddress: "1 Example Street" }
              : BETA_WAVE_LAUNCH_POLICY_VALUE,
          documentId: null,
        }),
      } as unknown as PolicyRuntime,
      now: () => new Date(Date.UTC(2026, 8, 1, 0, minute++)),
    });

    async function signUp(email: string, referrer: string | null = null, utmSource: string | null = null) {
      const { signupId } = await runtime.submitWaitlistSignup(
        {
          email,
          role: "both",
          interests: ["low-sales-fees"],
          games: ["pokemon"],
          hasStoreLink: true,
          storeUrl: "https://shop.example.com/cards",
          inventorySize: "under_100",
          referredBySignupId: referrer && stableWaitlistSignupId(referrer),
          source: {
            pagePath: "/",
            referrer: null,
            utmSource,
            utmMedium: null,
            utmCampaign: null,
            utmContent: null,
            utmTerm: null,
          },
        },
        context,
      );
      return signupId;
    }

    for (const email of releaseChecks) await signUp(email, null, "release-check");
    await signUp("ada@example.com", releaseCheck, "newsletter");
    await signUp("grace@example.com");
    await signUp(lookalike, "grace@example.com");
    await signUp("ops+referred@chasesets.com", "ada@example.com");

    const handlers = runtime.projectors[0]!.handlers;
    for (const event of readAllEvents()) {
      await handlers[event.eventType]?.(toTransportEvent(event));
    }
    return runtime;
  }

  const realEmails = ["ada@example.com", lookalike, "grace@example.com"];

  it("leaves them out of every total, the counter and the admission bar", async () => {
    const runtime = await waitlist();

    expect(await getWaitlistSignupCount(pool())).toBe(3);
    expect(await runtime.getWaitlistMetrics()).toMatchObject({ total_count: 3, both_count: 3 });
    expect(await runtime.getCampaignQualityMetrics()).toMatchObject({
      totalSignups: 3,
      sellerSignupCount: 3,
      qualifiedSellerCount: 3,
      storeLinkCount: 3,
      inventorySizeDistribution: { under_100: 3 },
      qualifiedSellersByGame: { pokemon: 3 },
    });
    expect(await runtime.getWaveOneAdmissionBarStatus()).toMatchObject({ totalSignups: 3, qualifiedSellerCount: 3 });
    const channels = await runtime.getCampaignChannelAttribution();
    expect(channels.map((row) => [row.utm_source, row.signup_count])).toEqual([
      [null, 2],
      ["newsletter", 1],
    ]);
  });

  it("gives them no place in the queue and no say in anyone's referrals", async () => {
    const runtime = await waitlist();
    const summaryOf = (email: string) => runtime.getWaitlistReferralSummary(stableWaitlistSignupId(email));

    // A release check used Ada's link; that is not a referral.
    expect(await summaryOf("ada@example.com")).toMatchObject({ referralCount: 0, totalSignups: 3 });
    expect(await summaryOf("grace@example.com")).toMatchObject({ referralCount: 1, queuePosition: 1 });
    expect(await summaryOf(releaseCheck)).toMatchObject({ queuePosition: null, totalSignups: 3 });
  });

  it("lists real people, and still finds one release check by its whole address", async () => {
    const runtime = await waitlist();

    const everyone = await runtime.listWaitlistSignups({ sort: "referrals" });
    expect(everyone.total).toBe(3);
    expect(everyone.items.map((item) => item.email).sort()).toEqual(realEmails);
    expect(everyone.items.map((item) => [item.email, item.referral_count])).toEqual([
      ["grace@example.com", 1],
      [lookalike, 0],
      ["ada@example.com", 0],
    ]);

    expect(await runtime.listWaitlistSignups({ search: "ops+smoke" })).toMatchObject({
      total: 1,
      items: [{ email: lookalike }],
    });
    expect(await runtime.listWaitlistSignups({ search: ` ${releaseCheck.toUpperCase()} ` })).toMatchObject({
      total: 1,
      items: [{ email: releaseCheck }],
    });
    // The lookalike's address contains this one, and it is somebody else's.
    expect(lookalike).toContain(releaseChecks[0]);
    expect(await runtime.listWaitlistSignups({ search: releaseChecks[0] })).toMatchObject({
      total: 1,
      items: [{ email: releaseChecks[0] }],
    });
  });

  it("exports real people only", async () => {
    const runtime = await waitlist();
    const app = new Hono<PublicPresenceApiEnv>();
    app.use("*", async (c, next) => {
      c.set("actor", {
        sessionId: "ses_test",
        tenantId: "tnt_test",
        userId: "usr_operator",
        accountId: "acc_test",
        membershipId: "mem_test",
        roleKey: "owner",
        permissions: ["public-presence.view"],
      });
      await next();
    });
    app.route("/", createAdminWaitlistRoutes(runtime));

    const response = await app.request("/waitlist/export");
    expect(response.status).toBe(200);
    const [, ...rows] = (await response.text()).split("\n");
    expect(rows.map((row) => row.split(",")[0]!.replaceAll('"', "")).sort()).toEqual(realEmails);
  });

  it("never offers or admits them to a wave", async () => {
    const runtime = await waitlist();

    const candidates = await listWaveAdmissionCandidates(pool(), 2);
    expect(candidates.map((candidate) => [candidate.queuePosition, candidate.email]).sort()).toEqual([
      [1, "grace@example.com"],
      [2, "ada@example.com"],
      [3, lookalike],
    ]);
    expect(await runtime.admitWave({ waveNumber: 2, ...openGates }, context)).toMatchObject({ admittedCount: 3 });

    await expect(
      runtime.commandHandler({
        streamId: `public-presence.waitlist-signup-${stableWaitlistSignupId(releaseCheck)}`,
        command: {
          type: "AdmitWaitlistSignup",
          waveNumber: 2,
          invitationId: "wvi_2_check",
          admittedAt: "2026-09-02T00:00:00.000Z",
        },
        context,
      }),
    ).rejects.toThrow("release check");
  });

  it("decides the same in PostgreSQL as in the domain", async () => {
    const emails = [
      ...releaseChecks,
      ...realEmails,
      "ops@chasesets.com",
      "opsxsmoke@chasesets.com",
      "ops+smoke@chasesets.com.example.com",
      "ops+smoke@mail.chasesets.com",
      "ops+smoke@chasesetsxcom",
      "ops+smoke@chasesets.test.example",
      "ops+@chasesets.com",
    ];
    for (const [index, email] of emails.entries()) {
      await pool().query(
        `INSERT INTO public_presence_waitlist_signups
           (signup_id, email, role, email_consent_accepted_at, page_path, submitted_at, updated_at)
         VALUES ($1, $2, 'buy', now(), '/', now(), now())`,
        [`wls_${index}`, email],
      );
    }

    const candidates = await listWaveAdmissionCandidates(pool(), 1);
    expect(candidates.map((candidate) => candidate.email).sort()).toEqual(
      emails.filter((email) => !isSyntheticWaitlistEmail(email)).sort(),
    );
  });
});
