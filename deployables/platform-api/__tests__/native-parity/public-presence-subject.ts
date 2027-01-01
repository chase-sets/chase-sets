import type { Subject } from "./bench";
import { seedPublicPresence } from "./public-presence-fixtures";

export const publicPresence: Subject = {
  context: "public-presence",
  // Whose policies the help pages tell.
  others: ["commercial-terms", "settlement"],
  grants: {
    "public-presence": [
      `SELECT ON public_presence_waitlist_signups, public_presence_promo_bar_messages, platform_policy_documents,
        event_store_events`,
      `SELECT ON event_projection_blocked_streams, event_projection_poison_events, event_projection_recovery_markers,
        event_subscription_checkpoints`,
      "INSERT, UPDATE, DELETE ON public_presence_promo_bar_messages",
      "SELECT, UPDATE ON public_presence_waitlist_email_choices, notification_outbox",
      "INSERT ON event_store_events",
      "SELECT, INSERT, UPDATE ON event_store_streams",
      "USAGE ON SEQUENCE event_store_events_global_position_seq",
    ],
    "commercial-terms": ["SELECT ON platform_policy_documents"],
    settlement: ["SELECT ON platform_policy_documents"],
  },
  seed: seedPublicPresence,
};
