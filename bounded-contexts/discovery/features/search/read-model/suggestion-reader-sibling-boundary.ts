import type { PgQueryable } from "@chase-sets/event-core-postgres";

// The staging isolation boundary in docs/runbooks/discovery-suggestion-reader-view.md:
// the managed service admits the reader to every sibling database whose ACL grants
// PUBLIC CONNECT, so admission is accepted and anything beyond it is refused. Each
// check runs as the reader itself in its own read-only session in that sibling,
// because a Discovery session cannot read another database's catalog.

const reader = "cs_staging_discovery_suggestion_reader";
const discovery = "chase_sets_staging_discovery";
const siblingName = /^[a-z_][a-z0-9_]{0,62}$/u;
const maximumSiblings = 32;

// Run in the reader's Discovery session. CONNECT is enforced regardless of host
// rules, so a database left out here cannot admit the reader.
export const discoverySuggestionReaderSiblingsSql = `SELECT COALESCE(
  array_agg(d.datname::text ORDER BY d.datname), ARRAY[]::text[]
) AS names
FROM pg_catalog.pg_database AS d
WHERE d.datallowconn AND d.datname <> pg_catalog.current_database()
  AND pg_catalog.has_database_privilege(session_user, d.oid, 'CONNECT')`;

const siblingSessionSql = `SELECT (
  pg_catalog.current_database() = $1::name AND $1::name <> '${discovery}'
  AND NOT pg_catalog.pg_is_in_recovery()
  AND session_user = '${reader}' AND current_user = session_user
  AND pg_catalog.current_setting('transaction_read_only') = 'on'
  AND EXISTS (SELECT 1 FROM pg_catalog.pg_stat_ssl WHERE pid = pg_catalog.pg_backend_pid() AND ssl)
) AS ok`;

// Effective privileges of the session's login in the current database, PUBLIC
// grants included. TEMP and LISTEN are accepted residuals and are not checked.
export const discoverySuggestionReaderSiblingPrivilegesSql = `WITH me AS (
  SELECT r.oid FROM pg_catalog.pg_roles AS r WHERE r.rolname = session_user
)
SELECT (
  (SELECT count(*) FROM me) = 1
  AND NOT pg_catalog.has_database_privilege(session_user, pg_catalog.current_database(), 'CREATE')
  AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_auth_members AS m, me WHERE m.member = me.oid)
  AND NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_namespace AS n WHERE pg_catalog.has_schema_privilege(session_user, n.oid, 'CREATE')
  )
  AND NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_class AS c JOIN pg_catalog.pg_namespace AS n ON n.oid = c.relnamespace
    WHERE n.nspname NOT IN ('pg_catalog', 'information_schema')
      AND CASE WHEN c.relkind = 'S' THEN pg_catalog.has_sequence_privilege(session_user, c.oid, 'USAGE,SELECT,UPDATE')
        WHEN c.relkind IN ('r', 'p', 'v', 'm', 'f') THEN (
          pg_catalog.has_table_privilege(session_user, c.oid,
            'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER,MAINTAIN')
          OR pg_catalog.has_any_column_privilege(session_user, c.oid, 'SELECT,INSERT,UPDATE,REFERENCES')
        ) ELSE false END
  )
  AND NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_proc AS p JOIN pg_catalog.pg_namespace AS n ON n.oid = p.pronamespace
    WHERE p.prosecdef AND n.nspname <> 'pg_catalog'
      AND pg_catalog.has_function_privilege(session_user, p.oid, 'EXECUTE')
  )
  AND pg_catalog.current_setting('lo_compat_privileges') = 'off'
  AND NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_largeobject_metadata AS l, me
    WHERE l.lomowner = me.oid OR EXISTS (
      SELECT 1 FROM pg_catalog.aclexplode(l.lomacl) AS a
      WHERE a.grantee = 0 OR pg_catalog.pg_has_role(session_user, a.grantee, 'MEMBER')
    )
  )
  AND NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_foreign_data_wrapper AS w
    WHERE pg_catalog.has_foreign_data_wrapper_privilege(session_user, w.oid, 'USAGE')
  )
  AND NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_foreign_server AS s WHERE pg_catalog.has_server_privilege(session_user, s.oid, 'USAGE')
  )
  AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_user_mappings AS u, me WHERE u.umuser = 0 OR u.umuser = me.oid)
) AS ok`;

function affirmative(rows: readonly unknown[]): boolean {
  const row = rows.length === 1 ? rows[0] : undefined;
  return (
    typeof row === "object" &&
    row !== null &&
    Object.keys(row).length === 1 &&
    (row as { ok?: unknown }).ok === true
  );
}

/** Sibling names the reader is admitted to, or null when they cannot be trusted as identifiers. */
export async function readDiscoverySuggestionReaderSiblings(db: PgQueryable): Promise<readonly string[] | null> {
  const { rows } = await db.query<{ names: unknown }>(discoverySuggestionReaderSiblingsSql);
  const names = rows.length === 1 ? rows[0]?.names : undefined;
  if (
    !Array.isArray(names) ||
    names.length > maximumSiblings ||
    new Set(names).size !== names.length ||
    names.some((name) => typeof name !== "string" || !siblingName.test(name) || name === discovery)
  ) {
    return null;
  }
  return Object.freeze([...names] as string[]);
}

/** True only when the session's login holds nothing in this database beyond the accepted residuals. */
export async function discoverySuggestionReaderSiblingPrivilegesClean(db: PgQueryable): Promise<boolean> {
  return affirmative((await db.query(discoverySuggestionReaderSiblingPrivilegesSql)).rows);
}

/** Run as the reader in its own read-only TLS session in `database`; throws a fixed reason. */
export async function requireDiscoverySuggestionReaderSiblingBoundary(
  db: PgQueryable,
  database: string,
): Promise<void> {
  if (!siblingName.test(database) || database === discovery) throw new Error("reader-sibling-session-refused");
  if (!affirmative((await db.query(siblingSessionSql, [database])).rows)) {
    throw new Error("reader-sibling-session-refused");
  }
  if (!(await discoverySuggestionReaderSiblingPrivilegesClean(db))) {
    throw new Error("reader-sibling-privilege-refused");
  }
}