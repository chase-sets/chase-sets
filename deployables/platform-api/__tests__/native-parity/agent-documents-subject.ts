import type { Subject } from "./bench";
import { seedCallers } from "./callers";
import { composeTypeScriptApi } from "./hosts";

/** The documents are made of nothing stored. The bench has the databases every host needs. */
export const agentDocuments: Subject = {
  context: "platform-operations",
  mount: "agent-documents",
  others: [],
  grants: {},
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
