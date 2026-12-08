const sql = `WITH sibling AS (
  SELECT d.oid, d.datacl, d.datdba
  FROM pg_catalog.pg_database d
  WHERE d.datallowconn AND d.datname <> current_database()
), public_privilege AS (
  SELECT d.oid,
    COALESCE(bool_or(a.privilege_type = 'CONNECT'), false) AS connect,
    COALESCE(bool_or(a.privilege_type = 'TEMPORARY'), false) AS temporary,
    COALESCE(bool_or(a.privilege_type = 'CREATE'), false) AS create_objects
  FROM sibling d
  LEFT JOIN LATERAL pg_catalog.aclexplode(COALESCE(d.datacl, pg_catalog.acldefault('d', d.datdba))) a
    ON a.grantee = 0
  GROUP BY d.oid
)
SELECT (SELECT count(*)::int FROM public_privilege) AS "siblingDatabases",
  (SELECT count(*)::int FROM public_privilege WHERE connect) AS "publicConnect",
  (SELECT count(*)::int FROM public_privilege WHERE connect AND temporary) AS "publicConnectAndTemporary",
  (SELECT count(*)::int FROM public_privilege WHERE connect AND create_objects) AS "publicConnectAndCreate"
WHERE current_database() = 'chase_sets_staging_discovery'`;

const fields = ["siblingDatabases", "publicConnect", "publicConnectAndTemporary", "publicConnectAndCreate"];

// pg_has_role resolves the implicit pg_database_owner membership in the current
// database. Refuse that special grantee instead of interpreting it for a sibling.
const impactSql = `WITH exposed AS MATERIALIZED (
  SELECT d.oid, d.datdba, d.datistemplate,
    d.datname::text !~ '^chase_sets_staging_' AS outside_context_prefix,
    COALESCE(d.datacl, pg_catalog.acldefault('d', d.datdba)) AS acl
  FROM pg_catalog.pg_database d
  WHERE d.datallowconn AND d.datname <> current_database()
    AND EXISTS (
      SELECT 1 FROM pg_catalog.aclexplode(COALESCE(d.datacl, pg_catalog.acldefault('d', d.datdba))) a
      WHERE a.grantee = 0 AND a.privilege_type = 'CONNECT'
    )
), connect_grant AS MATERIALIZED (
  SELECT d.oid, a.grantee
  FROM exposed d CROSS JOIN LATERAL pg_catalog.aclexplode(d.acl) a
  WHERE a.grantee <> 0 AND a.privilege_type = 'CONNECT'
), public_only AS MATERIALIZED (
  SELECT d.oid AS database_oid, r.oid AS role_oid
  FROM exposed d CROSS JOIN pg_catalog.pg_roles r
  WHERE r.rolcanlogin AND NOT r.rolsuper AND NOT EXISTS (
    SELECT 1 FROM connect_grant g
    WHERE g.oid = d.oid AND pg_catalog.pg_has_role(r.oid, g.grantee, 'USAGE')
  )
)
SELECT (SELECT count(*)::int FROM exposed) AS "exposedDatabases",
  (SELECT count(*)::int FROM exposed WHERE datdba = session_user::regrole) AS "directlyOwnedBySession",
  (SELECT count(*)::int FROM exposed WHERE outside_context_prefix) AS "outsideContextPrefixDatabases",
  (SELECT count(*)::int FROM exposed d JOIN pg_catalog.pg_roles owner_role ON owner_role.oid = d.datdba
    WHERE d.outside_context_prefix AND owner_role.rolsuper) AS "outsideContextPrefixSuperuserOwnedDatabases",
  (SELECT count(*)::int FROM exposed WHERE datistemplate) AS "exposedTemplateDatabases",
  (SELECT count(*)::int FROM exposed d WHERE EXISTS (
    SELECT 1 FROM pg_catalog.aclexplode(d.acl) a
    WHERE a.grantee = 0 AND a.privilege_type = 'CONNECT' AND a.grantor <> d.datdba
  )) AS "nonOwnerPublicConnectGrantDatabases",
  (SELECT count(DISTINCT database_oid)::int FROM public_only) AS "databasesWithPublicOnlyLogin",
  (SELECT count(*)::int FROM public_only) AS "publicOnlyLoginPairs",
  (SELECT count(*)::int FROM public_only p WHERE EXISTS (
    SELECT 1 FROM pg_catalog.pg_stat_activity a WHERE a.datid = p.database_oid AND a.usesysid = p.role_oid
  )) AS "observedConnectedPublicOnlyPairs"
WHERE current_database() = 'chase_sets_staging_discovery'
  AND NOT EXISTS (SELECT 1 FROM connect_grant WHERE grantee = 'pg_database_owner'::regrole)`;

