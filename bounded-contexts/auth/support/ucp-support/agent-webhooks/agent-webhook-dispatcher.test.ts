import { EventEmitter } from "node:events";
import type { ClientRequest } from "node:http";
import { describe, expect, it, vi } from "vitest";
import type {
  AgentWebhookOutbox,
  ClaimedAgentWebhookDelivery,
  MarkAgentWebhookDeliveryFailedInput,
  MarkAgentWebhookDeliverySentInput,
} from "./agent-webhook-outbox";
import {
  createAgentWebhookDispatcher,
  createPinnedAgentWebhookSender,
  defaultAgentWebhookRetryDelayMs,
  type AgentWebhookRequest,
  type AgentWebhookSendRequest,
} from "./agent-webhook-dispatcher";
import {
  AGENT_WEBHOOK_ID_HEADER,
  AGENT_WEBHOOK_SIGNATURE_HEADER,
  verifyAgentWebhookSignature,
} from "./webhook-signing";
import type { AgentGrantRevocations } from "@chase-sets/identity/server";
const allowedFence: AgentGrantRevocations["withActiveGrants"] = async (_account, _client, ids, work) =>
  ids.length ? work(ids) : null;

const now = () => new Date("2026-07-09T00:00:00.000Z");

function claimed(overrides: Partial<ClaimedAgentWebhookDelivery> = {}): ClaimedAgentWebhookDelivery {
  return {
    grantIds: ["grant_active"],
    outboxId: "1",
    deliveryId: "ocl_1:evt_1:ord_1",
    clientId: "ocl_1",
    accountId: "acc_buyer",
    callbackUrl: "https://agent.example/hooks",
    sourceEventId: "evt_1",
    eventType: "ordering.order.created",
    orderId: "ord_1",
    orderStatus: "created",
    payloadJson: '{"type":"order.updated","order":{"id":"ord_1","status":"created"}}',
    status: "sending",
    attemptCount: 1,
    maxAttempts: 8,
    nextAttemptAt: "2026-07-09T00:00:00.000Z",
    lastError: null,
    ...overrides,
  };
}

/**
 * An outbox that hands out `deliveries`. `beginAttempt` answers each delivery's own attempt count,
 * so a fixture's `attemptCount` is the attempt in progress; `held: false` answers that the claim is
 * no longer this owner's.
 */
function fakeOutbox(deliveries: readonly ClaimedAgentWebhookDelivery[], held = true) {
  const sent: MarkAgentWebhookDeliverySentInput[] = [];
  const failed: MarkAgentWebhookDeliveryFailedInput[] = [];
  const outbox = {
    claimPendingDeliveries: vi.fn(async () => deliveries),
    beginAttempt: vi.fn(async (input: { deliveryId: string }) =>
      held ? (deliveries.find((delivery) => delivery.deliveryId === input.deliveryId)?.attemptCount ?? 1) : null,
    ),
    markDelivered: vi.fn(async (input: MarkAgentWebhookDeliverySentInput) => {
      sent.push(input);
      return true;
    }),
    markFailed: vi.fn(async (input: MarkAgentWebhookDeliveryFailedInput) => {
      failed.push(input);
      return true;
    }),
  } as unknown as AgentWebhookOutbox;
  return { outbox, sent, failed };
}

