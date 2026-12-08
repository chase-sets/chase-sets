import { spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdtempSync, readFileSync, rmdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it, vi } from "vitest";
import { parse } from "yaml";

import {
  formatDiscoveryStagingReaderAclLog,
  formatDiscoveryStagingReaderPreflightFailure,
  formatDiscoveryStagingSiblingConnectImpactLog,
  runDiscoveryStagingReaderPreflight,
} from "./discovery-staging-reader-preflight.mjs";
import { managedPostgresConnectionUrl, managedPostgresRunnerCaPath } from "./terraform-state-database-urls.mjs";

const clusterId = "22222222-2222-4222-8222-222222222222";
const runnerTemp = join(tmpdir(), "discovery-reader-preflight-synthetic");
const env = {
  GITHUB_ACTIONS: "true",
  GITHUB_REPOSITORY: "chase-sets/chase-sets",
  GITHUB_REF: "refs/heads/main",
  GITHUB_REF_PROTECTED: "true",
  GITHUB_WORKFLOW_REF:
    "chase-sets/chase-sets/.github/workflows/platform-discovery-reader-preflight.yml@refs/heads/main",
  GITHUB_EVENT_NAME: "workflow_dispatch",
  DEPLOYMENT_ENVIRONMENT: "staging",
  DISCOVERY_READER_PREFLIGHT_CONFIRM: "read staging Discovery reader ACLs",
  DISCOVERY_READER_PREFLIGHT_CLUSTER_ID: clusterId,
  RUNNER_TEMP: runnerTemp,
};
const syntheticSecret = "synthetic-credential-do-not-return";
const connectionString = managedPostgresConnectionUrl(
  `postgresql://cs_staging_discovery:${syntheticSecret}@db.example.invalid:25060/chase_sets_staging_discovery`,
  managedPostgresRunnerCaPath(runnerTemp),
);

const clean = {
  source_relations_present: true,
  serving_view_exists: false,
  database_acl_implicit: false,
  public_database_create: false,
  public_database_temporary: false,
  public_schema_create: false,
  public_relation_read: false,
  public_relation_dml: false,
  public_sequence: false,
  public_definer_execute: false,
  public_large_object: false,
  public_default_relation: false,
  public_default_sequence: false,
  public_default_schema_create: false,
  reader_present: false,
  reader_login: false,
  reader_inherit: false,
  reader_privileged: false,
  reader_membership: false,
  reader_connect: false,
  reader_database_create: false,
  reader_database_temporary: false,
  reader_schema_usage: false,
  reader_owns_objects: false,
  reader_schema_create: false,
  reader_relation_read: false,
  reader_relation_dml: false,
  reader_sequence: false,
  reader_definer_execute: false,
  reader_large_object: false,
  reader_default_acl: false,
  object_acl_unknown: false,
};
const compliant = {
  ...clean,
  reader_present: true,
  reader_login: true,
  reader_connect: true,
  reader_schema_usage: true,
};
const publicTemp = { ...clean, public_database_temporary: true };
const impactRow = {
  application_owner_temp: "retained",
  public_temp_grantor: "database_owner",
  wake_listener_present: true,
  wake_listener_login: true,
  wake_listener_connect: true,
  wake_listener_temp: "public_only",
  session_visibility_limited: true,
  other_session_roles: { observed: 3, public_only: 1, unknown: 1 },
  other_temp_relation_owners: { observed: 2, public_only: 1, unknown: 0 },
};
const missingImpact = { status: "unavailable", reason: "catalog_result_unrecognized" };
const siblingCounts = {
  siblingDatabases: 2,
  publicConnect: 2,
  publicConnectAndTemporary: 1,
  publicConnectAndCreate: 0,
};
const siblingEvidence = { outcome: "public-connect-present", counts: siblingCounts };
const connectImpact = {
  exposedDatabases: 2,
  directlyOwnedBySession: 0,
  outsideContextPrefixDatabases: 2,
  outsideContextPrefixSuperuserOwnedDatabases: 1,
  exposedTemplateDatabases: 1,
  nonOwnerPublicConnectGrantDatabases: 0,
  databasesWithPublicOnlyLogin: 2,
  publicOnlyLoginPairs: 5,
  observedConnectedPublicOnlyPairs: 3,
};

it("never logs unrecognized sibling CONNECT details and never changes the provisioning receipt", () => {
  const receipt = {
    outcome: "clean_absent_reader",
    sibling_database_acl: siblingEvidence,
    sibling_connect_impact: { ...connectImpact, role: syntheticSecret },
  };
  expect(formatDiscoveryStagingSiblingConnectImpactLog(receipt)).toBe(
    'Discovery staging sibling CONNECT impact: {"outcome":"unknown"}',
  );
  expect(formatDiscoveryStagingReaderAclLog(receipt)).toBe(
    'Discovery staging reader ACL receipt: {"outcome":"clean_absent_reader","sibling_database_acl":{"outcome":"public-connect-present","publicConnect":2}}',
  );
  expect(formatDiscoveryStagingSiblingConnectImpactLog({ ...receipt, outcome: "blocked" })).toBeNull();
});

