import assert from "node:assert/strict";
import { test } from "vitest";
import {
  planDiscoveryStagingTempPolicy,
  planDiscoveryStagingTempPreservation,
  runDiscoveryStagingTempPolicy,
  runDiscoveryStagingTempPreservation,
} from "./discovery-staging-temp-policy.mjs";

const clusterId = "11111111-2222-4333-8444-555555555555";
const database = "chase_sets_staging_discovery";
const revoke = 'REVOKE TEMPORARY ON DATABASE "chase_sets_staging_discovery" FROM PUBLIC RESTRICT';

function role(oid, name, overrides = {}) {
  return {
    oid,
    name,
    login: true,
    connect: true,
    create_db_objects: false,
    temp: true,
    retained_temp: true,
    eligible: true,
    owns_objects: false,
    active_owner_alias: false,
    temp_owner: false,
    implicit_owner_member: false,
    has_memberships: false,
    superuser: false,
    createrole: false,
    createdb: false,
    replication: false,
    bypassrls: false,
    ...overrides,
  };
}

const before = {
  database_oid: 100,
  owner_oid: 10,
  owner_name: "synthetic_database_owner",
  server_version: "180002",
  allow_connections: true,
  connection_limit: -1,
  explicit_acl: true,
  public_connect: true,
  acl: [
    [10, 0, "CONNECT", false],
    [10, 0, "TEMPORARY", false],
    [10, 10, "TEMPORARY", false],
    [10, 20, "TEMPORARY", false],
    [10, 30, "CONNECT", false],
    [10, 40, "TEMPORARY", false],
    [10, 6171, "TEMPORARY", false],
  ],
  roles: [
    role(10, "synthetic_database_owner", { owns_objects: true }),
    role(20, "cs_staging_discovery"),
    role(30, "cs_staging_discovery_wake_listener", { retained_temp: false }),
    role(40, "synthetic_disconnected_retained_login"),
    role(50, "synthetic_unreachable_nologin", {
      login: false,
      eligible: false,
      retained_temp: false,
    }),
    role(6171, "pg_database_owner", { login: false, owns_objects: true, implicit_owner_member: true }),
  ],
  memberships: [],
  settings: [],
};

const after = {
  ...before,
  acl: [before.acl[0], ...before.acl.slice(2)],
  roles: [
    before.roles[0],
    before.roles[1],
    { ...before.roles[2], temp: false },
    before.roles[3],
    {
      ...before.roles[4],
      temp: false,
    },
    before.roles[5],
  ],
};

const grant =
  'GRANT TEMPORARY ON DATABASE "chase_sets_staging_discovery" TO "cs_staging_discovery_wake_listener", "synthetic_unreachable_nologin"';
const preservedAfter = {
  ...before,
  acl: [
    before.acl[0],
    ...before.acl.slice(2, 5),
    [10, 30, "TEMPORARY", false],
    before.acl[5],
    [10, 50, "TEMPORARY", false],
    before.acl[6],
  ],
  roles: before.roles.map((role) => ({ ...role, retained_temp: true })),
};

