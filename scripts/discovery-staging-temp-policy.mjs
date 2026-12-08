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
  session_user::text AS session_role,
  (session_user = db_owner.name) AS owner_session,
  (current_user = session_user AND NOT pg_is_in_recovery()
    AND EXISTS (SELECT 1 FROM pg_stat_ssl WHERE pid = pg_backend_pid() AND ssl)) AS direct_session,
  EXISTS (SELECT 1 FROM (SELECT oid FROM reachable UNION SELECT oid FROM object_owners) e
    LEFT JOIN roles r USING (oid) WHERE r.oid IS NULL) AS visibility_limited,
  jsonb_build_object(
    'database_oid', d.oid::bigint, 'owner_oid', d.datdba::bigint, 'owner_name', db_owner.name,
    'server_version', current_setting('server_version_num'),
    'allow_connections', d.datallowconn, 'connection_limit', d.datconnlimit,
    'explicit_acl', d.datacl IS NOT NULL,
    'public_connect', EXISTS (SELECT 1 FROM aclexplode(coalesce(d.datacl, acldefault('d', d.datdba))) a
      WHERE a.grantee = 0 AND a.privilege_type = 'CONNECT'),
    'acl', coalesce((SELECT jsonb_agg(jsonb_build_array(
      a.grantor::bigint, a.grantee::bigint, a.privilege_type, a.is_grantable)
      ORDER BY a.grantor, a.grantee, a.privilege_type, a.is_grantable) FROM acl a), '[]'::jsonb),
    'roles', (SELECT jsonb_agg(to_jsonb(r) || jsonb_build_object(
      'oid', r.oid::bigint,
      'eligible', EXISTS (SELECT 1 FROM reachable e WHERE e.oid = r.oid)
        OR r.oid = d.datdba OR r.name = 'pg_database_owner'
        OR EXISTS (SELECT 1 FROM object_owners o WHERE o.oid = r.oid),
      'owns_objects', r.oid = d.datdba OR EXISTS (SELECT 1 FROM object_owners o WHERE o.oid = r.oid),
      'active_owner_alias', r.name = 'pg_database_owner' AND EXISTS (SELECT 1 FROM activity a WHERE a.oid = r.oid),
      'temp_owner', EXISTS (SELECT 1 FROM temp_owners t WHERE t.oid = r.oid),
      'implicit_owner_member', r.name = 'pg_database_owner' AND pg_has_role(d.datdba, r.oid, 'USAGE'),
      'has_memberships', EXISTS (SELECT 1 FROM pg_auth_members m WHERE r.oid IN (m.member, m.roleid))
    ) ORDER BY r.oid) FROM roles r),
    'memberships', coalesce((SELECT jsonb_agg(to_jsonb(m) ORDER BY m.oid) FROM pg_auth_members m), '[]'::jsonb),
    'settings', coalesce((SELECT jsonb_agg(jsonb_build_array(s.setdatabase::bigint, s.setrole::bigint,
      encode(sha256(convert_to(s.setconfig::text, 'UTF8')), 'hex')) ORDER BY s.setdatabase, s.setrole)
      FROM pg_db_role_setting s WHERE s.setdatabase IN (0, d.oid)), '[]'::jsonb)
  ) AS state
