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