function fixture({
  changeTarget,
  changeBefore,
  changeAfter,
  changeRow,
  wrongDatabase,
  grantError,
  revokeError,
  readbackError,
  commitError,
  rollbackError,
  closeError,
  busy,
  revalidate = () => "a".repeat(64),
} = {}) {
  const calls = [];
  let mutated = false;
  let preserving = false;
  let mode;
  const client = {
    async query(sql) {
      calls.push(sql);
      if (sql.includes("pg_try_advisory_xact_lock")) return { rows: [{ locked: !busy }] };
      if (sql.startsWith("WITH RECURSIVE")) {
        if (wrongDatabase) return { rows: [] };
        if (mutated && readbackError) throw new Error("synthetic private readback error");
        const state = structuredClone(mutated ? (preserving ? preservedAfter : after) : before);
        (mutated ? changeAfter : changeBefore)?.(state);
        const row = {
          owner_session: true,
          direct_session: true,
          session_role: before.owner_name,
          read_only: mode === "dry-run",
          visibility_limited: false,
          state,
        };
        changeRow?.(row, mutated);
        return { rows: [row] };
      }
      if (sql.startsWith("GRANT ") && grantError) throw new Error("synthetic private grant error");
      if (sql === revoke) {
        if (revokeError) throw new Error("synthetic private revoke error");
        mutated = true;
      }
      if (sql === "COMMIT" && commitError) throw new Error("synthetic private commit error");
      if (sql === "ROLLBACK" && rollbackError) throw new Error("synthetic private rollback error");
      return { command: sql.split(" ")[0] };
    },
    async end() {
      calls.push("END");
      if (closeError) throw new Error("synthetic private close error");
    },
  };
  const dependencies = {
    async revalidateScope() {
      calls.push("REVALIDATE");
      return revalidate();
    },
    async openStagingOwner(input) {
      assert.equal(input.approvedClusterId, clusterId);
      mode = input.mode;
      calls.push("OPEN");
      const target = {
        environment: "staging",
        stateKey: "landing/staging.tfstate",
        clusterId,
        database,
        connectionMode: "direct",
        transport: "verified-managed",
        ownerRole: before.owner_name,
        scopeRevision: "a".repeat(64),
        dispatchRevision: "b".repeat(64),
      };
      changeTarget?.(target);
      return { client, target };
    },
  };
  return {
    calls,
    plan: () => planDiscoveryStagingTempPolicy(clusterId, dependencies),
    preserve: () => planDiscoveryStagingTempPreservation(clusterId, dependencies),
    runPreservation(mode = "dry-run", reviewedPlan) {
      preserving = true;
      return runDiscoveryStagingTempPreservation({ mode, approvedClusterId: clusterId, reviewedPlan }, dependencies);
    },
    run(mode = "dry-run", reviewedPlan) {
      return runDiscoveryStagingTempPolicy({ mode, approvedClusterId: clusterId, reviewedPlan }, dependencies);
    },
  };
}

function writes(db) {
  return db.calls.filter((sql) => /^(?:GRANT|REVOKE|COMMIT)\b/.test(sql));
}

test("the workload-bound preservation plan installs exactly the replacement ACL before revoking PUBLIC", async () => {
  const db = fixture();
  const dryRun = await db.runPreservation();
  assert.equal(dryRun.outcome, "dry-run");
  assert.match(dryRun.plan, /^[0-9a-f]{64}$/);
  assert.match(dryRun.expectedState, /^[0-9a-f]{64}$/);
  assert.deepEqual(writes(db), []);
  assert.deepEqual(db.calls.slice(-2), ["ROLLBACK", "END"]);

  const apply = fixture();
  assert.deepEqual(await apply.runPreservation("apply", dryRun.plan), { ...dryRun, outcome: "applied" });
  assert.deepEqual(writes(apply), [grant, revoke, "COMMIT"]);
  assert.ok(apply.calls.indexOf(revoke) < apply.calls.indexOf("REVALIDATE"));
  const checked = apply.calls.indexOf("REVALIDATE");
  assert.equal(apply.calls[checked + 1], "SELECT pg_stat_clear_snapshot()");
  assert.match(apply.calls[checked + 2], /^WITH RECURSIVE/);
  assert.deepEqual(apply.calls.slice(-2), ["COMMIT", "END"]);
});

test("preservation rolls back grants and revoke if staging scope cannot be reproduced before commit", async () => {
  const { plan } = await fixture().runPreservation();
  for (const revalidate of [
    () => "c".repeat(64),
    () => {
      throw new Error("unexpected private infrastructure detail");
    },
  ]) {
    const db = fixture({ revalidate });
    await assertRefusal(db.runPreservation("apply", plan), "scope-changed");
    assert.deepEqual(writes(db), [grant, revoke]);
    assert.deepEqual(db.calls.slice(-3), ["REVALIDATE", "ROLLBACK", "END"]);
  }

  await assertRefusal(
    runDiscoveryStagingTempPreservation(
      { mode: "apply", approvedClusterId: clusterId, reviewedPlan: plan },
      { openStagingOwner: () => assert.fail("must not connect") },
    ),
    "input-refused",
  );
});