FROM target d JOIN roles db_owner ON db_owner.oid = d.datdba`;

class PolicyRefusal extends Error {
  constructor(reason) {
    super(`discovery-staging-temp-${reason}`);
    this.reason = reason;
  }
}

function refuse(reason) {
  return new PolicyRefusal(reason);
}

async function readState(client, target, readOnly, evidence) {
  // Activity and SSL observations can otherwise be cached for the transaction.
  await client.query("SELECT pg_stat_clear_snapshot()");
  const { rows } = await client.query(snapshotSql);
  const row = rows?.length === 1 ? rows[0] : undefined;
  if (row?.direct_session !== true || row.session_role !== target.ownerRole || row.read_only !== readOnly) {
    throw refuse("owner-session-refused");
  }
  if (row.owner_session !== true || row.state?.owner_name !== target.ownerRole) {
    if (
      evidence &&
      row.owner_session === false &&
      typeof row.state?.owner_name === "string" &&
      row.state.owner_name !== target.ownerRole
    )
      evidence.clusterLoginIsOwner = false;
    throw refuse("owner-session-refused");
  }
  if (evidence) evidence.clusterLoginIsOwner = true;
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

function measuredImpact(state) {
  const flags = [
    "temp",
    "retained_temp",
    "login",
    "connect",
    "eligible",
    "owns_objects",
    "active_owner_alias",
    "temp_owner",
    "has_memberships",
    "implicit_owner_member",
  ];
  if (
    typeof state.public_connect !== "boolean" ||
    state.roles.some((role) => !role || flags.some((flag) => typeof role[flag] !== "boolean"))
  )
    throw refuse("role-visibility-refused");

  const app = state.roles.find(({ name }) => name === application);
  const wake = state.roles.find(({ name }) => name === listener);
  const counts = {
    intendedListener: 0,
    currentOwner: 0,
    implicitOwnerAlias: 0,
    otherLogin: 0,
    reachableNoLogin: 0,
    tempOrObjectOwner: 0,
  };
  let ownerAlias = "no-loss";
  // With no explicit ACL, retained_temp does not model the default ACL. Do not report zero impact.
  const measurable =
    state.explicit_acl === true &&
    state.acl.some(([, grantee, privilege]) => grantee === 0 && privilege === "TEMPORARY");
  if (measurable) {
    if (state.roles.some(({ temp }) => !temp)) throw refuse("catalog-unrecognized");
    for (const role of state.roles) {
      if (!role.eligible || role.retained_temp) continue;
      const alias = role.name === "pg_database_owner";
      const implicitOnly =
        alias &&
        role.implicit_owner_member &&
        !role.login &&
        !role.has_memberships &&
        !role.active_owner_alias &&
        !role.temp_owner;
      if (alias) ownerAlias = implicitOnly ? "implicit-only" : "independent-or-unproven";
      if (role === wake) counts.intendedListener++;
      else if (role.oid === state.owner_oid) counts.currentOwner++;
      else if (implicitOnly) counts.implicitOwnerAlias++;
      else if (role.temp_owner || role.owns_objects) counts.tempOrObjectOwner++;
      else if (role.login) counts.otherLogin++;
      else counts.reachableNoLogin++;
    }
  }
  return {
    publicConnect: state.public_connect,
    explicitOwnerPublicTemp:
      state.explicit_acl === true &&
      state.acl.some(
        ([grantor, grantee, privilege, grantable]) =>
          grantor === state.owner_oid && grantee === 0 && privilege === "TEMPORARY" && grantable === false,
      ),
    applicationRetainsTemp: measurable ? (app?.retained_temp ?? null) : null,
    listenerConnect: wake?.connect ?? null,
    listenerHasMemberships: wake?.has_memberships ?? null,
    ownerAlias: measurable ? ownerAlias : null,
    publicOnlyEligible: measurable ? counts : null,
  };
}

function explicitPublicTemp(state) {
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
  return publicTemp[0];
}

function expectedAfter(state) {
  const publicTemp = explicitPublicTemp(state);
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
    wake.create_db_objects !== false ||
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
    acl: state.acl.filter((edge) => edge !== publicTemp),
    roles: state.roles.map((role) => ({ ...role, temp: role.retained_temp })),
  };
}

function preservationRoles(state) {
  const isOid = (value) => Number.isInteger(value) && value > 0 && value <= 0xffffffff;
  if (!isOid(state.database_oid) || !isOid(state.owner_oid)) throw refuse("catalog-unrecognized");
  const roles = new Map();
  const names = new Set();
  for (const role of state.roles) {
    if (
      !isOid(role?.oid) ||
      roles.has(role.oid) ||
      typeof role.name !== "string" ||
      !role.name ||
      role.name.includes("\0") ||
      role.name === "public" ||
      names.has(role.name) ||
      role.temp !== true ||
      typeof role.login !== "boolean" ||
      typeof role.retained_temp !== "boolean"
    ) {
      throw refuse("catalog-unrecognized");
    }
    roles.set(role.oid, role);
    names.add(role.name);
  }
  if (!roles.has(state.owner_oid) || roles.get(state.owner_oid).name !== state.owner_name)
    throw refuse("catalog-unrecognized");
  const aclKeys = new Set();
  let publicConnect = false;
  for (const edge of state.acl) {
    if (!Array.isArray(edge) || edge.length !== 4) throw refuse("catalog-unrecognized");
    const [grantor, grantee, privilege, grantable] = edge;
    if (
      !roles.has(grantor) ||
      (grantee !== 0 && !roles.has(grantee)) ||
      !["CONNECT", "CREATE", "TEMPORARY"].includes(privilege) ||
      typeof grantable !== "boolean"
    ) {
      throw refuse("catalog-unrecognized");
    }
    const key = `${grantor}:${grantee}:${privilege}`;
    if (aclKeys.has(key)) throw refuse("catalog-unrecognized");
    aclKeys.add(key);
    if (grantee === 0 && privilege === "CONNECT") publicConnect = true;
  }
  const publicTemp = explicitPublicTemp(state);
  if (state.public_connect !== publicConnect) throw refuse("catalog-unrecognized");
  if (names.has(reader)) throw refuse("reader-already-exists");
  const app = state.roles.find(({ name }) => name === application);
  const wake = state.roles.find(({ name }) => name === listener);
  if (app?.login !== true || app.connect !== true || !app.retained_temp) throw refuse("application-privileges-refused");
  if (wake?.login !== true || wake.connect !== true) throw refuse("listener-privileges-refused");

  const counts = () => ({ edges: 0, inherit: 0, set: 0, admin: 0 });
  const listenerMembership = { asMember: counts(), asGrantedRole: counts() };
  const memberOids = new Set();
  const roleOids = new Set();
  const edgeOids = new Set();
  const membershipKeys = new Set();
  // to_jsonb(pg_auth_members) emits PostgreSQL oid columns as strings.
  const oid = (value) => {
    if (typeof value !== "string" || !/^[1-9][0-9]{0,9}$/.test(value) || !isOid(Number(value)))
      throw refuse("membership-visibility-refused");
    return Number(value);
  };
  for (const edge of state.memberships) {
    const edgeId = oid(edge?.oid);
    const member = oid(edge.member);
    const grantedRole = oid(edge.roleid);
    const grantor = oid(edge.grantor);
    const key = `${grantedRole}:${member}:${grantor}`;
    if (
      edgeOids.has(edgeId) ||
      membershipKeys.has(key) ||
      !roles.has(member) ||
      !roles.has(grantedRole) ||
      !roles.has(grantor) ||
      member === grantedRole ||
      [edge.inherit_option, edge.set_option, edge.admin_option].some((flag) => typeof flag !== "boolean")
    ) {
      throw refuse("membership-visibility-refused");
    }
    edgeOids.add(edgeId);
    membershipKeys.add(key);
    memberOids.add(member);
    roleOids.add(grantedRole);
    const direction =
      member === wake.oid
        ? listenerMembership.asMember
        : grantedRole === wake.oid
          ? listenerMembership.asGrantedRole
          : null;
    if (direction) {
      direction.edges++;
      direction.inherit += Number(edge.inherit_option);
      direction.set += Number(edge.set_option);
      direction.admin += Number(edge.admin_option);
    }
  }
  if (state.roles.some((role) => role.has_memberships !== (memberOids.has(role.oid) || roleOids.has(role.oid)))) {
    throw refuse("membership-visibility-refused");
  }

  // Include inactive and presently unreachable roles. This is not a grant
  // authority: the snapshot describes who already has TEMP through PUBLIC.
  return { grants: state.roles.filter(({ retained_temp }) => !retained_temp), publicTemp, wake, listenerMembership };
}

function explicitTempSummary(grants, wake) {
  const login = grants.filter((role) => role.login).length;
  return {
    login,
    noLogin: grants.length - login,
    listener: grants.includes(wake),
    databaseOwnerAlias: grants.some(({ name }) => name === "pg_database_owner"),
  };
}

function plannedPreservation(state, snapshot) {
  const { grants, wake, listenerMembership } = preservationRoles(state);
  return {
    digest: createHash("sha256")
      .update(JSON.stringify(["discovery-staging-temp-preservation/v1", snapshot, grants.map((role) => role.oid)]))
      .digest("hex"),
    explicitTemp: explicitTempSummary(grants, wake),
    listenerMembership,
  };
}

function orderedAcl(edges) {
  return edges.toSorted(
    ([ag, ae, ap, aa], [bg, be, bp, ba]) => ag - bg || ae - be || (ap < bp ? -1 : ap > bp ? 1 : 0) || aa - ba,
  );
}

function preservationTransition(state, target) {
  const { grants, publicTemp, wake, listenerMembership } = preservationRoles(state);
  const after = {
    ...state,
    acl: orderedAcl([
      ...state.acl.filter((edge) => edge !== publicTemp),
      ...grants.map(({ oid }) => [state.owner_oid, oid, "TEMPORARY", false]),
    ]),
    roles: state.roles.map((role) => ({ ...role, retained_temp: true })),
  };
  return {
    after,
    grants,
    summary: { explicitTemp: explicitTempSummary(grants, wake), listenerMembership },
    plan: createHash("sha256")
      .update(
        JSON.stringify([
          "discovery-staging-temp-preservation-transaction/v1",
          target.clusterId,
          target.scopeRevision,
          state,
          grants.map(({ oid }) => oid),
        ]),
      )
      .digest("hex"),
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
export function runDiscoveryStagingTempPolicy(input, dependencies) {
  return executePolicy(input, dependencies);
}

// This transition still requires a separately verified workload-bound owner adapter.
export function runDiscoveryStagingTempPreservation(input, dependencies) {
  return executePolicy(input, dependencies, undefined, true);
}

// The protected catalog planner cannot supply the deployed workload proof required by apply.
export function planDiscoveryStagingTempPolicy(approvedClusterId, dependencies) {
  return catalogPlan(approvedClusterId, dependencies, false);
}

export function planDiscoveryStagingTempPreservation(approvedClusterId, dependencies) {
  return catalogPlan(approvedClusterId, dependencies, true);
}

async function catalogPlan(approvedClusterId, dependencies, preserve) {
  const empty = {
    clusterLoginIsOwner: null,
    snapshot: null,
    impact: null,
    ...(preserve ? { preservation: null } : {}),
  };
  const evidence = { ...empty };
  try {
    await executePolicy({ mode: "dry-run", approvedClusterId }, dependencies, evidence, preserve);
    return { outcome: "planned", ...evidence };
  } catch (error) {
    const reason = error instanceof PolicyRefusal ? error.reason : "operation-failed";
    return {
      outcome: "refused",
      reason,
      ...(["rollback-unconfirmed", "connection-close-unconfirmed"].includes(reason) ? empty : evidence),
    };
  }
}

async function executePolicy(
  { mode, approvedClusterId, reviewedPlan },
  { openStagingOwner, revalidateScope },
  evidence,
  preserve = false,
) {
  const applying = mode === "apply";
  if (
    typeof approvedClusterId !== "string" ||
    !clusterId.test(approvedClusterId) ||
    (applying
      ? typeof reviewedPlan !== "string" ||
        !digest.test(reviewedPlan) ||
        (preserve && typeof revalidateScope !== "function")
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
    const revision = evidence ? target?.dispatchRevision : target?.scopeRevision;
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
      typeof revision !== "string" ||
      !digest.test(revision)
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

    const before = await readState(client, target, !applying, evidence);
    if (evidence) {
      evidence.impact = measuredImpact(before);
      evidence.snapshot = createHash("sha256")
        .update(JSON.stringify(["discovery-staging-temp-catalog/v1", revision, before]))
        .digest("hex");
      if (preserve) evidence.preservation = plannedPreservation(before, evidence.snapshot);
    }
    const transition = preserve && !evidence ? preservationTransition(before, target) : undefined;
    const after = preserve ? transition?.after : expectedAfter(before);
    const plan = evidence ? undefined : (transition?.plan ?? fingerprint(target, before));
    const expectedState = evidence ? undefined : fingerprint(target, after);
    if (applying) {
      if (reviewedPlan !== plan) throw refuse("plan-changed");
      if (transition?.grants.length) {
        const grantees = transition.grants.map(({ name }) => `"${name.replaceAll('"', '""')}"`).join(", ");
        const granted = await client
          .query(`GRANT TEMPORARY ON DATABASE "${database}" TO ${grantees}`)
          .catch(() => undefined);
        if (granted?.command !== "GRANT") throw refuse("grant-unconfirmed");
      }
      const revoked = await client.query(revokeSql).catch(() => undefined);
      if (revoked?.command !== "REVOKE") throw refuse("revoke-unconfirmed");
      if (preserve) {
        // Recheck outside-Postgres evidence while DDL can still be rolled back.
        // The final catalog read follows the remote checks, immediately before COMMIT.
        const currentScope = await Promise.resolve()
          .then(() => revalidateScope())
          .catch(() => null);
        if (currentScope !== revision) throw refuse("scope-changed");
      }
      const readback = await readState(client, target, false).catch(() => {
        throw refuse("readback-unavailable");
      });
      const observed = transition ? { ...readback, acl: orderedAcl(readback.acl) } : readback;
      if (!isDeepStrictEqual(observed, after)) throw refuse("readback-mismatch");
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
    result = {
      outcome: applying ? "applied" : "dry-run",
      plan,
      expectedState,
      ...transition?.summary,
    };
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
        if (!failure || evidence) failure = refuse("connection-close-unconfirmed");
      }
    }
  }
  if (failure) throw failure;
  return result;
}
