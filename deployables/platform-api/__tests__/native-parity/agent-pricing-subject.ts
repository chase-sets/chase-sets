import type { Subject } from "./bench";
import { pricing } from "./pricing-subject";

/** What agents read of a seller's prices at `/mcp`. A tool needs what the route that says it needs. */
export const agentPricing: Subject = {
  ...pricing,
  mount: "agent-tools",
  native: "agent-tools,pricing",
  hasStreams: true,
  keepsCalls: true,
};
