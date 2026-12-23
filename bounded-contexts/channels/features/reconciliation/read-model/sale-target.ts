import type { PgQueryable } from "@chase-sets/event-core-postgres";

export const channelExternalSaleUnmappableReasons = [
  "link-not-found",
  "duplicate-link",
  "account-mismatch",
  "item-not-found",
  "storage-location-not-found",
  "storage-location-not-bound",
] as const;
export type ChannelExternalSaleUnmappableReason = (typeof channelExternalSaleUnmappableReasons)[number];

export type ChannelExternalSaleTarget =
  | Readonly<{
      kind: "mapped";
      accountId: string;
      channelListingId: string;
      listingId: string;
      inventoryItemId: string;
      storageLocationId: string;
    }>
  | Readonly<{ kind: "unmappable"; reason: ChannelExternalSaleUnmappableReason }>;

type TargetRow = Readonly<{
  connection_account_id: string;
  link_account_id: string;
  listing_account_id: string;
  item_account_id: string | null;
  channel_listing_id: string;
  listing_id: string;
  inventory_item_id: string;
  storage_location_id: string | null;
  bindings: unknown;
}>;
const selectTarget = `SELECT connection.account_id AS connection_account_id,connection_fact.account_id AS link_account_id,
            listing.account_id AS listing_account_id,item.account_id AS item_account_id,
            link.channel_listing_id,link.listing_id,listing.inventory_item_id,item.storage_location_id,
            connection.bindings
     FROM channels_channel_listing_links AS link
     JOIN channel_connections AS connection ON connection.connection_id=link.connection_id
     JOIN channels_connection_facts AS connection_fact ON connection_fact.connection_id=link.connection_id
     JOIN channels_listing_publication_facts AS listing ON listing.listing_id=link.listing_id
     LEFT JOIN channels_inventory_item_facts AS item ON item.item_id=listing.inventory_item_id`;

export async function resolveChannelExternalSaleTarget(
  db: PgQueryable,
  input: Readonly<{ connectionId: string; externalListingId: string; externalOfferId: string | null }>,
): Promise<ChannelExternalSaleTarget> {
  return resolveTarget(db, input);
}

async function resolveTarget(
  db: PgQueryable,
  input: Readonly<{
    connectionId: string;
    externalListingId: string;
    externalOfferId: string | null;
    channelListingId?: string;
  }>,
): Promise<ChannelExternalSaleTarget> {
  const result = await db.query<TargetRow>(
    `${selectTarget}
     WHERE link.connection_id=$1 AND link.external_listing_id=$2
       AND (($3::text IS NULL AND link.external_offer_id IS NULL) OR link.external_offer_id=$3)
       AND ($4::text IS NULL OR link.channel_listing_id=$4)
     ORDER BY link.channel_listing_id LIMIT 2`,
    [input.connectionId, input.externalListingId, input.externalOfferId, input.channelListingId ?? null],
  );
  return mapTarget(result.rows);
}

function mapTarget(rows: readonly TargetRow[]): ChannelExternalSaleTarget {
  if (rows.length === 0) return { kind: "unmappable", reason: "link-not-found" };
  if (rows.length > 1) return { kind: "unmappable", reason: "duplicate-link" };
  const row = rows[0]!;
  if (row.item_account_id === null) return { kind: "unmappable", reason: "item-not-found" };
  if (
    row.connection_account_id !== row.link_account_id ||
    row.connection_account_id !== row.listing_account_id ||
    row.connection_account_id !== row.item_account_id
  ) {
    return { kind: "unmappable", reason: "account-mismatch" };
  }
  if (!row.storage_location_id) return { kind: "unmappable", reason: "storage-location-not-found" };
  if (!bindingIds(row.bindings).has(row.storage_location_id)) {
    return { kind: "unmappable", reason: "storage-location-not-bound" };
  }
  return {
    kind: "mapped",
    accountId: row.connection_account_id,
    channelListingId: row.channel_listing_id,
    listingId: row.listing_id,
    inventoryItemId: row.inventory_item_id,
    storageLocationId: row.storage_location_id,
  };
}

/**
 * The listing that managed a SKU's TCGplayer row when it sold. A row can pass to a newer listing before
 * the order is read, and that listing may hold other stock.
 */
export async function resolveTcgplayerOrderSaleTarget(
  db: PgQueryable,
  input: Readonly<{ accountId: string; connectionId: string; skuId: string; soldAt: string }>,
): Promise<ChannelExternalSaleTarget> {
  const target =
    (await resolveEarlierHolder(db, input)) ??
    (await resolveCurrentHolder(db, { connectionId: input.connectionId, skuId: input.skuId }));
  if (target.kind === "mapped" && target.accountId !== input.accountId)
    return { kind: "unmappable", reason: "account-mismatch" };
  return target;
}

