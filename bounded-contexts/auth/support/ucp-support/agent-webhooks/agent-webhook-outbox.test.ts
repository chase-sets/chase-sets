import { describe, expect, it, vi } from "vitest";
import { createPostgresAgentWebhookOutbox } from "./agent-webhook-outbox";
import type { AgentGrantRevocations } from "@chase-sets/identity/server";
const allowedFence: AgentGrantRevocations["withActiveGrants"] = async (_account, _client, ids, work) =>
  ids.length ? work(ids) : null;

function fakeDb(rows: readonly unknown[] = []) {
  const calls: Array<{ sql: string; values: readonly unknown[] }> = [];
  const db = {
    query: vi.fn(async (sql: string, values: readonly unknown[] = []) => {
      calls.push({ sql, values });
      return { rows, rowCount: rows.length };
    }),
  };
  return { db: db as never, calls };
}

const now = () => new Date("2026-07-08T00:00:00.000Z");

describe("agent webhook outbox", () => {
  it("enqueues idempotently on the idempotency key", async () => {
    const { db, calls } = fakeDb();
    const outbox = createPostgresAgentWebhookOutbox({ db, now, withActiveGrants: allowedFence });
    await outbox.enqueueDelivery({
      clientId: "ocl_1",
      grantIds: ["grant_active"],
      accountId: "acc_buyer",
      callbackUrl: "https://agent.example/hooks",
      sourceEventId: "evt_1",
      eventType: "ordering.order.created",
      orderId: "ord_1",
      orderStatus: "created",
      payloadJson: "{}",
      idempotencyKey: "ocl_1:evt_1:ord_1",
    });
    expect(calls[0].sql).toContain("INSERT INTO identity_agent_webhook_deliveries");
    expect(calls[0].sql).toContain("ON CONFLICT (idempotency_key) DO NOTHING");
    expect(calls[0].values[0]).toBe("ocl_1:evt_1:ord_1");
    expect(calls[0].values).toContain("acc_buyer");
  });

  it("claims pending deliveries and maps rows", async () => {
    const { db, calls } = fakeDb([
      {
        outbox_id: 7,
        delivery_id: "ocl_1:evt_1:ord_1",
        client_id: "ocl_1",
        account_id: "acc_buyer",
        callback_url: "https://agent.example/hooks",
        source_event_id: "evt_1",
        event_type: "ordering.order.created",
        order_id: "ord_1",
        order_status: "created",
        payload_json: "{}",
        status: "sending",
        attempt_count: 1,
        max_attempts: 8,
        next_attempt_at: "2026-07-08T00:00:00.000Z",
        last_error: null,
      },
    ]);
    const outbox = createPostgresAgentWebhookOutbox({ db, now });
    const claimed = await outbox.claimPendingDeliveries({ limit: 10, claimOwnerId: "worker-1", claimTtlMs: 60_000 });
    expect(calls[0].sql).toContain("FOR UPDATE SKIP LOCKED");
    // A claim reserves the delivery. The attempt is counted when its send starts.
    expect(calls[0].sql).not.toMatch(/attempt_count\s*=\s*\S*attempt_count \+ 1/);
    expect(claimed).toHaveLength(1);
    expect(claimed[0]).toMatchObject({ deliveryId: "ocl_1:evt_1:ord_1", clientId: "ocl_1", attemptCount: 1 });
  });

  it("counts an attempt when its send starts, for the worker that still holds the claim", async () => {
    const held = fakeDb([{ attempt_count: 3 }]);
    await expect(
      createPostgresAgentWebhookOutbox({ db: held.db, now }).beginAttempt({
        deliveryId: "d1",
        claimOwnerId: "worker-1",
        claimTtlMs: 60_000,
      }),
    ).resolves.toBe(3);
    expect(held.calls[0].sql).toContain("attempt_count = attempt_count + 1");
    expect(held.calls[0].sql).toContain("claim_owner_id = $3");
    expect(held.calls[0].sql).toContain("status = 'sending'");
    expect(held.calls[0].sql).toContain("attempt_count < max_attempts");
    expect(held.calls[0].values).toEqual(["2026-07-08T00:00:00.000Z", "d1", "worker-1", "2026-07-08T00:01:00.000Z"]);

    const lost = fakeDb([]);
    await expect(
      createPostgresAgentWebhookOutbox({ db: lost.db, now }).beginAttempt({
        deliveryId: "d1",
        claimOwnerId: "worker-1",
        claimTtlMs: 60_000,
      }),
    ).resolves.toBeNull();
  });

  it("marks a delivery sent only under the claim that sent it", async () => {
    const { db, calls } = fakeDb([{}]);
    const outbox = createPostgresAgentWebhookOutbox({ db, now });
    await expect(
      outbox.markDelivered({ deliveryId: "d1", claimOwnerId: "worker-1", responseStatus: 202 }),
    ).resolves.toBe(true);
    expect(calls[0].sql).toContain("SET status = 'sent'");
    expect(calls[0].sql).toContain("claim_owner_id = $4");
    expect(calls[0].sql).toContain("status = 'sending'");
    expect(calls[0].values).toEqual(["2026-07-08T00:00:00.000Z", 202, "d1", "worker-1"]);

    const lost = fakeDb([]);
    await expect(
      createPostgresAgentWebhookOutbox({ db: lost.db, now }).markDelivered({
        deliveryId: "d1",
        claimOwnerId: "worker-1",
        responseStatus: 202,
      }),
    ).resolves.toBe(false);
  });

  it("returns a failed delivery to pending when a retry time is supplied", async () => {
    const { db, calls } = fakeDb([{}]);
    const outbox = createPostgresAgentWebhookOutbox({ db, now });
    await expect(
      outbox.markFailed({
        deliveryId: "d1",
        claimOwnerId: "worker-1",
        error: "boom",
        responseStatus: 500,
        retryAt: "2026-07-08T00:05:00.000Z",
      }),
    ).resolves.toBe(true);
    expect(calls[0].sql).toContain("claim_owner_id = $7");
    expect(calls[0].sql).toContain("status = 'sending'");
    expect(calls[0].values[1]).toBe("pending");
    expect(calls[0].values[2]).toBe("2026-07-08T00:05:00.000Z");
    expect(calls[0].values.slice(5)).toEqual(["d1", "worker-1"]);
  });

  it("dead-letters a failed delivery when no retry time is supplied", async () => {
    const { db, calls } = fakeDb();
    const outbox = createPostgresAgentWebhookOutbox({ db, now });
    await expect(
      outbox.markFailed({ deliveryId: "d1", claimOwnerId: "worker-1", error: "exhausted", retryAt: null }),
    ).resolves.toBe(false);
    expect(calls[0].values[1]).toBe("failed");
    expect(calls[0].values[2]).toBeNull();
  });

  it("lists dead-lettered deliveries for ops", async () => {
    const { db, calls } = fakeDb([]);
    const outbox = createPostgresAgentWebhookOutbox({ db, now });
    await outbox.listDeadLettered(50);
    expect(calls[0].sql).toContain("WHERE status = 'failed'");
    expect(calls[0].values).toEqual([50]);
  });

  it("filters client delivery history by account before applying the limit", async () => {
    const { db, calls } = fakeDb([]);
    const outbox = createPostgresAgentWebhookOutbox({ db, now });
    await outbox.listForClient("ocl_1", 25, "acc_buyer");
    expect(calls[0].sql).toContain("account_id = $2");
    expect(calls[0].values).toEqual(["ocl_1", "acc_buyer", 25]);
  });
});
