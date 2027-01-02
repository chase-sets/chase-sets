import type { BcSchemaMigration } from "@chase-sets/bounded-context-module";
import { connectorAuditReasons, connectorAuditRoutes } from "../domain/contracts";

const statements = [
  `CREATE TABLE IF NOT EXISTS channel_connector_pairings (
    pairing_id text PRIMARY KEY,
    created_sequence bigint GENERATED ALWAYS AS IDENTITY UNIQUE,
    connection_id text NOT NULL,
    account_id text NOT NULL,
    user_id text NOT NULL,
    state text NOT NULL CHECK (state IN ('code', 'paired', 'closed')),
    revision integer NOT NULL CHECK (revision > 0),
    code_hash text UNIQUE,
    code_expires_at timestamptz NOT NULL,
    grant_id text UNIQUE,
    created_at timestamptz NOT NULL,
    closed_at timestamptz,
    last_seen_at timestamptz,
    CHECK ((state = 'closed') = (closed_at IS NOT NULL)),
    CHECK (state <> 'paired' OR grant_id IS NOT NULL)
  )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS channel_connector_pairings_live_connection_idx
    ON channel_connector_pairings (connection_id) WHERE state <> 'closed'`,
  `CREATE INDEX IF NOT EXISTS channel_connector_pairings_connection_idx
    ON channel_connector_pairings (connection_id, created_sequence DESC)`,
  `CREATE TABLE IF NOT EXISTS channel_connector_audit (
    request_id text PRIMARY KEY,
    connection_id text,
    pairing_id text,
    route text NOT NULL CHECK (route IN (${connectorAuditRoutes.map((route) => `'${route}'`).join(",")})),
    outcome text NOT NULL CHECK (outcome IN ('accepted','refused')),
    reason text NOT NULL CHECK (reason IN (${connectorAuditReasons.map((reason) => `'${reason}'`).join(",")})),
    occurred_at timestamptz NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS channel_connector_audit_connection_time_idx
    ON channel_connector_audit (connection_id, occurred_at DESC)`,
] as const;
const actorCodeIndex = `CREATE INDEX IF NOT EXISTS channel_connector_pairings_actor_code_idx
  ON channel_connector_pairings (account_id, user_id, created_sequence DESC) WHERE state = 'code'`;
const dispatchWindows = `CREATE TABLE IF NOT EXISTS channel_connector_dispatch_windows (
  connection_id text PRIMARY KEY,
  pairing_id text NOT NULL,
  reservation_id text NOT NULL,
  nonce uuid NOT NULL,
  cooldown_ms integer NOT NULL CHECK (cooldown_ms BETWEEN 10000 AND 600000),
  not_before timestamptz NOT NULL,
  completed boolean NOT NULL
)`;
const recoveryAfter =
  "ALTER TABLE channel_connector_pairings ADD COLUMN IF NOT EXISTS inventory_recovery_after timestamptz";
const skuReadsGranted =
  "ALTER TABLE channel_connector_pairings ADD COLUMN IF NOT EXISTS sku_reads_granted boolean NOT NULL DEFAULT false";
/**
 * SKU reads handed to a paired connector and not yet answered: who was asked (connection, pairing,
 * grant, account), which SKU of which product, under which Inventory claim and lease. A result is
 * admitted only by consuming its row, so a result for work never issued, issued to another pairing
 * or grant, for another product, or after its lease, is refused.
 */
const skuReadClaims = `CREATE TABLE IF NOT EXISTS channel_connector_sku_read_claims (
  connection_id text NOT NULL,
  sku_id text NOT NULL,
  pairing_id text NOT NULL,
  grant_id text NOT NULL,
  account_id text NOT NULL,
  product_id text NOT NULL,
  evidence_digest text NOT NULL,
  claim bigint NOT NULL,
  lease uuid NOT NULL,
  lease_until timestamptz NOT NULL,
  PRIMARY KEY (connection_id, sku_id)
)`;
const sessionRecoveredReservations =
  "ALTER TABLE channel_connector_pairings ADD COLUMN IF NOT EXISTS session_recovered_reservations text[] NOT NULL DEFAULT '{}'";
