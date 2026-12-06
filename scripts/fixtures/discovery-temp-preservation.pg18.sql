-- Disposable PostgreSQL 18 only. This is not a staging apply script.
\set ON_ERROR_STOP on

DO $$
BEGIN
  IF current_database() <> 'discovery_temp_policy_fixture'
    OR current_setting('server_version_num')::int / 10000 <> 18
    OR inet_server_addr() IS NOT NULL
    OR session_user <> 'discovery_fixture_bootstrap'
    OR current_setting('chase_sets.fixture', true) IS DISTINCT FROM 'discovery-temp-preservation-v1'
  THEN
    RAISE EXCEPTION 'not the disposable Discovery TEMP policy fixture';
  END IF;
END
$$;

CREATE ROLE discovery_fixture_owner NOLOGIN;
CREATE ROLE discovery_fixture_app LOGIN;
CREATE ROLE discovery_fixture_listener LOGIN NOINHERIT;
CREATE ROLE discovery_fixture_observer LOGIN NOINHERIT;
CREATE ROLE discovery_fixture_listener_member LOGIN;
CREATE ROLE discovery_fixture_offline LOGIN;
CREATE ROLE discovery_fixture_switch NOLOGIN;
GRANT discovery_fixture_listener TO discovery_fixture_observer WITH INHERIT FALSE, SET FALSE;
GRANT discovery_fixture_listener TO discovery_fixture_listener_member WITH INHERIT TRUE, SET TRUE, ADMIN TRUE;
GRANT discovery_fixture_switch TO discovery_fixture_offline WITH INHERIT FALSE, SET TRUE;
ALTER DATABASE discovery_temp_policy_fixture OWNER TO discovery_fixture_owner;

SET ROLE discovery_fixture_owner;
-- Force an explicit ACL while retaining the normal PUBLIC CONNECT/TEMP baseline.
GRANT TEMPORARY ON DATABASE discovery_temp_policy_fixture TO discovery_fixture_app;
RESET ROLE;

CREATE TABLE before_roles AS
SELECT oid, rolname, has_database_privilege(oid, current_database(), 'TEMP') AS temp,
  has_database_privilege(oid, current_database(), 'CONNECT') AS connect,
  has_database_privilege(oid, current_database(), 'CREATE') AS create_schema
FROM pg_roles;
CREATE TABLE before_acl AS
SELECT datacl FROM pg_database WHERE datname = current_database();
CREATE TABLE before_memberships AS SELECT * FROM pg_auth_members;
GRANT SELECT ON before_roles TO discovery_fixture_owner;

BEGIN;
SET LOCAL ROLE discovery_fixture_owner;
REVOKE TEMPORARY ON DATABASE discovery_temp_policy_fixture FROM PUBLIC RESTRICT;
DO $$
BEGIN
  IF has_database_privilege('discovery_fixture_offline', current_database(), 'TEMP')
    OR has_database_privilege('discovery_fixture_switch', current_database(), 'TEMP')
    OR NOT has_database_privilege('discovery_fixture_app', current_database(), 'TEMP')
  THEN
    RAISE EXCEPTION 'plain revoke did not reproduce the expected losses';
  END IF;
END
$$;
ROLLBACK;

BEGIN;
SET LOCAL ROLE discovery_fixture_owner;
-- Derive the fixture-only preservation set from the actual pre-change ACL, not from active sessions.
SELECT format('GRANT TEMPORARY ON DATABASE %I TO %I', current_database(), r.rolname)
FROM before_roles r
JOIN pg_roles live USING (oid)
JOIN pg_database d ON d.datname = current_database()
WHERE r.temp
  AND NOT live.rolsuper
  AND NOT EXISTS (
    SELECT FROM aclexplode(d.datacl) a
    WHERE a.privilege_type = 'TEMPORARY'
      AND CASE WHEN a.grantee <> 0 THEN pg_has_role(r.oid, a.grantee, 'USAGE') ELSE false END
  )
ORDER BY r.oid
\gexec
REVOKE TEMPORARY ON DATABASE discovery_temp_policy_fixture FROM PUBLIC RESTRICT;
RESET ROLE;

