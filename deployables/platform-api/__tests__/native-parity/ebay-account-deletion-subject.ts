import type { Subject } from "./bench";
import { accounts, insert, seedCallers } from "./callers";
import { proof } from "./ebay-notices";
import { composeTypeScriptApi } from "./hosts";

/** Connections to eBay of every kind, each with a credential. Two of them, and one credential, count. */
const connections = [
  ["counts", {}, {}],
  ["counts-while-paused", { status: "paused" }, null],
  ["over", { status: "disconnected" }, {}],
  ["sandbox", { environment: "sandbox" }, {}],
  ["tcgplayer", { provider_key: "tcgplayer" }, {}],
] as const;

export const ebayAccountDeletion: Subject = {
  context: "channels",
  mount: "ebay-account-deletion",
  others: [],
  hearsEbay: true,
  grants: {
    channels: [
      // A receipt that is compared is locked, which needs the right to change it.
      "SELECT, INSERT, UPDATE ON channels_ebay_account_deletion_receipts",
      "SELECT, INSERT, UPDATE, DELETE ON channels_ebay_notification_key_names",
      "SELECT (connection_id, account_id, provider_key, environment, status) ON channel_connections",
      // Not what is sealed there.
      "SELECT (connection_id, account_id, provider_key, environment) ON channels_connection_credentials",
      `SELECT ON event_projection_blocked_streams, event_projection_poison_events, event_projection_recovery_markers,
        event_subscription_applications, event_subscription_checkpoints`,
    ],
  },
  seed: async (urls) => {
    const { pools, close } = composeTypeScriptApi(urls);
    try {
      const at = "2026-12-30T11:00:00.000Z";
      for (const [id, connection, credential] of connections) {
        await insert(pools.channels!, "channel_connections", {
          connection_id: id,
          account_id: accounts.owner,
          provider_key: "ebay",
          environment: "production",
          status: "active",
          created_at: at,
          created_at_instant: at,
          projection_updated_at: at,
          last_stream_version: 0,
          ...connection,
        });
        if (!credential) continue;
        await pools.channels!.query(
          `INSERT INTO channels_connection_credentials VALUES ($1, 'ChannelCredentialEnvelope/v1', 'oauth-token-set', $2, $3,
            $4, $1, 'ChannelOAuthTokenSet/v1', 1, 1, 'old', $5, $5, $6, $7, $7)`,
          [
            id,
            "provider_key" in connection ? connection.provider_key : "ebay",
            "environment" in connection ? connection.environment : "production",
            accounts.owner,
            Buffer.alloc(12, 1),
            Buffer.alloc(16, 1),
            at,
          ],
        );
      }
      const { callers, tokens } = await seedCallers(pools.auth!, pools.identity!);
      return { callers, secrets: [...tokens, proof] };
    } finally {
      await close();
    }
  },
};
