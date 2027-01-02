import type { Subject } from "./bench";
import { seedCallers } from "./callers";
import { composeTypeScriptApi } from "./hosts";

/** Every caller is refused before anything is read. The bench has the databases every host needs. */
export const authenticity: Subject = {
  context: "authenticity",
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
