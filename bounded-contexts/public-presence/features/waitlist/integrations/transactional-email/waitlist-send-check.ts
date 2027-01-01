import type { PgQueryable } from "@chase-sets/event-core-postgres";
import type { ClaimedNotificationDelivery, NotificationSendCheck } from "@chase-sets/outbound-messaging";
import { readWaitlistSend } from "../../read-model/email-choices";
import { isCommercialWaitlistTemplate } from "./transactional-email-intents";

/** Why a commercial email that was queued is not sent, as its outbox row names it. */
export const WAITLIST_SEND_SUPPRESSED = {
  noLink: "waitlist-emails-no-link",
  stopped: "waitlist-emails-stopped",
  noPostalAddress: "waitlist-emails-no-postal-address",
} as const;

/**
 * The last word on a commercial waitlist email before each attempt to send it. What was true when it was queued
 * may not be now: the address may have stopped these emails, and our postal address may be gone or another. One
 * that may not go is ended for good. Every other delivery goes as it is.
 */
export function createWaitlistSendCheck(db: PgQueryable): NotificationSendCheck {
  return {
    async checkNotificationSend(delivery, { claimOwnerId, now }) {
      if (!isCommercialWaitlistTemplate(templateOf(delivery))) {
        return { send: delivery };
      }
      const { deliveryId, attemptCount } = delivery;
      const send = await readWaitlistSend(db, { deliveryId, claimOwnerId, attemptCount });
      if (!send || now() >= send.claimedUntil) return { claimLost: true };
      if (!send.known) return { suppressedBy: WAITLIST_SEND_SUPPRESSED.noLink };
      if (send.stopped) return { suppressedBy: WAITLIST_SEND_SUPPRESSED.stopped };
      if (!send.postalAddress) {
        console.warn(
          "A waitlist email was not sent: the policy public-presence.waitlist-emails has no postal address.",
          {
            deliveryId,
          },
        );
        return { suppressedBy: WAITLIST_SEND_SUPPRESSED.noPostalAddress };
      }
      return { send: withPostalAddress(delivery, send.postalAddress) };
    },
  };
}

function templateOf({ message, channel }: ClaimedNotificationDelivery) {
  const own = channel.channel === "email" && "templateId" in channel ? channel.templateId?.trim() : undefined;
  return own || message.templateId;
}

function withPostalAddress(delivery: ClaimedNotificationDelivery, postalAddress: string): ClaimedNotificationDelivery {
  const { message, channel } = delivery;
  return {
    ...delivery,
    message: { ...message, templateData: { ...message.templateData, postalAddress } },
    channel:
      "templateData" in channel && channel.templateData
        ? { ...channel, templateData: { ...channel.templateData, postalAddress } }
        : channel,
  };
}
