/** The seller's one cutover baseline and its post-stop Live check (see cutover.ts). */
export const cutoverBaselineTable = `CREATE TABLE IF NOT EXISTS inventory_switch_cutover_baselines (
  account_id text PRIMARY KEY,
  baseline_id uuid NOT NULL UNIQUE,
  run_id uuid NOT NULL,
  source text NOT NULL,
  digest text NOT NULL CHECK (digest ~ '^[a-f0-9]{64}$'),
  status text NOT NULL CHECK (status IN ('awaiting-shadow','active')),
  old_writer_stopped_at timestamptz NOT NULL,
  shadow_batch_id text NULL,
  shadow_verified_at timestamptz NULL,
  drift jsonb NULL,
  activated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (account_id, run_id)
);`;
export const cutoverBaselineIndex = `CREATE INDEX IF NOT EXISTS inventory_switch_cutover_shadow_idx
  ON inventory_switch_cutover_baselines (account_id, shadow_batch_id)
  WHERE shadow_batch_id IS NOT NULL;`;

export const cutoverBaselineIndexMigration = cutoverBaselineIndex.replace(
  "CREATE INDEX IF NOT EXISTS",
  "CREATE INDEX CONCURRENTLY IF NOT EXISTS",
);
