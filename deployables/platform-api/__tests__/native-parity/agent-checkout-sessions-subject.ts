import type { Subject } from "./bench";
import { carrierKey } from "./carrier";
import { seedCheckoutEntry } from "./checkout-entry-fixtures";
import { checkoutEntry } from "./checkout-subject";

/** What agents change of a checkout at `/mcp`: where it is sent, which the carrier is asked about, and its end. */
export const agentCheckoutSessions: Subject = {
  ...checkoutEntry,
  mount: "agent-tools",
  native: "agent-tools,checkout",
  carrier: "test",
  hasStreams: true,
  keepsCalls: true,
  seed: async (urls) => {
    const { callers, secrets } = await seedCheckoutEntry(urls);
    return { callers, secrets: [...secrets, carrierKey] };
  },
};
