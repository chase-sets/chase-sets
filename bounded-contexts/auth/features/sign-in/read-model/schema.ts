import type { BcSchemaMigration } from "@chase-sets/bounded-context-module";

/**
 * How often a person or address tried something Auth limits, shared by every API process.
 * Unlogged: losing the counts in a database crash only starts the windows again.
 */
export const attemptCountSchemaStatements = [
  `CREATE UNLOGGED TABLE IF NOT EXISTS auth_attempt_counts (
  limit_key text PRIMARY KEY,
  attempts integer NOT NULL,
  resets_at timestamptz NOT NULL
);`,
  "CREATE INDEX IF NOT EXISTS auth_attempt_counts_resets_idx ON auth_attempt_counts (resets_at);",
] as const;

export const attemptCountSchemaMigrations: readonly BcSchemaMigration[] = [
  {
    migrationId: "20261230_auth_attempt_counts",
    description: "Count limited Auth attempts in one place for every API process.",
    statements: ["SET lock_timeout = '5s';", ...attemptCountSchemaStatements],
  },
];
