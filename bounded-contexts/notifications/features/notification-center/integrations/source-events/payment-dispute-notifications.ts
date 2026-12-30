import { links as orderingLinks } from "@chase-sets/ordering/integration/link-intents";
import { defineProjectorHandlers, type ProjectorHandlerMap } from "@chase-sets/event-core/projector";
import type { NotificationMessage, NotificationOutbox } from "@chase-sets/outbound-messaging";
import { deriveDisplayReferenceOrRaw } from "@chase-sets/primitives/display-reference";
import type { AccountId, OrderId } from "@chase-sets/primitives/typed-ids";
import { t } from "../../ui/localization/translator";

export const NOTIFICATIONS_PAYMENT_DISPUTE_OUTBOX_PROJECTION = "notifications-payment-dispute-outbox-projection";

type PaymentDisputedPayload = Readonly<{
  paymentId: string;
  providerDisputeId?: string | null;
  disputeMessage?: string | null;
  disputeLifecycleState?: string | null;
  sellerPayouts?: readonly Readonly<{ orderId: string; sellerAccountId: string }>[] | null;
}>;

type DisputeNotice = "inquiry" | "inquiryClosed" | "opened" | "won" | "lost";

/** The news that makes an earlier stage of the same dispute old. Reports of a dispute can arrive out of order. */
const overtakenBy: Readonly<Record<DisputeNotice, readonly DisputeNotice[]>> = {
  inquiry: ["inquiryClosed", "opened", "won", "lost"],
  inquiryClosed: ["opened", "won", "lost"],
  opened: ["won", "lost"],
  won: [],
  lost: [],
};

/** Looks up whether one of these notifications was queued before, sent or not. */
export interface QueuedNotifications {
  anyQueued(idempotencyKeys: readonly string[]): Promise<boolean>;
}

const titles = {
  inquiry: "notifications.intents.paymentDispute.inquiry.title",
  inquiryClosed: "notifications.intents.paymentDispute.inquiryClosed.title",
  opened: "notifications.intents.paymentDispute.opened.title",
  won: "notifications.intents.paymentDispute.won.title",
  lost: "notifications.intents.paymentDispute.lost.title",
} as const;
const bodies = {
  inquiry: "notifications.intents.paymentDispute.inquiry.body",
  inquiryClosed: "notifications.intents.paymentDispute.inquiryClosed.body",
  opened: "notifications.intents.paymentDispute.opened.body",
  won: "notifications.intents.paymentDispute.won.body",
  lost: "notifications.intents.paymentDispute.lost.body",
} as const;

/**
 * A bank can ask about a payment before it disputes it, and the order can ship meanwhile. A dispute that was withdrawn
 * counts as won. Every report of a dispute before its outcome is the same news: it is open.
 */
function disputeNotice(data: PaymentDisputedPayload): DisputeNotice {
  const state = data.disputeLifecycleState ?? data.disputeMessage;
  if (data.disputeMessage === "warning_closed") return "inquiryClosed";
  if (state === "won" || state === "lost") return state;
  return data.disputeMessage?.startsWith("warning_") ? "inquiry" : "opened";
}

// Once per dispute is enough: Stripe's `won` and `lost` are final, and an appeal comes before them.
const noticeKey = (data: PaymentDisputedPayload, notice: DisputeNotice, orderId: string) =>
  `notifications:payments:dispute_${notice}:${data.providerDisputeId ?? `${data.paymentId}-dispute`}:${orderId}`;

/** Tells the seller of one order that its payment is questioned or disputed, and how that ended. */
export function mapPaymentDisputeToNotification(
  data: PaymentDisputedPayload,
  { orderId, sellerAccountId }: Readonly<{ orderId: string; sellerAccountId: string }>,
  correlationId: string,
): NotificationMessage {
  const notice = disputeNotice(data);
  const recipientAccountId = sellerAccountId as AccountId;
  const orderReference = deriveDisplayReferenceOrRaw(orderId as OrderId);
  const actionHref = orderingLinks("account-sale", { path: { orderId } }).href;
  return {
    messageType: `payments.payment-dispute.${notice}`,
    criticality: "commerce",
    recipientAccountId,
    title: t(titles[notice], { orderReference }),
    body: t(bodies[notice]),
    actionHref,
    templateId: `seller_payment_dispute_${notice}`,
    templateVersion: 1,
    locale: "en",
    templateData: { orderId, orderHref: actionHref },
    channels: [{ channel: "web", recipient: { accountId: recipientAccountId }, actionHref }],
    idempotencyKey: noticeKey(data, notice, orderId),
    correlationId,
    actor: { userId: null, accountId: recipientAccountId },
  };
}

export function buildNotificationsPaymentDisputeProjectionHandlers(
  outbox: NotificationOutbox,
  queued: QueuedNotifications,
  projectionName: string = NOTIFICATIONS_PAYMENT_DISPUTE_OUTBOX_PROJECTION,
): ProjectorHandlerMap {
  return defineProjectorHandlers<{ "payments.payment-disputed": PaymentDisputedPayload }>({
    "payments.payment-disputed": async (event) => {
      const later = overtakenBy[disputeNotice(event.data)];
      for (const payout of event.data.sellerPayouts ?? []) {
        const laterKeys = later.map((notice) => noticeKey(event.data, notice, payout.orderId));
        if (laterKeys.length > 0 && (await queued.anyQueued(laterKeys))) continue;
        await outbox.enqueueNotification({
          message: mapPaymentDisputeToNotification(event.data, payout, event.trace.traceId ?? event.id),
          source: {
            sourceEventId: event.id,
            sourceGlobalPosition: event.globalPosition,
            projectionName,
            occurredAt: event.timing.occurredAt,
          },
        });
      }
    },
  });
}