test("a catalog receipt, changed scope, or changed catalog cannot authorize preservation writes", async () => {
  const dryRun = await fixture().runPreservation();
  const catalogPlan = await fixture().preserve();
  const legacyPlan = await fixture().run();
  for (const [db, plan] of [
    [fixture(), catalogPlan.preservation.digest],
    [fixture(), legacyPlan.plan],
    [fixture({ changeTarget: (target) => (target.scopeRevision = "e".repeat(64)) }), dryRun.plan],
    [fixture({ changeBefore: (state) => (state.connection_limit = 7) }), dryRun.plan],
  ]) {
    await assertRefusal(db.runPreservation("apply", plan), "plan-changed");
    assert.deepEqual(writes(db), []);
    assert.deepEqual(db.calls.slice(-2), ["ROLLBACK", "END"]);
  }
});

test("unknown commit completion does not return a receipt or try rolling back the preservation", async () => {
  const { plan } = await fixture().runPreservation();
  const db = fixture({ commitError: true });
  await assertRefusal(db.runPreservation("apply", plan), "commit-unconfirmed");
  assert.deepEqual(writes(db), [grant, revoke, "COMMIT"]);
  assert.equal(db.calls.includes("ROLLBACK"), false);
  assert.equal(db.calls.at(-1), "END");
});

test("unconfirmed preservation grants do not reach revoke and a mismatched readback never commits", async () => {
  const { plan } = await fixture().runPreservation();
  const grantFailure = fixture({ grantError: true });
  await assertRefusal(grantFailure.runPreservation("apply", plan), "grant-unconfirmed");
  assert.deepEqual(writes(grantFailure), [grant]);
  assert.deepEqual(grantFailure.calls.slice(-2), ["ROLLBACK", "END"]);

  for (const changeAfter of [
    (state) => state.acl.splice(-2, 1),
    (state) => (state.roles[4].temp = false),
    (state) => (state.roles[4].connect = false),
    (state) => (state.roles[4].create_db_objects = true),
    (state) => state.memberships.push({ oid: "1" }),
  ]) {
    const db = fixture({ changeAfter });
    await assertRefusal(db.runPreservation("apply", plan), "readback-mismatch");
    assert.deepEqual(writes(db), [grant, revoke]);
    assert.deepEqual(db.calls.slice(-2), ["ROLLBACK", "END"]);
  }
});

test("an unexpected grantee spelling is quoted as one identifier and no raw role appears in the receipt", async () => {
  const newName = 'synthetic "group"; with space';
  const changeName = (state) => (state.roles[4].name = newName);
  const dryRun = await fixture({ changeBefore: changeName }).runPreservation();
  const db = fixture({ changeBefore: changeName, changeAfter: changeName });
  const applied = await db.runPreservation("apply", dryRun.plan);
  assert.deepEqual(writes(db), [
    grant.replace('"synthetic_unreachable_nologin"', '"synthetic ""group""; with space"'),
    revoke,
    "COMMIT",
  ]);
  assert.ok(!JSON.stringify(applied).includes(newName));
});

