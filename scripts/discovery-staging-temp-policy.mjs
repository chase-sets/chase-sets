import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";

const database = "chase_sets_staging_discovery";
const application = "cs_staging_discovery";
const listener = "cs_staging_discovery_wake_listener";
const reader = "cs_staging_discovery_suggestion_reader";
const stagingState = "landing/staging.tfstate";
const clusterId = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const digest = /^[0-9a-f]{64}$/;

const lockSql = `SELECT pg_try_advisory_xact_lock(hashtextextended('discovery-staging-public-temp-policy', 0)) AS locked`;
const revokeSql = `REVOKE TEMPORARY ON DATABASE "${database}" FROM PUBLIC RESTRICT`;

const snapshotSql = `WITH RECURSIVE target AS MATERIALIZED (
  SELECT oid, datdba, datacl, datallowconn, datconnlimit
  FROM pg_database WHERE datname = current_database() AND datname = '${database}'
), acl AS MATERIALIZED (
  SELECT a.* FROM target d CROSS JOIN LATERAL aclexplode(d.datacl) a
), roles AS MATERIALIZED (
  SELECT r.oid, r.rolname AS name, r.rolcanlogin AS login, r.rolsuper AS superuser,
    r.rolinherit AS inherit, r.rolcreaterole AS createrole, r.rolcreatedb AS createdb,
    r.rolreplication AS replication, r.rolbypassrls AS bypassrls, r.rolconnlimit AS connlimit,
    r.rolvaliduntil AS validuntil,
    has_database_privilege(r.oid, d.oid, 'CONNECT') AS connect,
    has_database_privilege(r.oid, d.oid, 'CREATE') AS create_db_objects,
    has_database_privilege(r.oid, d.oid, 'TEMPORARY') AS temp,
    (r.rolsuper OR EXISTS (SELECT 1 FROM acl a WHERE a.privilege_type = 'TEMPORARY'
      AND CASE WHEN a.grantee <> 0 THEN pg_has_role(r.oid, a.grantee, 'USAGE') ELSE false END
    )) AS retained_temp
  FROM pg_roles r CROSS JOIN target d
), activity AS MATERIALIZED (
  SELECT DISTINCT a.usesysid AS oid FROM pg_stat_activity a JOIN target d ON a.datid = d.oid
  WHERE a.pid <> pg_backend_pid()
), temp_owners AS MATERIALIZED (
  SELECT DISTINCT relowner AS oid FROM pg_class WHERE relpersistence = 't'
), object_owners AS MATERIALIZED (
  SELECT DISTINCT s.refobjid AS oid FROM pg_shdepend s JOIN target d ON s.dbid = d.oid
  WHERE s.refclassid = 'pg_authid'::regclass AND s.deptype = 'o'
), eligible(oid) AS (
  SELECT oid FROM roles WHERE login AND connect
  UNION SELECT oid FROM activity
  UNION SELECT oid FROM temp_owners
), reachable(oid) AS (
  SELECT oid FROM eligible
  UNION
  SELECT m.roleid FROM pg_auth_members m JOIN reachable e ON m.member = e.oid WHERE m.set_option
)
SELECT current_setting('transaction_read_only') = 'on' AS read_only,
  (current_user = session_user AND session_user = db_owner.name AND NOT pg_is_in_recovery()
    AND EXISTS (SELECT 1 FROM pg_stat_ssl WHERE pid = pg_backend_pid() AND ssl)) AS owner_session,
  (EXISTS (SELECT 1 FROM eligible e LEFT JOIN roles r USING (oid) WHERE r.oid IS NULL)) AS visibility_limited,
  jsonb_build_object(
    'database_oid', d.oid::bigint, 'owner_oid', d.datdba::bigint, 'owner_name', db_owner.name,
    'server_version', current_setting('server_version_num'),
    'allow_connections', d.datallowconn, 'connection_limit', d.datconnlimit,
    'explicit_acl', d.datacl IS NOT NULL,
    'acl', coalesce((SELECT jsonb_agg(jsonb_build_array(
      a.grantor::bigint, a.grantee::bigint, a.privilege_type, a.is_grantable)
      ORDER BY a.grantor, a.grantee, a.privilege_type, a.is_grantable) FROM acl a), '[]'::jsonb),
    'roles', (SELECT jsonb_agg(to_jsonb(r) || jsonb_build_object(
      'oid', r.oid::bigint,
      'eligible', EXISTS (SELECT 1 FROM reachable e WHERE e.oid = r.oid)
        OR r.oid = d.datdba OR r.name = 'pg_database_owner'
        OR EXISTS (SELECT 1 FROM object_owners o WHERE o.oid = r.oid),
      'owns_objects', r.oid = d.datdba OR EXISTS (SELECT 1 FROM object_owners o WHERE o.oid = r.oid),
      'temp_owner', EXISTS (SELECT 1 FROM temp_owners t WHERE t.oid = r.oid),
      'has_memberships', EXISTS (SELECT 1 FROM pg_auth_members m WHERE r.oid IN (m.member, m.roleid))
    ) ORDER BY r.oid) FROM roles r),
    'memberships', coalesce((SELECT jsonb_agg(to_jsonb(m) ORDER BY m.oid) FROM pg_auth_members m), '[]'::jsonb),
    'settings', coalesce((SELECT jsonb_agg(jsonb_build_array(s.setdatabase::bigint, s.setrole::bigint,
      encode(sha256(convert_to(s.setconfig::text, 'UTF8')), 'hex')) ORDER BY s.setdatabase, s.setrole)
      FROM pg_db_role_setting s WHERE s.setdatabase IN (0, d.oid)), '[]'::jsonb)
  ) AS state
FROM target d JOIN roles db_owner ON db_owner.oid = d.datdba`;

