import { auth } from "./auth-subject";
import type { Subject } from "./bench";
import { identity } from "./identity-subject";

/**
 * What agents call at `/mcp` to invite somebody and have the link sent, which Identity stores and Auth sends. The
 * tools need what the routes of both need.
 */
export const agentInvitations: Subject = {
  ...auth,
  mount: "agent-tools",
  native: "agent-tools,auth,identity",
  others: [...new Set([...auth.others, ...identity.others])],
  grants: {
    ...identity.grants,
    ...auth.grants,
    identity: [...(auth.grants.identity ?? []), ...(identity.grants.identity ?? [])],
  },
  hasStreams: true,
  keepsCalls: true,
};
