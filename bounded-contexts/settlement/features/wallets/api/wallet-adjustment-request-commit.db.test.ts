import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  closeMultiContextTestPools,
  createMultiContextTestDatabaseUrls,
  createMultiContextTestPools,
  ensureMultiContextTestDatabases,
  resetMultiContextTestSchemas,
} from "@chase-sets/bounded-context-runtime/test-support";
import { getEventCommitMetadata, runWithEventCommitMetadata } from "@chase-sets/event-core/consistency";
import { createPostgresEventStore, type PgTransactionalPool } from "@chase-sets/event-core-postgres";
import { module as settlementModule } from "../../../index";
import { createSettlementServices } from "../../../support/runtime-support/services";
import { buildTransportEvent } from "@chase-sets/event-core/test-support";
import {
  WALLET_ADJUSTMENT_LIMITS_DEFAULT,
  walletAdjustmentLimitsPolicy,
} from "../domain/wallet-adjustment-limits-policy";
import { decideWalletAdjustment, initialWalletAdjustmentState } from "../domain/wallet-adjustment";
import { WalletAdjustmentLimitExceededError, type RequestWalletAdjustmentInput } from "./wallet-adjustment-runtime";

const databaseBaseUrl = process.env.TEST_DATABASE_URL;
if (!databaseBaseUrl && process.env.CI) {
  throw new Error("TEST_DATABASE_URL is required for database-backed tests in CI.");
}
const describeDb = databaseBaseUrl ? describe : describe.skip;

const context = {
  tenantId: "tnt_identity" as const,
  audit: { performedByUserId: "usr_requester" as const, forAccountId: "acc_seller" as const },
};
const daysAgo = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString();

/**
 * No projection runs in this suite, so the adjustment page stays empty throughout: whatever is
 * counted here is counted from the stored events.
 */
