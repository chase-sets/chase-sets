import type { Subject } from "./bench";
import { seedNotifications } from "./notifications-fixtures";

export const notifications: Subject = {
  context: "notifications",
  // Three of the contexts whose events a read may wait for.
  others: ["ordering", "fulfillment", "payments"],
  grants: {
    notifications: [
      "SELECT, UPDATE ON web_notifications",
      "SELECT, INSERT, UPDATE ON notification_preferences",
      `SELECT ON event_projection_blocked_streams, event_projection_poison_events,
        event_projection_recovery_markers, event_subscription_checkpoints`,
    ],
  },
  seed: seedNotifications,
};
