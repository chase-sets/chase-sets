import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

import { admitPostgresClientConnection, createPgClient } from "../infrastructure/event-core-postgres/pool.ts";
import {
  discoveryStagingReaderPreflightAuthorityPath,
  isDiscoveryStagingOwnerTarget,
  isDiscoveryStagingReaderPreflightDispatch,
} from "./terraform-state-database-urls.mjs";

const reader = "cs_staging_discovery_suggestion_reader";

const sessionSql = `SELECT (
  current_database() = 'chase_sets_staging_discovery'
  AND session_user = 'cs_staging_discovery' AND current_user = session_user
  AND NOT pg_is_in_recovery()
  AND current_setting('transaction_read_only') = 'on'
  AND current_setting('transaction_isolation') = 'repeatable read'
) AS ok`;

// An absent reader would still inherit PUBLIC. NULL datacl is PostgreSQL's
// implicit database ACL, not an empty grant set (in particular for TEMPORARY).
const baselineSql = `WITH namespaces AS (
  SELECT oid, nspname, nspacl FROM pg_namespace
  WHERE nspname !~ '^pg_' AND nspname <> 'information_schema'
), relations AS (
  SELECT c.oid, c.relkind, c.relacl FROM pg_class c JOIN namespaces n ON n.oid = c.relnamespace
  WHERE c.relkind IN ('r', 'p', 'v', 'm', 'f', 'S')
), reader AS (
  SELECT oid, rolcanlogin, rolinherit, rolsuper, rolcreaterole, rolcreatedb, rolreplication, rolbypassrls
  FROM pg_roles WHERE rolname = $1
), public_relation_acl AS (
  SELECT c.relkind, a.privilege_type FROM relations c CROSS JOIN LATERAL aclexplode(c.relacl) a WHERE a.grantee = 0
  UNION ALL
  SELECT c.relkind, a.privilege_type FROM relations c JOIN pg_attribute col ON col.attrelid = c.oid
  CROSS JOIN LATERAL aclexplode(col.attacl) a
  WHERE c.relkind <> 'S' AND col.attnum > 0 AND NOT col.attisdropped AND a.grantee = 0
), default_acl AS (
  SELECT d.defaclobjtype, a.grantee, a.privilege_type FROM pg_default_acl d
  CROSS JOIN LATERAL aclexplode(d.defaclacl) a
  WHERE (d.defaclnamespace = 0 OR d.defaclnamespace IN (SELECT oid FROM namespaces))
    AND (d.defaclobjtype IN ('r', 'S') OR (d.defaclobjtype = 'n' AND a.privilege_type = 'CREATE'))
), definer_routines AS (
  SELECT p.oid, p.proowner, p.proacl FROM pg_proc p JOIN namespaces n ON n.oid = p.pronamespace WHERE p.prosecdef
), reader_object_acl AS MATERIALIZED (
  SELECT 'schema_create' AS kind, has_schema_privilege(r.oid, n.oid, 'CREATE') AS allowed
  FROM reader r CROSS JOIN namespaces n
  UNION ALL
  SELECT 'relation_read', has_table_privilege(r.oid, c.oid, 'SELECT') OR has_any_column_privilege(r.oid, c.oid, 'SELECT')
  FROM reader r CROSS JOIN relations c WHERE c.relkind <> 'S'
  UNION ALL
  SELECT 'relation_dml', has_table_privilege(r.oid, c.oid, 'INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER,MAINTAIN')
    OR has_any_column_privilege(r.oid, c.oid, 'INSERT,UPDATE,REFERENCES')
  FROM reader r CROSS JOIN relations c WHERE c.relkind <> 'S'
  UNION ALL
  SELECT 'sequence', has_sequence_privilege(r.oid, c.oid, 'USAGE,SELECT,UPDATE')
  FROM reader r CROSS JOIN relations c WHERE c.relkind = 'S'
  UNION ALL
  SELECT 'definer_execute', has_function_privilege(r.oid, p.oid, 'EXECUTE') FROM reader r CROSS JOIN definer_routines p
)
SELECT
  (to_regclass('public.discovery_suggestion_items') IS NOT NULL OR
    to_regclass('public.discovery_suggestion_vocabulary_candidates') IS NOT NULL) AS serving_view_exists,
  (to_regclass('public.discovery_search_items') IS NOT NULL AND
    to_regclass('public.platform_policy_documents') IS NOT NULL AND
    to_regclass('public.platform_policy_document_history') IS NOT NULL) AS source_relations_present,
  d.datacl IS NULL AS database_acl_implicit,
  EXISTS (SELECT 1 FROM aclexplode(coalesce(d.datacl, acldefault('d', d.datdba))) a
    WHERE a.grantee = 0 AND a.privilege_type = 'CREATE') AS public_database_create,
  EXISTS (SELECT 1 FROM aclexplode(coalesce(d.datacl, acldefault('d', d.datdba))) a
    WHERE a.grantee = 0 AND a.privilege_type = 'TEMPORARY') AS public_database_temporary,
  EXISTS (SELECT 1 FROM namespaces n CROSS JOIN LATERAL aclexplode(n.nspacl) a
    WHERE a.grantee = 0 AND a.privilege_type = 'CREATE') AS public_schema_create,
  EXISTS (SELECT 1 FROM public_relation_acl WHERE relkind <> 'S' AND privilege_type = 'SELECT') AS public_relation_read,
  EXISTS (SELECT 1 FROM public_relation_acl WHERE relkind <> 'S' AND privilege_type <> 'SELECT') AS public_relation_dml,
  EXISTS (SELECT 1 FROM public_relation_acl WHERE relkind = 'S') AS public_sequence,
  EXISTS (SELECT 1 FROM definer_routines p CROSS JOIN LATERAL aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
    WHERE a.grantee = 0 AND a.privilege_type = 'EXECUTE') AS public_definer_execute,
  EXISTS (SELECT 1 FROM pg_largeobject_metadata l WHERE current_setting('lo_compat_privileges') = 'on'
    OR EXISTS (SELECT 1 FROM aclexplode(l.lomacl) a WHERE a.grantee = 0)) AS public_large_object,
  EXISTS (SELECT 1 FROM default_acl WHERE grantee = 0 AND defaclobjtype = 'r') AS public_default_relation,
  EXISTS (SELECT 1 FROM default_acl WHERE grantee = 0 AND defaclobjtype = 'S') AS public_default_sequence,
  EXISTS (SELECT 1 FROM default_acl WHERE grantee = 0 AND defaclobjtype = 'n') AS public_default_schema_create,
  r.oid IS NOT NULL AS reader_present,
  CASE WHEN r.oid IS NULL THEN false ELSE r.rolcanlogin END AS reader_login,
  CASE WHEN r.oid IS NULL THEN false ELSE r.rolinherit END AS reader_inherit,
  CASE WHEN r.oid IS NULL THEN false ELSE
    r.rolsuper OR r.rolcreaterole OR r.rolcreatedb OR r.rolreplication OR r.rolbypassrls END AS reader_privileged,
  -- PostgreSQL can create a reverse ADMIN-only grant without granting role access.
  EXISTS (SELECT 1 FROM pg_auth_members m
    WHERE m.member = r.oid
      OR (m.roleid = r.oid AND NOT (m.admin_option AND NOT m.set_option AND NOT m.inherit_option))
  ) AS reader_membership,
  CASE WHEN r.oid IS NULL THEN false ELSE has_database_privilege(r.oid, d.oid, 'CONNECT') END AS reader_connect,
  CASE WHEN r.oid IS NULL THEN false ELSE has_database_privilege(r.oid, d.oid, 'CREATE') END AS reader_database_create,
  CASE WHEN r.oid IS NULL THEN false ELSE has_database_privilege(r.oid, d.oid, 'TEMPORARY') END AS reader_database_temporary,
  CASE WHEN r.oid IS NULL THEN false ELSE has_schema_privilege(r.oid, target.oid, 'USAGE') END AS reader_schema_usage,
  (r.oid IS NOT NULL AND (r.oid = d.datdba OR EXISTS (
    SELECT 1 FROM pg_shdepend s
    WHERE s.dbid = d.oid AND s.refclassid = 'pg_authid'::regclass AND s.refobjid = r.oid AND s.deptype = 'o'
  ))) AS reader_owns_objects,
  EXISTS (SELECT 1 FROM reader_object_acl WHERE kind = 'schema_create' AND allowed) AS reader_schema_create,
  EXISTS (SELECT 1 FROM reader_object_acl WHERE kind = 'relation_read' AND allowed) AS reader_relation_read,
  EXISTS (SELECT 1 FROM reader_object_acl WHERE kind = 'relation_dml' AND allowed) AS reader_relation_dml,
  EXISTS (SELECT 1 FROM reader_object_acl WHERE kind = 'sequence' AND allowed) AS reader_sequence,
  EXISTS (SELECT 1 FROM reader_object_acl WHERE kind = 'definer_execute' AND allowed) AS reader_definer_execute,
  EXISTS (SELECT 1 FROM pg_largeobject_metadata l WHERE l.lomowner = r.oid
    OR EXISTS (SELECT 1 FROM aclexplode(l.lomacl) a WHERE a.grantee = r.oid)) AS reader_large_object,
  EXISTS (SELECT 1 FROM default_acl WHERE grantee = r.oid) AS reader_default_acl,
  EXISTS (SELECT 1 FROM reader_object_acl WHERE allowed IS NULL) AS object_acl_unknown
FROM pg_database d CROSS JOIN namespaces target LEFT JOIN reader r ON true
WHERE d.datname = current_database() AND target.nspname = 'public'`;

