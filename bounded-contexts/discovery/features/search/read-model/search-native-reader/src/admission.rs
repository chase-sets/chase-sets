pub(super) const IDENTITY: &str = "
SELECT current_user::text = $1 AND session_user::text = $1 AND current_database()::text = $2
       AND NOT (r.rolsuper OR r.rolcreaterole OR r.rolcreatedb OR r.rolreplication OR r.rolbypassrls)
       AND current_setting('transaction_read_only') = 'on'
       AND NOT pg_catalog.has_database_privilege(current_database(), 'CREATE')
       AND NOT EXISTS (SELECT FROM pg_catalog.pg_auth_members m WHERE m.member = r.oid)
       AND NOT EXISTS (SELECT FROM pg_catalog.pg_namespace n
                       WHERE n.nspname = ANY(current_schemas(true))
                         AND pg_catalog.has_schema_privilege(n.oid, 'CREATE'))
FROM pg_catalog.pg_roles r WHERE r.rolname = current_user";

pub(super) const VECTOR: &str = "
SELECT t.oid, n.nspname::text
FROM pg_catalog.pg_extension e
JOIN pg_catalog.pg_depend d ON d.refclassid = 'pg_catalog.pg_extension'::regclass
 AND d.refobjid = e.oid AND d.deptype = 'e' AND d.classid = 'pg_catalog.pg_type'::regclass
JOIN pg_catalog.pg_type t ON t.oid = d.objid AND t.typnamespace = e.extnamespace
JOIN pg_catalog.pg_namespace n ON n.oid = t.typnamespace
WHERE e.extname = 'vector' AND t.typname = 'halfvec' AND t.oid = pg_catalog.to_regtype('halfvec')";

pub(super) const DESCRIBE_VECTOR: &str = "SELECT $1::halfvec(1024)";
