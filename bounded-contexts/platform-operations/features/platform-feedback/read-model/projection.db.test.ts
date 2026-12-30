import { Hono } from "hono";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  composeModuleSchemaSql,
  createProjectionAwarePool,
  createSubscriptionRunner,
} from "@chase-sets/bounded-context-runtime";
import {
  closeMultiContextTestPools,
  createMultiContextTestDatabaseUrls,
  createMultiContextTestPools,
  ensureMultiContextTestDatabases,
  resetMultiContextTestSchemas,
} from "@chase-sets/bounded-context-runtime/test-support";
import { createPostgresEventStore } from "@chase-sets/event-core-postgres";
import { realtimeOutboxSchemaSql } from "@chase-sets/platform-runtime/realtime";
import { module as platformOperations } from "../../../index";
import { registerPlatformFeedbackOperatorRoutes, type ExperienceApiEnv } from "../api/http";
import { createPlatformFeedbackRuntime } from "../api/runtime";
import { listPlatformFeedbackForExport } from "./queries";
import { platformFeedbackSchemaSql } from "./schema";

const baseUrl = process.env.TEST_DATABASE_URL;
if (!baseUrl && process.env.CI) throw new Error("TEST_DATABASE_URL is required for platform feedback DB tests.");
const describeDb = baseUrl ? describe : describe.skip;

const context = {
  tenantId: "tnt_test" as never,
  audit: { performedByUserId: "usr_test" as never, forAccountId: "acc_test" as never },
};
const submission = {
  userId: "usr_test",
  accountId: "acc_test",
  rating: 4,
  topic: "selling-inventory" as const,
  comment: "First",
  followUpConsent: false,
  workflow: "listing-publish" as const,
  sourceRoutePath: "/account/listings/lst_1",
  relatedEntities: [{ type: "listing", id: "lst_1" }],
};

