import type { PlatformApiContextName } from "../../src/config";
import type { Subject } from "./bench";
import { platformOperations } from "./platform-operations-subject";

/** The contexts whose policies the console tells, besides Platform Operations. */
export const owners = [
  "payments",
  "identity",
  "settlement",
  "commercial-terms",
  "marketplace",
  "pricing",
  "public-presence",
  "discovery",
  "ordering",
] as const satisfies readonly PlatformApiContextName[];

const documents = "SELECT ON platform_policy_documents, platform_policy_document_history";

/** The policies of every context, under their own name in the native host. */
export const policyConsole: Subject = {
  ...platformOperations,
  mount: "policy-console",
  prefix: "platform",
  // The last two are followed by Platform Operations, which a TypeScript host asks how far they are.
  others: [...owners.filter((owner) => owner !== "identity"), "inventory", "fulfillment"],
  grants: {
    ...Object.fromEntries(owners.map((owner) => [owner, [documents]])),
    "platform-operations": [
      documents,
      `SELECT ON event_projection_blocked_streams, event_projection_group_generations, event_projection_poison_events,
        event_projection_recovery_markers, event_store_events, event_subscription_applications,
        event_subscription_checkpoints`,
    ],
  },
};