describe("agent webhook dispatcher", () => {
  it("reports safe persistence failure only after processing later claimed deliveries", async () => {
    const { outbox, sent } = fakeOutbox([claimed(), claimed({ deliveryId: "delivery_2" })]);
    vi.mocked(outbox.markFailed).mockRejectedValueOnce(new Error("synthetic-private-storage-error"));
    let calls = 0;
    const dispatcher = createAgentWebhookDispatcher({
      outbox,
      now,
      claimOwnerId: "worker_1",
      withActiveGrants: allowedFence,
      resolveSigningSecret: async () => {
        if (++calls === 1) throw new Error("synthetic-private-secret-error");
        return "synthetic-secret";
      },
      send: async () => ({ status: 200 }),
    });
    await expect(dispatcher.runOnce()).rejects.toThrow("agent_webhook_delivery_recovery_pending");
    expect(sent).toHaveLength(1);
    expect(sent[0].deliveryId).toBe("delivery_2");
  });
  it.each(["fence", "secret"])(
    "active-stranded-recovery isolates a pre-POST %s error and processes later deliveries",
    async (boundary) => {
      const { outbox, failed, sent } = fakeOutbox([claimed(), claimed({ deliveryId: "delivery_2" })]);
      let calls = 0;
      const failOnce = () => {
        if (++calls === 1) throw new Error("synthetic-private-error");
      };
      const send = vi.fn(async () => ({ status: 200 }));
      const dispatcher = createAgentWebhookDispatcher({
        outbox,
        send,
        now,
        claimOwnerId: "worker_1",
        resolveSigningSecret: async () => {
          if (boundary === "secret") failOnce();
          return "synthetic-secret";
        },
        withActiveGrants: async (_account, _client, ids, work) => {
          if (boundary === "fence") failOnce();
          return work(ids);
        },
      });
      await expect(dispatcher.runOnce()).resolves.toMatchObject({ processed: 2 });
      expect(send).toHaveBeenCalledTimes(1);
      expect(sent).toHaveLength(1);
      expect(failed).toEqual([
        expect.objectContaining({
          deliveryId: "ocl_1:evt_1:ord_1",
          retryAt: "2026-07-09T00:00:30.000Z",
          error: "delivery_admission_unavailable",
        }),
      ]);
      expect(JSON.stringify(failed)).not.toContain("synthetic-private-error");
    },
  );

  it("active-stranded-recovery retries a thrown sender error without changing the frozen delivery", async () => {
    const delivery = claimed();
    const { outbox, failed } = fakeOutbox([delivery]);
    await createAgentWebhookDispatcher({
      outbox,
      now,
      claimOwnerId: "worker_1",
      withActiveGrants: allowedFence,
      resolveSigningSecret: async () => "synthetic-secret",
      send: async () => {
        throw new Error("synthetic-network-error");
      },
    }).runOnce();
    expect(failed).toEqual([
      expect.objectContaining({ retryAt: "2026-07-09T00:00:30.000Z", error: "delivery_transport_unavailable" }),
    ]);
    expect(delivery).toEqual(claimed());
  });
  it("agent-grant-revocation-downstream-fence awaits the original send even when releasing authority fails", async () => {
    const { outbox, sent } = fakeOutbox([claimed()]);
    let release!: () => void;
    const response = new Promise<void>((resolve) => {
      release = resolve;
    });
    let entered!: () => void;
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const send = vi.fn(async () => {
      entered();
      await response;
      return { status: 200 };
    });
    let settled = false;
    const run = createAgentWebhookDispatcher({
      outbox,
      send,
      resolveSigningSecret: async () => "synthetic-secret",
      claimOwnerId: "worker_1",
      now,
      withActiveGrants: async (_account, _client, ids, work) => {
        await work(ids);
        throw new Error("synthetic-fence-release-failure");
      },
    })
      .runOnce()
      .then(
        () => {
          settled = true;
        },
        (error: unknown) => {
          settled = true;
          return error;
        },
      );
    await started;
    // Drain the already-ready authority failure, not a wall-clock delay.
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    const prematurelySettled = settled;
    release();
    await run;
    expect(prematurelySettled).toBe(false);
    expect(send).toHaveBeenCalledTimes(1);
    expect(sent).toHaveLength(1);
  });
  it("agent-grant-revocation-downstream-fence refuses a stale claimed row before send", async () => {
    const { outbox, failed } = fakeOutbox([claimed({ grantIds: ["grant_revoked"] })]);
    const send = vi.fn(async () => ({ status: 200 }));
    await createAgentWebhookDispatcher({
      outbox,
      send,
      resolveSigningSecret: async () => "synthetic-secret",
      withActiveGrants: async () => null,
      claimOwnerId: "worker_1",
      now,
    }).runOnce();
    expect(send).not.toHaveBeenCalled();
    expect(failed[0]).toMatchObject({ retryAt: null, error: "agent_grant_revoked" });
  });
  it("signs and delivers, marking a 2xx response sent", async () => {
    const { outbox, sent } = fakeOutbox([claimed()]);
    let seen: AgentWebhookSendRequest | null = null;
    const dispatcher = createAgentWebhookDispatcher({
      outbox,
      withActiveGrants: allowedFence,
      resolveSigningSecret: async () => "whsec_secret",
      send: async (request) => {
        seen = request;
        return { status: 202 };
      },
      claimOwnerId: "worker-1",
      now,
    });

    const result = await dispatcher.runOnce();

    expect(result.processed).toBe(1);
    expect(sent[0]).toMatchObject({ deliveryId: "ocl_1:evt_1:ord_1", responseStatus: 202 });
    const request = seen as AgentWebhookSendRequest | null;
    expect(request).not.toBeNull();
    const header = request!.headers[AGENT_WEBHOOK_SIGNATURE_HEADER];
    expect(
      verifyAgentWebhookSignature({
        signingSecret: "whsec_secret",
        body: request!.body,
        header,
        nowSeconds: Math.floor(now().getTime() / 1000),
      }),
    ).toBe(true);
  });

  it("schedules a retry with backoff on a 5xx response", async () => {
    const { outbox, failed } = fakeOutbox([claimed({ attemptCount: 2 })]);
    const dispatcher = createAgentWebhookDispatcher({
      outbox,
      withActiveGrants: allowedFence,
      resolveSigningSecret: async () => "whsec_secret",
      send: async () => ({ status: 503 }),
      claimOwnerId: "worker-1",
      now,
    });

    await dispatcher.runOnce();

    expect(failed[0].retryAt).toBe(new Date(now().getTime() + defaultAgentWebhookRetryDelayMs(2)).toISOString());
    expect(failed[0].responseStatus).toBe(503);
  });

  it("dead-letters once attempts are exhausted", async () => {
    const { outbox, failed } = fakeOutbox([claimed({ attemptCount: 8, maxAttempts: 8 })]);
    const dispatcher = createAgentWebhookDispatcher({
      outbox,
      withActiveGrants: allowedFence,
      resolveSigningSecret: async () => "whsec_secret",
      send: async () => {
        throw new Error("connection reset");
      },
      claimOwnerId: "worker-1",
      now,
    });

    await dispatcher.runOnce();

    expect(failed[0].retryAt).toBeNull();
    expect(failed[0].error).toBe("delivery_outcome_unknown");
  });

  it("dead-letters at once, with a visible reason, when the callback URL is refused", async () => {
    const { outbox, failed, sent } = fakeOutbox([claimed()]);
    const dispatcher = createAgentWebhookDispatcher({
      outbox,
      withActiveGrants: allowedFence,
      resolveSigningSecret: async () => "whsec_secret",
      send: async () => ({ refused: "destination", retry: false }),
      claimOwnerId: "worker-1",
      now,
    });

    await expect(dispatcher.runOnce()).resolves.toMatchObject({ processed: 1 });

    expect(sent).toHaveLength(0);
    expect(failed).toEqual([
      expect.objectContaining({
        deliveryId: "ocl_1:evt_1:ord_1",
        error: "callback_destination_refused",
        retryAt: null,
      }),
    ]);
  });

  it("keeps the retry schedule when only the resolved address was refused", async () => {
    const { outbox, failed } = fakeOutbox([
      claimed({ attemptCount: 2 }),
      claimed({ deliveryId: "delivery_last_attempt", attemptCount: 8, maxAttempts: 8 }),
    ]);
    const dispatcher = createAgentWebhookDispatcher({
      outbox,
      withActiveGrants: allowedFence,
      resolveSigningSecret: async () => "whsec_secret",
      send: async () => ({ refused: "destination", retry: true }),
      claimOwnerId: "worker-1",
      now,
    });

    await dispatcher.runOnce();

    expect(failed).toEqual([
      expect.objectContaining({
        error: "callback_destination_refused",
        responseStatus: null,
        retryAt: new Date(now().getTime() + defaultAgentWebhookRetryDelayMs(2)).toISOString(),
      }),
      expect.objectContaining({
        deliveryId: "delivery_last_attempt",
        error: "callback_destination_refused",
        retryAt: null,
      }),
    ]);
  });

  it("records one outcome for a host with no usable address, whatever the lookup answered", async () => {
    const hosts = ["unresolved.example", "empty.example", "private.example"];
    const { outbox, failed, sent } = fakeOutbox(
      hosts.flatMap((host) => [
        claimed({ deliveryId: `${host}:retry`, callbackUrl: `https://${host}/hooks`, attemptCount: 2 }),
        claimed({ deliveryId: `${host}:last`, callbackUrl: `https://${host}/hooks`, attemptCount: 8, maxAttempts: 8 }),
      ]),
    );
    const lookup = vi.fn(async (host: string) => {
      if (host === "unresolved.example") {
        throw Object.assign(new Error("getaddrinfo ENOTFOUND unresolved.example"), { code: "ENOTFOUND" });
      }
      return host === "empty.example" ? [] : [{ address: "10.0.0.5", family: 4 }];
    });
    const request = vi.fn(() => {
      throw new Error("the transport must not be reached");
    });
    const dispatcher = createAgentWebhookDispatcher({
      outbox,
      withActiveGrants: allowedFence,
      resolveSigningSecret: async () => "whsec_secret",
      send: createPinnedAgentWebhookSender({ lookup, request }),
      claimOwnerId: "worker-1",
      now,
    });

    await dispatcher.runOnce();

    expect(lookup).toHaveBeenCalledTimes(6);
    expect(request).not.toHaveBeenCalled();
    expect(sent).toHaveLength(0);
    const recorded = (deliveryId: string) => failed.find((entry) => entry.deliveryId === deliveryId);
    for (const host of hosts) {
      expect(recorded(`${host}:retry`), host).toEqual({
        deliveryId: `${host}:retry`,
        claimOwnerId: "worker-1",
        error: "callback_destination_refused",
        responseStatus: null,
        retryAt: new Date(now().getTime() + defaultAgentWebhookRetryDelayMs(2)).toISOString(),
        now: now().toISOString(),
      });
      expect(recorded(`${host}:last`), host).toEqual({
        deliveryId: `${host}:last`,
        claimOwnerId: "worker-1",
        error: "callback_destination_refused",
        responseStatus: null,
        retryAt: null,
        now: now().toISOString(),
      });
    }
  });

  it("sends nothing for a stored loopback or private callback and records why", async () => {
    const { outbox, failed, sent } = fakeOutbox([
      claimed({ callbackUrl: "http://localhost:4000/hooks" }),
      claimed({ deliveryId: "delivery_private", callbackUrl: "https://10.0.0.8/hooks" }),
    ]);
    const lookup = vi.fn(async () => [{ address: "8.8.8.8", family: 4 }]);
    const request = vi.fn(() => {
      throw new Error("the transport must not be reached");
    });
    const dispatcher = createAgentWebhookDispatcher({
      outbox,
      withActiveGrants: allowedFence,
      resolveSigningSecret: async () => "whsec_secret",
      send: createPinnedAgentWebhookSender({ lookup, request }),
      claimOwnerId: "worker-1",
      now,
    });

    await dispatcher.runOnce();

    expect(lookup).not.toHaveBeenCalled();
    expect(request).not.toHaveBeenCalled();
    expect(sent).toHaveLength(0);
    expect(failed.map(({ deliveryId, error, retryAt }) => ({ deliveryId, error, retryAt }))).toEqual([
      { deliveryId: "ocl_1:evt_1:ord_1", error: "callback_destination_refused", retryAt: null },
      { deliveryId: "delivery_private", error: "callback_destination_refused", retryAt: null },
    ]);
  });

  it("treats a redirect answer as a failed attempt and retries later", async () => {
    const { outbox, failed, sent } = fakeOutbox([claimed()]);
    const dispatcher = createAgentWebhookDispatcher({
      outbox,
      withActiveGrants: allowedFence,
      resolveSigningSecret: async () => "whsec_secret",
      send: async () => ({ status: 307 }),
      claimOwnerId: "worker-1",
      now,
    });

    await dispatcher.runOnce();

    expect(sent).toHaveLength(0);
    expect(failed).toEqual([
      expect.objectContaining({
        error: "callback responded 307",
        responseStatus: 307,
        retryAt: new Date(now().getTime() + defaultAgentWebhookRetryDelayMs(1)).toISOString(),
      }),
    ]);
  });

  it("counts a 421 answer as a failed attempt and sends a complete, newly signed request on the retry", async () => {
    const posts: { headers: Record<string, string>; body: string; at: Date }[] = [];
    const answers = [421, 202];
    let clock = now();
    // A transport that records each POST and answers in turn. No socket is opened.
    const request: AgentWebhookRequest = (_url, options, callback) => {
      const client = new EventEmitter() as ClientRequest;
      client.end = ((body?: unknown) => {
        posts.push({
          headers: options.headers as Record<string, string>,
          body: (body as Buffer).toString("utf8"),
          at: clock,
        });
        const response = Object.assign(new EventEmitter(), {
          statusCode: answers[posts.length - 1],
          headers: {},
          destroy: () => undefined,
        });
        queueMicrotask(() => callback(response as never));
        return client;
      }) as never;
      // The request is written once its connection is made.
      queueMicrotask(() => client.emit("socket", { connecting: false }));
      return client;
    };
    const send = createPinnedAgentWebhookSender({ lookup: async () => [{ address: "8.8.8.8", family: 4 }], request });
    const run = (outbox: AgentWebhookOutbox) =>
      createAgentWebhookDispatcher({
        outbox,
        withActiveGrants: allowedFence,
        resolveSigningSecret: async () => "whsec_secret",
        send,
        claimOwnerId: "worker-1",
        now: () => clock,
      }).runOnce();

    const first = fakeOutbox([claimed()]);
    await run(first.outbox);

    expect(posts).toHaveLength(1);
    expect(first.sent).toHaveLength(0);
    expect(first.failed).toEqual([
      expect.objectContaining({
        error: "callback responded 421",
        responseStatus: 421,
        retryAt: new Date(now().getTime() + defaultAgentWebhookRetryDelayMs(1)).toISOString(),
      }),
    ]);

    clock = new Date(first.failed[0].retryAt!);
    const second = fakeOutbox([claimed({ attemptCount: 2 })]);
    await run(second.outbox);

    expect(posts).toHaveLength(2);
    expect(second.sent).toEqual([expect.objectContaining({ responseStatus: 202 })]);
    for (const post of posts) {
      expect(post.body).toBe(claimed().payloadJson);
      expect(post.headers["content-length"]).toBe(String(Buffer.byteLength(claimed().payloadJson, "utf8")));
      expect(post.headers[AGENT_WEBHOOK_ID_HEADER]).toBe(claimed().deliveryId);
      expect(
        verifyAgentWebhookSignature({
          signingSecret: "whsec_secret",
          body: post.body,
          header: post.headers[AGENT_WEBHOOK_SIGNATURE_HEADER],
          nowSeconds: Math.floor(post.at.getTime() / 1000),
        }),
      ).toBe(true);
    }
    expect(posts[1].headers[AGENT_WEBHOOK_SIGNATURE_HEADER]).not.toBe(posts[0].headers[AGENT_WEBHOOK_SIGNATURE_HEADER]);
  });

  it("dead-letters immediately when the signing secret is gone", async () => {
    const { outbox, failed } = fakeOutbox([claimed()]);
    const send = vi.fn(async () => ({ status: 200 }));
    const dispatcher = createAgentWebhookDispatcher({
      outbox,
      withActiveGrants: allowedFence,
      resolveSigningSecret: async () => null,
      send,
      claimOwnerId: "worker-1",
      now,
    });

    await dispatcher.runOnce();

    expect(send).not.toHaveBeenCalled();
    expect(failed[0].retryAt).toBeNull();
    expect(failed[0].error).toContain("signing secret");
  });

  it("stores every result under the claim it was sent with", async () => {
    const { outbox, sent, failed } = fakeOutbox([
      claimed({ deliveryId: "answers_2xx" }),
      claimed({ deliveryId: "answers_5xx" }),
      claimed({ deliveryId: "refused_url" }),
      claimed({ deliveryId: "transport_fails" }),
      claimed({ deliveryId: "grant_revoked", grantIds: [] }),
    ]);
    const answers: Record<string, () => Promise<{ status: number } | { refused: "destination"; retry: boolean }>> = {
      answers_2xx: async () => ({ status: 200 }),
      answers_5xx: async () => ({ status: 500 }),
      refused_url: async () => ({ refused: "destination", retry: false }),
      transport_fails: async () => {
        throw new Error("synthetic-network-error");
      },
    };
    await createAgentWebhookDispatcher({
      outbox,
      withActiveGrants: allowedFence,
      resolveSigningSecret: async () => "whsec_secret",
      send: (request) => answers[request.headers[AGENT_WEBHOOK_ID_HEADER]]!(),
      claimOwnerId: "worker-1",
      now,
    }).runOnce();

    expect(sent).toEqual([expect.objectContaining({ deliveryId: "answers_2xx", claimOwnerId: "worker-1" })]);
    expect(failed.map((entry) => [entry.deliveryId, entry.claimOwnerId])).toEqual([
      ["answers_5xx", "worker-1"],
      ["refused_url", "worker-1"],
      ["transport_fails", "worker-1"],
      ["grant_revoked", "worker-1"],
    ]);
  });

  it("times the retry from the attempt counted when the send started", async () => {
    const { outbox, failed } = fakeOutbox([
      claimed({ deliveryId: "second_attempt", attemptCount: 1 }),
      claimed({ deliveryId: "last_attempt", attemptCount: 7, maxAttempts: 8 }),
    ]);
    // The claim carries the attempts already made; starting the send counts one more.
    vi.mocked(outbox.beginAttempt).mockImplementation(async ({ deliveryId }) =>
      deliveryId === "second_attempt" ? 2 : 8,
    );
    await createAgentWebhookDispatcher({
      outbox,
      withActiveGrants: allowedFence,
      resolveSigningSecret: async () => "whsec_secret",
      send: async () => ({ status: 503 }),
      claimOwnerId: "worker-1",
      now,
    }).runOnce();

    expect(outbox.beginAttempt).toHaveBeenCalledWith(
      expect.objectContaining({ deliveryId: "second_attempt", claimOwnerId: "worker-1" }),
    );
    expect(failed).toEqual([
      expect.objectContaining({
        deliveryId: "second_attempt",
        retryAt: new Date(now().getTime() + defaultAgentWebhookRetryDelayMs(2)).toISOString(),
      }),
      expect.objectContaining({ deliveryId: "last_attempt", retryAt: null }),
    ]);
  });

  it("leaves an accepted delivery whose result could not be stored to claim recovery, and records no failure", async () => {
    const { outbox, failed } = fakeOutbox([claimed(), claimed({ deliveryId: "delivery_2" })]);
    vi.mocked(outbox.markDelivered).mockRejectedValueOnce(new Error("synthetic-private-storage-error"));
    const send = vi.fn(async () => ({ status: 200 }));
    const dispatcher = createAgentWebhookDispatcher({
      outbox,
      withActiveGrants: allowedFence,
      resolveSigningSecret: async () => "whsec_secret",
      send,
      claimOwnerId: "worker-1",
      now,
    });

    await expect(dispatcher.runOnce()).rejects.toThrow("agent_webhook_delivery_recovery_pending");
    expect(send).toHaveBeenCalledTimes(2);
    expect(outbox.markDelivered).toHaveBeenCalledTimes(2);
    expect(failed).toHaveLength(0);
  });

  it("skips a delivery whose claim is no longer this worker's", async () => {
    const { outbox, sent, failed } = fakeOutbox([claimed()], false);
    const send = vi.fn(async () => ({ status: 200 }));
    const dispatcher = createAgentWebhookDispatcher({
      outbox,
      withActiveGrants: allowedFence,
      resolveSigningSecret: async () => "whsec_secret",
      send,
      claimOwnerId: "worker-1",
      now,
    });

    await dispatcher.runOnce();

    expect(send).not.toHaveBeenCalled();
    expect(sent).toHaveLength(0);
    expect(failed).toHaveLength(0);
  });
});
