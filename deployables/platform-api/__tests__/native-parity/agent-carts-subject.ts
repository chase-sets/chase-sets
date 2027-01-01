import type { Subject } from "./bench";
import { checkout } from "./checkout-subject";

/** What agents read and change of a cart at `/mcp`. A tool needs what the routes of the cart need, and no more. */
export const agentCarts: Subject = {
  ...checkout,
  mount: "agent-tools",
  native: "agent-tools,checkout",
  hasStreams: true,
  keepsCalls: true,
};