const marketProductChecksColumn = `ALTER TABLE channel_seller_market_evidence_requests ADD COLUMN IF NOT EXISTS product_checks jsonb`;
/**
 * When a connection may be asked again, set from its last answer, and whether a request was for
 * cards never read before. Both stay null where the previous release issued or answered.
 */
const marketRequestPaceColumns = `ALTER TABLE channel_seller_market_evidence_requests
  ADD COLUMN IF NOT EXISTS next_request_at timestamptz, ADD COLUMN IF NOT EXISTS first_read boolean`;
/**
 * The printing and language each product's asks were asked for in, by product id, and the products of an
 * answer whose sales were left out because they may be a signed-out view.
 */
const marketReadScopeColumns = `ALTER TABLE channel_seller_market_evidence_requests
  ADD COLUMN IF NOT EXISTS listings_only jsonb, ADD COLUMN IF NOT EXISTS five_sales_products text[]`;
/**
 * What each card's last read found, so that later reads fetch and store only what is new. It goes
 * with the connection's pseudonym, which disconnect and account closure delete.
 */
const marketProductReads = `CREATE TABLE IF NOT EXISTS channel_seller_market_evidence_products (
    connection_id text NOT NULL
      REFERENCES channel_seller_market_evidence_subjects (connection_id) ON DELETE CASCADE,
    provider_product_id bigint NOT NULL,
    catalog_item_id text NOT NULL,
    read_at timestamptz NOT NULL,
    latest_sale_at timestamptz,
    full_read_after timestamptz NOT NULL,
    PRIMARY KEY (connection_id, provider_product_id, catalog_item_id)
  )`;
const sellerMarketEvidence = [
  `CREATE TABLE IF NOT EXISTS channel_seller_market_evidence_requests (
    request_id uuid PRIMARY KEY,
    connection_id text NOT NULL,
    account_id text NOT NULL,
    pairing_id text NOT NULL,
    grant_id text NOT NULL,
    request jsonb NOT NULL,
    catalog_items jsonb NOT NULL,
    currency_code text NOT NULL CHECK (currency_code ~ '^[A-Z]{3}$'),
    issued_at timestamptz NOT NULL,
    expires_at timestamptz NOT NULL,
    admitted_digest text,
    admitted_at timestamptz,
    CHECK ((admitted_digest IS NULL) = (admitted_at IS NULL))
  )`,
  `CREATE INDEX IF NOT EXISTS channel_seller_market_evidence_requests_connection_idx
    ON channel_seller_market_evidence_requests (connection_id, issued_at DESC)`,
  `CREATE INDEX IF NOT EXISTS channel_seller_market_evidence_requests_expiry_idx
    ON channel_seller_market_evidence_requests (expires_at, request_id)`,
  // The only link from the pseudonym in permanent evidence events back to a seller.
  // Disconnect and account closure delete it, so replayed events resolve to no one.
  `CREATE TABLE IF NOT EXISTS channel_seller_market_evidence_subjects (
    connection_id text PRIMARY KEY,
    account_id text NOT NULL,
    subject uuid NOT NULL UNIQUE,
    created_at timestamptz NOT NULL
  )`,
  // Withdrawals waiting to be published. Disconnect writes only the pseudonym here, never the
  // account or connection, and a later worker pass publishes these in its own transaction.
  `CREATE TABLE IF NOT EXISTS channel_seller_market_evidence_pending_withdrawals (
    subject uuid PRIMARY KEY,
    reason text NOT NULL CHECK (reason IN ('disconnected'))
  )`,
  marketProductChecksColumn,
  marketRequestPaceColumns,
  marketProductReads,
] as const;
export const connectorFeedSchemaSql =
  [
    ...statements,
    actorCodeIndex,
    dispatchWindows,
    recoveryAfter,
    sessionRecoveredReservations,
    ...sellerMarketEvidence,
    skuReadsGranted,
    skuReadClaims,
  ].join(";\n") + ";";