it.each([
  [undefined, null, null],
  [{ outcome: "unknown" }, "unknown", null],
  [{ outcome: "no-public-connect", counts: { publicConnect: 0 } }, "no-public-connect", 0],
  [siblingEvidence, "public-connect-present", 2],
])("logs only the typed ACL projection (%j)", (sibling, outcome, publicConnect) => {
  expect(
    formatDiscoveryStagingReaderAclLog({
      outcome: "clean_absent_reader",
      baseline: { omitted: syntheticSecret },
      ...(sibling === undefined ? {} : { sibling_database_acl: sibling }),
    }),
  ).toBe(
    `Discovery staging reader ACL receipt: ${JSON.stringify({
      outcome: "clean_absent_reader",
      sibling_database_acl: { outcome, publicConnect },
    })}`,
  );
});

it.each(
  [
    null,
    [{ outcome: "clean_absent_reader" }, { outcome: "blocked" }],
    { outcome: { unrelated: syntheticSecret } },
    { outcome: "blocked", sibling_database_acl: { outcome: { unrelated: syntheticSecret } } },
    { outcome: "blocked", sibling_database_acl: { outcome: "unknown", counts: { publicConnect: 0 } } },
    { outcome: "blocked", sibling_database_acl: { outcome: "no-public-connect" } },
    { outcome: "blocked", sibling_database_acl: { outcome: "no-public-connect", counts: { publicConnect: "0" } } },
    { outcome: "blocked", sibling_database_acl: { outcome: "no-public-connect", counts: { publicConnect: 1 } } },
    { outcome: "blocked", sibling_database_acl: { outcome: "public-connect-present", counts: { publicConnect: 0 } } },
    { outcome: "blocked", sibling_database_acl: { outcome: "public-connect-present", counts: { publicConnect: 1.5 } } },
    {
      outcome: "blocked",
      sibling_database_acl: {
        outcome: "public-connect-present",
        counts: { publicConnect: Number.MAX_SAFE_INTEGER + 1 },
      },
    },
  ].map((receipt) => ({ receipt })),
)("omits contradictory or malformed ACL projections ($receipt)", ({ receipt }) => {
  expect(formatDiscoveryStagingReaderAclLog(receipt)).toBeNull();
});

it.each([
  { blocked: true, measured: true },
  { blocked: true, measured: false },
  { blocked: false, measured: false },
])(
  "writes the real CLI receipt without changing its status (blocked=$blocked, measured=$measured)",
  ({ blocked, measured }) => {
    const baseline = blocked ? publicTemp : clean;
    const cli = new URL("./discovery-staging-reader-preflight.mjs", import.meta.url);
    const pool = new URL("../infrastructure/event-core-postgres/pool.ts", import.meta.url);
    const database = `import { EventEmitter } from "node:events";
    export { admitPostgresClientConnection } from ${JSON.stringify(pool.href)};
    export function createPgClient() {
      return Object.assign(new EventEmitter(), {
        async connect() {},
        async end() {},
        async query(sql) {
          if (sql.startsWith("SELECT (")) return { rows: [{ ok: true }] };
          if (sql.startsWith("WITH namespaces AS")) return { rows: [${JSON.stringify(baseline)}] };
          if (sql.startsWith("WITH target_database AS")) return { rows: ${JSON.stringify(measured ? [impactRow] : [])} };
          if (sql.startsWith("WITH sibling AS")) return { rows: [${JSON.stringify(siblingCounts)}] };
          if (sql.startsWith("WITH exposed AS")) return { rows: [${JSON.stringify(connectImpact)}] };
          if (sql.startsWith("BEGIN ") || sql.startsWith("SET LOCAL ") || sql === "ROLLBACK") return {};
          throw new Error("Unexpected synthetic query");
        },
      });
    }`;
    const preload = `import { registerHooks } from "node:module";
    registerHooks({ resolve(specifier, context, nextResolve) {
      if (context.parentURL === ${JSON.stringify(cli.href)} && specifier === "../infrastructure/event-core-postgres/pool.ts")
        return { url: ${JSON.stringify("data:text/javascript," + encodeURIComponent(database))}, shortCircuit: true };
      return nextResolve(specifier, context);
    }});`;
    const temp = mkdtempSync(join(tmpdir(), "discovery-reader-cli-"));
    const authorityPath = join(temp, "discovery-staging-reader-preflight-authority.json");
    try {
      const url = new URL(connectionString);
      url.searchParams.set("sslrootcert", managedPostgresRunnerCaPath(temp));
      writeFileSync(authorityPath, JSON.stringify({ clusterId, connectionString: url.href }));
      const result = spawnSync(
        process.execPath,
        ["--import", "tsx", "--import", "data:text/javascript," + encodeURIComponent(preload), fileURLToPath(cli)],
        {
          cwd: fileURLToPath(new URL("..", import.meta.url)),
          env: { ...env, RUNNER_TEMP: temp, TEMP: temp, TMP: temp, TMPDIR: temp, TSX_DISABLE_CACHE: "1" },
          encoding: "utf8",
          timeout: 10_000,
        },
      );
      expect(result.error).toBeUndefined();
      expect(result.status).toBe(blocked ? 1 : 0);
      const impact = measured
        ? {
            status: "measured",
            application_owner_temp: "retained",
            public_temp_grantor: "database_owner",
            wake_listener: { present: true, login: true, connect_after_public_temp_removal: true, temp: "public_only" },
            session_visibility_limited: true,
            other_session_roles: { observed: 3, public_only: 1, unknown: 1 },
            other_temp_relation_owners: { observed: 2, public_only: 1, unknown: 0 },
          }
        : missingImpact;
      const outcome = blocked ? "blocked" : "clean_absent_reader";
      expect(JSON.parse(result.stdout)).toEqual({
        outcome,
        reasons: blocked ? ["public_database_temporary"] : [],
        baseline,
        ...(blocked ? { public_temp_impact: impact } : {}),
        sibling_database_acl: siblingEvidence,
        ...(!blocked ? { sibling_connect_impact: connectImpact } : {}),
      });
      const log = `Discovery staging reader ACL receipt: ${JSON.stringify({
        outcome,
        sibling_database_acl: { outcome: "public-connect-present", publicConnect: 2 },
      })}\n`;
      const failure =
        "Discovery staging reader ACL preflight: blocked; reasons=public_database_temporary; database_acl_implicit=false";
      const connectLog = `Discovery staging sibling CONNECT impact: ${JSON.stringify({ outcome: "measured", counts: connectImpact })}\n`;
      expect(result.stderr).toBe(
        log +
          (blocked ? failure + (measured ? "; public_temp_impact=" + JSON.stringify(impact) : "") + "\n" : connectLog),
      );
    } finally {
      rmSync(authorityPath, { force: true });
      rmdirSync(temp);
    }
  },
);

