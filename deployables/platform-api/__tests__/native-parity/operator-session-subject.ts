import type { Subject } from "./bench";
import { seedCallers } from "./callers";
import { composeTypeScriptApi } from "./hosts";

/** The rows are the Catalog's. Who operates the platform is looked up in Identity's events. */
export const operatorSession: Subject = {
  context: "catalog",
  mount: "operator-session",
  others: [],
  grants: {
    catalog: ["SELECT, INSERT, UPDATE ON catalog_operator_session_grants"],
    identity: ["SELECT ON event_store_events"],
  },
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