export const connectorFeedSchemaMigrations: readonly BcSchemaMigration[] = [
  {
    migrationId: "20260914_channels_connector_pairing",
    description: "Connection-scoped one-use pairing lifecycle and credential-safe request audit.",
    statements,
  },
  {
    migrationId: "20261007_channels_connector_actor_code_index",
    description: "Bound live pairing selection to the authorizing account and user.",
    statements: [
      `CREATE INDEX CONCURRENTLY IF NOT EXISTS channel_connector_pairings_actor_code_idx
        ON channel_connector_pairings (account_id, user_id, created_sequence DESC) WHERE state = 'code'`,
    ],
  },
  {
    migrationId: "20261010_channels_staged_import_policy_audit_route",
    description: "Admit the staged-import policy read in the existing credential-safe audit.",
    statements: [
      "SET LOCAL lock_timeout = '5s'",
      "ALTER TABLE channel_connector_audit DROP CONSTRAINT IF EXISTS channel_connector_audit_route_check",
      `ALTER TABLE channel_connector_audit ADD CONSTRAINT channel_connector_audit_route_check
       CHECK (route IN (${connectorAuditRoutes.map((route) => `'${route}'`).join(",")}))`,
    ],
  },
  {
    migrationId: "20261213_channels_connector_dispatch_windows",
    description: "Fence concurrent connector dispatches and carry cooldown across pairing replacement.",
    statements: [dispatchWindows],
  },
  {
    migrationId: "20261214_channels_connector_inventory_recovery",
    description: "Limit sign-in recovery hints to one per paired connector every five minutes.",
    statements: ["SET LOCAL lock_timeout = '5s'", recoveryAfter],
  },
  {
    migrationId: "20261215_channels_connector_session_recovery",
    description: "Release session holds reported late by reservations in flight when the connector session recovered.",
    statements: ["SET LOCAL lock_timeout = '5s'", sessionRecoveredReservations],
  },
  {
    migrationId: "20261215_channels_seller_market_evidence",
    description: "Bind seller-private market evidence requests to the pairing and grant they were issued to.",
    statements: [
      sellerMarketEvidence[0],
      sellerMarketEvidence[3],
      sellerMarketEvidence[4],
      `CREATE INDEX CONCURRENTLY IF NOT EXISTS channel_seller_market_evidence_requests_connection_idx
        ON channel_seller_market_evidence_requests (connection_id, issued_at DESC)`,
      `CREATE INDEX CONCURRENTLY IF NOT EXISTS channel_seller_market_evidence_requests_expiry_idx
        ON channel_seller_market_evidence_requests (expires_at, request_id)`,
    ],
  },
  {
    migrationId: "20261216_channels_market_product_checks",
    description: "Retain only successful product check times with the seller's expiring evidence requests.",
    statements: ["SET LOCAL lock_timeout = '5s'", marketProductChecksColumn],
  },
  {
    migrationId: "20261215_channels_connector_sku_reads",
    description:
      "Open SKU links from an export only once the paired connector can read the SKUs, and bind each SKU read result to the work issued.",
    statements: ["SET LOCAL lock_timeout = '5s'", skuReadsGranted, skuReadClaims],
  },
  {
    migrationId: "20270101_channels_market_refresh_pace",
    description: "Remember each card's last market read and pace a seller's next request from the last answer.",
    statements: ["SET LOCAL lock_timeout = '5s'", marketRequestPaceColumns, marketProductReads],
  },
  {
    migrationId: "20270102_channels_market_read_scope",
    description: "Keep which printing and language a seller's request asks for, and which products' sales it left out.",
    statements: ["SET LOCAL lock_timeout = '5s'", marketReadScopeColumns],
  },
];
