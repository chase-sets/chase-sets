import type { Subject } from "./bench";
import { seedPages } from "./agent-commerce-subject";
import { seedDiscovery } from "./discovery-fixtures";
import { discovery } from "./discovery-subject";
import { composeTypeScriptApi } from "./hosts";

/**
 * What agents call at `/mcp`. A tool reads what the route of its context does that says the same, so that
 * context needs no other grants; how many calls run and what became of each is the platform's own.
 */
export const agentCalls: Subject = {
  ...discovery,
  mount: "agent-tools",
  native: "agent-tools,discovery",
  keepsCalls: true,
  // Identity's events say who operates the platform.
  grants: { ...discovery.grants, identity: ["SELECT ON event_store_events"] },
  seed: async (urls) => {
    const fixture = await seedDiscovery(urls);
    const { pools, close } = composeTypeScriptApi(urls);
    try {
      await seedPages(pools.discovery!);
      return fixture;
    } finally {
      await close();
    }
  },
};