const sharedBlockers = [
  "public_database_create",
  "public_database_temporary",
  "public_schema_create",
  "public_relation_read",
  "public_relation_dml",
  "public_sequence",
  "public_definer_execute",
  "public_large_object",
  "public_default_relation",
  "public_default_sequence",
  "public_default_schema_create",
];
const readerBlockers = [
  "reader_inherit",
  "reader_privileged",
  "reader_membership",
  "reader_database_create",
  "reader_database_temporary",
  "reader_owns_objects",
  "reader_schema_create",
  "reader_relation_read",
  "reader_relation_dml",
  "reader_sequence",
  "reader_definer_execute",
  "reader_large_object",
  "reader_default_acl",
];
const readerRequired = ["reader_login", "reader_connect", "reader_schema_usage"];
const requiredFields = [
  "database_acl_implicit",
  "source_relations_present",
  "serving_view_exists",
  "reader_present",
  "object_acl_unknown",
  ...sharedBlockers,
  ...readerBlockers,
  ...readerRequired,
];

function unknown(reason) {
  return { outcome: "unknown", reasons: [reason] };
}

function classify(rows) {
  const row = rows?.[0];
  if (
    !Array.isArray(rows) ||
    rows.length !== 1 ||
    !row ||
    Object.keys(row).length !== requiredFields.length ||
    requiredFields.some((field) => !Object.hasOwn(row, field) || typeof row[field] !== "boolean") ||
    row.object_acl_unknown ||
    (row.database_acl_implicit && (!row.public_database_temporary || row.public_database_create)) ||
    (!row.reader_present && [...readerBlockers, ...readerRequired].some((field) => row[field]))
  )
    return unknown("catalog_acl_unknown");

  const reasons = [...sharedBlockers, ...readerBlockers, "serving_view_exists"].filter((field) => row[field]);
  if (!row.source_relations_present) reasons.push("source_relations_missing");
  if (row.reader_present)
    reasons.push(...readerRequired.filter((field) => !row[field]).map((field) => `${field}_missing`));
  return {
    outcome: reasons.length ? "blocked" : row.reader_present ? "compliant_existing_reader" : "clean_absent_reader",
    reasons,
    baseline: Object.fromEntries(requiredFields.map((field) => [field, row[field]])),
  };
}

