import { createHash } from "node:crypto";
import type { PgTransactionalPool } from "@chase-sets/event-core-postgres";
import { accounts, id, insert } from "./callers";
import { seedStreams } from "./fulfillment-histories";
import { ago, day } from "./times";

/** The platform administrator, as Identity knows them. */
export const admin = {
  membershipId: id("mbr", 9),
  userId: id("usr", 9),
  accountId: accounts.platform,
  roleKey: "platform-admin",
};
export const memberships = `identity.membership-${admin.membershipId}`;
/** Identity's own record of the administrator, which Auth's copy is made of. */
export const seedOperator = (identity: PgTransactionalPool) =>
  seedStreams(identity, [{ stream: memberships, events: [["identity.membership.granted", admin]] }]);

const connection = (n: number) => id("con", n);
const orders = [
  ["ready in the list", 1, "list", "Ready to Ship", {}],
  ["ready in detail", 1, "detail", "Ready to Ship", {}],
  ["ready but not accepted", 1, "list", "Ready to Ship", { accepted_at: null }],
  ["shipped", 1, "list", "Shipped", {}],
  ["sent here", 1, "list", "Ready to Ship", {}],
  ["packed here", 1, "list", "Ready to Ship", {}],
  ["given up", 1, "list", "Ready to Ship", { status: "retired" }],
  ["of another account", 1, "list", "Ready to Ship", { account_id: accounts.stranger }],
  ["ready on eBay", 2, "ebay", "ready", {}],
  ["asked for on eBay", 2, "ebay", "cancel-requested", {}],
  ["not accepted on eBay", 2, "ebay", "check-sale", { accepted_at: null }],
  ["closed on eBay", 2, "ebay", "closed", {}],
  ['"sent" on eBay \u00e9', 2, "ebay", "ready", {}],
  ["on no channel", 3, "ebay", "ready", {}],
  ["of the stranger", 4, "ebay", "ready", { account_id: accounts.stranger }],
] as const;
/** How many events there are of what was done with them. */
export const channelRecords = 3;

/** The orders the channels show, and what was done with some of them here. */
export async function seedChannelOrders(channels: PgTransactionalPool, fulfillment: PgTransactionalPool) {
  for (const [n, account_id, provider_key, status] of [
    [1, accounts.owner, "tcgplayer", "active"],
    [2, accounts.owner, "ebay", "disconnected"],
    [4, accounts.stranger, "ebay", "active"],
  ] as const)
    await insert(channels, "channels_connection_facts", {
      connection_id: connection(n),
      account_id,
      provider_key,
      environment: "sandbox",
      status,
      updated_at: ago(day),
      connection_stream_version: 1,
    });
  for (const [order_reference, n, surface, value, change] of orders)
    await insert(channels, "channel_fulfillment_orders", {
      connection_id: connection(n),
      order_reference,
      account_id: accounts.owner,
      status: "active",
      last_sequence: 1,
      accepted_at: ago(day),
      provider_order_status: { surface, value },
      ...change,
    });
  const record = (order: number, provider: string, step: string) => {
    const [reference, n] = orders[order]!;
    const name = JSON.stringify([connection(n), provider, reference]);
    const digest = createHash("sha256").update(name).digest("hex");
    return {
      stream: `fulfillment.channel-fulfillment-record-cfr_${digest}`,
      events: [[`fulfillment.channel-fulfillment-record.${step}`, {}]] as const,
    };
  };
  await seedStreams(fulfillment, [
    record(4, "tcgplayer", "dispatched"),
    record(5, "tcgplayer", "packed"),
    record(12, "ebay", "dispatched"),
  ]);
}
