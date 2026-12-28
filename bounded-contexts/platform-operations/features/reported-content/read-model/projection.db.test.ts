import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  composeModuleSchemaSql,
  createProjectionAwarePool,
  createSubscriptionRunner,
  rebuildProjectionGroup,
  resolveModuleProjectionGroups,
} from "@chase-sets/bounded-context-runtime";
import { createPostgresEventStore, type PgQueryable } from "@chase-sets/event-core-postgres";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import { buildTransportEvent } from "@chase-sets/event-core/test-support";
import { realtimeOutboxSchemaSql } from "@chase-sets/platform-runtime/realtime";
import { createProjectionGroupWorkerRunner } from "@chase-sets/platform-runtime/worker";
import type { JsonObject } from "@chase-sets/primitives/json";
import {
  closeMultiContextTestPools,
  createMultiContextTestDatabaseUrls,
  createMultiContextTestPools,
  ensureMultiContextTestDatabases,
  resetMultiContextTestSchemas,
} from "@chase-sets/bounded-context-runtime/test-support";
import { module as platformOperations } from "../../../index";
import { reportedContentSchemaSql } from "./schema";
import {
  buildIdentityReportedContentProjectionHandlers,
  buildMarketplaceReportedContentProjectionHandlers,
  buildPlatformOperationsReportedContentProjectionHandlers,
} from "./projection";

function buildReportedContentProjectionHandlers(db: PgQueryable) {
  return {
    ...buildMarketplaceReportedContentProjectionHandlers(db),
    ...buildPlatformOperationsReportedContentProjectionHandlers(db),
  };
}

const databaseBaseUrl = process.env.TEST_DATABASE_URL;
if (!databaseBaseUrl && process.env.CI)
  throw new Error("TEST_DATABASE_URL is required for reported content DB tests in CI.");
const describeDb = databaseBaseUrl ? describe : describe.skip;
const at = "2026-07-07T00:02:00.000Z";
const owner = "acc_01ARZ3NDEKTSV4RRFFQ69G5FAV";
const listingEnforcement = {
  version: 1,
  listingEnforcementActionId: "lea_01ARZ3NDEKTSV4RRFFQ69G5FAV",
  accountId: owner,
  source: "operator-unlist",
  sourceActionId: "rca_01ARZ3NDEKTSV4RRFFQ69G5FAV",
  occurredAt: at,
};
function event(type: string, data: Record<string, unknown>, streamId = "marketplace.listing-lst_1") {
  return buildTransportEvent(type, data, {
    id: "evt_removal",
    streamId,
    globalPosition: "1",
    tenantId: "tnt_test",
    audit: { performedByUserId: "usr_ops", forAccountId: owner },
    timing: { occurredAt: at, recordedAt: "2026-07-07T00:10:00.000Z" },
  });
}