CREATE ROLE discovery_fixture_new_reader LOGIN NOINHERIT;
DO $$
BEGIN
  IF EXISTS (
    SELECT FROM before_roles r
    WHERE r.temp IS DISTINCT FROM has_database_privilege(r.oid, current_database(), 'TEMP')
      OR r.connect IS DISTINCT FROM has_database_privilege(r.oid, current_database(), 'CONNECT')
      OR r.create_schema IS DISTINCT FROM has_database_privilege(r.oid, current_database(), 'CREATE')
  ) THEN
    RAISE EXCEPTION 'effective database privilege drift';
  END IF;
  IF EXISTS (
    WITH old_acl AS (
      SELECT a.* FROM before_acl b CROSS JOIN LATERAL aclexplode(b.datacl) a
    ), new_acl AS (
      SELECT a.* FROM pg_database d CROSS JOIN LATERAL aclexplode(d.datacl) a
      WHERE d.datname = current_database()
    ), removed AS (
      SELECT * FROM old_acl EXCEPT SELECT * FROM new_acl
    ), added AS (
      SELECT * FROM new_acl EXCEPT SELECT * FROM old_acl
    )
    SELECT FROM removed WHERE grantee <> 0 OR privilege_type <> 'TEMPORARY' OR is_grantable
    UNION ALL
    SELECT FROM added
    WHERE grantee = 0 OR privilege_type <> 'TEMPORARY' OR is_grantable
      OR grantor <> 'discovery_fixture_owner'::regrole
      OR grantee NOT IN (SELECT oid FROM before_roles WHERE temp)
  ) THEN
    RAISE EXCEPTION 'unexpected ACL delta';
  END IF;
  IF EXISTS (
    (SELECT * FROM before_memberships EXCEPT SELECT * FROM pg_auth_members)
    UNION ALL
    (SELECT * FROM pg_auth_members EXCEPT SELECT * FROM before_memberships)
  ) THEN
    RAISE EXCEPTION 'membership graph changed';
  END IF;
  IF NOT pg_has_role('discovery_fixture_offline', 'discovery_fixture_switch', 'SET')
    OR pg_has_role('discovery_fixture_offline', 'discovery_fixture_switch', 'USAGE')
    OR NOT EXISTS (
      SELECT FROM pg_auth_members
      WHERE roleid = 'discovery_fixture_listener'::regrole
        AND member = 'discovery_fixture_observer'::regrole
        AND NOT inherit_option AND NOT set_option AND NOT admin_option
    )
    OR NOT pg_has_role('discovery_fixture_listener_member', 'discovery_fixture_listener', 'USAGE')
    OR NOT pg_has_role('discovery_fixture_listener_member', 'discovery_fixture_listener', 'SET')
    OR NOT EXISTS (
      SELECT FROM pg_auth_members
      WHERE roleid = 'discovery_fixture_listener'::regrole
        AND member = 'discovery_fixture_listener_member'::regrole
        AND inherit_option AND set_option AND admin_option
    )
    OR EXISTS (
      SELECT FROM pg_auth_members
      WHERE member = 'discovery_fixture_listener'::regrole
        OR member = 'discovery_fixture_new_reader'::regrole
    )
  THEN
    RAISE EXCEPTION 'fixture role graph not preserved or new reader can assume a role';
  END IF;
  IF NOT has_database_privilege('discovery_fixture_new_reader', current_database(), 'CONNECT')
    OR has_database_privilege('discovery_fixture_new_reader', current_database(), 'CREATE')
  THEN
    RAISE EXCEPTION 'new reader database privileges are incorrect';
  END IF;
END
$$;

SET LOCAL ROLE discovery_fixture_new_reader;
DO $$
BEGIN
  BEGIN
    CREATE TEMP TABLE reader_must_not_create_this (id integer);
    RAISE EXCEPTION 'new reader unexpectedly created a temp table';
  EXCEPTION WHEN insufficient_privilege THEN
    NULL;
  END;
END
$$;
ROLLBACK;

DO $$
BEGIN
  IF to_regrole('discovery_fixture_new_reader') IS NOT NULL
    OR EXISTS (
      SELECT FROM before_acl b JOIN pg_database d ON d.datname = current_database()
      WHERE b.datacl IS DISTINCT FROM d.datacl
    )
  THEN
    RAISE EXCEPTION 'rollback did not restore the exact baseline';
  END IF;
END
$$;
SELECT 'PASS: plain revoke loses access; replacement preserves existing privileges, denies new reader TEMP, and rolls back exactly' AS receipt;
