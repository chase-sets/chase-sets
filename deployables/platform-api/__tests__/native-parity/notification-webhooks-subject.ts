import type { Subject } from "./bench";
import { seedCallers } from "./callers";
import { composeTypeScriptApi } from "./hosts";
import { startSns } from "./webhook-providers";

/** Providers sign in to nothing. The bench has the databases every host needs. */
export const notificationWebhooks: Subject = {
  context: "notifications",
  mount: "notification-webhooks",
  prefix: "notifications/provider",
  others: [],
  grants: {
    notifications: [
      "SELECT, INSERT ON notification_email_provider_events",
      "SELECT, INSERT ON notification_mobile_message_provider_events",
    ],
  },
  seed: async (urls) => {
    await startSns();
    const { pools, close } = composeTypeScriptApi(urls);
    try {
      const { callers, tokens } = await seedCallers(pools.auth!, pools.identity!);
      return { callers, secrets: tokens };
    } finally {
      await close();
    }
  },
};
