import type { BcSchemaMigration } from "@chase-sets/bounded-context-module";

export const ebaySellerSetupReconciliationMigrations: readonly BcSchemaMigration[] = [
  {
    migrationId: "20261209_channels_ebay_seller_setup_reconciliation",
    description: "Persist the first eBay Sandbox activation and generation-fenced seller setup cycles.",
    statements: [
      `CREATE TABLE IF NOT EXISTS channels_ebay_setup_lifecycle (
      connection_id text PRIMARY KEY,
      first_activated_at timestamptz NULL,
      disconnected boolean NOT NULL DEFAULT false
    )`,
      `CREATE TABLE IF NOT EXISTS channels_ebay_setup_cycles (
      connection_id text NOT NULL REFERENCES channels_ebay_setup_lifecycle(connection_id),
      setup_generation bigint NOT NULL CHECK (setup_generation BETWEEN 1 AND 9007199254740991),
      account_id text NOT NULL,
      selected_at timestamptz NOT NULL,
      policy_revision text NOT NULL CHECK (policy_revision <> ''),
      schedule_generation bigint NOT NULL DEFAULT 1 CHECK (schedule_generation BETWEEN 1 AND 9007199254740991),
      attempt integer NOT NULL DEFAULT 0 CHECK (attempt >= 0),
      due_at timestamptz NULL,
      lease_id uuid NULL,
      lease_until timestamptz NULL,
      retired boolean NOT NULL DEFAULT false,
      eligibility jsonb NULL,
      PRIMARY KEY (connection_id, setup_generation),
      CHECK ((lease_id IS NULL) = (lease_until IS NULL)),
      CHECK (lease_id IS NULL OR (due_at IS NOT NULL AND attempt > 0)),
      CHECK (NOT retired OR due_at IS NULL)
    )`,
      `CREATE UNIQUE INDEX IF NOT EXISTS channels_ebay_setup_cycles_active_idx
      ON channels_ebay_setup_cycles(connection_id) WHERE NOT retired`,
      `CREATE INDEX IF NOT EXISTS channels_ebay_setup_cycles_due_idx
      ON channels_ebay_setup_cycles ((COALESCE(lease_until, due_at)), connection_id) WHERE due_at IS NOT NULL`,
    ],
  },
];
