import type { BcSchemaMigration } from "@chase-sets/bounded-context-module";

/**
 * Account-scoped links from a seller's channel SKU to one exact Catalog Product. A link is the
 * seller's own evidence, never global Catalog truth: another seller's identical SKU number is a
 * separate row. `evidence_digest` fingerprints the channel's row evidence so a changed SKU is
 * enriched again while an unchanged one is enriched once. `claim_generation` fences enrichment
 * work: each claim, reopening and deferral moves it, and only the newest claim's result may be
 * applied. `question_options` are the only answers a seller may give to an open question.
 */
const channelSkuLinkTable = `CREATE TABLE IF NOT EXISTS inventory_channel_sku_links (
  account_id text NOT NULL,
  provider_key text NOT NULL CHECK (provider_key = 'tcgplayer'),
  sku_id text NOT NULL CHECK (sku_id ~ '^[1-9][0-9]{0,15}$'),
  connection_id text NOT NULL,
  evidence_digest text NOT NULL CHECK (evidence_digest ~ '^[0-9a-f]{64}$'),
  listing jsonb NOT NULL CHECK (jsonb_typeof(listing) = 'object'),
  state text NOT NULL CHECK (state IN ('matching', 'matched', 'needs-you', 'excluded')),
  reason text NULL,
  facts jsonb NULL,
  catalog_item_id text NULL,
  dimension_id text NULL,
  question_options jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(question_options) = 'array'),
  selected_options jsonb NOT NULL DEFAULT '[]'::jsonb,
  product_id text NULL,
  seller_selection jsonb NOT NULL DEFAULT '[]'::jsonb,
  ignored boolean NOT NULL DEFAULT false,
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  claim_generation bigint NOT NULL DEFAULT 0 CHECK (claim_generation >= 0),
  next_attempt_at timestamptz NOT NULL,
  revision bigint NOT NULL DEFAULT 1 CHECK (revision >= 1),
  updated_at timestamptz NOT NULL,
  PRIMARY KEY (account_id, provider_key, sku_id),
  CHECK (state <> 'matched' OR (catalog_item_id IS NOT NULL AND product_id IS NOT NULL)),
  CHECK ((state IN ('needs-you', 'excluded')) = (reason IS NOT NULL)),
  CHECK (state <> 'needs-you' OR (catalog_item_id IS NOT NULL AND dimension_id IS NOT NULL
    AND jsonb_array_length(question_options) > 0))
)`;

/**
 * One row per account and channel SKU that a link or a stock commit has touched. It exists before
 * any link does, so a stock commit can lock a SKU's absence: link creation takes the same row lock,
 * and waits for the commit (or the commit waits for it). Locks are taken fences first, then links,
 * each in SKU order, inside the transaction that writes.
 */
const channelSkuFenceTable = `CREATE TABLE IF NOT EXISTS inventory_channel_sku_fences (
  account_id text NOT NULL,
  provider_key text NOT NULL CHECK (provider_key = 'tcgplayer'),
  sku_id text NOT NULL CHECK (sku_id ~ '^[1-9][0-9]{0,15}$'),
  PRIMARY KEY (account_id, provider_key, sku_id)
)`;

const dueIndex = `CREATE INDEX IF NOT EXISTS inventory_channel_sku_links_due_idx
  ON inventory_channel_sku_links (account_id, provider_key, next_attempt_at) WHERE state = 'matching'`;
const dueIndexMigration = dueIndex.replace("CREATE INDEX IF NOT EXISTS", "CREATE INDEX CONCURRENTLY IF NOT EXISTS");

export const inventoryChannelSkuLinkSchemaSql = `${channelSkuLinkTable};\n${dueIndex};\n${channelSkuFenceTable};`;

export const inventoryChannelSkuLinkSchemaMigrations: readonly BcSchemaMigration[] = [
  {
    migrationId: "20261214_inventory_channel_sku_links",
    description: "Create account-scoped channel SKU links to exact Catalog Products and their SKU fences.",
    statements: [channelSkuLinkTable, dueIndexMigration, channelSkuFenceTable],
  },
];
