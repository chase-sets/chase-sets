import type { PgQueryable } from "@chase-sets/event-core-postgres";

import { discoverySuggestionReaderViewSql, lockDiscoverySuggestionReaderViewLifecycle } from "./suggestion-reader-view";
import { discoverySuggestionVocabularyReaderViewSql } from "./suggestion-vocabulary-reader-view";

const reader = "cs_staging_discovery_suggestion_reader";
const servingViews = ["discovery_suggestion_items", "discovery_suggestion_vocabulary_candidates"];

const ownerSessionSql = `SELECT (
  current_database() = 'chase_sets_staging_discovery'
  AND session_user = 'cs_staging_discovery'
  AND current_user = session_user
  AND NOT pg_is_in_recovery()
  AND current_setting('transaction_read_only') = 'off'
) AS ok`;

const emptyTargetSql = `SELECT (
  to_regclass('public.discovery_suggestion_items') IS NULL
  AND to_regclass('public.discovery_suggestion_vocabulary_candidates') IS NULL
  AND to_regclass('public.discovery_search_items') IS NOT NULL
  AND to_regclass('public.platform_policy_documents') IS NOT NULL
  AND to_regclass('public.platform_policy_document_history') IS NOT NULL
) AS ok`;

const readerBoundarySql = `SELECT (
  r.rolcanlogin AND NOT (r.rolsuper OR r.rolinherit OR r.rolcreaterole OR r.rolcreatedb
    OR r.rolreplication OR r.rolbypassrls)
  AND NOT EXISTS (SELECT 1 FROM pg_auth_members AS m WHERE m.member = r.oid)
  AND has_database_privilege(r.oid, current_database(), 'CONNECT')
  AND NOT has_database_privilege(r.oid, current_database(), 'CREATE,TEMPORARY')
  AND has_schema_privilege(r.oid, 'public', 'USAGE')
  AND NOT EXISTS (
    SELECT 1 FROM pg_namespace AS n WHERE n.nspname !~ '^pg_' AND n.nspname <> 'information_schema'
      AND has_schema_privilege(r.oid, n.oid, 'CREATE')
  )
  AND NOT EXISTS (
    SELECT 1 FROM pg_class AS c JOIN pg_namespace AS n ON n.oid = c.relnamespace
    WHERE n.nspname !~ '^pg_' AND n.nspname <> 'information_schema'
      AND CASE WHEN c.relkind = 'S' THEN has_sequence_privilege(r.oid, c.oid, 'USAGE,SELECT,UPDATE')
        WHEN c.relkind IN ('r', 'p', 'v', 'm', 'f') THEN (
          has_table_privilege(r.oid, c.oid, 'INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER,MAINTAIN')
          OR has_any_column_privilege(r.oid, c.oid, 'INSERT,UPDATE,REFERENCES')
          OR (NOT (n.nspname = 'public' AND c.relname = ANY($2::text[]))
            AND has_any_column_privilege(r.oid, c.oid, 'SELECT'))
        ) ELSE false END
  )
) AS ok FROM pg_roles AS r WHERE r.rolname = $1`;

const installedViewsSql = `SELECT (
  count(*) = 2
  AND bool_and(c.relkind = 'v' AND pg_get_userbyid(c.relowner) = session_user
    AND has_table_privilege($1, c.oid, 'SELECT')
    AND NOT EXISTS (
      SELECT 1 FROM aclexplode(coalesce(c.relacl, acldefault('r', c.relowner))) AS a
      WHERE a.grantee <> c.relowner AND (
        a.grantee <> (SELECT oid FROM pg_roles WHERE rolname = $1)
        OR a.privilege_type <> 'SELECT' OR a.is_grantable
      )
    )
    AND NOT EXISTS (SELECT 1 FROM pg_attribute AS a WHERE a.attrelid = c.oid AND a.attacl IS NOT NULL))
) AS ok
FROM pg_class AS c JOIN pg_namespace AS n ON n.oid = c.relnamespace
WHERE n.nspname = 'public' AND c.relname = ANY($2::text[])`;

async function requireOk(db: PgQueryable, sql: string, label: string, values?: readonly unknown[]): Promise<void> {
  const { rows } = await db.query<{ ok: boolean }>(sql, values);
  if (rows.length !== 1 || rows[0]?.ok !== true) throw new Error(label);
}

export async function requireRestrictedDiscoverySuggestionReader(db: PgQueryable): Promise<void> {
  await requireOk(db, readerBoundarySql, "reader-boundary-refused", [reader, servingViews]);
}

/**
 * One fresh install on an exclusively held, directly connected staging Discovery owner session.
 * The operator must bind that session to the approved cluster and writer revision before calling.
 * The restricted role is pre-provisioned by separate authority; this operation cannot create it.
 */
export async function installStagingDiscoverySuggestionViews(db: PgQueryable): Promise<void> {
  let failure = "begin-refused";
  try {
    // Inspect the target with a fresh statement snapshot after any lock wait.
    await db.query("BEGIN ISOLATION LEVEL READ COMMITTED");
    failure = "owner-session-refused";
    await db.query("SET LOCAL search_path = pg_catalog, public, pg_temp");
    await db.query("SET LOCAL lock_timeout = '5s'");
    await db.query("SET LOCAL statement_timeout = '20s'");
    await requireOk(db, ownerSessionSql, failure);
    failure = "lifecycle-lock-refused";
    await lockDiscoverySuggestionReaderViewLifecycle(db);
    failure = "existing-view-or-missing-source";
    await requireOk(db, emptyTargetSql, failure);
    failure = "reader-boundary-refused";
    await requireRestrictedDiscoverySuggestionReader(db);
    failure = "view-install-refused";
    await db.query(discoverySuggestionReaderViewSql);
    await db.query(discoverySuggestionVocabularyReaderViewSql);
    await db.query(
      "GRANT SELECT ON public.discovery_suggestion_items, public.discovery_suggestion_vocabulary_candidates TO cs_staging_discovery_suggestion_reader",
    );
    failure = "installed-acl-refused";
    await requireOk(db, installedViewsSql, failure, [reader, servingViews]);
    await requireRestrictedDiscoverySuggestionReader(db);
  } catch {
    try {
      await db.query("ROLLBACK");
    } catch {
      throw new Error("discovery-reader-owner-rollback-unconfirmed");
    }
    throw new Error(`discovery-reader-owner-${failure}`);
  }
  try {
    await db.query("COMMIT");
  } catch {
    throw new Error("discovery-reader-owner-commit-unconfirmed");
  }
}
