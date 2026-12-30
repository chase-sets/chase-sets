import { links as orderingLinks } from "@chase-sets/ordering/integration/link-intents";
import type { ProjectorHandlerMap } from "@chase-sets/event-core/projector";
import type { TransportEvent } from "@chase-sets/event-core/transport";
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

/** Tells the seller of each order that its payment is questioned or disputed, and how that ended. */
export function mapPaymentDisputeToNotifications(
  data: PaymentDisputedPayload,
  correlationId: string,
): readonly NotificationMessage[] {
  const notice = disputeNotice(data);
  const disputeId = data.providerDisputeId ?? `${data.paymentId}-dispute`;
  return (data.sellerPayouts ?? []).map(({ orderId, sellerAccountId }) => {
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
      idempotencyKey: `notifications:payments:dispute_${notice}:${disputeId}:${orderId}`,
      correlationId,
      actor: { userId: null, accountId: recipientAccountId },
    };
  });
}

export function buildNotificationsPaymentDisputeProjectionHandlers(
  outbox: NotificationOutbox,
  projectionName: string = NOTIFICATIONS_PAYMENT_DISPUTE_OUTBOX_PROJECTION,
): ProjectorHandlerMap {
  return {
    "payments.payment-disputed": async (event: TransportEvent) => {
      const messages = mapPaymentDisputeToNotifications(
        event.data as PaymentDisputedPayload,
        event.trace.traceId ?? event.id,
      );
      for (const message of messages) {
        await outbox.enqueueNotification({
          message,
          source: {
            sourceEventId: event.id,
            sourceGlobalPosition: event.globalPosition,
            projectionName,
            occurredAt: event.timing.occurredAt,
          },
        });
      }
    },
  };
}