export async function runDiscoveryStagingReaderPreflight(argv, env, { read = readFile, create = createPgClient } = {}) {
  const expectedId = env.DISCOVERY_READER_PREFLIGHT_CLUSTER_ID;
  if (argv.length || !isDiscoveryStagingReaderPreflightDispatch(env, expectedId)) return unknown("dispatch_refused");

  let connectionString;
  try {
    const authority = JSON.parse(await read(discoveryStagingReaderPreflightAuthorityPath(env.RUNNER_TEMP), "utf8"));
    connectionString = authority.connectionString;
    const url = new URL(connectionString);
    const tlsOptions = [...url.searchParams.keys()].sort().join(",");
    if (
      Object.keys(authority).length !== 2 ||
      authority.clusterId !== expectedId ||
      !isDiscoveryStagingOwnerTarget(connectionString) ||
      !url.hostname ||
      !url.port ||
      !url.password ||
      url.hash ||
      tlsOptions !== "sslmode,sslrootcert,uselibpqcompat" ||
      admitPostgresClientConnection(connectionString, env).transport !== "verified-managed"
    )
      return unknown("target_authority_mismatch");
  } catch {
    return unknown("target_authority_mismatch");
  }

  let client;
  let transaction = false;
  let connectionFailed = false;
  let receipt = unknown("connection_refused");
  try {
    client = create(
      connectionString,
      {
        application_name: "discovery-staging-suggestion-reader-preflight",
        connectionTimeoutMillis: 10_000,
        query_timeout: 15_000,
      },
      env,
    );
    client.on("error", () => {
      connectionFailed = true;
    });
    await client.connect();
    receipt = unknown("catalog_query_refused");
    await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    transaction = true;
    await client.query("SET LOCAL statement_timeout = '10s'");
    await client.query("SET LOCAL lock_timeout = '2s'");
    await client.query("SET LOCAL search_path = pg_catalog, pg_temp");
    const { rows } = await client.query(sessionSql);
    receipt =
      Array.isArray(rows) && rows.length === 1 && rows[0]?.ok === true && Object.keys(rows[0]).length === 1
        ? classify((await client.query(baselineSql, [reader])).rows)
        : unknown("owner_session_refused");
  } catch {
    // Keep the fixed phase reason, never the driver error or raw result.
  } finally {
    try {
      if (transaction) await client.query("ROLLBACK");
    } catch {
      connectionFailed = true;
    }
    try {
      await client?.end();
    } catch {
      connectionFailed = true;
    }
  }
  return connectionFailed ? unknown("session_cleanup_unconfirmed") : receipt;
}

export function formatDiscoveryStagingReaderPreflightFailure(receipt) {
  if (receipt.outcome !== "blocked" && receipt.outcome !== "unknown") return null;
  const databaseAcl = receipt.reasons.includes("public_database_temporary")
    ? `; database_acl_implicit=${receipt.baseline.database_acl_implicit}`
    : "";
  return `Discovery staging reader ACL preflight: ${receipt.outcome}; reasons=${receipt.reasons.join(",")}${databaseAcl}`;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const receipt = await runDiscoveryStagingReaderPreflight(process.argv.slice(2), process.env);
  process.stdout.write(`${JSON.stringify(receipt)}\n`);
  const failure = formatDiscoveryStagingReaderPreflightFailure(receipt);
  if (failure !== null) {
    process.stderr.write(`${failure}\n`);
    process.exitCode = 1;
  }
}
