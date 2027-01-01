import type { Subject } from "./bench";
import { payments } from "./payments-subject";
import { settlement } from "./settlement-subject";

/** What agents read at `/mcp` of an account's money. A tool needs what the routes that say the same need. */
export const agentWallets: Subject = {
  ...settlement,
  mount: "agent-tools",
  native: "agent-tools,settlement",
  keepsCalls: true,
};

export const agentPayments: Subject = {
  ...payments,
  mount: "agent-tools",
  native: "agent-tools,payments",
  hasStreams: true,
  keepsCalls: true,
};
