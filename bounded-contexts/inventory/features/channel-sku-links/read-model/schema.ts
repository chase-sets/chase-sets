import type { BcSchemaMigration } from "@chase-sets/bounded-context-module";
import { cardDigitsSql, cardKeySql } from "./card-key";

const linkCardKey = `card_key text GENERATED ALWAYS AS ${cardKeySql("listing->>'productName'", "listing->>'number'")} STORED`;
const linkCandidateProduct = "candidate_product_id text NULL";
const linkRefusedProducts = "refused_product_ids text[] NOT NULL DEFAULT '{}'";

/**
 * Account-scoped links from a seller's channel SKU to one exact Catalog Product. A link is the
 * seller's own evidence, never global Catalog truth: another seller's identical SKU number is a
 * separate row. `evidence_digest` fingerprints the channel's row evidence so a changed SKU is
 * enriched again while an unchanged one is enriched once. `claim_generation` fences enrichment
 * work: each claim, reopening and deferral moves it, and only the newest claim's result may be
 * applied. `question_options` are the only answers a seller may give to an open question.
 * `form_evidence` is the audit trail for a matched link's form (the seller's per-SKU answer, or
 * their dated account-level statement that their listings are raw cards); `raw_candidate` is the
 * Product a SKU held on that statement becomes once the seller makes it. `seller_marked_slab` records
 * that the seller once said this SKU is a graded slab; it survives changed listing evidence, so the
 * SKU is asked about again and never defaults to raw until the seller starts it over. `card_key` names the Catalog cards the listing
 * resembles, whose TCGplayer products the connector may read to find the SKU; `candidate_product_id`
 * is the one the current claim reads, and `refused_product_ids` are those that do not list the SKU.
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
  form_evidence jsonb NULL,
  raw_candidate jsonb NULL,
  seller_marked_slab boolean NOT NULL DEFAULT false,
  ignored boolean NOT NULL DEFAULT false,
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  claim_generation bigint NOT NULL DEFAULT 0 CHECK (claim_generation >= 0),
  next_attempt_at timestamptz NOT NULL,
  revision bigint NOT NULL DEFAULT 1 CHECK (revision >= 1),
  updated_at timestamptz NOT NULL,
  ${linkCardKey},
  ${linkCandidateProduct},
  ${linkRefusedProducts},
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

/**
 * The seller's account-level statement about the form of their TCGplayer listings: one row per
 * account and provider, created unanswered. A null `assertion` means not answered or revoked.
 * Every resolution write holds this row `FOR SHARE` and every change holds it `FOR UPDATE`, so a
 * link is never resolved against a statement that has since changed.
 */
const channelSkuFormAssertionTable = `CREATE TABLE IF NOT EXISTS inventory_channel_sku_form_assertions (
  account_id text NOT NULL,
  provider_key text NOT NULL CHECK (provider_key = 'tcgplayer'),
  assertion text NULL CHECK (assertion IN ('all-raw', 'some-graded', 'raw-except-marked')),
  asserted_at timestamptz NULL,
  asserted_by text NULL,
  revision bigint NOT NULL DEFAULT 1 CHECK (revision >= 1),
  updated_at timestamptz NOT NULL,
  PRIMARY KEY (account_id, provider_key),
  CHECK ((assertion IS NULL) = (asserted_at IS NULL) AND (assertion IS NULL) = (asserted_by IS NULL))
)`;

/**
 * A reviewer's look through the SKUs held on the form question (`domain/review-look.ts`): the
 * pages they were shown, in order from the first, and each SKU's revision as shown, under one form
 * statement revision. "The rest are raw" confirms only what its look shows. One look per reviewer
 * and account. A look expires a day after the last page it recorded: an expired look is never read,
 * and the account's expired looks are deleted whenever one of its reviewers' looks is written. A
 * look is also deleted once an answer uses it.
 */
const channelSkuReviewLookTable = `CREATE TABLE IF NOT EXISTS inventory_channel_sku_review_looks (
  look_id text PRIMARY KEY,
  account_id text NOT NULL,
  actor_id text NOT NULL,
  provider_key text NOT NULL CHECK (provider_key = 'tcgplayer'),
  assertion_revision bigint NOT NULL CHECK (assertion_revision >= 1),
  seen jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(seen) = 'object'),
  next_cursor text NULL,
  started_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL,
  UNIQUE (account_id, provider_key, actor_id)
)`;

const dueIndex = `CREATE INDEX IF NOT EXISTS inventory_channel_sku_links_due_idx
  ON inventory_channel_sku_links (account_id, provider_key, next_attempt_at) WHERE state = 'matching'`;