test("preservation includes disconnected roles and reports listener edges in both directions without identities", async () => {
  const changeBefore = (state) => {
    state.roles.push(role(60, "private_public_only_login", { retained_temp: false }));
    state.acl.pop(); // The fixture database owner alias has no independent TEMP grant.
    state.roles.at(-2).retained_temp = false;
    for (const current of state.roles.filter(({ oid }) => [30, 40, 50].includes(oid))) current.has_memberships = true;
    state.memberships = [
      {
        oid: "1",
        grantor: "10",
        member: "30",
        roleid: "50",
        inherit_option: false,
        set_option: true,
        admin_option: false,
      },
      {
        oid: "2",
        grantor: "10",
        member: "40",
        roleid: "30",
        inherit_option: true,
        set_option: false,
        admin_option: true,
      },
    ];
  };
  const db = fixture({ changeBefore });
  const receipt = await db.preserve();
  assert.equal(receipt.outcome, "planned");
  assert.match(receipt.preservation.digest, /^[0-9a-f]{64}$/);
  assert.deepEqual(receipt.preservation.explicitTemp, {
    login: 2,
    noLogin: 2,
    listener: true,
    databaseOwnerAlias: true,
  });
  assert.deepEqual(receipt.preservation.listenerMembership, {
    asMember: { edges: 1, inherit: 0, set: 1, admin: 0 },
    asGrantedRole: { edges: 1, inherit: 1, set: 0, admin: 1 },
  });
  assert.equal(receipt.plan, undefined);
  assert.doesNotMatch(
    JSON.stringify(receipt),
    /private_public_only_login|synthetic_database_owner|cs_staging_discovery/,
  );
  assert.ok(db.calls.includes("BEGIN ISOLATION LEVEL READ COMMITTED READ ONLY"));
  assert.deepEqual(db.calls.slice(-2), ["ROLLBACK", "END"]);
  assert.ok(!db.calls.some((sql) => /^(?:COMMIT|GRANT|REVOKE|ALTER|CREATE)/.test(sql)));
  const changed = await fixture({
    changeBefore(state) {
      changeBefore(state);
      state.memberships[0].set_option = false;
    },
  }).preserve();
  assert.notEqual(changed.preservation.digest, receipt.preservation.digest);
  const legacyStateCandidate = await fixture().preserve();
  const legacy = fixture();
  await assertRefusal(legacy.run("apply", legacyStateCandidate.preservation.digest), "plan-changed");
  assert.ok(!legacy.calls.includes(revoke));
});

test("preservation refuses an ambiguous role graph or already-existing reader and withholds unsafe receipts", async () => {
  const edge = {
    oid: "1",
    grantor: "10",
    member: "30",
    roleid: "50",
    inherit_option: false,
    set_option: true,
    admin_option: false,
  };
  for (const [changeBefore, reason] of [
    [(state) => (state.roles[2].connect = "yes"), "role-visibility-refused"],
    [(state) => (state.roles[4].name = "public"), "catalog-unrecognized"],
    [(state) => state.acl.push([10, "0", "CREATE", false]), "catalog-unrecognized"],
    [(state) => state.acl.push([10, 0, "CREATE", false]), "public-acl-refused"],
    [(state) => state.roles.push(role(4294967296, "synthetic_impossible_oid")), "catalog-unrecognized"],
    [(state) => (state.public_connect = false), "catalog-unrecognized"],
    [(state) => state.memberships.push({ ...edge, roleid: "73" }), "membership-visibility-refused"],
    [(state) => state.memberships.push({ ...edge, roleid: "050" }), "membership-visibility-refused"],
    [(state) => state.memberships.push({ ...edge, set_option: null }), "membership-visibility-refused"],
    [(state) => state.memberships.push(edge), "membership-visibility-refused"],
    [(state) => state.roles.push(role(70, "cs_staging_discovery_suggestion_reader")), "reader-already-exists"],
    [(state) => state.roles.push(role(70, "cs_staging_discovery")), "catalog-unrecognized"],
    [(state) => (state.explicit_acl = false), "public-acl-refused"],
  ]) {
    const db = fixture({ changeBefore });
    const receipt = await db.preserve();
    assert.equal(receipt.reason, reason);
    assert.equal(receipt.preservation, null);
    assert.deepEqual(db.calls.slice(-2), ["ROLLBACK", "END"]);
  }
  for (const [fault, reason] of [
    [{ rollbackError: true }, "rollback-unconfirmed"],
    [{ closeError: true }, "connection-close-unconfirmed"],
  ]) {
    const receipt = await fixture(fault).preserve();
    assert.equal(receipt.reason, reason);
    assert.equal(receipt.snapshot, null);
    assert.equal(receipt.preservation, null);
  }
});

test("preservation rejects duplicate membership grants, not distinct grantors", async () => {
  const changeBefore = (state, secondGrantor) => {
    for (const current of state.roles.filter(({ oid }) => [30, 50].includes(oid))) current.has_memberships = true;
    const first = {
      oid: "1",
      grantor: "10",
      member: "30",
      roleid: "50",
      inherit_option: false,
      set_option: true,
      admin_option: false,
    };
    state.memberships = [first, { ...first, oid: "2", grantor: secondGrantor }];
  };
  const duplicate = fixture({ changeBefore: (state) => changeBefore(state, "10") });
  const refused = await duplicate.preserve();
  assert.equal(refused.reason, "membership-visibility-refused");
  assert.equal(refused.preservation, null);
  assert.deepEqual(duplicate.calls.slice(-2), ["ROLLBACK", "END"]);
  const distinct = await fixture({ changeBefore: (state) => changeBefore(state, "20") }).preserve();
  assert.equal(distinct.outcome, "planned");
  assert.deepEqual(distinct.preservation.listenerMembership.asMember, { edges: 2, inherit: 0, set: 2, admin: 0 });
});

