import type { Subject } from "./bench";
import { seedCallers } from "./callers";
import { composeTypeScriptApi } from "./hosts";

const patches = `SELECT ON realtime_projection_outbox, realtime_projection_outbox_topics,
  realtime_projection_outbox_retention, realtime_projection_topic_heads`;

/** The routes that tell pages what has changed. They are no context's own, and read what five of them keep. */
export const realtime: Subject = {
  context: "discovery",
  prefix: "realtime",
  native: "realtime,catalog,discovery,marketplace,pricing",
  others: ["catalog", "marketplace", "pricing", "commercial-terms", "inventory", "ordering", "channels"],
  grants: {
    catalog: [patches],
    discovery: [patches],
    marketplace: [patches],
    "platform-operations": [patches],
    pricing: [patches],
    // The native host asks for their addresses on the account of Marketplace and Pricing.
    "commercial-terms": [],
    inventory: [],
    ordering: [],
    channels: [],
  },
  seed: async (urls) => {
    const api = composeTypeScriptApi(urls);
    try {
      const { callers, tokens } = await seedCallers(api.pools.auth, api.pools.identity);
      return { callers, secrets: tokens };
    } finally {
      await api.close();
    }
  },
  hasStreams: true,
};
