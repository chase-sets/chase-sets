import type { Subject } from "./bench";
import { identity } from "./identity-subject";

/** What agents read of accounts and their people at `/mcp`. A tool needs what the route that says the same needs. */
export const agentIdentity: Subject = {
  ...identity,
  mount: "agent-tools",
  native: "agent-tools,identity",
  hasStreams: true,
  keepsCalls: true,
};
