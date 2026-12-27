import { describe, expect, it } from "vitest";
import { countEventsWithPrefix, loadSubscriptionCheckpoint } from "@chase-sets/bounded-context-runtime";
import { seedApiHostIfEmpty } from "@chase-sets/platform-runtime/api";
import { apiContextRegistry } from "../src/context-registry";
import { createPlatformApiBootstrapTestHarness } from "./bootstrap-db-test-support";
import {
  allContextEventCounts,
  assignAuthoritativeSeedResumeState,
  contextEventCount,
  createHost,
  expectCompletedBootCaseEntry,
  HOST_NAME,
  invokeConvertedSeeds,
  paymentStreamEventCounts,
  paymentStreamEventTypes,
  payoutsMissingFromStreams,
  poolFor,
  pools,
  PREDECESSOR_REAUTHOR_ERROR,
  predecessorEmptyProjectionSeedDecision,
  prepareCompletedBoot,
  replaceResolvedSeedRequestWithCancelled,
  requiredDraftListingId,
  requirePlatformOperationsContext,
  resolvedSeedSupportRequestId,
  seedActorContext,
  seededPayoutIds,
  seedingModules,
  seedOptions,
  SETTLEMENT_PAYOUT_PROJECTION_NAME,
  settlementPaymentSourceRows,
  settlementPayoutCheckpointKey,
  settlementPayoutPageIds,
  settlementSeedCompletedPayoutId,
  settlementSeedPrerequisitePaymentId,
  summarizeStates,
  supportRequestServices,
  supportRequestStreamEventTypes,
  unloggedGuardProjectionFixture,
  withLaggingSettlementPayoutProjection,
} from "./authoritative-seed-resume-test-support";

/**
 * Recovery truth for the authoritative seed-resume partition: every case damages
 * or advances the state a completed scenario-seed boot leaves, and proves what
 * the seeds then do. That boot is setup here, so it runs once and each case
 * starts on its own copy of the databases. A case about the boot itself belongs
 * in the core or reconciliation partition.
 */
createPlatformApiBootstrapTestHarness(
  "platform_api_authoritative_seed_resume_recovery",
  assignAuthoritativeSeedResumeState,
  { prepareCaseState: prepareCompletedBoot },
);