function assertRefusal(promise, reason) {
  return assert.rejects(promise, { message: `discovery-staging-temp-${reason}` });
}

test("dry-run is read-only and inventories disconnected logins, roles, and effective TEMP", async () => {
  const db = fixture();
  const result = await db.run();
  assert.equal(result.outcome, "dry-run");
  assert.match(result.plan, /^[0-9a-f]{64}$/);
  assert.match(result.expectedState, /^[0-9a-f]{64}$/);
  assert.notEqual(result.plan, result.expectedState);
  assert.ok(db.calls.includes("BEGIN ISOLATION LEVEL READ COMMITTED READ ONLY"));
  assert.deepEqual(db.calls.slice(-2), ["ROLLBACK", "END"]);
  assert.ok(!db.calls.some((sql) => /^(?:COMMIT|GRANT|REVOKE)/.test(sql)));
  const snapshot = db.calls.find((sql) => sql.startsWith("WITH RECURSIVE"));
  assert.match(
    snapshot,
    /WHERE login AND connect\s+UNION SELECT oid FROM activity\s+UNION SELECT oid FROM temp_owners/,
  );
  assert.match(snapshot, /JOIN reachable e ON m.member = e.oid WHERE m.set_option/);
  assert.match(snapshot, /FROM object_owners/);
  assert.match(snapshot, /OR r.name = 'pg_database_owner'/);
  assert.match(snapshot, /'owner_oid', d.datdba::bigint/);
  assert.match(snapshot, /a.grantor::bigint, a.grantee::bigint/);
  assert.match(snapshot, /'oid', r.oid::bigint/);
  assert.match(snapshot, /has_database_privilege\(r.oid, d.oid, 'TEMPORARY'\)/);
  assert.match(snapshot, /session_user = db_owner.name/);
  assert.match(snapshot, /pg_has_role\(d.datdba, r.oid, 'USAGE'\)/);
  assert.match(snapshot, /aclexplode\(coalesce\(d.datacl, acldefault\('d', d.datdba\)\)\)/);
  assert.match(snapshot, /datname = current_database\(\) AND datname = 'chase_sets_staging_discovery'/);
});

test("catalog planning counts disconnected and reachable losses without counting independent owner or application TEMP", async () => {
  const db = fixture({
    changeBefore(state) {
      state.acl.pop();
      state.roles[5].retained_temp = false;
      state.roles[4].eligible = true;
      state.roles.push(role(60, "synthetic_disconnected_public_only", { retained_temp: false }));
      state.roles.push(role(70, "synthetic_temp_owner", { login: false, temp_owner: true, retained_temp: false }));
    },
  });
  const receipt = await db.plan();
  assert.deepEqual(receipt, {
    outcome: "refused",
    reason: "unknown-consumer",
    clusterLoginIsOwner: true,
    snapshot: receipt.snapshot,
    impact: {
      publicConnect: true,
      explicitOwnerPublicTemp: true,
      applicationRetainsTemp: true,
      listenerConnect: true,
      listenerHasMemberships: false,
      ownerAlias: "implicit-only",
      publicOnlyEligible: {
        intendedListener: 1,
        currentOwner: 0,
        implicitOwnerAlias: 1,
        otherLogin: 1,
        reachableNoLogin: 1,
        tempOrObjectOwner: 1,
      },
    },
  });
  assert.match(receipt.snapshot, /^[0-9a-f]{64}$/);
  assert.deepEqual(db.calls.slice(-2), ["ROLLBACK", "END"]);
  assert.ok(!db.calls.some((sql) => /^(?:COMMIT|GRANT|REVOKE)/.test(sql)));
  assert.doesNotMatch(JSON.stringify(receipt), /pg_database_owner|synthetic_|cs_staging/);
});

