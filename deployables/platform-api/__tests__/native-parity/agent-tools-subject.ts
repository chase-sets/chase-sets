import type { Subject } from "./bench";
import { seedCallers } from "./callers";
import { composeTypeScriptApi } from "./hosts";

/** The lists are made of what the image holds. Only who operates the platform is looked up, in Identity's events. */
export const agentTools: Subject = {
  context: "platform-operations",
  mount: "agent-tools",
  others: [],
  grants: { identity: ["SELECT ON event_store_events"] },
  seed: async (urls) => {
    const { pools, close } = composeTypeScriptApi(urls);
    try {
      const { callers, tokens } = await seedCallers(pools.auth!, pools.identity!);
      return { callers, secrets: tokens };
    } finally {
      await close();
    }
  },
};