describeDb("wallet adjustment requests and approvals on Postgres", () => {
  let pools: Readonly<Record<"settlement", PgTransactionalPool>> | undefined;
  let pool: PgTransactionalPool;

  beforeAll(async () => {
    const urls = createMultiContextTestDatabaseUrls(databaseBaseUrl!, ["settlement"], "wallet_adjustment_commit");
    await ensureMultiContextTestDatabases(databaseBaseUrl!, urls);
    pools = createMultiContextTestPools(urls);
    pool = pools.settlement;
  });
  beforeEach(async () => {
    await resetMultiContextTestSchemas({ settlement: pool });
    await pool.query(settlementModule.schemaSql);
  });
  afterAll(async () => {
    if (pools) await closeMultiContextTestPools(pools);
  });

  /** A process of its own, as each API instance is. */
  function instance() {
    const { walletAdjustments, wallets, policies } = createSettlementServices(pool, {
      operatorAccounts: { listAccountIdsForUser: async () => ["acc_platform"] },
    });
    const request = (idempotencyKey: string, overrides: Partial<RequestWalletAdjustmentInput> = {}) =>
      walletAdjustments.request(
        {
          idempotencyKey,
          targetAccountId: "acc_seller",
          direction: "credit",
          amount: "20.00",
          reasonCode: "goodwill-cash-credit",
          requestedBy: "usr_requester",
          selfBenefiting: false,
          ...overrides,
        },
        context,
      );
    const approve = (adjustmentId: string, approvedBy: string, approvedAt?: string) =>
      walletAdjustments.approve(
        {
          adjustmentId: adjustmentId as `wad_${string}`,
          approvedBy: approvedBy as `usr_${string}`,
          approverBenefits: false,
          ...(approvedAt ? { approvedAt } : {}),
        },
        context,
      );
    const available = async () => (await wallets.loadWalletState("acc_seller")).availableBalanceAmount;
    return { walletAdjustments, policies, request, approve, available };
  }

  const storedTypes = async () =>
    (
      await pool.query<{ event_type: string }>("SELECT event_type FROM event_store_events ORDER BY global_position")
    ).rows.map((row) => row.event_type);
  const violationsOf = (results: readonly PromiseSettledResult<unknown>[]) =>
    results.flatMap((result) => {
      if (result.status === "fulfilled") return [];
      expect(result.reason).toBeInstanceOf(WalletAdjustmentLimitExceededError);
      return [(result.reason as WalletAdjustmentLimitExceededError).violations.map((violation) => violation.code)];
    });

  it("lets only one of two requests through when both together pass the account's window", async () => {
    const results = await Promise.allSettled(
      ["one", "two"].map((key) =>
        instance().request(key, { amount: "1500.00", requestedBy: `usr_${key}` as `usr_${string}` }),
      ),
    );
    expect(violationsOf(results)).toEqual([["per-account-window-max-amount"]]);
    expect(await storedTypes()).toEqual(["settlement.wallet-adjustment.requested"]);
  });

  it("holds one operator to the window across accounts", async () => {
    const results = await Promise.allSettled(
      Array.from({ length: 6 }, (_, index) =>
        instance().request("same", {
          amount: "2000.00",
          targetAccountId: `acc_seller_${index}` as `acc_${string}`,
        }),
      ),
    );
    expect(violationsOf(results)).toEqual([["per-operator-window-max-amount"]]);
  });

  it("answers the same request sent twice at once with one adjustment", async () => {
    const [first, second] = await Promise.all([instance().request("same"), instance().request("same")]);
    expect(second.adjustment_id).toBe(first.adjustment_id);
    expect(await storedTypes()).toEqual(["settlement.wallet-adjustment.requested"]);
  });

  it("counts an amount from its request until it is rejected or its posting leaves the window", async () => {
    const { walletAdjustments, request, approve } = instance();
    const old = { requestedAt: daysAgo(3) };
    const posted = await request("posted-earlier", { ...old, amount: "400.00" });
    expect((await approve(posted.adjustment_id, "usr_approver", daysAgo(2))).status).toBe("posted");
    const rejected = await request("rejected", { amount: "1900.00" });
    await walletAdjustments.reject(
      { adjustmentId: rejected.adjustment_id as `wad_${string}`, rejectedBy: "usr_approver" },
      context,
    );
    // An earlier release stored a request on the requester's own account, which nobody can approve.
    const own = decideWalletAdjustment(initialWalletAdjustmentState, {
      type: "RequestWalletAdjustment",
      adjustmentId: "wad_never_approvable",
      targetAccountId: "acc_seller",
      direction: "credit",
      amount: "1900.00",
      currencyCode: "usd" as never,
      reasonCode: "goodwill-cash-credit",
      explanation: null,
      evidenceReferences: [],
      requestedBy: "usr_requester",
      requestedAt: new Date().toISOString(),
      selfBenefiting: true,
      reversalOfAdjustmentId: null,
    });
    await createPostgresEventStore({ pool }).appendToStream({
      streamId: "settlement.wallet-adjustment-wad_never_approvable",
      expectedVersion: 0,
      events: own.map(({ type, data }) => ({ eventType: type, payload: data })),
      context,
    });

    // Still waiting after three days, so it can be posted at any moment.
    const open = await request("open", { ...old, amount: "300.00" });
    await expect(request("too-much", { amount: "1700.01" })).rejects.toBeInstanceOf(WalletAdjustmentLimitExceededError);
    await request("fits", { amount: "1700.00" });

    expect((await approve(open.adjustment_id, "usr_approver")).status).toBe("posted");
    await expect(request("still-too-much", { amount: "0.01" })).rejects.toMatchObject({
      violations: [expect.objectContaining({ code: "per-account-window-max-amount" })],
    });
  });

  it("counts requests made in the window, whatever became of them", async () => {
    const { policies, request } = instance();
    await policies.createPolicyDocument(
      walletAdjustmentLimitsPolicy,
      {
        value: { ...WALLET_ADJUSTMENT_LIMITS_DEFAULT, perAccountWindowMaxCount: 1 },
        status: "active",
        effectiveFrom: "2026-01-01T00:00:00.000Z",
        effectiveUntil: null,
        actorUserId: "usr_requester",
      },
      context,
    );
    for (const projector of policies.projectors) {
      const rows = await pool.query<{ event_type: string; payload: never }>(
        "SELECT event_type, payload FROM event_store_events WHERE stream_id LIKE 'platform-policy.document-%'",
      );
      for (const row of rows.rows) {
        await projector.handlers[row.event_type]?.(buildTransportEvent(row.event_type, row.payload), { db: pool });
      }
    }
    const { request: requestNow } = instance();
    await request("earlier", { requestedAt: daysAgo(3) });
    await requestNow("first");
    await expect(requestNow("second")).rejects.toMatchObject({
      violations: [expect.objectContaining({ code: "per-account-window-max-count" })],
    });
  });

  it("posts one entry when three people approve at once, and names the first two", async () => {
    const { request } = instance();
    const { adjustment_id: adjustmentId } = await request("high", { amount: "500.00" });
    const results = await Promise.all(
      ["usr_a", "usr_b", "usr_c"].map((approver) => instance().approve(adjustmentId, approver)),
    );
    expect(results.map((result) => result.status).sort()).toEqual(["posted", "posted", "requested"]);
    const posted = results.find((result) => result.status === "posted")!;
    expect(posted.approved_by).not.toBe(posted.elevation_approved_by);
    expect(await instance().available()).toBe("500.00");
    expect(await storedTypes()).toEqual([
      "settlement.wallet-adjustment.requested",
      "settlement.wallet-adjustment.first-approval-recorded.v1",
      "settlement.wallet.opened",
      "settlement.wallet.ledger-entry-posted",
      "settlement.wallet-adjustment.approved",
      "settlement.wallet-adjustment.posted",
    ]);
  });

  it("reverses with two people's approvals and marks the original in the same commit", async () => {
    const { walletAdjustments, request, approve, available } = instance();
    const { adjustment_id: adjustmentId } = await request("credit");
    await approve(adjustmentId, "usr_a");
    const { reversal } = await walletAdjustments.reverse(
      { adjustmentId: adjustmentId as `wad_${string}`, requestedBy: "usr_b", selfBenefiting: false },
      context,
    );
    expect((await approve(reversal.adjustment_id, "usr_a")).status).toBe("requested");
    expect(await available()).toBe("20.00");
    expect((await approve(reversal.adjustment_id, "usr_c")).status).toBe("posted");
    expect(await available()).toBe("0.00");
    expect((await storedTypes()).slice(-4)).toEqual([
      "settlement.wallet.ledger-entry-posted",
      "settlement.wallet-adjustment.approved",
      "settlement.wallet-adjustment.posted",
      "settlement.wallet-adjustment.reversed",
    ]);
    const transactions = await pool.query<{ xmin: string }>(
      "SELECT DISTINCT xmin::text FROM (SELECT xmin FROM event_store_events ORDER BY global_position DESC LIMIT 4) last",
    );
    expect(transactions.rows).toHaveLength(1);
  });

  it("names Settlement as the source of its policy changes, so the next read waits for them", async () => {
    const { policies } = instance();
    const sources = await runWithEventCommitMetadata(async () => {
      await policies.createPolicyDocument(
        walletAdjustmentLimitsPolicy,
        {
          value: WALLET_ADJUSTMENT_LIMITS_DEFAULT,
          status: "inactive",
          effectiveFrom: "2026-01-01T00:00:00.000Z",
          effectiveUntil: null,
          actorUserId: "usr_requester",
        },
        context,
      );
      return getEventCommitMetadata().sources.map((source) => source.sourceContextName);
    });
    expect(sources).toEqual(["settlement"]);
  });

  it("stores nothing in the wallet when the adjustment's part of the commit is refused", async () => {
    const { request } = instance();
    const { adjustment_id: adjustmentId } = await request("credit");
    const eventStore = createPostgresEventStore({ pool });
    await expect(
      eventStore.appendToStreams!([
        {
          streamId: "settlement.wallet-acc_seller",
          expectedVersion: 0,
          context,
          events: [{ eventType: "settlement.wallet.opened", payload: { accountId: "acc_seller" } }],
        },
        { streamId: `settlement.wallet-adjustment-${adjustmentId}`, expectedVersion: 5, context, events: [] },
      ]),
    ).rejects.toMatchObject({ code: "concurrency_conflict" });
    expect(await storedTypes()).toEqual(["settlement.wallet-adjustment.requested"]);
  });
});
