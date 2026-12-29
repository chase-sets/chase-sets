import type { ProjectorHandlerMap } from "@chase-sets/event-core/projector";
import type { NotificationOutbox } from "@chase-sets/outbound-messaging";

export const PAYMENTS_FRAUD_ALERT_PROJECTION = "payments-fraud-alert-projection";

/**
 * Retired: this group queued fraud signals on a notification channel nothing
 * sends. Staff now see them in Operations Attention, which reads them from the
 * event store through `listPaymentFraudSignals`. The group stays registered and
 * writes nothing until its native runner and the environments' group lists drop
 * it too.
 */
export function buildPaymentFraudAlertProjectionHandlers(
  _outbox: NotificationOutbox,
  _projectionName = PAYMENTS_FRAUD_ALERT_PROJECTION,
): ProjectorHandlerMap {
  const recordNothing = async () => {};
  return {
    "payments.payment-fraud-warning-received": recordNothing,
    "payments.payment-fraud-review-opened": recordNothing,
    "payments.payment-fraud-review-closed": recordNothing,
  };
}