describeDb("reported content removal SQL", () => {
  let pools: ReturnType<typeof createMultiContextTestPools<"platform-operations">>;
  beforeAll(async () => {
    const urls = createMultiContextTestDatabaseUrls(
      databaseBaseUrl!,
      ["platform-operations"],
      "reported_content_removal",
    );
    await ensureMultiContextTestDatabases(databaseBaseUrl!, urls);
    pools = createMultiContextTestPools(urls);
  });
  beforeEach(async () => {
    await resetMultiContextTestSchemas(pools);
    await pools["platform-operations"].query(reportedContentSchemaSql);
    await pools["platform-operations"].query(
      `INSERT INTO platform_operations_reported_content_queue_pages
       (target_type, target_id, target_owner_account_id, status, report_count, reasons, reports,
        first_reported_at, last_reported_at, updated_at, auto_unlisted_at, auto_unlist_report_id, auto_unlist_threshold)
       VALUES ('listing', 'lst_1', $1, 'needs-review', 2, '[{"reason":"other","count":2}]', '[{"reportId":"rpt_existing"}]', $2, $2, $2, $2, 'rpt_previous', 3),
              ('listing', 'lst_2', 'acc_other', 'needs-review', 1, '[]', '[]', $2, $2, $2, NULL, NULL, NULL),
              ('review', 'lst_1', 'acc_review', 'needs-review', 1, '[]', '[]', $2, $2, $2, NULL, NULL, NULL)`,
      [owner, "2026-07-07T00:00:00.000Z"],
    );
  });
  afterAll(async () => {
    if (pools) await closeMultiContextTestPools(pools);
  });
  const snapshot = async () =>
    (
      await pools["platform-operations"].query(
        `SELECT target_type, target_id, target_owner_account_id, status, report_count, reasons, reports,
          first_reported_at, last_reported_at, auto_unlisted_at, auto_unlist_report_id, auto_unlist_threshold,
          last_action, last_action_at, last_action_note, last_action_by_user_id, updated_at
          FROM platform_operations_reported_content_queue_pages ORDER BY target_type, target_id`,
      )
    ).rows;

  it("operator removal alone sets manual visibility and preserves newer update time and provenance", async () => {
    await pools["platform-operations"].query(
      `UPDATE platform_operations_reported_content_queue_pages
       SET updated_at = $1
       WHERE target_type = 'listing' AND target_id = 'lst_1'`,
      ["2026-07-07T00:05:00.000Z"],
    );
    const before = await snapshot();
    expect(before[0]).toMatchObject({
      status: "needs-review",
      updated_at: new Date("2026-07-07T00:05:00.000Z"),
      last_action: null,
      last_action_at: null,
      last_action_note: null,
      last_action_by_user_id: null,
      auto_unlisted_at: new Date("2026-07-07T00:00:00.000Z"),
      auto_unlist_report_id: "rpt_previous",
      auto_unlist_threshold: 3,
    });

    await buildMarketplaceReportedContentProjectionHandlers(pools["platform-operations"])[
      "marketplace.listing.operator-unlisted"
    ]!(event("marketplace.listing.operator-unlisted", { listingEnforcement }));

    expect(await snapshot()).toEqual([{ ...before[0], status: "manually-unlisted" }, before[1], before[2]]);
  });

  it.each(["audit-first", "removal-first"])(
    "operator removal matches automatic visibility: %s real SQL",
    async (order) => {
      const handlers = buildReportedContentProjectionHandlers(pools["platform-operations"]);
      const before = await snapshot();
      const remove = () =>
        handlers["marketplace.listing.operator-unlisted"]!(
          event("marketplace.listing.operator-unlisted", { listingEnforcement }),
        );
      const audit = () =>
        handlers["platform-operations.reported-content.action-recorded"]!(
          event("platform-operations.reported-content.action-recorded", {
            actionId: "rca_01ARZ3NDEKTSV4RRFFQ69G5FAV",
            targetType: "listing",
            targetId: "lst_1",
            action: "unlist",
            recordedAt: at,
            operatorUserId: "usr_ops",
            note: "Original provenance",
          }),
        );
      if (order === "audit-first") {
        await audit();
        await remove();
      } else {
        await remove();
        await audit();
      }
      expect(await snapshot()).toEqual([
        {
          ...before[0],
          status: "manually-unlisted",
          last_action: "unlist",
          last_action_at: new Date(at),
          last_action_note: "Original provenance",
          last_action_by_user_id: "usr_ops",
          updated_at: new Date(at),
        },
        before[1],
        before[2],
      ]);
    },
  );

  it.each(["dismiss", "contact-seller"])(
    "delayed operator removal preserves newer %s at enforcement instant",
    async (action) => {
      const handlers = buildReportedContentProjectionHandlers(pools["platform-operations"]);
      await handlers["platform-operations.reported-content.action-recorded"]!(
        event("platform-operations.reported-content.action-recorded", {
          actionId: "rca_01ARZ3NDEKTSV4RRFFQ69G5FAW",
          targetType: "listing",
          targetId: "lst_1",
          action,
          recordedAt: "2026-07-07T00:03:00.000Z",
          operatorUserId: "usr_new",
          note: "Newer provenance",
        }),
      );
      const before = await snapshot();
      await handlers["marketplace.listing.operator-unlisted"]!(
        event("marketplace.listing.operator-unlisted", { listingEnforcement }),
      );
      expect(await snapshot()).toEqual(before);
    },
  );

  it("absent listing removal never creates a report or changes another source row", async () => {
    const before = await snapshot();
    await buildReportedContentProjectionHandlers(pools["platform-operations"])[
      "marketplace.listing.operator-unlisted"
    ]!(event("marketplace.listing.operator-unlisted", { listingEnforcement }, "marketplace.listing-absent"));
    expect(await snapshot()).toEqual(before);
  });
});