const impactFields = [
  "exposedDatabases",
  "directlyOwnedBySession",
  "outsideContextPrefixDatabases",
  "outsideContextPrefixSuperuserOwnedDatabases",
  "exposedTemplateDatabases",
  "nonOwnerPublicConnectGrantDatabases",
  "databasesWithPublicOnlyLogin",
  "publicOnlyLoginPairs",
  "observedConnectedPublicOnlyPairs",
];

export function sanitizeDiscoveryStagingSiblingConnectImpact(row, publicConnect) {
  if (
    !row ||
    Object.keys(row).length !== impactFields.length ||
    impactFields.some((key) => !Object.hasOwn(row, key) || !Number.isSafeInteger(row[key]) || row[key] < 0) ||
    row.exposedDatabases <= 0 ||
    row.exposedDatabases !== publicConnect ||
    row.directlyOwnedBySession > row.exposedDatabases ||
    row.outsideContextPrefixDatabases > row.exposedDatabases ||
    row.outsideContextPrefixSuperuserOwnedDatabases > row.outsideContextPrefixDatabases ||
    row.exposedTemplateDatabases > row.exposedDatabases ||
    row.nonOwnerPublicConnectGrantDatabases > row.exposedDatabases ||
    row.databasesWithPublicOnlyLogin > row.exposedDatabases ||
    row.databasesWithPublicOnlyLogin > row.publicOnlyLoginPairs ||
    (row.databasesWithPublicOnlyLogin === 0 && row.publicOnlyLoginPairs !== 0) ||
    row.observedConnectedPublicOnlyPairs > row.publicOnlyLoginPairs
  )
    return null;
  return Object.fromEntries(impactFields.map((key) => [key, row[key]]));
}

// This complements the exposure gate, never decides eligibility or grants.
// Read on the same admitted read-only snapshot as the original exposure count.
export async function readDiscoveryStagingSiblingConnectImpact(queryable, publicConnect) {
  try {
    const { rows } = await queryable.query(impactSql);
    return rows?.length === 1 ? sanitizeDiscoveryStagingSiblingConnectImpact(rows[0], publicConnect) : null;
  } catch {
    return null;
  }
}

// This is catalog evidence only: neither admission by pg_hba nor object access in a sibling is inferred.
// The caller must already have an admitted staging-only, read-only connection to the target database.
export async function readDiscoveryStagingReaderSiblingAcl(queryable) {
  try {
    const { rows } = await queryable.query(sql);
    const row = rows?.[0];
    if (
      rows?.length !== 1 ||
      !row ||
      Object.keys(row).length !== fields.length ||
      fields.some((key) => !Object.hasOwn(row, key) || !Number.isSafeInteger(row[key]) || row[key] < 0) ||
      row.publicConnect > row.siblingDatabases ||
      row.publicConnectAndTemporary > row.publicConnect ||
      row.publicConnectAndCreate > row.publicConnect
    ) {
      return { outcome: "unknown" };
    }
    return {
      outcome: row.publicConnect > 0 ? "public-connect-present" : "no-public-connect",
      counts: Object.fromEntries(fields.map((key) => [key, row[key]])),
    };
  } catch {
    return { outcome: "unknown" };
  }
}