test("an owner alias with TEMP ownership reports unproven or independent loss, not just an implicit alias", async () => {
  const db = fixture({
    changeBefore(state) {
      state.acl.pop();
      Object.assign(state.roles[5], { retained_temp: false, temp_owner: true });
    },
  });
  const receipt = await db.plan();
  assert.equal(receipt.reason, "unknown-consumer");
  assert.equal(receipt.impact.ownerAlias, "independent-or-unproven");
  assert.equal(receipt.impact.publicOnlyEligible.implicitOwnerAlias, 0);
  assert.equal(receipt.impact.publicOnlyEligible.tempOrObjectOwner, 1);
});

test("the actual owner losing TEMP is counted independently of the implicit alias", async () => {
  const db = fixture({
    changeBefore(state) {
      state.acl = state.acl.filter(
        ([, grantee, privilege]) => ![10, 6171].includes(grantee) || privilege !== "TEMPORARY",
      );
      state.roles[0].retained_temp = state.roles[5].retained_temp = false;
    },
  });
  const receipt = await db.plan();
  assert.equal(receipt.reason, "unknown-consumer");
  assert.equal(receipt.impact.publicOnlyEligible.currentOwner, 1);
  assert.equal(receipt.impact.publicOnlyEligible.implicitOwnerAlias, 1);
});

test("listener membership refuses with measured TEMP impact and explicit absence of PUBLIC CONNECT", async () => {
  const db = fixture({
    changeBefore(state) {
      state.acl.shift();
      state.public_connect = false;
      state.roles[2].has_memberships = true;
    },
  });
  const receipt = await db.plan();
  assert.equal(receipt.reason, "listener-privileges-refused");
  assert.equal(receipt.impact.publicConnect, false);
  assert.equal(receipt.impact.listenerHasMemberships, true);
  assert.equal(receipt.impact.publicOnlyEligible.intendedListener, 1);
});

test("effective database CREATE for the listener refuses planning and apply before any mutation", async () => {
  const options = {
    changeBefore(state) {
      state.acl.push([10, 30, "CREATE", false]);
      state.roles[2].create_db_objects = true;
    },
  };
  const planner = fixture(options);
  assert.equal((await planner.plan()).reason, "listener-privileges-refused");
  const apply = fixture(options);
  await assertRefusal(apply.run("apply", "a".repeat(64)), "listener-privileges-refused");
  for (const db of [planner, apply]) {
    assert.ok(!db.calls.includes(revoke));
    assert.ok(!db.calls.includes("COMMIT"));
    assert.deepEqual(db.calls.slice(-2), ["ROLLBACK", "END"]);
  }
});

test("null catalog visibility is a refusal, never measured zero impact", async () => {
  for (const options of [
    { changeRow: (row) => (row.visibility_limited = null) },
    { changeBefore: (state) => (state.roles[3].eligible = null) },
  ]) {
    const receipt = await fixture(options).plan();
    assert.deepEqual(receipt, {
      outcome: "refused",
      reason: "role-visibility-refused",
      clusterLoginIsOwner: true,
      snapshot: null,
      impact: null,
    });
  }
});

test("unconfirmed rollback or close withholds the planner's catalog evidence", async () => {
  for (const [options, reason] of [
    [{ rollbackError: true }, "rollback-unconfirmed"],
    [
      { closeError: true, changeBefore: (state) => (state.roles[2].has_memberships = true) },
      "connection-close-unconfirmed",
    ],
  ]) {
    assert.deepEqual(await fixture(options).plan(), {
      outcome: "refused",
      reason,
      clusterLoginIsOwner: null,
      snapshot: null,
      impact: null,
    });
  }
});

test("a catalog receipt is not the apply fingerprint or workload authority", async () => {
  const db = fixture();
  const catalog = await db.plan();
  assert.equal(catalog.outcome, "planned");
  const workload = await db.run();
  assert.notEqual(catalog.snapshot, workload.plan);
  await assertRefusal(db.run("apply", catalog.snapshot), "plan-changed");
  await assertRefusal(
    fixture({ changeTarget: (target) => delete target.scopeRevision }).run("apply", catalog.snapshot),
    "authority-refused",
  );
  assert.ok(!db.calls.includes(revoke));
});

