import { resolveRolePermissions, type AuthenticatedApiEnv } from "@chase-sets/auth-context";
import { bootstrapContextDatabase } from "@chase-sets/bounded-context-runtime";
import {
  closeMultiContextTestPools,
  createMultiContextTestDatabaseUrls,
  createMultiContextTestPools,
  ensureMultiContextTestDatabases,
  resetMultiContextTestSchemas,
} from "@chase-sets/bounded-context-runtime/test-support";
import type { PgTransactionalPool } from "@chase-sets/event-core-postgres";
import { toTransportEvent } from "@chase-sets/event-core/transport";
import { Hono } from "hono";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { buildCustomerFeedbackApi } from "../../../api";
import { module as customerFeedbackModule } from "../../../index";
import { csatInvitationStreamId } from "../../csat/api/runtime";
import { transactionalCsatV1 } from "../../csat/domain/survey";
import { buildCsatInvitationProjectionHandlers } from "../../csat/read-model/projection";

const adminDatabaseUrl = process.env.TEST_DATABASE_URL;
if (!adminDatabaseUrl && process.env.CI) {
  throw new Error("TEST_DATABASE_URL is required for database-backed tests in CI.");
}
const describeDb = adminDatabaseUrl ? describe : describe.skip;

describeDb("feedback privacy routes for a platform administrator", { timeout: 30_000 }, () => {
  let pools: Readonly<Record<"customer-feedback", PgTransactionalPool>>;
  beforeAll(async () => {
    const urls = createMultiContextTestDatabaseUrls(
      adminDatabaseUrl!,
      ["customer-feedback"],
      "customer_feedback_privacy_routes",
    );
    await ensureMultiContextTestDatabases(adminDatabaseUrl!, urls);
    pools = createMultiContextTestPools(urls);
  });
  beforeEach(async () => {
    await resetMultiContextTestSchemas(pools);
    await bootstrapContextDatabase(customerFeedbackModule, pools["customer-feedback"]);
  });
  afterAll(async () => {
    if (pools) await closeMultiContextTestPools(pools);
  });

  it("reads, holds, releases and redacts a response, and lists each step in the audit", async () => {
    const pool = pools["customer-feedback"];
    const services = customerFeedbackModule.createServices(pool, {});
    const streamId = csatInvitationStreamId("checkout", "checkout.completed:chk_source");
    const handlers = buildCsatInvitationProjectionHandlers(pool);
    let projected = 0;
    const project = async () => {
      for (const event of await services.eventStore.readStream({ streamId })) {
        if (event.streamVersion <= projected) continue;
        await handlers[event.eventType]?.(toTransportEvent(event));
        projected = event.streamVersion;
      }
    };
    const context = {
      tenantId: "tnt_test" as never,
      audit: { performedByUserId: "usr_buyer" as never, forAccountId: "acc_subject" as never },
    };
    const issued = await services.invitations.issueFromOutcomeFact(
      {
        fact: {
          factSchemaVersion: 1,
          outcomeCode: "checkout.completed",
          sourceContext: "checkout",
          subjectAccountId: "acc_subject",
          subjectKind: "buyer",
          subject: { entityType: "checkout-session", entityId: "chk_source" },
          outcomeOccurredAt: "2026-07-13T10:00:00.000Z",
          idempotencyKey: "checkout.completed:chk_source",
        },
        policy: {
          policySchemaVersion: 1,
          policyId: "checkout-csat.v1",
          outcomeCode: "checkout.completed",
          surveyVersion: transactionalCsatV1.id,
          issuanceEnabled: true,
          sampleRate: 1,
          cohortKey: "checkout-completion",
          perSubjectCooldown: "P30D",
          invitationTtl: "P7D",
          dependsOnBetaCohorts: false,
        },
        subjectEligible: true,
        consentAllowed: true,
        trafficKind: "customer",
        evaluatedAt: "2026-07-13T12:00:00.000Z",
      },
      context,
    );
    await project();
    const subject = { publicReference: issued.publicReference!, subjectAccountId: "acc_subject" };
    await services.invitations.recordPresentation({ ...subject, presentedAt: "2026-07-14T00:00:00.000Z" }, context);
    await project();
    await services.invitations.recordSubmission(
      {
        ...subject,
        rating: 2,
        comment: "My address is 1 Main St.",
        followUpConsent: false,
        followUpConsentVersion: "follow-up-consent.v1",
        followUpConsentAt: null,
        submissionIdempotencyKey: "submit-01",
        submittedAt: "2026-07-14T00:02:00.000Z",
      },
      context,
    );
    await project();

    type Answer = Readonly<{
      response: { comment: string | null };
      hold: { holdId: string };
      state: string;
      items: readonly Record<string, unknown>[];
    }>;
    const app = new Hono<AuthenticatedApiEnv>();
    app.use("*", async (c, next) => {
      c.set("actor", {
        sessionId: "ses_1",
        tenantId: "tnt_test",
        userId: "usr_admin",
        accountId: "acc_platform",
        membershipId: "mem_1",
        roleKey: "platform-admin",
        permissions: resolveRolePermissions("platform-admin"),
      });
      await next();
    });
    app.route("/", buildCustomerFeedbackApi(services));
    const response = `/privacy/responses/${issued.invitationId}`;
    const get = async (path: string) => {
      const answer = await app.request(path);
      expect(answer.status).toBe(200);
      return (await answer.json()) as Answer;
    };
    const post = async (path: string, body: object, status: number) => {
      const answer = await app.request(path, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      expect(answer.status).toBe(status);
      const json = (await answer.json()) as Answer;
      await project();
      return json;
    };

    expect((await get(response)).response.comment).toBe("My address is 1 Main St.");
    const { hold } = await post(`${response}/holds`, { reason: "legal-request" }, 201);
    expect(hold).toMatchObject({ reason: "legal-request", releasedAt: null });
    const redaction = { scope: "all-sensitive", reason: "privacy-request", idempotencyKey: "redact-1" };
    const refusal = (code: string) => ({ error: { code } });
    expect(await post(`${response}/redactions`, redaction, 409)).toMatchObject(refusal("privacy_hold_active"));
    expect(await post(`${response}/holds`, { reason: "other-request" }, 409)).toMatchObject(
      refusal("privacy_hold_active"),
    );
    expect(await post(`${response}/holds/cfhold_other/release`, { reason: "request-closed" }, 409)).toMatchObject(
      refusal("privacy_hold_mismatch"),
    );
    expect(await post("/privacy/responses/csatinv_unknown/redactions", redaction, 404)).toMatchObject(
      refusal("not_found"),
    );
    await post(`${response}/holds/${hold.holdId}/release`, { reason: "request-closed" }, 200);
    await post(`${response}/redactions`, redaction, 200);
    expect((await get(response)).response.comment).toBeNull();
    expect(await post("/privacy/retention/runs", { mode: "preview" }, 200)).toMatchObject({ state: "completed" });

    const { items } = await get(`/privacy/audit?invitationId=${issued.invitationId}`);
    expect(items.map((item) => item.capability).sort()).toEqual([
      "manage-feedback-holds",
      "manage-feedback-holds",
      "redact-feedback",
      "view-comments",
      "view-comments",
    ]);
    expect(items.every((item) => item.actor_id === "usr_admin")).toBe(true);
    expect(JSON.stringify(items)).not.toContain("Main St");
  });
});
