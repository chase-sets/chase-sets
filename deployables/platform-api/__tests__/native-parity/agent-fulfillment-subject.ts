import type { Subject } from "./bench";
import { fulfillment } from "./fulfillment-subject";

/** What agents read of parcels and of returns at `/mcp`. A tool needs what the route that says it needs. */
export const agentFulfillment: Subject = {
  ...fulfillment,
  mount: "agent-tools",
  native: "agent-tools,fulfillment",
  hasStreams: true,
  keepsCalls: true,
};
