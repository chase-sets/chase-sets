import { describe, expect, it, vi } from "vitest";
import type { TransportEvent } from "@chase-sets/event-core/transport";
import type { EnqueueNotificationInput } from "@chase-sets/outbound-messaging";
import { createNotificationDeliveryId } from "@chase-sets/outbound-messaging";
import { buildNotificationsPaymentDisputeProjectionHandlers } from "./payment-dispute-notifications";

const first = "ord_01ARZ3NDEKTSV4RRFFQ69G5FAV";
const second = "ord_01ARZ3NDEKTSV4RRFFQ69G5FAW";

function report(id: string, dispute: object, sellerPayouts: unknown = payouts): TransportEvent {
  return {
    id,
    type: "payments.payment-disputed",
    tenantId: "tnt_1",
    streamId: "payments.payment-pay_1",
    streamVersion: 3,
    globalPosition: "10" as never,
    trace: { traceId: "trace_1" },
    audit: { performedByUserId: "usr_1", forAccountId: "acc_1" },
    timing: { occurredAt: "2026-12-30T00:00:00.000Z", recordedAt: "2026-12-30T00:00:00.000Z" },
    metadata: {},
    data: { paymentId: "pay_1", providerDisputeId: "du_1", ...dispute, sellerPayouts },
  } as unknown as TransportEvent;
}

const payouts = [
  { orderId: first, sellerAccountId: "acc_seller_1" },
  { orderId: second, sellerAccountId: "acc_seller_2" },
];

async function sent(...events: readonly TransportEvent[]) {
  const enqueueNotification = vi.fn(async (input: EnqueueNotificationInput) => ({
    deliveryId: createNotificationDeliveryId(input.message, input.message.channels[0]!, 0),
  }));
  const handlers = buildNotificationsPaymentDisputeProjectionHandlers({ enqueueNotification } as never, {
    anyQueued: async (keys) =>
      enqueueNotification.mock.calls.some(([{ message }]) => keys.includes(message.idempotencyKey)),
  });
  for (const event of events) await handlers["payments.payment-disputed"]!(event as never);
  return enqueueNotification.mock.calls.map(([input]) => input.message);
}

describe("payment dispute notifications", () => {
  it.each([
    [{ disputeLifecycleState: "created" }, "opened", "The buyer's bank disputed the payment"],
    [{ disputeLifecycleState: "updated" }, "opened", "don't ship it"],
    [{ disputeLifecycleState: "won" }, "won", "The money is back in your balance."],
    [{ disputeLifecycleState: "lost" }, "lost", "don't ship it"],
    [{ disputeLifecycleState: "created", disputeMessage: "warning_needs_response" }, "inquiry", "You can still ship"],
    [{ disputeLifecycleState: "updated", disputeMessage: "warning_under_review" }, "inquiry", "doesn't take any money"],
    [{ disputeLifecycleState: "won", disputeMessage: "warning_closed" }, "inquiryClosed", "without a dispute"],
    [{ disputeMessage: "warning_closed" }, "inquiryClosed", "Nothing was taken from your balance"],
    [{ disputeMessage: "needs_response" }, "opened", "We'll tell you when it has ended."],
  ] as const)("tells the seller of every order about %j", async (dispute, notice, words) => {
    const messages = await sent(report("evt_1", dispute));
    expect(messages).toMatchObject([
      {
        messageType: `payments.payment-dispute.${notice}`,
        recipientAccountId: "acc_seller_1",
        actionHref: `/account/sales/${first}`,
        idempotencyKey: `notifications:payments:dispute_${notice}:du_1:${first}`,
        channels: [{ channel: "web", recipient: { accountId: "acc_seller_1" } }],
      },
      { recipientAccountId: "acc_seller_2", idempotencyKey: `notifications:payments:dispute_${notice}:du_1:${second}` },
    ]);
    expect(messages[0]!.body).toContain(words);
  });

  it("gives later reports of an open dispute the first one's key, so the seller hears of it once", async () => {
    const [created, updated] = await sent(
      report("evt_1", { disputeLifecycleState: "created" }, payouts.slice(0, 1)),
      report("evt_2", { disputeLifecycleState: "updated" }, payouts.slice(0, 1)),
    );
    expect(updated!.idempotencyKey).toBe(created!.idempotencyKey);
  });

  it("tells the seller again when a question becomes a dispute", async () => {
    const [asked, disputed] = await sent(
      report("evt_1", { disputeLifecycleState: "created", disputeMessage: "warning_needs_response" }),
      report("evt_2", { disputeLifecycleState: "updated", disputeMessage: "needs_response" }),
    ).then((messages) => messages.filter(({ recipientAccountId }) => recipientAccountId === "acc_seller_1"));
    expect(asked!.body).not.toContain("don't ship");
    expect(disputed!.body).toContain("don't ship it");
    expect(disputed!.idempotencyKey).not.toBe(asked!.idempotencyKey);
  });

  const asked = { disputeLifecycleState: "created", disputeMessage: "warning_needs_response" };
  const closed = { disputeLifecycleState: "won", disputeMessage: "warning_closed" };
  const opened = { disputeLifecycleState: "created", disputeMessage: "needs_response" };
  const updated = { disputeLifecycleState: "updated", disputeMessage: "under_review" };
  const won = { disputeLifecycleState: "won", disputeMessage: "won" };
  const lost = { disputeLifecycleState: "lost", disputeMessage: "lost" };

  // Stripe can deliver its reports in any order, and one that was missed is looked up later.
  it.each([
    ["the opening after the win", [won, opened], ["won"]],
    ["an update after the win", [opened, won, updated], ["opened", "won"]],
    ["the opening after the loss", [lost, opened], ["lost"]],
    ["the question after the dispute", [opened, asked], ["opened"]],
    ["the question's end after the dispute", [asked, opened, closed], ["inquiry", "opened"]],
    ["the question after its end", [closed, asked], ["inquiryClosed"]],
    [
      "a dispute after the question's end",
      [asked, closed, opened, lost],
      ["inquiry", "inquiryClosed", "opened", "lost"],
    ],
    ["everything in order", [asked, opened, updated, won], ["inquiry", "opened", "opened", "won"]],
  ])("says nothing that later news has overtaken: %s", async (_case, reports, notices) => {
    const messages = await sent(
      ...reports.map((dispute, index) => report(`evt_${index}`, dispute, payouts.slice(0, 1))),
    );
    expect(messages.map(({ messageType }) => messageType.split(".").at(-1))).toEqual(notices);
  });

  it("still tells of another dispute of the same payment after the first was won", async () => {
    const messages = await sent(
      report("evt_1", won, payouts.slice(0, 1)),
      report("evt_2", { ...opened, providerDisputeId: "du_2" }, payouts.slice(0, 1)),
    );
    expect(messages.map(({ idempotencyKey }) => idempotencyKey)).toEqual([
      `notifications:payments:dispute_won:du_1:${first}`,
      `notifications:payments:dispute_opened:du_2:${first}`,
    ]);
  });

  it.each([undefined, null, []])("has nobody to tell when the payment names no seller (%j)", async (sellerPayouts) => {
    expect(await sent(report("evt_1", { disputeLifecycleState: "created" }, sellerPayouts ?? null))).toEqual([]);
  });
});