describeDb("platform feedback about one thing", () => {
  it("exports every feedback the filters name, newest first", async () => {
    await db().query(
      `INSERT INTO experience_platform_feedback_pages
         (feedback_id, user_id, account_id, rating, topic, workflow, source_route_path, status, submitted_at, updated_at)
       SELECT 'pfb_' || lpad(n::text, 4, '0'), 'usr_test', 'acc_test', 4, 'ease-of-use', 'listing-publish', '/',
              CASE WHEN n = 1 THEN 'archived' ELSE 'new' END, now() + n * interval '1 minute', now()
       FROM generate_series(1, 501) AS n`,
    );
    const app = new Hono<ExperienceApiEnv>();
    app.use("*", async (c, next) => {
      c.set("actor", { userId: "usr_staff", permissions: ["platform-feedback.export"] } as never);
      await next();
    });
    registerPlatformFeedbackOperatorRoutes(app, feedback());
    const exported = async (query: string) =>
      (await (await app.request(`/export${query}`)).text())
        .split("\n")
        .slice(1)
        .map((line) => /pfb_\d+/.exec(line)![0]);

    const all = await exported("");
    expect(all).toHaveLength(501);
    expect(new Set(all).size).toBe(501);
    expect([all[0], all.at(-1)]).toEqual(["pfb_0501", "pfb_0001"]);
    expect(await exported("?status=new")).toHaveLength(500);

    const cut = await listPlatformFeedbackForExport(db(), {}, 500);
    expect([cut.hasMore, cut.items.length, cut.items.at(-1)!.feedback_id]).toEqual([true, 500, "pfb_0002"]);
    expect((await listPlatformFeedbackForExport(db(), {}, 501)).hasMore).toBe(false);
  });

  let pools: ReturnType<typeof createMultiContextTestPools<"platform-operations">>;
  beforeAll(async () => {
    const urls = createMultiContextTestDatabaseUrls(baseUrl!, ["platform-operations"], "platform_feedback_once");
    await ensureMultiContextTestDatabases(baseUrl!, urls);
    pools = createMultiContextTestPools(urls);
  });
  beforeEach(async () => {
    await resetMultiContextTestSchemas(pools);
    await db().query(
      composeModuleSchemaSql({ schemaSql: [platformFeedbackSchemaSql, realtimeOutboxSchemaSql].join("\n\n") }),
    );
  });
  afterAll(async () => {
    if (pools) await closeMultiContextTestPools(pools);
  });

  const db = () => pools["platform-operations"];
  const store = () => createPostgresEventStore({ pool: db() });
  const feedback = () =>
    createPlatformFeedbackRuntime({ eventStore: store(), checkpointStore: undefined as never, db: db() });

  async function readIntoPage() {
    const services = platformOperations.createServices(createProjectionAwarePool(db()), {});
    const set = platformOperations.projectionHandlerSets!(services).find(
      ({ projectionName }) => projectionName === "experience-platform-feedback-projection",
    )!;
    await createSubscriptionRunner("platform-operations", db(), db(), {
      subscriptionName: "platform-operations.experience-platform-feedback-projection",
      handlerKind: "projection",
      sourceContextName: "platform-operations",
      projectionName: set.projectionName,
      subscriptionVersion: 1,
      handlers: set.handlers,
      eventTypes: set.eventTypes,
      streamPrefixes: set.streamPrefixes,
      errorPolicy: set.errorPolicy,
      order: 0,
    }).runOnce();
  }
  const page = async () =>
    (
      await db().query<{ feedback_id: string; comment: string; status: string; notes: number }>(
        `SELECT feedback_id, comment, status, jsonb_array_length(operator_notes) AS notes
         FROM experience_platform_feedback_pages ORDER BY feedback_id`,
      )
    ).rows;
  const blocked = async () =>
    (await db().query<{ stream_id: string }>("SELECT stream_id FROM event_projection_blocked_streams")).rows;
  const stored = async () =>
    (await store().readAll({ afterGlobalPosition: "0" as never, limit: 100 })).map((event) => event.eventType);

  /** An event as a release before this one stored it, under an id of its own. */
  const storeEvent = (feedbackId: string, eventType: string, payload: Record<string, unknown>) =>
    store().appendToStream({
      streamId: `platform-operations.platform-feedback-${feedbackId}`,
      expectedVersion: "any",
      context,
      events: [{ eventType, payload: { feedbackId, ...payload } as never }],
    });
  const storeSubmission = (feedbackId: string, comment: string, data: Record<string, unknown> = {}) =>
    storeEvent(feedbackId, "experience.platform-feedback.submitted", {
      ...submission,
      comment,
      relatedEntityKey: "listing:lst_1",
      submittedAt: "2026-12-01T00:00:00.000Z",
      ...data,
    });

  it("keeps the first of two stored submissions and goes on reading", async () => {
    await storeSubmission("pfb_2", "First");
    await storeSubmission("pfb_1", "Second");
    await storeEvent("pfb_1", "experience.platform-feedback.reviewed", {
      reviewedByUserId: "usr_operator",
      reviewedAt: "2026-12-02T00:00:00.000Z",
    });
    await storeSubmission("pfb_3", "About another", { relatedEntityKey: "listing:lst_2" });
    await storeSubmission("pfb_4", "By another", { accountId: "acc_other" });
    await storeSubmission("pfb_5", "About nothing", { relatedEntities: [], relatedEntityKey: null });
    await storeSubmission("pfb_6", "About nothing too", { relatedEntities: [], relatedEntityKey: null });

    await readIntoPage();

    expect(await blocked()).toEqual([]);
    const read = [
      { feedback_id: "pfb_2", comment: "First", status: "new", notes: 0 },
      { feedback_id: "pfb_3", comment: "About another", status: "new", notes: 0 },
      { feedback_id: "pfb_4", comment: "By another", status: "new", notes: 0 },
      { feedback_id: "pfb_5", comment: "About nothing", status: "new", notes: 0 },
      { feedback_id: "pfb_6", comment: "About nothing too", status: "new", notes: 0 },
    ];
    expect(await page()).toEqual(read);

    // A replay reads the same events again over the rows it kept.
    await db().query("DELETE FROM event_subscription_checkpoints");
    await db().query("DELETE FROM event_subscription_applications");
    await readIntoPage();
    expect(await blocked()).toEqual([]);
    expect(await page()).toEqual(read);
  });

  it("refuses a second submission before the page has the first", async () => {
    const first = await feedback().submitPlatformFeedback(submission, context);
    await expect(
      feedback().submitPlatformFeedback({ ...submission, comment: "Second" }, context),
    ).rejects.toMatchObject({
      name: "ExperienceDomainError",
      message: expect.stringContaining("Platform feedback has already been submitted"),
    });
    expect(first.feedbackId).toMatch(/^pfb_[0-7][0-9A-HJKMNP-TV-Z]{25}$/);
    expect(await stored()).toEqual(["experience.platform-feedback.submitted"]);

    await feedback().submitPlatformFeedback({ ...submission, workflow: "listing-update" }, context);
    await feedback().submitPlatformFeedback(
      { ...submission, relatedEntities: [{ type: "listing", id: "lst_2" }] },
      context,
    );
    await feedback().submitPlatformFeedback({ ...submission, accountId: "acc_other" }, context);
    await readIntoPage();
    expect(await blocked()).toEqual([]);
    expect(await page()).toHaveLength(4);
  });

  it("stores one of several submissions sent at the same moment", async () => {
    const results = await Promise.allSettled(
      ["A", "B", "C", "D"].map((comment) => feedback().submitPlatformFeedback({ ...submission, comment }, context)),
    );
    expect(results.filter(({ status }) => status === "fulfilled")).toHaveLength(1);
    for (const result of results)
      if (result.status === "rejected")
        expect(result.reason).toMatchObject({
          message: expect.stringContaining("Platform feedback has already been submitted"),
        });
    expect(await stored()).toEqual(["experience.platform-feedback.submitted"]);
  });

  it("changes nothing in bulk when one of the feedbacks does not exist", async () => {
    await storeSubmission("pfb_1", "First");
    await readIntoPage();
    await expect(feedback().bulkMarkReviewed(["pfb_1", "pfb_none"], "usr_operator", context)).rejects.toThrow(
      "Platform feedback not found. Nothing was changed.",
    );
    expect(await stored()).toEqual(["experience.platform-feedback.submitted"]);
  });

  it("goes on in bulk past feedback archived since the page was read", async () => {
    await storeSubmission("pfb_1", "First");
    await storeSubmission("pfb_2", "Another", { relatedEntityKey: "listing:lst_2" });
    await readIntoPage();
    await feedback().archive("pfb_1", "usr_operator", context);
    await expect(feedback().bulkMarkReviewed(["pfb_1", "pfb_2"], "usr_operator", context)).resolves.toEqual({
      action: "reviewed",
      updated: 1,
      skipped: 1,
      items: [{ feedbackId: "pfb_2", version: 2 }],
    });
  });
});