function fixture(rows = [clean], session = [{ ok: true }], impact = [impactRow], sibling = [siblingCounts]) {
  const client = Object.assign(new EventEmitter(), {
    connect: vi.fn(async () => {}),
    end: vi.fn(async () => {}),
    query: vi.fn(async (sql) => ({
      rows: sql.startsWith("SELECT")
        ? session
        : sql.startsWith("WITH target_database AS")
          ? impact
          : sql.startsWith("WITH sibling AS")
            ? sibling
            : sql.startsWith("WITH exposed AS")
              ? [connectImpact]
              : rows,
    })),
  });
  const read = vi.fn(async () => JSON.stringify({ clusterId, connectionString }));
  const create = vi.fn(() => client);
  return {
    client,
    read,
    create,
    run: (args = [], runner = env) => runDiscoveryStagingReaderPreflight(args, runner, { read, create }),
  };
}

it("reads only a fixed catalog snapshot in a bounded read-only transaction, then rolls back and disconnects", async () => {
  const { run, read, create, client } = fixture();
  expect(await run()).toEqual({
    outcome: "clean_absent_reader",
    reasons: [],
    baseline: clean,
    sibling_database_acl: siblingEvidence,
    sibling_connect_impact: connectImpact,
  });
  expect(read).toHaveBeenCalledExactlyOnceWith(
    join(runnerTemp, "discovery-staging-reader-preflight-authority.json"),
    "utf8",
  );
  expect(create).toHaveBeenCalledExactlyOnceWith(
    connectionString,
    {
      application_name: "discovery-staging-suggestion-reader-preflight",
      connectionTimeoutMillis: 10_000,
      query_timeout: 15_000,
    },
    env,
  );
  const queries = client.query.mock.calls;
  expect(queries).toEqual([
    ["BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY"],
    ["SET LOCAL statement_timeout = '10s'"],
    ["SET LOCAL lock_timeout = '2s'"],
    ["SET LOCAL search_path = pg_catalog, pg_temp"],
    [expect.stringMatching(/^SELECT \(/u)],
    [expect.stringMatching(/^WITH namespaces AS/u), ["cs_staging_discovery_suggestion_reader"]],
    [expect.stringMatching(/^WITH sibling AS/u)],
    [expect.stringMatching(/^WITH exposed AS/u)],
    ["ROLLBACK"],
  ]);
  for (const clause of [
    "current_database() = 'chase_sets_staging_discovery'",
    "session_user = 'cs_staging_discovery'",
    "current_user = session_user",
    "NOT pg_is_in_recovery()",
    "current_setting('transaction_read_only') = 'on'",
  ])
    expect(queries[4][0]).toContain(clause);
  const sql = queries[5][0];
  expect(sql.replace(/'[^']*'/gu, "''")).not.toMatch(
    /;|\b(?:CREATE|ALTER|GRANT|REVOKE|INSERT|UPDATE|DELETE|TRUNCATE|COPY|DO)\b/u,
  );
  expect(sql.match(/\$\d+/gu)).toEqual(["$1"]);
  for (const clause of [
    "FROM pg_roles WHERE rolname = $1",
    "r.rolinherit",
    "r.rolsuper OR r.rolcreaterole OR r.rolcreatedb OR r.rolreplication OR r.rolbypassrls",
    "aclexplode(coalesce(d.datacl, acldefault('d', d.datdba)))",
    "a.grantee = 0 AND a.privilege_type = 'TEMPORARY'",
    "a.grantee = 0 AND a.privilege_type = 'CREATE'",
    "nspname !~ '^pg_' AND nspname <> 'information_schema'",
    "aclexplode(col.attacl)",
    "has_any_column_privilege(r.oid, c.oid, 'INSERT,UPDATE,REFERENCES')",
    "has_any_column_privilege(r.oid, c.oid, 'SELECT')",
    "has_sequence_privilege(r.oid, c.oid, 'USAGE,SELECT,UPDATE')",
    "has_database_privilege(r.oid, d.oid, 'CONNECT')",
    "has_schema_privilege(r.oid, target.oid, 'USAGE')",
    "d.defaclnamespace = 0 OR d.defaclnamespace IN",
    "d.defaclobjtype IN ('r', 'S')",
    "a.grantee = 0",
    "coalesce(p.proacl, acldefault('f', p.proowner))",
    "WHERE allowed IS NULL",
  ])
    expect(sql).toContain(clause);
  expect(client.end).toHaveBeenCalledTimes(1);
});

it("only reads impact for measured exposure on a clean, absent reader", async () => {
  for (const [baseline, sibling] of [
    [clean, [{ ...siblingCounts, publicConnect: 0, publicConnectAndTemporary: 0 }]],
    [clean, []],
    [publicTemp, [siblingCounts]],
    [compliant, [siblingCounts]],
  ]) {
    const { run, client } = fixture([baseline], [{ ok: true }], [impactRow], sibling);
    expect(await run()).not.toHaveProperty("sibling_connect_impact");
    expect(client.query.mock.calls.some(([sql]) => sql.startsWith("WITH exposed AS"))).toBe(false);
  }
});

it("separates catalog-compliant existing readers from absence without asserting credential provenance", async () => {
  const receipt = await fixture([compliant]).run();
  expect(receipt).toMatchObject({ outcome: "compliant_existing_reader", reasons: [] });
  expect(formatDiscoveryStagingReaderPreflightFailure(receipt)).toBeNull();
  expect(formatDiscoveryStagingReaderPreflightFailure(await fixture().run())).toBeNull();
});

// These tests pin the SQL predicates and classify synthetic query results; they do not execute SQL.
it("checks all outbound grants and exempts only creator-shaped reverse grants in the catalog query", async () => {
  const { run, client } = fixture();
  await run();
  const sql = client.query.mock.calls.find(([query]) => query.startsWith("WITH"))?.[0];
  expect(sql).toContain(`EXISTS (SELECT 1 FROM pg_auth_members m
    WHERE m.member = r.oid
      OR (m.roleid = r.oid AND NOT (m.admin_option AND NOT m.set_option AND NOT m.inherit_option))
  ) AS reader_membership`);
});

it.each([
  ["creator-shaped reverse grant alone", false],
  ["creator-shaped outbound grant", true],
  ["ordinary outbound grant", true],
  ["reverse grant with ADMIN and SET", true],
  ["reverse grant with ADMIN and INHERIT", true],
  ["reverse grant without ADMIN, SET or INHERIT", true],
])("classifies synthetic membership evidence: %s", async (_scenario, blocked) => {
  const baseline = { ...compliant, reader_membership: blocked };
  expect(await fixture([baseline]).run()).toEqual({
    outcome: blocked ? "blocked" : "compliant_existing_reader",
    reasons: blocked ? ["reader_membership"] : [],
    baseline,
  });
});

it("checks ownership dependencies independently of the definer ACL and retains target database ownership", async () => {
  const { run, client } = fixture();
  await run();
  const sql = client.query.mock.calls.find(([query]) => query.startsWith("WITH"))?.[0];
  expect(sql).toContain(`(r.oid IS NOT NULL AND (r.oid = d.datdba OR EXISTS (
    SELECT 1 FROM pg_shdepend s
    WHERE s.dbid = d.oid AND s.refclassid = 'pg_authid'::regclass AND s.refobjid = r.oid AND s.deptype = 'o'
  ))) AS reader_owns_objects`);
  expect(sql).toContain("WHERE d.datname = current_database()");
});

it.each([
  ["ordinary invoker routine owned by the reader", true],
  ["ordinary invoker routine owned by another role", false],
  ["target database owned by the reader", true],
])("classifies synthetic ownership evidence with definer execution clear: %s", async (_scenario, blocked) => {
  const baseline = { ...compliant, reader_definer_execute: false, reader_owns_objects: blocked };
  expect(await fixture([baseline]).run()).toEqual({
    outcome: blocked ? "blocked" : "compliant_existing_reader",
    reasons: blocked ? ["reader_owns_objects"] : [],
    baseline,
  });
});

it.each([true, false])(
  "identifies PUBLIC TEMPORARY with either implicit (%j) or explicit database ACL",
  async (implicit) => {
    const baseline = { ...clean, database_acl_implicit: implicit, public_database_temporary: true };
    const receipt = await fixture([baseline]).run();
    expect(receipt).toEqual({
      outcome: "blocked",
      reasons: ["public_database_temporary"],
      baseline,
      sibling_database_acl: siblingEvidence,
      public_temp_impact: {
        status: "measured",
        application_owner_temp: "retained",
        public_temp_grantor: "database_owner",
        wake_listener: { present: true, login: true, connect_after_public_temp_removal: true, temp: "public_only" },
        session_visibility_limited: true,
        other_session_roles: { observed: 3, public_only: 1, unknown: 1 },
        other_temp_relation_owners: { observed: 2, public_only: 1, unknown: 0 },
      },
    });
    const failure = formatDiscoveryStagingReaderPreflightFailure(receipt);
    const parts = failure.split("; public_temp_impact=");
    expect(parts).toHaveLength(2);
    const [message, impactJson] = parts;
    expect(message).toBe(
      `Discovery staging reader ACL preflight: blocked; reasons=public_database_temporary; database_acl_implicit=${implicit}`,
    );
    expect(failure).not.toMatch(/[\r\n]/u);
    expect(JSON.parse(impactJson)).toEqual(receipt.public_temp_impact);
  },
);

it("omits injected or malformed inventory at the failure reporter", async () => {
  const receipt = await fixture([publicTemp]).run();
  const impact = receipt.public_temp_impact;
  const injected = `SELECT synthetic_query; ${connectionString}\n::error::synthetic_provider_error`;
  for (const malformed of [
    undefined,
    null,
    [impact],
    { status: "measured" },
    { ...impact, status: injected },
    { ...impact, provider_error: injected },
    { ...impact, wake_listener_present: true },
    { ...impact, application_owner_temp: injected },
    { ...impact, public_temp_grantor: injected },
    { ...impact, session_visibility_limited: "false" },
    { ...impact, wake_listener: { ...impact.wake_listener, role: injected } },
    { ...impact, wake_listener: { ...impact.wake_listener, temp: injected } },
    { ...impact, other_session_roles: { ...impact.other_session_roles, observed: injected } },
    { ...impact, other_session_roles: { observed: 1, public_only: 1, unknown: 1 } },
    { ...impact, other_temp_relation_owners: { ...impact.other_temp_relation_owners, host: injected } },
    Object.defineProperty({ ...impact }, "toJSON", { value: vi.fn(() => injected) }),
    { status: "unavailable", reason: injected },
  ]) {
    expect(formatDiscoveryStagingReaderPreflightFailure({ ...receipt, public_temp_impact: malformed })).toBe(
      "Discovery staging reader ACL preflight: blocked; reasons=public_database_temporary; database_acl_implicit=false",
    );
  }
});

it("does not log inventory for another blocker even if supplied", async () => {
  const { public_temp_impact } = await fixture([publicTemp]).run();
  const receipt = await fixture([{ ...clean, public_schema_create: true }]).run();
  expect(formatDiscoveryStagingReaderPreflightFailure({ ...receipt, public_temp_impact })).toBe(
    "Discovery staging reader ACL preflight: blocked; reasons=public_schema_create",
  );
});

it("runs both bounded supplemental SELECTs after verification and baseline, before rollback", async () => {
  const { run, client } = fixture([publicTemp]);
  await run();
  const queries = client.query.mock.calls;
  expect(queries.map(([sql]) => sql.split("\n")[0])).toEqual([
    "BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY",
    "SET LOCAL statement_timeout = '10s'",
    "SET LOCAL lock_timeout = '2s'",
    "SET LOCAL search_path = pg_catalog, pg_temp",
    "SELECT (",
    "WITH namespaces AS (",
    "WITH target_database AS (",
    "WITH sibling AS (",
    "ROLLBACK",
  ]);
  expect(queries[6]).toHaveLength(1);
  const [sql] = queries[6];
  expect(sql.replace(/'[^']*'/gu, "''")).not.toMatch(
    /;|\b(?:CREATE|ALTER|GRANT|REVOKE|INSERT|UPDATE|DELETE|TRUNCATE|COPY|DO|SET)\b/u,
  );
  for (const clause of [
    "FROM pg_database WHERE datname = current_database()",
    "coalesce(datacl, acldefault('d', datdba))",
    "WHERE a.privilege_type = 'TEMPORARY'",
    "bool_and(a.grantor = d.datdba)",
    "bool_or(a.grantor = d.datdba)",
    "WHERE a.grantee = 0",
    "HAVING count(*) > 0",
    "WHERE rolname IN (session_user, 'cs_staging_discovery_wake_listener')",
    "pg_stat_activity a JOIN target_database d ON a.datid = d.oid",
    "a.pid <> pg_backend_pid()",
    "SELECT DISTINCT 'session' AS source, usesysid AS oid",
    "WHERE usesysid IS NOT NULL",
    "EXISTS (SELECT 1 FROM activity WHERE usesysid IS NULL)",
    "SELECT DISTINCT 'temp_owner', c.relowner",
    "c.relpersistence = 't' AND n.nspname ~ '^pg_temp_[0-9]+$'",
    "has_database_privilege(r.oid, d.oid, 'TEMPORARY') IS NOT TRUE",
    "WHEN r.rolsuper OR EXISTS",
    "CASE WHEN a.grantee <> 0 THEN pg_has_role(r.oid, a.grantee, 'USAGE') ELSE false END",
    "r.rolcreaterole OR r.rolcreatedb OR r.rolreplication OR r.rolbypassrls",
    "WHERE m.member = r.oid AND m.set_option",
    "WHERE NOT EXISTS (SELECT 1 FROM named_roles n WHERE n.oid = o.oid)",
    "has_database_privilege(w.oid, d.oid, 'CONNECT')",
  ])
    expect(sql).toContain(clause);
  expect(sql).not.toMatch(/\b(?:backend_type|a\.query|a\.application_name|a\.client_addr|a\.usename)\b/u);
  expect(client.end).toHaveBeenCalledTimes(1);
});

it("distinguishes an absent declared listener from denied privileges and zero from unknown observations", async () => {
  const zero = { observed: 0, public_only: 0, unknown: 0 };
  const receipt = await fixture(
    [publicTemp],
    [{ ok: true }],
    [
      {
        ...impactRow,
        application_owner_temp: "unknown",
        public_temp_grantor: "mixed",
        wake_listener_present: false,
        wake_listener_login: null,
        wake_listener_connect: null,
        wake_listener_temp: null,
        other_session_roles: zero,
        other_temp_relation_owners: { observed: 1, public_only: 0, unknown: 1 },
      },
    ],
  ).run();
  expect(receipt.public_temp_impact).toEqual({
    status: "measured",
    application_owner_temp: "unknown",
    public_temp_grantor: "mixed",
    wake_listener: { present: false, login: null, connect_after_public_temp_removal: null, temp: null },
    session_visibility_limited: true,
    other_session_roles: zero,
    other_temp_relation_owners: { observed: 1, public_only: 0, unknown: 1 },
  });
});

it("reports an existing non-login listener without turning CONNECT privilege into successful login", async () => {
  const receipt = await fixture(
    [publicTemp],
    [{ ok: true }],
    [{ ...impactRow, public_temp_grantor: "other", wake_listener_login: false, wake_listener_temp: "unknown" }],
  ).run();
  expect(receipt.public_temp_impact).toMatchObject({
    status: "measured",
    public_temp_grantor: "other",
    wake_listener: { present: true, login: false, connect_after_public_temp_removal: true, temp: "unknown" },
  });
});

it.each(
  [
    null,
    [],
    [impactRow, impactRow],
    [{ ...impactRow, raw: syntheticSecret }],
    [{ ...impactRow, application_owner_temp: syntheticSecret }],
    [{ ...impactRow, public_temp_grantor: syntheticSecret }],
    [{ ...impactRow, wake_listener_present: false }],
    [{ ...impactRow, wake_listener_connect: "false" }],
    [{ ...impactRow, other_session_roles: { ...impactRow.other_session_roles, session: syntheticSecret } }],
    [{ ...impactRow, other_session_roles: { observed: 1, public_only: 1, unknown: 1 } }],
    [{ ...impactRow, other_session_roles: { observed: "0", public_only: 0, unknown: 0 } }],
    [{ ...impactRow, other_temp_relation_owners: { observed: 2, public_only: -1, unknown: 0 } }],
  ].map((rows) => [rows]),
)("keeps the blocker and rejects an unrecognized supplemental result (%#)", async (rows) => {
  const baseline = { ...publicTemp, public_schema_create: true };
  const receipt = await fixture([baseline], [{ ok: true }], rows).run();
  expect(receipt).toEqual({
    outcome: "blocked",
    reasons: ["public_database_temporary", "public_schema_create"],
    baseline,
    public_temp_impact: missingImpact,
    sibling_database_acl: siblingEvidence,
  });
  expect(formatDiscoveryStagingReaderPreflightFailure(receipt)).toBe(
    "Discovery staging reader ACL preflight: blocked; reasons=public_database_temporary,public_schema_create; database_acl_implicit=false",
  );
});

it("retains the blocker on supplemental query failure but not on unconfirmed cleanup", async () => {
  const { run, client } = fixture([publicTemp]);
  const query = client.query.getMockImplementation();
  client.query.mockImplementation(async (sql) => {
    if (sql.startsWith("WITH target_database")) throw new Error(syntheticSecret);
    return query(sql);
  });
  const blocked = { outcome: "blocked", reasons: ["public_database_temporary"], baseline: publicTemp };
  const receipt = await run();
  expect(receipt).toEqual({
    ...blocked,
    public_temp_impact: { status: "unavailable", reason: "catalog_query_refused" },
    sibling_database_acl: siblingEvidence,
  });
  expect(formatDiscoveryStagingReaderPreflightFailure(receipt)).toBe(
    "Discovery staging reader ACL preflight: blocked; reasons=public_database_temporary; database_acl_implicit=false",
  );
  expect(client.query.mock.calls.at(-1)).toEqual(["ROLLBACK"]);
  client.query.mockImplementation(query);
  client.end.mockRejectedValue(new Error(syntheticSecret));
  const cleanupUnconfirmed = await run();
  expect(cleanupUnconfirmed).toEqual({
    outcome: "unknown",
    reasons: ["session_cleanup_unconfirmed"],
  });
  expect(formatDiscoveryStagingReaderPreflightFailure(cleanupUnconfirmed)).toBe(
    "Discovery staging reader ACL preflight: unknown; reasons=session_cleanup_unconfirmed",
  );
});

it("keeps a failed sibling read unknown without suppressing the target evidence or leaking details", async () => {
  const { run, client } = fixture([publicTemp]);
  const query = client.query.getMockImplementation();
  client.query.mockImplementation(async (sql) => {
    if (sql.startsWith("WITH sibling AS")) throw new Error(syntheticSecret);
    return query(sql);
  });
  const receipt = await run();
  expect(receipt).toMatchObject({
    outcome: "blocked",
    reasons: ["public_database_temporary"],
    public_temp_impact: { status: "measured" },
    sibling_database_acl: { outcome: "unknown" },
  });
  expect(JSON.stringify(receipt)).not.toContain(syntheticSecret);
  expect(client.query.mock.calls.at(-1)).toEqual(["ROLLBACK"]);
  const other = fixture([{ ...clean, public_schema_create: true }]);
  expect(await other.run()).not.toHaveProperty("sibling_database_acl");
  expect(other.client.query.mock.calls.some(([sql]) => sql.startsWith("WITH sibling AS"))).toBe(false);
});

it.each([
  [clean, "public_database_create"],
  [clean, "public_schema_create"],
  [clean, "public_relation_read"],
  [clean, "public_relation_dml"],
  [clean, "public_sequence"],
  [clean, "public_default_relation"],
  [clean, "public_default_sequence"],
  [clean, "public_default_schema_create"],
  [clean, "public_definer_execute"],
  [clean, "public_large_object"],
  [clean, "serving_view_exists"],
  [compliant, "reader_inherit"],
  [compliant, "reader_privileged"],
  [compliant, "reader_database_temporary"],
  [compliant, "reader_schema_create"],
  [compliant, "reader_relation_read"],
  [compliant, "reader_relation_dml"],
  [compliant, "reader_sequence"],
  [compliant, "reader_default_acl"],
])("returns the exact blocker for unsafe catalogs (%#)", async (baseline, field) => {
  const row = { ...baseline, [field]: true };
  expect(await fixture([row]).run()).toEqual({ outcome: "blocked", reasons: [field], baseline: row });
});

it("blocks missing sources and required permissions for an existing reader", async () => {
  const baseline = {
    ...compliant,
    source_relations_present: false,
    reader_connect: false,
    reader_schema_usage: false,
    reader_login: false,
  };
  expect(await fixture([baseline]).run()).toMatchObject({
    outcome: "blocked",
    reasons: [
      "source_relations_missing",
      "reader_login_missing",
      "reader_connect_missing",
      "reader_schema_usage_missing",
    ],
  });
});

it.each(
  [
    [],
    [clean, clean],
    [{ ...clean, reader_connect: null }],
    [{ ...clean, object_acl_unknown: true }],
    [{ ...clean, database_acl_implicit: true }],
    [{ ...publicTemp, object_acl_unknown: true }],
    [{ ...clean, reader_login: true }],
    [{ ...clean, raw: syntheticSecret }],
  ].map((rows) => [rows]),
)("fails closed on missing, ambiguous, malformed or unknown results (%#)", async (rows) => {
  expect(await fixture(rows).run()).toEqual({ outcome: "unknown", reasons: ["catalog_acl_unknown"] });
});

it.each([[], [{ ok: false }], [{ ok: true }, { ok: true }]].map((rows) => [rows]))(
  "does not inspect ACLs when the exact session could not be proven (%#)",
  async (session) => {
    const { run, client } = fixture([publicTemp], session);
    expect(await run()).toEqual({ outcome: "unknown", reasons: ["owner_session_refused"] });
    expect(client.query.mock.calls.at(-1)).toEqual(["ROLLBACK"]);
    expect(client.query.mock.calls.some(([sql]) => sql.startsWith("WITH"))).toBe(false);
  },
);

it.each([
  { GITHUB_REF: "refs/heads/staging" },
  { GITHUB_REF_PROTECTED: "false" },
  { DEPLOYMENT_ENVIRONMENT: "production" },
  {
    GITHUB_WORKFLOW_REF:
      "chase-sets/chase-sets/.github/workflows/discovery-suggestion-staging-owner.yml@refs/heads/main",
  },
  { DISCOVERY_READER_PREFLIGHT_CLUSTER_ID: "malformed" },
  { DISCOVERY_READER_PREFLIGHT_CONFIRM: "install" },
])("rejects mismatched dispatch before file or network access (%j)", async (override) => {
  const { run, read, create } = fixture();
  expect(await run([], { ...env, ...override })).toEqual({ outcome: "unknown", reasons: ["dispatch_refused"] });
  expect(await run(["SELECT 1"])).toEqual({ outcome: "unknown", reasons: ["dispatch_refused"] });
  expect(read).not.toHaveBeenCalled();
  expect(create).not.toHaveBeenCalled();
});

it.each([
  { clusterId: "33333333-3333-4333-8333-333333333333" },
  { connectionString: connectionString.replace("cs_staging_discovery:", "doadmin:") },
  { connectionString: connectionString.replace("/chase_sets_staging_discovery?", "/defaultdb?") },
  { connectionString: connectionString.replace("verify-full", "verify-ca") },
  { connectionString: connectionString.replace("digitalocean-managed-postgres-ca.pem", "other.pem") },
  { connectionString: `${connectionString}&host=wrong.example.invalid` },
  { connectionString: `${connectionString}&sslmode=disable` },
])("refuses authority or TLS substitutions before opening a client (%#)", async (override) => {
  const { run, read, create } = fixture();
  read.mockResolvedValue(JSON.stringify({ clusterId, connectionString, ...override }));
  expect(await run()).toEqual({ outcome: "unknown", reasons: ["target_authority_mismatch"] });
  expect(create).not.toHaveBeenCalled();
});

it("never returns raw query or cleanup errors", async () => {
  const { run, client } = fixture();
  const driverError = new Error(syntheticSecret);
  client.query.mockImplementation(async (sql) => {
    if (sql.startsWith("SELECT")) throw driverError;
    return { rows: [] };
  });
  const receipt = await run();
  expect(receipt).toEqual({ outcome: "unknown", reasons: ["catalog_query_refused"] });
  expect(formatDiscoveryStagingReaderPreflightFailure(receipt)).toBe(
    "Discovery staging reader ACL preflight: unknown; reasons=catalog_query_refused",
  );
  expect(client.query.mock.calls.at(-1)).toEqual(["ROLLBACK"]);
  expect(client.end).toHaveBeenCalledTimes(1);
  client.end.mockRejectedValue(driverError);
  expect(await run()).toEqual({ outcome: "unknown", reasons: ["session_cleanup_unconfirmed"] });
});

it("keeps authority in the staging export step, with only the fixed probe and sanitized summary after it", () => {
  const workflow = parse(
    readFileSync(new URL("../.github/workflows/platform-discovery-reader-preflight.yml", import.meta.url), "utf8"),
  );
  const { "read-acls": job } = workflow.jobs;
  expect(Object.keys(workflow.on)).toEqual(["workflow_dispatch"]);
  expect(Object.keys(workflow.on.workflow_dispatch.inputs)).toEqual(["confirm", "staging_postgres_id"]);
  expect(job.if).toContain("github.ref == 'refs/heads/main' && github.ref_protected");
  expect(job.environment).toBe("staging");
  expect(job.permissions).toEqual({ contents: "read" });
  expect(job.steps.filter((step) => JSON.stringify(step).includes("secrets."))).toEqual([job.steps[4]]);
  expect(job.steps[4]).toMatchObject({
    uses: "./.github/actions/export-managed-postgres-authority",
    with: {
      mode: "staging-discovery-reader-preflight-file",
      environment: "staging",
      contexts: "discovery",
      "connection-mode": "direct",
    },
  });
  expect(job.steps[5].run).toContain('node --import tsx scripts/discovery-staging-reader-preflight.mjs >"$receipt"');
  expect(job.steps[5].run).toContain('cat "$receipt" >>"$GITHUB_STEP_SUMMARY"');
  expect(job.steps[6]).toMatchObject({ if: "always()" });
  expect(JSON.stringify(job)).not.toMatch(/GITHUB_ENV|kubectl|doadmin|upload-artifact|install-views/u);
});