class PolicyRefusal extends Error {}

function refuse(reason) {
  return new PolicyRefusal(`discovery-staging-temp-${reason}`);
}

async function readState(client, target, readOnly) {
  // Activity and SSL observations can otherwise be cached for the transaction.
  await client.query("SELECT pg_stat_clear_snapshot()");
  const { rows } = await client.query(snapshotSql);
  const row = rows?.length === 1 ? rows[0] : undefined;
  if (row?.owner_session !== true || row.state?.owner_name !== target.ownerRole || row.read_only !== readOnly) {
    throw refuse("owner-session-refused");
  }
  if (row.visibility_limited !== false) throw refuse("role-visibility-refused");
  const state = row.state;
  if (
    state.allow_connections !== true ||
    !Number.isSafeInteger(state.database_oid) ||
    !Number.isSafeInteger(state.owner_oid) ||
    !Array.isArray(state.acl) ||
    !Array.isArray(state.roles) ||
    !Array.isArray(state.memberships) ||
    !Array.isArray(state.settings)
  ) {
    throw refuse("catalog-unrecognized");
  }
  return state;
}

function expectedAfter(state) {
  const publicAcl = state.acl.filter(([, grantee]) => grantee === 0);
  const publicTemp = publicAcl.filter(([, , privilege]) => privilege === "TEMPORARY");
  if (
    state.explicit_acl !== true ||
    publicTemp.length !== 1 ||
    publicAcl.some(
      ([grantor, , privilege, grantable]) =>
        grantor !== state.owner_oid || grantable !== false || !["TEMPORARY", "CONNECT"].includes(privilege),
    )
  ) {
    throw refuse("public-acl-refused");
  }

  if (state.roles.some(({ name }) => name === reader)) throw refuse("reader-already-exists");
  const app = state.roles.find(({ name }) => name === application);
  const wake = state.roles.find(({ name }) => name === listener);
  if (
    app?.login !== true ||
    app.connect !== true ||
    app.retained_temp !== true ||
    !state.acl.some(([, grantee, privilege]) => grantee === app.oid && privilege === "TEMPORARY")
  ) {
    throw refuse("application-privileges-refused");
  }
  if (
    wake?.login !== true ||
    wake.connect !== true ||
    wake.retained_temp !== false ||
    wake.owns_objects !== false ||
    wake.temp_owner !== false ||
    wake.has_memberships !== false ||
    [wake.superuser, wake.createrole, wake.createdb, wake.replication, wake.bypassrls].some((flag) => flag !== false)
  ) {
    throw refuse("listener-privileges-refused");
  }
  if (
    state.roles.some(
      (role) =>
        role.temp !== true ||
        typeof role.retained_temp !== "boolean" ||
        typeof role.eligible !== "boolean" ||
        (role.eligible && !role.retained_temp && role !== wake),
    )
  ) {
    throw refuse("unknown-consumer");
  }

  return {
    ...state,
    acl: state.acl.filter((edge) => edge !== publicTemp[0]),
    roles: state.roles.map((role) => ({ ...role, temp: role.retained_temp })),
  };
}

