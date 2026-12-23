import type { BcSchemaMigration, BcRetentionSweep, BcRetentionExemption } from "@chase-sets/bounded-context-module";

/** eBay orders Chase Sets follows until they are shipped, cancelled or refunded. */
export const openEbayOrderSql =
  "provider_order_status->>'surface'='ebay' AND provider_order_status->>'value'<>'closed'";
const tables = [
  `CREATE TABLE IF NOT EXISTS channel_fulfillment_item_facts (
    item_id text PRIMARY KEY, account_id text NOT NULL, product_id text NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS channel_fulfillment_observations (
    provider_event_id text PRIMARY KEY, connection_id text NOT NULL, account_id text NOT NULL,
    order_reference text NOT NULL, digest text NOT NULL, sequence bigint NOT NULL,
    state text NOT NULL CHECK (state IN ('awaiting-sale','sale-absent','accepted','refused','expired')),
    reason text, received_at timestamptz NOT NULL, changed_at timestamptz NOT NULL,
    revision bigint NOT NULL DEFAULT 1
  )`,
  `CREATE TABLE IF NOT EXISTS channel_fulfillment_orders (
    connection_id text NOT NULL, order_reference text NOT NULL, account_id text NOT NULL,
    status text NOT NULL, content_digest text, last_sequence bigint NOT NULL,
    accepted_at timestamptz, revision bigint NOT NULL DEFAULT 1,
    PRIMARY KEY (connection_id,order_reference)
  )`,
  `CREATE TABLE IF NOT EXISTS channel_fulfillment_consumer (
    connection_id text PRIMARY KEY, cursor text
  )`,
] as const;
const indexes = [
  `CREATE INDEX IF NOT EXISTS channel_fulfillment_waiting_idx ON channel_fulfillment_observations
    (connection_id,order_reference,received_at) WHERE state IN ('awaiting-sale','sale-absent')`,
  `CREATE INDEX IF NOT EXISTS channel_fulfillment_retention_idx ON channel_fulfillment_observations
    (received_at,provider_event_id)`,
  `CREATE INDEX IF NOT EXISTS channel_order_committed_identity_idx ON channel_order_lines
    (connection_id, (committed_sale->'saleKey'->>'providerKey'), (committed_sale->'saleKey'->>'orderLineIdentity'))`,
  `CREATE INDEX IF NOT EXISTS channel_fulfillment_orders_ebay_idx ON channel_fulfillment_orders
    (connection_id) WHERE ${openEbayOrderSql}`,
] as const;
// Every read of one order: its latest accepted address, and what the seller is still asked about it.
const orderIndex = `channel_fulfillment_observation_order_idx ON channel_fulfillment_observations
    (connection_id,order_reference,sequence)`;
// Orders whose stock the seller settled by hand, which are packed without a recorded sale.
const settledIndex = `channel_fulfillment_settled_idx ON channel_fulfillment_observations
    (connection_id,order_reference,received_at) WHERE state='refused' AND reason='settled-by-seller'`;
const acceptedStatusColumns = [
  `ALTER TABLE channel_fulfillment_orders ADD COLUMN IF NOT EXISTS provider_order_status jsonb`,
] as const;
export const fulfillmentObservationSchemaSql =
  [
    ...tables,
    ...acceptedStatusColumns,
    ...indexes,
    `CREATE INDEX IF NOT EXISTS ${orderIndex}`,
    `CREATE INDEX IF NOT EXISTS ${settledIndex}`,
  ].join(";\n") + ";";
export const fulfillmentObservationSchemaMigrations: readonly BcSchemaMigration[] = [
  {
    migrationId: "20261008_channels_fulfillment_observations",
    description: "Recoverable PII-free fulfillment interpretation and accepted order identities.",
    statements: [
      ...tables,
      `CREATE INDEX CONCURRENTLY IF NOT EXISTS channel_fulfillment_waiting_idx ON channel_fulfillment_observations
        (connection_id,order_reference,received_at) WHERE state IN ('awaiting-sale','sale-absent')`,
      `CREATE INDEX CONCURRENTLY IF NOT EXISTS channel_fulfillment_retention_idx ON channel_fulfillment_observations
        (received_at,provider_event_id)`,
      `CREATE INDEX CONCURRENTLY IF NOT EXISTS channel_order_committed_identity_idx ON channel_order_lines
        (connection_id, (committed_sale->'saleKey'->>'providerKey'), (committed_sale->'saleKey'->>'orderLineIdentity'))`,
    ],
  },
  {
    migrationId: "20261009_channels_accepted_fulfillment_provider_status",
    description: "Retain the qualified provider status on accepted fulfillment orders; old facts remain unknown.",
    statements: acceptedStatusColumns,
  },
  {
    migrationId: "20261224_channels_open_ebay_fulfillment",
    description: "Find the eBay orders a connection still has to ship.",
    statements: [
      `CREATE INDEX CONCURRENTLY IF NOT EXISTS channel_fulfillment_orders_ebay_idx ON channel_fulfillment_orders
        (connection_id) WHERE ${openEbayOrderSql}`,
    ],
  },
  {
    migrationId: "20261227_channels_fulfillment_observation_order",
    description: "Find every read of one order.",
    statements: [`CREATE INDEX CONCURRENTLY IF NOT EXISTS ${orderIndex}`],
  },
  {
    migrationId: "20261231_channels_fulfillment_settled_orders",
    description: "Find the orders whose stock the seller settled by hand.",
    statements: [`CREATE INDEX CONCURRENTLY IF NOT EXISTS ${settledIndex}`],
  },
];
export const fulfillmentObservationRetentionSweeps: readonly BcRetentionSweep[] = [
  {
    name: "channel-fulfillment-observations",
    tableName: "channel_fulfillment_observations",
    predicateSql: "candidate.received_at < CURRENT_TIMESTAMP - make_interval(secs => 7776000)",
    orderBySql: "candidate.received_at ASC, candidate.provider_event_id ASC",
    intervalMs: 3600000,
    batchLimit: 100,
  },
];
export const fulfillmentObservationRetentionExemptions: readonly BcRetentionExemption[] = [
  {
    tableName: "channel_fulfillment_orders",
    owner: "channels",
    reason:
      "Non-PII accepted identity, status and content digest prevent re-publication after payload and candidate expiry.",
  },
];