const dueIndexMigration = dueIndex.replace("CREATE INDEX IF NOT EXISTS", "CREATE INDEX CONCURRENTLY IF NOT EXISTS");
/** Finds reopened links to match again from the facts they already have, across accounts. */
const knownFactsIndex = `CREATE INDEX IF NOT EXISTS inventory_channel_sku_links_known_facts_idx
  ON inventory_channel_sku_links (next_attempt_at) WHERE state = 'matching' AND facts IS NOT NULL AND NOT ignored`;
const knownFactsIndexMigration = knownFactsIndex.replace(
  "CREATE INDEX IF NOT EXISTS",
  "CREATE INDEX CONCURRENTLY IF NOT EXISTS",
);
/** Finds the links a Catalog Item decided when Catalog changes that item's card evidence. */
const catalogItemIndex = `CREATE INDEX IF NOT EXISTS inventory_channel_sku_links_catalog_item_idx
  ON inventory_channel_sku_links (catalog_item_id) WHERE catalog_item_id IS NOT NULL`;
const catalogItemIndexMigration = catalogItemIndex.replace(
  "CREATE INDEX IF NOT EXISTS",
  "CREATE INDEX CONCURRENTLY IF NOT EXISTS",
);

/**
 * The newest channel export whose rows opened links, per account and connection, by the channel's
 * admission order. Rows from an older export never reopen links a newer one already opened.
 */
const channelSkuListingMarkTable = `CREATE TABLE IF NOT EXISTS inventory_channel_sku_listing_marks (
  account_id text NOT NULL,
  provider_key text NOT NULL CHECK (provider_key = 'tcgplayer'),
  connection_id text NOT NULL,
  export_sequence bigint NOT NULL CHECK (export_sequence >= 1),
  updated_at timestamptz NOT NULL,
  PRIMARY KEY (account_id, provider_key, connection_id)
)`;

export const inventoryChannelSkuLinkSchemaSql = `${channelSkuLinkTable};\n${dueIndex};\n${knownFactsIndex};\n${catalogItemIndex};\n${channelSkuFenceTable};\n${channelSkuFormAssertionTable};\n${channelSkuReviewLookTable};\n${channelSkuListingMarkTable};`;

export const inventoryChannelSkuLinkSchemaMigrations: readonly BcSchemaMigration[] = [
  {
    migrationId: "20261214_inventory_channel_sku_links",
    description:
      "Create account-scoped channel SKU links to exact Catalog Products, their SKU fences and the seller's form statement.",
    statements: [channelSkuLinkTable, dueIndexMigration, channelSkuFenceTable, channelSkuFormAssertionTable],
  },
  {
    migrationId: "20261215_inventory_channel_sku_links_catalog_item_idx",
    description:
      "Index channel SKU links by the Catalog Item that decided them, to reopen them when its card evidence changes.",
    statements: [catalogItemIndexMigration],
  },
  {
    migrationId: "20261215_inventory_channel_sku_review_looks",
    description: "Keep each reviewer's look through the TCGplayer listings held on the form question.",
    statements: [channelSkuReviewLookTable],
  },
  {
    migrationId: "20261215_inventory_channel_sku_listing_marks",
    description: "Record the newest channel export that opened SKU links, so an older export cannot reopen them.",
    statements: [channelSkuListingMarkTable],
  },
  {
    migrationId: "20261222_inventory_channel_sku_link_candidates",
    description:
      "Key channel SKU links by the card they resemble, and record which TCGplayer product a claim reads and which do not list the SKU.",
    statements: [
      "SET LOCAL lock_timeout = '5s'",
      `ALTER TABLE inventory_channel_sku_links ADD COLUMN IF NOT EXISTS ${linkCardKey},
  ADD COLUMN IF NOT EXISTS ${linkCandidateProduct}, ADD COLUMN IF NOT EXISTS ${linkRefusedProducts}`,
    ],
  },
  {
    migrationId: "20261222_inventory_catalog_items_card_key_idx",
    description: "Find the Catalog cards a channel SKU link resembles.",
    statements: [
      `CREATE INDEX CONCURRENTLY IF NOT EXISTS inventory_catalog_items_card_key_idx
  ON inventory_catalog_items (${cardKeySql("title", "card_number")})`,
    ],
  },
  {
    migrationId: "20261223_inventory_channel_sku_links_known_facts_idx",
    description: "Find reopened channel SKU links that can be matched again from the facts they already have.",
    statements: [knownFactsIndexMigration],
  },
  {
    migrationId: "20270102_inventory_catalog_items_japanese_number_idx",
    description: "Find the Japanese cards with a listing's number, to compare their sets' codes.",
    statements: [
      `CREATE INDEX CONCURRENTLY IF NOT EXISTS inventory_catalog_items_japanese_number_idx
  ON inventory_catalog_items (${cardDigitsSql("card_number")}) WHERE language_code = 'ja'`,
    ],
  },
];