function fingerprint(target, state) {
  return createHash("sha256")
    .update(JSON.stringify([target.clusterId, target.scopeRevision, state]))
    .digest("hex");
}

async function finish(client, command) {
  const result = await client.query(command);
  if (result?.command !== command) throw refuse(`${command.toLowerCase()}-unconfirmed`);
}

/**
 * No CLI or credential source. The separately authorized adapter must verify the staging state,
 * direct verify-full connection and fresh workload scope, and return a dedicated connected client
 * and its bound target together. See the staging Discovery reader runbook for the adapter contract.
 */
export async function runDiscoveryStagingTempPolicy({ mode, approvedClusterId, reviewedPlan }, { openStagingOwner }) {
  const applying = mode === "apply";
  if (
    typeof approvedClusterId !== "string" ||
    !clusterId.test(approvedClusterId) ||
    (applying
      ? typeof reviewedPlan !== "string" || !digest.test(reviewedPlan)
      : mode !== "dry-run" || reviewedPlan !== undefined)
  ) {
    throw refuse("input-refused");
  }

  let client;
  let transaction = false;
  let committing = false;
  let result;
  let failure;
  try {
    const opened = await openStagingOwner({ mode, approvedClusterId });
    client = opened?.client;
    const target = opened?.target;
    if (
      !client ||
      target?.environment !== "staging" ||
      target.stateKey !== stagingState ||
      target.clusterId !== approvedClusterId ||
      target.database !== database ||
      target.connectionMode !== "direct" ||
      target.transport !== "verified-managed" ||
      typeof target.ownerRole !== "string" ||
      !target.ownerRole ||
      typeof target.scopeRevision !== "string" ||
      !digest.test(target.scopeRevision)
    ) {
      throw refuse("authority-refused");
    }

    await client.query(`BEGIN ISOLATION LEVEL READ COMMITTED READ ${applying ? "WRITE" : "ONLY"}`);
    transaction = true;
    await client.query("SET LOCAL search_path = pg_catalog, pg_temp");
    await client.query("SET LOCAL stats_fetch_consistency = 'none'");
    await client.query("SET LOCAL timezone = 'UTC'");
    await client.query("SET LOCAL statement_timeout = '15s'");
    await client.query("SET LOCAL lock_timeout = '3s'");
    const lock = await client.query(lockSql);
    if (lock.rows?.length !== 1 || lock.rows[0].locked !== true) throw refuse("busy");

    const before = await readState(client, target, !applying);
    const after = expectedAfter(before);
    const plan = fingerprint(target, before);
    const expectedState = fingerprint(target, after);
    if (applying) {
      if (reviewedPlan !== plan) throw refuse("plan-changed");
      const revoked = await client.query(revokeSql).catch(() => undefined);
      if (revoked?.command !== "REVOKE") throw refuse("revoke-unconfirmed");
      const readback = await readState(client, target, false).catch(() => {
        throw refuse("readback-unavailable");
      });
      if (!isDeepStrictEqual(readback, after)) throw refuse("readback-mismatch");
      committing = true;
      await finish(client, "COMMIT");
    } else {
      transaction = false;
      try {
        await finish(client, "ROLLBACK");
      } catch {
        throw refuse("rollback-unconfirmed");
      }
    }
    transaction = false;
    result = { outcome: applying ? "applied" : "dry-run", plan, expectedState };
  } catch (error) {
    // Never expose credentials, catalog contents or arbitrary driver messages.
    failure = committing
      ? refuse("commit-unconfirmed")
      : error instanceof PolicyRefusal
        ? error
        : refuse("operation-failed");
    if (transaction && !committing) {
      try {
        await finish(client, "ROLLBACK");
      } catch {
        failure = refuse("rollback-unconfirmed");
      }
    }
  } finally {
    if (client) {
      try {
        await client.end();
      } catch {
        failure ??= refuse("connection-close-unconfirmed");
      }
    }
  }
  if (failure) throw failure;
  return result;
}