describeDb("reported content queue group", () => {
  const projection = "reported-content-queue-projection";
  const contexts = ["identity", "marketplace", "platform-operations"] as const;
  const minute = (value: number) => `2026-07-07T00:0${value}:00.000Z`;
  let minted = 0;
  const mint = (prefix: string) => `${prefix}_01ARZ3NDEKTSV4RRFFQ69${String(++minted).padStart(5, "0")}`;
  let pools: ReturnType<typeof createMultiContextTestPools<(typeof contexts)[number]>>;
  beforeAll(async () => {
    const urls = createMultiContextTestDatabaseUrls(databaseBaseUrl!, contexts, "reported_content_group");
    await ensureMultiContextTestDatabases(databaseBaseUrl!, urls);
    pools = createMultiContextTestPools(urls);
  });
  beforeEach(async () => {
    await resetMultiContextTestSchemas(pools);
    for (const source of ["identity", "marketplace"] as const)
      await pools[source].query(composeModuleSchemaSql({ schemaSql: "" }));
    await pools["platform-operations"].query(
      composeModuleSchemaSql({ schemaSql: [reportedContentSchemaSql, realtimeOutboxSchemaSql].join("\n\n") }),
    );
  });
  afterAll(async () => {
    if (pools) await closeMultiContextTestPools(pools);
  });

  const profileReport = (more: JsonObject = {}): JsonObject => ({
    version: 1,
    reportId: mint("rpt"),
    targetType: "account-profile",
    targetId: owner,
    reporterAccountId: "acc_01ARZ3NDEKTSV4RRFFQ69G5FAW",
    reason: "other",
    details: null,
    submittedAt: minute(3),
    ...more,
  });
  const listingReport = (targetId: string, more: JsonObject = {}): JsonObject => ({
    reportId: mint("rpt"),
    targetType: "listing",
    targetId,
    targetOwnerAccountId: null,
    reporterKind: "visitor",
    reporterKey: "visitor:1",
    reporterAccountId: null,
    reporterUserId: null,
    reason: "other",
    details: null,
    sourceRoutePath: `/items/${targetId}`,
    submittedAt: minute(3),
    ...more,
  });
  const decision = (targetType: string, targetId: string, action: string, recordedAt: string): JsonObject => ({
    actionId: mint("rca"),
    targetType,
    targetId,
    action,
    note: "seen",
    operatorUserId: "usr_ops",
    recordedAt,
  });
  const append = (source: (typeof contexts)[number], streamId: string, eventType: string, payload: JsonObject) =>
    createPostgresEventStore({ pool: pools[source] }).appendToStream({
      streamId,
      expectedVersion: "any",
      context: {
        tenantId: "tnt_test",
        audit: { performedByUserId: "usr_ops", forAccountId: owner },
      } as EventStoreContext,
      events: [{ eventType, payload }],
    });

  // The group as the worker builds it from the manifest, each subscription reading its own source.
  function queueGroup() {
    const target = pools["platform-operations"];
    const services = platformOperations.createServices(createProjectionAwarePool(target), {});
    const runners = platformOperations.buildSubscriptions!(services)
      .filter((subscription) => subscription.projectionName === projection)
      .map((subscription) =>
        createSubscriptionRunner(
          "platform-operations",
          target,
          pools[subscription.sourceContextName as (typeof contexts)[number]],
          subscription,
        ),
      );
    return resolveModuleProjectionGroups(
      [
        {
          contextName: "platform-operations",
          pool: target,
          services,
          projectionHandlerSets: [],
          module: {
            ...platformOperations,
            eventSubscriptions: platformOperations.eventSubscriptions?.filter((s) => s.projectionName === projection),
            buildProjectionGroups: () =>
              (platformOperations.projectionGroups ?? []).filter((g) => g.projectionName === projection),
          },
        },
      ],
      runners,
    ).find((group) => group.projectionName === projection)!;
  }

  it.each(["identity", "marketplace"] as const)(
    "a blocked %s report does not hold back staff decisions on other targets",
    async (source) => {
      const group = queueGroup();
      await rebuildProjectionGroup(group);
      // The readers refuse both: an account cannot report itself, and a report has no such member.
      if (source === "identity")
        await append(
          "identity",
          `identity.account-profile-${owner}`,
          "identity.account-profile.report-submitted",
          profileReport({ reporterAccountId: owner }),
        );
      else
        await append(
          "marketplace",
          "marketplace.report-blocked",
          "marketplace.report.submitted",
          listingReport("lst_blocked", { unknown: null }),
        );
      for (const listing of ["lst_acknowledged", "lst_dismissed"])
        await append(
          "marketplace",
          `marketplace.report-${listing}`,
          "marketplace.report.submitted",
          listingReport(listing),
        );
      await append(
        "platform-operations",
        "platform-operations.reported-content-listing-lst_acknowledged",
        "platform-operations.reported-content.acknowledged",
        {
          targetType: "listing",
          targetId: "lst_acknowledged",
          startedAt: minute(3),
          acknowledgedAt: minute(4),
          operatorUserId: "usr_ops",
        },
      );
      await append(
        "platform-operations",
        "platform-operations.reported-content-listing-lst_dismissed",
        "platform-operations.reported-content.action-recorded",
        decision("listing", "lst_dismissed", "dismiss", minute(4)),
      );

      expect(await createProjectionGroupWorkerRunner(group).runOnce()).toMatchObject({
        state: "degraded",
        blockedStreams: 1,
      });
      const { rows } = await pools["platform-operations"].query(
        `SELECT target_id, status, report_count, response_open, acknowledged_at
         FROM platform_operations_reported_content_queue_pages ORDER BY target_id`,
      );
      expect(rows).toEqual([
        {
          target_id: "lst_acknowledged",
          status: "needs-review",
          report_count: 1,
          response_open: true,
          acknowledged_at: new Date(minute(4)),
        },
        {
          target_id: "lst_dismissed",
          status: "dismissed",
          report_count: 1,
          response_open: false,
          acknowledged_at: null,
        },
      ]);
    },
  );

  it("counts an owner's earlier decisions when two subscriptions report that owner at the same time", async () => {
    const db = pools["platform-operations"];
    const handlers = (client: PgQueryable) => ({
      ...buildIdentityReportedContentProjectionHandlers(client),
      ...buildReportedContentProjectionHandlers(client),
    });
    // Decisions that arrive before the profile's report: their page does not name its owner yet.
    for (const recordedAt of [minute(1), minute(2)])
      await handlers(db)["platform-operations.reported-content.action-recorded"]!(
        event(
          "platform-operations.reported-content.action-recorded",
          decision("account-profile", owner, "contact-account", recordedAt),
        ),
      );
    const identity = await db.connect();
    const marketplace = await db.connect();
    try {
      await identity.query("BEGIN");
      await marketplace.query("BEGIN");
      await handlers(identity)["identity.account-profile.report-submitted"]!(
        event("identity.account-profile.report-submitted", profileReport()),
      );
      const listing = (async () => {
        await handlers(marketplace)["marketplace.report.submitted"]!(
          event("marketplace.report.submitted", listingReport("lst_1", { targetOwnerAccountId: owner })),
        );
        await marketplace.query("COMMIT");
      })();
      // Long enough for the listing's report to finish when nothing makes it wait for the profile's.
      await Promise.race([listing, new Promise((resolve) => setTimeout(resolve, 250))]);
      await identity.query("COMMIT");
      await listing;
    } finally {
      identity.release();
      marketplace.release();
    }
    const { rows } = await db.query(
      "SELECT target_type, severity FROM platform_operations_reported_content_queue_pages ORDER BY target_type",
    );
    expect(rows).toEqual([
      { target_type: "account-profile", severity: "high" },
      { target_type: "listing", severity: "high" },
    ]);
  });
});
