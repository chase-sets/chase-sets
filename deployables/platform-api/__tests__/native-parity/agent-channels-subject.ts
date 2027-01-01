import type { Subject } from "./bench";
import { channels } from "./channels-subject";

/** What agents read of a seller's channels at `/mcp`. A tool needs what the route that says it needs. */
export const agentChannels: Subject = {
  ...channels,
  mount: "agent-tools",
  native: "agent-tools,channels",
  // Identity is asked who operates the platform.
  grants: { ...channels.grants, identity: ["SELECT ON event_store_events"] },
  hasStreams: true,
  keepsCalls: true,
};