/** Null when no listing has given the row up since the sale. */
async function resolveEarlierHolder(
  db: PgQueryable,
  input: Readonly<{ connectionId: string; skuId: string; soldAt: string }>,
): Promise<ChannelExternalSaleTarget | null> {
  const holders = await db.query<{ listing_id: string }>(
    `SELECT listing_id FROM channel_tcgplayer_row_handovers WHERE connection_id=$1 AND sku_id=$2
       AND handed_over_at=(SELECT min(handed_over_at) FROM channel_tcgplayer_row_handovers
         WHERE connection_id=$1 AND sku_id=$2 AND handed_over_at>$3::timestamptz)
     ORDER BY listing_id LIMIT 2`,
    [input.connectionId, input.skuId, input.soldAt],
  );
  if (holders.rows.length === 0) return null;
  if (holders.rows.length > 1) return { kind: "unmappable", reason: "duplicate-link" };
  const result = await db.query<TargetRow>(
    `${selectTarget}
     WHERE link.connection_id=$1 AND link.listing_id=$2`,
    [input.connectionId, holders.rows[0]!.listing_id],
  );
  return mapTarget(result.rows);
}

async function resolveCurrentHolder(
  db: PgQueryable,
  input: Readonly<{ connectionId: string; skuId: string }>,
): Promise<ChannelExternalSaleTarget> {
  // Count Links before joining target facts: damaged targets must not hide ambiguity.
  const links = await db.query<{
    channel_listing_id: string;
    external_listing_id: string;
    external_offer_id: string | null;
  }>(
    `SELECT channel_listing_id,external_listing_id,external_offer_id FROM channels_channel_listing_links
     WHERE connection_id=$1 AND channel_tcgplayer_listing_sku(external_listing_id)=$2
       AND NOT (last_desired_intent='delist' AND publish_state='delisted')
     ORDER BY channel_listing_id LIMIT 2`,
    [input.connectionId, input.skuId],
  );
  if (links.rows.length === 0) return { kind: "unmappable", reason: "link-not-found" };
  if (links.rows.length > 1) return { kind: "unmappable", reason: "duplicate-link" };
  const link = links.rows[0]!;
  return resolveTarget(db, {
    connectionId: input.connectionId,
    externalListingId: link.external_listing_id,
    externalOfferId: link.external_offer_id,
    channelListingId: link.channel_listing_id,
  });
}

/** Where a sale of one Inventory item comes from, for listings linked to that item directly. */
export async function resolveInventoryItemSaleTarget(
  db: PgQueryable,
  input: Readonly<{ accountId: string; connectionId: string; inventoryItemId: string | null }>,
): Promise<
  | Readonly<{ kind: "mapped"; inventoryItemId: string; storageLocationId: string }>
  | Extract<ChannelExternalSaleTarget, { kind: "unmappable" }>
> {
  if (input.inventoryItemId === null) return { kind: "unmappable", reason: "link-not-found" };
  const { rows } = await db.query<{
    connection_account_id: string;
    item_account_id: string | null;
    storage_location_id: string | null;
    bindings: unknown;
  }>(
    `SELECT connection.account_id AS connection_account_id,connection.bindings,item.account_id AS item_account_id,
            item.storage_location_id
     FROM channel_connections AS connection
     LEFT JOIN channels_inventory_item_facts AS item ON item.item_id=$2
     WHERE connection.connection_id=$1`,
    [input.connectionId, input.inventoryItemId],
  );
  const row = rows[0];
  if (!row) return { kind: "unmappable", reason: "link-not-found" };
  if (row.item_account_id === null) return { kind: "unmappable", reason: "item-not-found" };
  if (row.connection_account_id !== input.accountId || row.item_account_id !== input.accountId)
    return { kind: "unmappable", reason: "account-mismatch" };
  if (!row.storage_location_id) return { kind: "unmappable", reason: "storage-location-not-found" };
  if (!bindingIds(row.bindings).has(row.storage_location_id))
    return { kind: "unmappable", reason: "storage-location-not-bound" };
  return {
    kind: "mapped",
    inventoryItemId: input.inventoryItemId,
    storageLocationId: row.storage_location_id,
  };
}

function bindingIds(value: unknown): ReadonlySet<string> {
  if (!Array.isArray(value)) return new Set();
  return new Set(
    value.flatMap((candidate) => {
      if (typeof candidate !== "object" || candidate === null || Array.isArray(candidate)) return [];
      const id = (candidate as Record<string, unknown>).storageLocationId;
      return typeof id === "string" ? [id] : [];
    }),
  );
}