describe("authoritative seed resume", () => {
  it("keeps a cancelled resolution-bearing seed request incomplete and does not silently repair it", async () => {
    await expectCompletedBootCaseEntry("cancelled seed request control");

    const runtime = createHost();
    const context = requirePlatformOperationsContext(runtime);
    await replaceResolvedSeedRequestWithCancelled(supportRequestServices(context));
    const supportRequestId = resolvedSeedSupportRequestId;
    const cancelledTypes = await supportRequestStreamEventTypes(supportRequestId);
    expect(cancelledTypes.at(-1)).toBe("support.support-request.cancelled");

    const beforeReconciliationEventCount = await contextEventCount("platform-operations");
    const beforeReconciliationReports = await context.module.inspectSeedState!(context.pool);
    expect(beforeReconciliationReports).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: supportRequestId,
          kind: "draft",
          status: "cancelled",
        }),
      ]),
    );

    await expect(context.module.seed!(context.pool, context.services, seedOptions)).rejects.toThrow();
    expect(await contextEventCount("platform-operations")).toBe(beforeReconciliationEventCount);
    expect(await supportRequestStreamEventTypes(supportRequestId)).toEqual(cancelledTypes);
    const afterReconciliationReports = await context.module.inspectSeedState!(context.pool);
    expect(afterReconciliationReports).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: supportRequestId,
          kind: "draft",
          status: "cancelled",
        }),
      ]),
    );
    console.log("[#6167 cancelled-control] inspection=draft seed-reentry=reject appends=0");
  }, 300_000);

  it("recreates only a missing review-eligible payment after a sibling payment has completed", async () => {
    await expectCompletedBootCaseEntry("review-eligible payment recreation");

    const runtime = createHost();

    const paymentsContext = runtime.mountedContexts.find((context) => context.contextName === "payments");
    if (!paymentsContext?.module.seed || !paymentsContext.module.inspectSeedState) {
      throw new Error("Payments context is not mounted with seed-state inspection.");
    }
    const paymentReports = (await paymentsContext.module.inspectSeedState(paymentsContext.pool)).filter(
      (report) => report.aggregateName === "Payment",
    );
    const reviewEligibleReport = paymentReports.find((report) => report.key === "review-eligible-captured");
    if (!reviewEligibleReport) {
      throw new Error("Payments seed-state inspection did not report the review-eligible payment.");
    }
    const paymentId = reviewEligibleReport.id;
    const paymentIds = paymentReports.map((report) => report.id);
    const streamId = reviewEligibleReport.streamId;
    const created = await pools.payments.query<Readonly<{ order_id: string }>>(
      `SELECT payload->'orderIds'->>0 AS order_id
       FROM event_store_events
       WHERE stream_id = $1
         AND event_type = 'payments.payment-created'`,
      [streamId],
    );
    const orderId = created.rows[0]?.order_id;
    expect(orderId, "review-eligible payment has no created order").toBeDefined();

    const beforeCrash = await paymentStreamEventCounts(paymentIds);
    expect(beforeCrash[paymentId]).toBeGreaterThan(0);

    await pools.payments.query("DELETE FROM event_store_aggregate_snapshots WHERE stream_id = $1", [streamId]);
    await pools.payments.query("DELETE FROM event_store_events WHERE stream_id = $1", [streamId]);
    await pools.payments.query(
      "UPDATE event_store_streams SET current_version = 0, updated_at = now() WHERE stream_id = $1",
      [streamId],
    );
    await pools.payments.query(
      `UPDATE payments_order_inputs
       SET status = 'pending-payment',
           ready_for_fulfillment_at = NULL
       WHERE order_id = $1`,
      [orderId],
    );
    expect((await paymentStreamEventCounts(paymentIds))[paymentId]).toBe(0);

    try {
      await paymentsContext.module.seed(paymentsContext.pool, paymentsContext.services, seedOptions);
    } catch (error) {
      console.log(
        `[#4906 F1 fail-before] error=${error instanceof Error ? error.message : String(error)} ` +
          `missing-stream-events=${(await paymentStreamEventCounts(paymentIds))[paymentId]}`,
      );
      throw error;
    }

    const afterRepair = await paymentStreamEventCounts(paymentIds);
    const siblingAppends = Object.fromEntries(
      Object.entries(afterRepair)
        .filter(([candidateId]) => candidateId !== paymentId)
        .map(([candidateId, count]) => [candidateId, count - (beforeCrash[candidateId] ?? 0)]),
    );
    expect(afterRepair[paymentId]).toBe(2);
    expect(await paymentStreamEventTypes(paymentId)).toEqual(["payments.payment-created", "payments.payment-captured"]);
    expect(siblingAppends).toEqual(
      Object.fromEntries(Object.keys(siblingAppends).map((candidateId) => [candidateId, 0])),
    );

    await paymentsContext.module.seed(paymentsContext.pool, paymentsContext.services, seedOptions);
    const afterSteadyState = await paymentStreamEventCounts(paymentIds);
    expect(afterSteadyState).toEqual(afterRepair);
    console.log(
      `[#4906 F1 pass-after] recreated-events=${afterRepair[paymentId]} ` +
        `sibling-appends=${JSON.stringify(siblingAppends)} next-invocation-appends=0`,
    );
  }, 300_000);

  it("does not re-author Settlement while its payout projection lags the stream", async () => {
    await expectCompletedBootCaseEntry("Settlement projection lag");

    const runtime = createHost();

    // Fixture capture, before anything lags. The exact cross-context
    // prerequisite Settlement's seed reads, the retained stream-prefix count,
    // the payout projection checkpoint, and the projected payout rows.
    const prerequisiteRows = await settlementPaymentSourceRows();
    const prerequisite = prerequisiteRows.find((row) => row.payment_id === settlementSeedPrerequisitePaymentId);
    expect(prerequisite, "the exact Settlement seed prerequisite payment source is absent").toBeDefined();
    expect(prerequisite!.status).toBe("captured");
    const retainedSettlementEvents = await countEventsWithPrefix(pools.settlement, "settlement.");
    expect(retainedSettlementEvents).toBeGreaterThan(0);
    const checkpointBefore = await loadSubscriptionCheckpoint(pools.settlement, settlementPayoutCheckpointKey);
    expect(checkpointBefore, "the payout projection checkpoint must exist after a completed boot").not.toBeNull();
    expect(await settlementPayoutPageIds()).toEqual([...seededPayoutIds].sort());

    // Establish the lag: only `settlement_payout_pages` and its checkpoint fall
    // behind. The `settlement.*` streams stay exactly as boot one left them.
    await pools.settlement.query("DELETE FROM settlement_payout_pages");
    await pools.settlement.query("DELETE FROM event_subscription_checkpoints WHERE checkpoint_key = $1", [
      settlementPayoutCheckpointKey,
    ]);
    expect(await settlementPayoutPageIds()).toEqual([]);
    expect(await loadSubscriptionCheckpoint(pools.settlement, settlementPayoutCheckpointKey)).toBeNull();
    expect(await countEventsWithPrefix(pools.settlement, "settlement."), "the stream must stay current").toBe(
      retainedSettlementEvents,
    );
    // Retained lag state exists only where this fixture established it: the
    // other Settlement projection checkpoints are untouched.
    const otherSettlementCheckpoints = await pools.settlement.query<Readonly<{ count: string }>>(
      "SELECT COUNT(*) AS count FROM event_subscription_checkpoints WHERE checkpoint_key <> $1",
      [settlementPayoutCheckpointKey],
    );
    expect(Number(otherSettlementCheckpoints.rows[0]?.count ?? 0)).toBeGreaterThan(0);

    // Clone the executable `landing` runtime, withholding only the named
    // projection handler set. Settlement is source-only under `landing`, so the
    // 445-455 seed/drain/seed/drain path is the one that runs.
    const landingRuntime = createHost("landing");
    const settlementMount = landingRuntime.mountedContexts.find((entry) => entry.contextName === "settlement");
    expect(settlementMount?.mountRole, "Settlement must be source-only under landing").toBe("source-only");
    const laggingRuntime = withLaggingSettlementPayoutProjection(landingRuntime);
    const laggingSettlement = laggingRuntime.mountedContexts.find((entry) => entry.contextName === "settlement");
    expect(settlementMount!.projectionHandlerSets.map((set) => set.projectionName)).toContain(
      SETTLEMENT_PAYOUT_PROJECTION_NAME,
    );
    expect(laggingSettlement!.projectionHandlerSets.map((set) => set.projectionName)).not.toContain(
      SETTLEMENT_PAYOUT_PROJECTION_NAME,
    );
    expect(laggingSettlement!.projectionHandlerSets).toHaveLength(settlementMount!.projectionHandlerSets.length - 1);
    // Everything except the withheld handler set is the identical object.
    for (const entry of laggingRuntime.mountedContexts) {
      const original = landingRuntime.mountedContexts.find((candidate) => candidate.contextName === entry.contextName)!;
      expect(entry.pool).toBe(original.pool);
      expect(entry.services).toBe(original.services);
      expect(entry.mountRole).toBe(original.mountRole);
      if (entry.contextName !== "settlement") {
        expect(entry).toBe(original);
      }
    }

    await seedApiHostIfEmpty(apiContextRegistry, HOST_NAME, laggingRuntime, {
      ...seedOptions,
      runtimeProfile: "landing",
    });

    // Current code decides from the stream: nothing is re-authored, and the
    // withheld projection is still visibly behind afterwards.
    const settlementEventsAfterRepeat = await countEventsWithPrefix(pools.settlement, "settlement.");
    expect(settlementEventsAfterRepeat - retainedSettlementEvents).toBe(0);
    expect(await settlementPayoutPageIds(), "the withheld projection must stay behind").toEqual([]);
    expect(await loadSubscriptionCheckpoint(pools.settlement, settlementPayoutCheckpointKey)).toBeNull();
    expect(await payoutsMissingFromStreams(), "the streams still carry all seeded payouts").toEqual([]);
    console.log(
      `[#6396 lag] settlement prefix ${retainedSettlementEvents} -> ${settlementEventsAfterRepeat} (delta 0); ` +
        `settlement_payout_pages=0 rows; checkpoint '${settlementPayoutCheckpointKey}'=absent; ` +
        `prerequisite ${prerequisite!.payment_id} status=${prerequisite!.status}`,
    );

    // Predecessor mutant on that same fixture: identical question, sourced from
    // the empty projection instead of the stream.
    await expect(predecessorEmptyProjectionSeedDecision()).rejects.toThrow(PREDECESSOR_REAUTHOR_ERROR);
    console.log(`[#6396 predecessor] empty-projection decision raised ${PREDECESSOR_REAUTHOR_ERROR}`);

    // Paired prerequisite negative: give the seed real work to do, then prove an
    // unrelated captured row cannot stand in for the exact missing target.
    const completedPayoutStreamId = `settlement.payout-${settlementSeedCompletedPayoutId}`;
    await pools.settlement.query("DELETE FROM event_store_aggregate_snapshots WHERE stream_id = $1", [
      completedPayoutStreamId,
    ]);
    await pools.settlement.query("DELETE FROM event_store_events WHERE stream_id = $1", [completedPayoutStreamId]);
    await pools.settlement.query(
      "UPDATE event_store_streams SET current_version = 0, updated_at = now() WHERE stream_id = $1",
      [completedPayoutStreamId],
    );
    expect(await payoutsMissingFromStreams()).toEqual([settlementSeedCompletedPayoutId]);
    const withWorkPending = await countEventsWithPrefix(pools.settlement, "settlement.");

    const unrelatedPaymentId = "pay_seed_unrelated_negative_control";
    await pools.settlement.query("DELETE FROM settlement_payment_sources WHERE payment_id = $1", [
      settlementSeedPrerequisitePaymentId,
    ]);
    await pools.settlement.query(
      `INSERT INTO settlement_payment_sources (
         payment_id, buyer_account_id, amount, currency_code, processor_name,
         processor_payment_reference, processor_status, status, created_at, updated_at, captured_at
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, now(), now(), now())`,
      [
        unrelatedPaymentId,
        "acc_seed_unrelated_buyer",
        prerequisite!.amount,
        prerequisite!.currency_code,
        "fake",
        "ref_unrelated_negative_control",
        "captured",
        "captured",
      ],
    );
    const negativeRows = await settlementPaymentSourceRows();
    expect(negativeRows.map((row) => row.payment_id)).toContain(unrelatedPaymentId);
    expect(negativeRows.map((row) => row.payment_id)).not.toContain(settlementSeedPrerequisitePaymentId);

    const settlementContext = runtime.mountedContexts.find((entry) => entry.contextName === "settlement")!;
    await settlementContext.module.seed!(settlementContext.pool, settlementContext.services, seedOptions);
    expect(
      await countEventsWithPrefix(pools.settlement, "settlement."),
      "an unrelated captured row must not stand in for the exact missing prerequisite",
    ).toBe(withWorkPending);
    expect(await payoutsMissingFromStreams()).toEqual([settlementSeedCompletedPayoutId]);

    // Restore the exact target and the same seed does the pending work.
    await pools.settlement.query(
      `INSERT INTO settlement_payment_sources (
         payment_id, buyer_account_id, amount, currency_code, processor_name,
         processor_payment_reference, processor_status, status, created_at, updated_at, captured_at
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, now(), now(), $9)`,
      [
        settlementSeedPrerequisitePaymentId,
        "acc_seed_demo_buyer",
        prerequisite!.amount,
        prerequisite!.currency_code,
        "fake",
        "ref_restored_exact_target",
        "captured",
        "captured",
        prerequisite!.captured_at,
      ],
    );
    await settlementContext.module.seed!(settlementContext.pool, settlementContext.services, seedOptions);
    const afterExactTarget = await countEventsWithPrefix(pools.settlement, "settlement.");
    expect(afterExactTarget, "the exact prerequisite unblocks the pending payout").toBeGreaterThan(withWorkPending);
    expect(await payoutsMissingFromStreams()).toEqual([]);
    console.log(
      `[#6396 prerequisite] unrelated-row-only appends=0 (prefix ${withWorkPending}); ` +
        `exact-target-restored appends=${afterExactTarget - withWorkPending}`,
    );
  }, 300_000);

  it("resumes every converted context after its UNLOGGED guard projections are truncated", async () => {
    await expectCompletedBootCaseEntry("UNLOGGED truncation resume");

    const runtime = createHost();

    const afterBootOne = await allContextEventCounts();
    for (const [contextName, count] of Object.entries(afterBootOne)) {
      expect(count, `${contextName} must have seeded events after boot one`).toBeGreaterThan(0);
    }
    const marketplaceModule = seedingModules(runtime).find((module) => module.contextName === "marketplace");
    const marketplaceReports = await marketplaceModule!.inspectSeedState!(poolFor("marketplace"));
    expect(marketplaceReports).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: requiredDraftListingId,
          kind: "active",
          status: "draft",
        }),
      ]),
    );

    for (const entry of unloggedGuardProjectionFixture) {
      await poolFor(entry.contextName).query(`TRUNCATE TABLE ${entry.projections.join(", ")} CASCADE`);
      for (const projection of entry.projections) {
        const rows = await poolFor(entry.contextName).query<Readonly<{ count: string }>>(
          `SELECT COUNT(*) AS count FROM ${projection}`,
        );
        expect(Number(rows.rows[0]?.count ?? 0), `${entry.contextName}.${projection}`).toBe(0);
      }
    }
    expect(await allContextEventCounts(), "truncating projections must not touch streams").toEqual(afterBootOne);

    // Re-invoke every seed three times against the emptied projections, exactly
    // as one boot does at api.ts:468, :475 and :494. Before this change the
    // inventory pass threw `InventoryDomainError: Storage location has already
    // been created.` and no later context seeded at all.
    for (let invocation = 1; invocation <= 3; invocation += 1) {
      await invokeConvertedSeeds(runtime);
      expect(await allContextEventCounts(), `invocation ${invocation}`).toEqual(afterBootOne);
    }

    const afterBootTwo = await allContextEventCounts();
    expect(afterBootTwo).toEqual(afterBootOne);

    for (const entry of unloggedGuardProjectionFixture) {
      const module = seedingModules(runtime).find((candidate) => candidate.contextName === entry.contextName);
      const reports = await module!.inspectSeedState!(poolFor(entry.contextName));
      console.log(
        `[#4906] ${entry.contextName}: truncated ${entry.projections.join(", ")} -> ` +
          `${reports.length} seed aggregates ${summarizeStates(reports)}, ` +
          `events ${afterBootTwo[entry.contextName]}`,
      );
      for (const report of reports) {
        console.log(
          `[#4906]   ${entry.contextName} ${report.aggregateName} '${report.key}' ` +
            `kind=${report.kind} status=${report.status ?? "-"} events=${report.eventCount} ` +
            `stream=${report.streamId}`,
        );
      }

      expect(reports.length, `${entry.contextName} reports no seed aggregates`).toBeGreaterThan(0);
      // No aggregate may be left half-authored: `draft` after a completed
      // resume is the committed-but-incomplete shape this issue exists to fix.
      const draft = reports.filter((report) => report.kind === "draft");
      expect(draft, `${entry.contextName} left draft aggregates: ${JSON.stringify(draft)}`).toEqual([]);
      expect(
        reports.some((report) => report.kind === "active"),
        `${entry.contextName} resumed no aggregate to active`,
      ).toBe(true);
    }
    // Full-host boot case: same explicit budget the suite already uses for
    // `bootstrap-scenario.db.test.ts`'s single full-host boot.
  }, 300_000);

  it("accepts a seeded resolution after the real deadline sweep advances it to closed", async () => {
    await expectCompletedBootCaseEntry("deadline sweep resolution");

    const runtime = createHost();
    const context = requirePlatformOperationsContext(runtime);
    const supportRequests = supportRequestServices(context);
    const supportRequestId = resolvedSeedSupportRequestId;
    const beforeSweepTypes = await supportRequestStreamEventTypes(supportRequestId);
    expect(beforeSweepTypes).toContain("support.support-request.resolved");
    expect(beforeSweepTypes).not.toContain("support.support-request.closed");

    const sweep = await supportRequests.sweepSupportRequestDeadlines(
      { now: "2026-04-02T10:30:00.000Z" },
      seedActorContext,
    );

    expect(sweep.autoClosed).toBe(1);
    const afterSweepTypes = await supportRequestStreamEventTypes(supportRequestId);
    expect(afterSweepTypes).toEqual([...beforeSweepTypes, "support.support-request.closed"]);
    const afterSweepReports = await context.module.inspectSeedState!(context.pool);
    expect(afterSweepReports).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: supportRequestId,
          kind: "active",
          status: "closed",
        }),
      ]),
    );

    const afterSweepEventCount = await contextEventCount("platform-operations");
    await expect(context.module.seed!(context.pool, context.services, seedOptions)).resolves.toBeUndefined();
    expect(await contextEventCount("platform-operations")).toBe(afterSweepEventCount);
    const afterReconciliationReports = await context.module.inspectSeedState!(context.pool);
    expect(afterReconciliationReports.filter((report) => report.kind === "draft")).toEqual([]);
    expect(await supportRequestStreamEventTypes(supportRequestId)).toEqual(afterSweepTypes);
    console.log(
      `[#6167 pass-after] status=closed inspection=active seed-reentry-appends=0 ` +
        "counterfactual-resolved-only-complete=false",
    );
  }, 300_000);
});
