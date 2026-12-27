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
import type { AgentGrantRevocations } from "@chase-sets/identity/server";
import { module as authModule } from "../../../index";
import { createAgentWebhookDispatcher } from "./agent-webhook-dispatcher";
import { createPostgresAgentWebhookOutbox, type AgentWebhookOutbox } from "./agent-webhook-outbox";

const databaseBaseUrl = process.env.TEST_DATABASE_URL;
if (!databaseBaseUrl && process.env.CI) {
  throw new Error("TEST_DATABASE_URL is required for database-backed tests in CI.");
}
const describeDb = databaseBaseUrl ? describe : describe.skip;
const contextNames = ["auth"] as const;
const allowedFence: AgentGrantRevocations["withActiveGrants"] = async (_account, _client, ids, work) => work(ids);

const start = Date.parse("2026-07-08T00:00:00.000Z");
const at = (seconds: number) => new Date(start + seconds * 1000).toISOString();
const CLAIM_TTL_MS = 60_000;

describeDb("agent webhook outbox claims over Postgres", () => {
  let pool: PgTransactionalPool;
  let pools: Readonly<Record<(typeof contextNames)[number], PgTransactionalPool>> | undefined;
  let outbox: AgentWebhookOutbox;

  beforeAll(async () => {
    const databaseUrls = createMultiContextTestDatabaseUrls(databaseBaseUrl!, contextNames, "auth_webhook_outbox");
    await ensureMultiContextTestDatabases(databaseBaseUrl!, databaseUrls);
    pools = createMultiContextTestPools(databaseUrls);
    pool = pools.auth;
  });

  beforeEach(async () => {
    await resetMultiContextTestSchemas({ auth: pool });
    await bootstrapContextDatabase(authModule, pool);
    outbox = createPostgresAgentWebhookOutbox({ db: pool, withActiveGrants: allowedFence, now: () => new Date(start) });
  });

  afterAll(async () => {
    if (pools) await closeMultiContextTestPools(pools);
  });

  async function enqueue(deliveryId: string, maxAttempts = 8) {
    await outbox.enqueueDelivery({
      clientId: "ocl_synthetic",
      grantIds: ["grant_synthetic"],
      accountId: "acc_synthetic",
      callbackUrl: "https://agent.example/hooks",
      sourceEventId: deliveryId,
      eventType: "ordering.order.created",
      orderId: "ord_synthetic",
      orderStatus: "created",
      payloadJson: "{}",
      idempotencyKey: deliveryId,
      availableAt: at(0),
      maxAttempts,
    });
  }

  const claim = (claimOwnerId: string, seconds: number) =>
    outbox.claimPendingDeliveries({ limit: 10, claimOwnerId, claimTtlMs: CLAIM_TTL_MS, now: at(seconds) });
  const begin = (deliveryId: string, claimOwnerId: string, seconds: number) =>
    outbox.beginAttempt({ deliveryId, claimOwnerId, claimTtlMs: CLAIM_TTL_MS, now: at(seconds) });

  async function row(deliveryId: string) {
    const result = await pool.query<{
      status: string;
      attempt_count: number;
      claim_owner_id: string | null;
      last_error: string | null;
      last_response_status: number | null;
    }>(
      `SELECT status, attempt_count, claim_owner_id, last_error, last_response_status
       FROM identity_agent_webhook_deliveries WHERE delivery_id = $1`,
      [deliveryId],
    );
    return result.rows[0];
  }

  it("counts no attempt for a claim that lapses before its send starts, however often it is claimed again", async () => {
    await enqueue("never_started");

    await expect(claim("worker-a", 0)).resolves.toEqual([expect.objectContaining({ attemptCount: 0 })]);
    await expect(claim("worker-b", 61)).resolves.toEqual([expect.objectContaining({ attemptCount: 0 })]);
    await expect(claim("worker-a", 122)).resolves.toEqual([expect.objectContaining({ attemptCount: 0 })]);

    expect(await row("never_started")).toMatchObject({
      status: "sending",
      attempt_count: 0,
      claim_owner_id: "worker-a",
    });
  });

  it("stores a result only for the worker that holds the claim", async () => {
    await enqueue("taken_over");
    await claim("worker-a", 0);
    await claim("worker-b", 61);

    // The first worker reaches the delivery after its claim was taken: it counts and stores nothing.
    await expect(begin("taken_over", "worker-a", 62)).resolves.toBeNull();
    await expect(
      outbox.markDelivered({ deliveryId: "taken_over", claimOwnerId: "worker-a", responseStatus: 200, now: at(62) }),
    ).resolves.toBe(false);
    await expect(
      outbox.markFailed({
        deliveryId: "taken_over",
        claimOwnerId: "worker-a",
        error: "late",
        retryAt: null,
        now: at(62),
      }),
    ).resolves.toBe(false);
    expect(await row("taken_over")).toMatchObject({
      status: "sending",
      attempt_count: 0,
      claim_owner_id: "worker-b",
      last_error: null,
    });

    await expect(begin("taken_over", "worker-b", 63)).resolves.toBe(1);
    await expect(
      outbox.markFailed({
        deliveryId: "taken_over",
        claimOwnerId: "worker-b",
        error: "callback responded 503",
        responseStatus: 503,
        retryAt: at(93),
        now: at(63),
      }),
    ).resolves.toBe(true);
    expect(await row("taken_over")).toMatchObject({
      status: "pending",
      attempt_count: 1,
      claim_owner_id: null,
      last_error: "callback responded 503",
      last_response_status: 503,
    });

    // A result arriving after the delivery left 'sending' changes nothing either.
    await expect(
      outbox.markDelivered({ deliveryId: "taken_over", claimOwnerId: "worker-b", responseStatus: 200, now: at(64) }),
    ).resolves.toBe(false);
    expect(await row("taken_over")).toMatchObject({ status: "pending", attempt_count: 1 });
  });

  it("lets a worker start a delivery whose claim lapsed while nobody else took it", async () => {
    await enqueue("slow_batch");
    await claim("worker-a", 0);

    await expect(begin("slow_batch", "worker-a", 90)).resolves.toBe(1);
    // The start renews the claim, so another worker cannot take it during the send.
    await expect(claim("worker-b", 100)).resolves.toEqual([]);
    await expect(
      outbox.markDelivered({ deliveryId: "slow_batch", claimOwnerId: "worker-a", responseStatus: 202, now: at(101) }),
    ).resolves.toBe(true);
    expect(await row("slow_batch")).toMatchObject({
      status: "sent",
      attempt_count: 1,
      claim_owner_id: null,
      last_response_status: 202,
    });
  });

  it("ends a delivery whose last started attempt never stored a result, and starts no attempt past the limit", async () => {
    await enqueue("unsettled", 2);
    await claim("worker-a", 0);
    await expect(begin("unsettled", "worker-a", 1)).resolves.toBe(1);
    await claim("worker-b", 62);
    await expect(begin("unsettled", "worker-b", 63)).resolves.toBe(2);
    await expect(begin("unsettled", "worker-b", 64)).resolves.toBeNull();

    await expect(claim("worker-a", 200)).resolves.toEqual([]);
    expect(await row("unsettled")).toMatchObject({
      status: "failed",
      attempt_count: 2,
      claim_owner_id: null,
      last_error: "delivery_outcome_unknown",
    });
  });

  it.each([
    { attempts: "its last attempt", maxAttempts: 1, later: { status: "failed", attempt_count: 1 } },
    { attempts: "an attempt with others left", maxAttempts: 2, later: { status: "sent", attempt_count: 2 } },
  ])("does not leave a delivery waiting when the answer to starting $attempts is lost", async (scenario) => {
    await enqueue("answer_lost", scenario.maxAttempts);
    let seconds = 0;
    let lost = false;
    let sent = 0;
    const dispatcher = createAgentWebhookDispatcher({
      outbox: {
        ...outbox,
        async beginAttempt(input) {
          const attemptCount = await outbox.beginAttempt(input);
          if (lost) return attemptCount;
          lost = true;
          throw new Error("synthetic connection loss after commit");
        },
      },
      withActiveGrants: allowedFence,
      resolveSigningSecret: async () => "synthetic-secret",
      send: async () => {
        sent += 1;
        return { status: 200 };
      },
      claimOwnerId: "worker-a",
      claimTtlMs: CLAIM_TTL_MS,
      now: () => new Date(start + seconds * 1000),
    });

    await expect(dispatcher.runOnce()).rejects.toThrow("agent_webhook_delivery_recovery_pending");
    expect(sent).toBe(0);
    expect(await row("answer_lost")).toMatchObject({ status: "sending", attempt_count: 1, last_error: null });

    seconds = 61;
    await dispatcher.runOnce();
    expect(await row("answer_lost")).toMatchObject({ ...scenario.later, claim_owner_id: null });
    expect((await outbox.listDeadLettered()).map((delivery) => delivery.deliveryId)).toEqual(
      scenario.later.status === "failed" ? ["answer_lost"] : [],
    );
  });
});
