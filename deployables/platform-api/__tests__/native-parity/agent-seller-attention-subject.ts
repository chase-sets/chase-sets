import type { Subject } from "./bench";
import { sellerDesk } from "./seller-desk-subject";

/** What agents are told at `/mcp` of what waits for a seller. */
export const agentSellerAttention: Subject = {
  ...sellerDesk,
  mount: "agent-tools",
  native: "agent-tools,seller-desk",
  // Identity is asked who operates the platform.
  grants: { ...sellerDesk.grants, identity: ["SELECT ON event_store_events"] },
  hasStreams: true,
  keepsCalls: true,
};
