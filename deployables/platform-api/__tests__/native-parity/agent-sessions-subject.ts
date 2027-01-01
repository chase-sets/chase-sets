import { auth } from "./auth-subject";
import type { Subject } from "./bench";

/** What agents read and change of sign-ins at `/mcp`. A tool needs what the route that does the same needs. */
export const agentSessions: Subject = {
  ...auth,
  mount: "agent-tools",
  native: "agent-tools,auth",
  hasStreams: true,
  keepsCalls: true,
};