test("apply commits only the fixed RESTRICT revoke with exact readback and unchanged consumers", async () => {
  const preview = await fixture().run();
  const db = fixture();
  assert.deepEqual(await db.run("apply", preview.plan), { ...preview, outcome: "applied" });
  assert.deepEqual(
    db.calls.filter((sql) => /^(?:COMMIT|GRANT|REVOKE|ROLLBACK)/.test(sql)),
    [revoke, "COMMIT"],
  );
  const readbacks = db.calls.flatMap((sql, index) => (sql.startsWith("WITH RECURSIVE") ? [index] : []));
  assert.equal(readbacks.length, 2);
  assert.ok(readbacks[0] < db.calls.indexOf(revoke) && readbacks[1] === db.calls.indexOf(revoke) + 2);
  assert.ok(readbacks.every((index) => db.calls[index - 1] === "SELECT pg_stat_clear_snapshot()"));
  assert.equal(db.calls.at(-1), "END");
});

test("apply with no reviewed fingerprint refuses before opening a connection", async () => {
  const db = fixture();
  await assertRefusal(db.run("apply"), "input-refused");
  assert.deepEqual(db.calls, []);
});

for (const [label, changeTarget] of [
  ["non-staging environment", (target) => (target.environment = "production")],
  ["wrong state key", (target) => (target.stateKey = "landing/production.tfstate")],
  ["different cluster", (target) => (target.clusterId = "99999999-2222-4333-8444-555555555555")],
  ["wrong database", (target) => (target.database = "chase_sets_production_discovery")],
  ["unverified TLS", (target) => (target.transport = "unverified")],
  ["pooler endpoint", (target) => (target.connectionMode = "pooled")],
]) {
  test(`apply refuses ${label} before SQL`, async () => {
    const db = fixture({ changeTarget });
    await assertRefusal(db.run("apply", "a".repeat(64)), "authority-refused");
    assert.deepEqual(db.calls, ["OPEN", "END"]);
  });
}

for (const [label, options, reason] of [
  [
    "application login that is not the database owner",
    { changeRow: (row) => (row.owner_session = false) },
    "owner-session-refused",
  ],
  [
    "actual owner differs from bound owner",
    { changeBefore: (state) => (state.owner_name = "other_owner") },
    "owner-session-refused",
  ],
  ["server in a different database", { wrongDatabase: true }, "owner-session-refused"],
  ["busy policy lock", { busy: true }, "busy"],
  ["limited role visibility", { changeRow: (row) => (row.visibility_limited = true) }, "role-visibility-refused"],
  ["implicit database ACL", { changeBefore: (state) => (state.explicit_acl = false) }, "public-acl-refused"],
  [
    "mixed TEMP grantors",
    { changeBefore: (state) => state.acl.push([20, 0, "TEMPORARY", false]) },
    "public-acl-refused",
  ],
  ["TEMP by another grantor only", { changeBefore: (state) => (state.acl[1][0] = 20) }, "public-acl-refused"],
  [
    "unexpected PUBLIC CREATE",
    { changeBefore: (state) => state.acl.push([10, 0, "CREATE", false]) },
    "public-acl-refused",
  ],
  ["unexpected grant option", { changeBefore: (state) => (state.acl[1][3] = true) }, "public-acl-refused"],
  [
    "application TEMP not independent",
    { changeBefore: (state) => (state.roles[1].retained_temp = false) },
    "application-privileges-refused",
  ],
  [
    "listener lacks CONNECT",
    { changeBefore: (state) => (state.roles[2].connect = false) },
    "listener-privileges-refused",
  ],
  [
    "listener owns a temporary relation",
    { changeBefore: (state) => (state.roles[2].temp_owner = true) },
    "listener-privileges-refused",
  ],
  [
    "listener has role memberships",
    { changeBefore: (state) => (state.roles[2].has_memberships = true) },
    "listener-privileges-refused",
  ],
  [
    "listener owns a database object",
    { changeBefore: (state) => (state.roles[2].owns_objects = true) },
    "listener-privileges-refused",
  ],
  [
    "disconnected PUBLIC-only login",
    { changeBefore: (state) => state.roles.push(role(60, "unknown_login", { retained_temp: false })) },
    "unknown-consumer",
  ],
  [
    "reachable PUBLIC-only NOLOGIN role",
    { changeBefore: (state) => (state.roles[4].eligible = true) },
    "unknown-consumer",
  ],
  [
    "implicit database-owner role with PUBLIC-only TEMP",
    {
      changeBefore: (state) => {
        state.acl.pop();
        state.roles[5].retained_temp = false;
      },
    },
    "unknown-consumer",
  ],
  [
    "restricted reader already exists",
    { changeBefore: (state) => state.roles.push(role(60, "cs_staging_discovery_suggestion_reader")) },
    "reader-already-exists",
  ],
]) {
  test(`apply refuses ${label} and rolls back without revoking`, async () => {
    const db = fixture(options);
    await assertRefusal(db.run("apply", "a".repeat(64)), reason);
    assert.ok(!db.calls.includes(revoke));
    assert.deepEqual(db.calls.slice(-2), ["ROLLBACK", "END"]);
  });
}

