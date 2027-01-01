import type { Subject } from "./bench";
import { platformReads } from "./platform-reads-subject";

const { control, ...reads } = platformReads;

/**
 * What agents of operators read at `/mcp` of what offers bring. The platform's own tables are in a database of their
 * own here, where the calls are kept.
 */
export const agentEconomics: Subject = {
  ...reads,
  mount: "agent-tools",
  native: `agent-tools,${control}`,
  // Identity is asked who operates the platform.
  grants: { ...reads.grants, identity: [...(reads.grants?.identity ?? []), "SELECT ON event_store_events"] },
  hasStreams: true,
  keepsCalls: true,
};
