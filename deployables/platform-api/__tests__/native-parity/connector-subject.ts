import type { Subject } from "./bench";
import { seedCallers } from "./callers";
import { composeTypeScriptApi } from "./hosts";

/** How a seller's extension is paired. The host answers it by a name of its own, and its rows are Channels' and Auth's. */
export const connector: Subject = {
  context: "channels",
  mount: "channel-connector",
  prefix: "channels",
  others: [],
  grants: {
    channels: [
      "SELECT, INSERT, UPDATE ON channel_connector_pairings, channel_connector_liveness_authority",
      "INSERT ON channel_connector_audit",
      // The connection is only locked. What waited for the seller is tried again.
      "SELECT, UPDATE ON channel_connections, channel_outbound_operations",
      // Whether the account closes.
      "SELECT ON channel_tcgplayer_seller_binding_accounts",
      // How fast an extension uploads, which nobody changes while it is told, and how what it took stands.
      "SELECT, UPDATE ON platform_policy_documents",
      `SELECT ON platform_policy_document_history, channel_tcgplayer_seller_bindings, channels_channel_listing_links,
        channel_inventory_snapshots, channel_inventory_snapshot_rows, channel_sync_runs, channel_sync_run_rows`,
      // Whose turn it is to send something to TCGplayer, and what it took besides listings.
      "SELECT, INSERT, UPDATE ON channel_connector_dispatch_windows",
      `SELECT ON channel_order_pull_operations, channel_live_export_operations,
        channel_tracking_writeback_operations`,
      "SELECT, INSERT ON event_store_events",
      "SELECT, INSERT, UPDATE ON event_store_streams",
      "USAGE ON SEQUENCE event_store_events_global_position_seq",
      // What a read waits for that names what it must see.
      `SELECT ON event_projection_blocked_streams, event_projection_poison_events, event_projection_recovery_markers,
        event_subscription_applications, event_subscription_checkpoints`,
    ],
    auth: [
      "SELECT, INSERT ON auth_connector_clients",
      "SELECT, INSERT, UPDATE ON auth_connector_grants",
      "SELECT ON auth_first_contact_proofs",
    ],
  },
  seed: async (urls) => {
    const { pools, close } = composeTypeScriptApi(urls);
    try {
      const { callers, tokens } = await seedCallers(pools.auth, pools.identity);
      return { callers, secrets: tokens };
    } finally {
      await close();
    }
  },
};