for (const [label, options] of [
  ["bound workload/configuration proof", { changeTarget: (target) => (target.scopeRevision = "b".repeat(64)) }],
  [
    "role membership",
    { changeBefore: (state) => state.memberships.push({ oid: 61, roleid: 50, member: 40, set_option: false }) },
  ],
  ["database role settings", { changeBefore: (state) => state.settings.push([100, 30, "b".repeat(64)]) }],
  ["unrelated ACL", { changeBefore: (state) => state.acl.push([10, 40, "CREATE", false]) }],
]) {
  test(`apply refuses drift in the reviewed ${label}`, async () => {
    const { plan } = await fixture().run();
    const db = fixture(options);
    await assertRefusal(db.run("apply", plan), "plan-changed");
    assert.ok(!db.calls.includes(revoke));
    assert.deepEqual(db.calls.slice(-2), ["ROLLBACK", "END"]);
  });
}

for (const [label, options, reason] of [
  ["revoke error", { revokeError: true }, "revoke-unconfirmed"],
  ["readback error", { readbackError: true }, "readback-unavailable"],
  ["target edge still present", { changeAfter: (state) => state.acl.push(before.acl[1]) }, "readback-mismatch"],
  ["unrelated ACL loss", { changeAfter: (state) => state.acl.pop() }, "readback-mismatch"],
  ["application loses TEMP", { changeAfter: (state) => (state.roles[1].temp = false) }, "readback-mismatch"],
  ["listener loses CONNECT", { changeAfter: (state) => (state.roles[2].connect = false) }, "readback-mismatch"],
  ["unrelated role drift", { changeAfter: (state) => (state.roles[4].login = true) }, "readback-mismatch"],
  ["unconfirmed rollback", { readbackError: true, rollbackError: true }, "rollback-unconfirmed"],
]) {
  test(`apply never commits after ${label}`, async () => {
    const { plan } = await fixture().run();
    const db = fixture(options);
    await assertRefusal(db.run("apply", plan), reason);
    assert.ok(db.calls.includes(revoke));
    assert.ok(!db.calls.includes("COMMIT"));
    assert.deepEqual(db.calls.slice(-2), ["ROLLBACK", "END"]);
  });
}

test("unknown COMMIT is not retried or followed by rollback", async () => {
  const { plan } = await fixture().run();
  const db = fixture({ commitError: true });
  await assertRefusal(db.run("apply", plan), "commit-unconfirmed");
  assert.deepEqual(db.calls.slice(-2), ["COMMIT", "END"]);
  assert.ok(!db.calls.includes("ROLLBACK"));
});

test("close failure after COMMIT cannot return an apply receipt", async () => {
  const { plan } = await fixture().run();
  const db = fixture({ closeError: true });
  await assertRefusal(db.run("apply", plan), "connection-close-unconfirmed");
  assert.deepEqual(db.calls.slice(-2), ["COMMIT", "END"]);
});
