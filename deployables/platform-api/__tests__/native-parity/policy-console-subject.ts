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
  "channels",
] as const satisfies readonly PlatformApiContextName[];

const documents = "SELECT ON platform_policy_documents, platform_policy_document_history";
/** What setting a policy takes, in each context whose policies the native host can judge. */
const changes = [
  "SELECT, INSERT ON event_store_events",
  "SELECT, INSERT, UPDATE ON event_store_streams",
  "USAGE ON SEQUENCE event_store_events_global_position_seq",
];
const set: readonly PlatformApiContextName[] = [
  "payments",
  "identity",
  "settlement",
  "commercial-terms",
  "marketplace",
  "public-presence",
  "discovery",
  "pricing",
  "ordering",
  "channels",
];

/** What keeps the documents of each context. Its others may follow contexts that are not part of the test. */
export const kept = ["platform-policy-document-projection"];

/** The policies of every context, and how they are set, under their own name in the native host. */
export const policyConsole: Subject = {
  ...platformOperations,
  mount: "policy-console",
  prefix: "platform",
  // The last two are followed by Platform Operations, which a TypeScript host asks how far they are.
  others: [...owners.filter((owner) => owner !== "identity"), "inventory", "fulfillment"],
  grants: {
    ...Object.fromEntries(owners.map((owner) => [owner, set.includes(owner) ? [documents, ...changes] : [documents]])),
    "platform-operations": [
      documents,
      ...changes,
      `SELECT ON event_projection_blocked_streams, event_projection_group_generations, event_projection_poison_events,
        event_projection_recovery_markers, event_subscription_applications,
        event_subscription_checkpoints`,
    ],
  },
};
