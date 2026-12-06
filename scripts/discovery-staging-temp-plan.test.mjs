import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { test } from "vitest";
import { parse } from "yaml";
import { runDiscoveryStagingTempPlan } from "./discovery-staging-temp-plan.mjs";

const source = "a".repeat(40);
const cluster = "11111111-2222-4333-8444-555555555555";
const repository = "chase-sets/chase-sets";
const workflow = ".github/workflows/platform-discovery-staging-temp-plan.yml";
const database = "chase_sets_staging_discovery";
const owner = "synthetic_cluster_login";
const password = "synthetic :/?#@%";
const host = "synthetic-primary.db.ondigitalocean.com";
const runnerTemp = resolve("synthetic-runner-temp");
const directory = join(runnerTemp, "discovery-staging-temp-plan-synthetic");
const session = {
  direct_session: true,
  owner_session: true,
  session_role: owner,
  read_only: true,
  visibility_limited: false,
};

function resource(type, name, index_key, attributes) {
  return {
    mode: "managed",
    type,
    name,
    provider: 'provider["registry.terraform.io/digitalocean/digitalocean"]',
    instances: [{ index_key, attributes }],
  };
}

function role(oid, name, flags = {}) {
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
    ...flags,
  };
}

function fixture(options = {}) {
  const env = {
    GITHUB_ACTIONS: "true",
    GITHUB_REPOSITORY: repository,
    GITHUB_REF: "refs/heads/main",
    GITHUB_REF_PROTECTED: "true",
    GITHUB_WORKFLOW_REF: `${repository}/${workflow}@refs/heads/main`,
    GITHUB_SHA: source,
    GITHUB_WORKFLOW_SHA: source,
    GITHUB_EVENT_NAME: "workflow_dispatch",
    DEPLOYMENT_ENVIRONMENT: "staging",
    GITHUB_EVENT_PATH: join(runnerTemp, "event.json"),
    RUNNER_TEMP: runnerTemp,
    DIGITALOCEAN_ACCESS_TOKEN: "synthetic-provider-token",
    AWS_ACCESS_KEY_ID: "synthetic-state-id",
    AWS_SECRET_ACCESS_KEY: "synthetic-state-secret",
    TF_CLI_ARGS: "synthetic-must-not-pass-through",
    TF_WORKSPACE: "other",
    ...options.env,
  };
  const event = {
    repository: { full_name: repository },
    ref: "main",
    inputs: { confirm: "plan staging Discovery TEMP preservation", staging_postgres_id: cluster },
  };
  const tfState = {
    version: 4,
    serial: 11,
    lineage: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
    resources: [
      resource("digitalocean_database_cluster", "postgres", 0, {
        id: cluster,
        name: "chase-sets-staging-postgres",
        engine: "pg",
        host,
        port: 25060,
        user: owner,
        password,
      }),
      resource("digitalocean_database_db", "contexts", "discovery", { name: database, cluster_id: cluster }),
    ],
  };
  const catalog = {
    database_oid: 100,
    owner_oid: 10,
    owner_name: owner,
    allow_connections: true,
    explicit_acl: true,
    public_connect: true,
    acl: [
      [10, 0, "CONNECT", false],
      [10, 0, "TEMPORARY", false],
      [10, 10, "TEMPORARY", false],
      [10, 20, "TEMPORARY", false],
      [10, 6171, "TEMPORARY", false],
    ],
    roles: [
      role(10, owner, { owns_objects: true }),
      role(20, "cs_staging_discovery"),
      role(30, "cs_staging_discovery_wake_listener", { retained_temp: false }),
      role(6171, "pg_database_owner", { login: false, owns_objects: true, implicit_owner_member: true }),
    ],
    memberships: [],
    settings: [],
  };
  options.mutateEvent?.(event);
  options.mutateState?.(tfState);
  const calls = [];
  const sql = [];
  const effects = {
    async read(path) {
      calls.push("native-event");
      assert.equal(path, env.GITHUB_EVENT_PATH);
      return JSON.stringify(event);
    },
    async command(command, args, config) {
      calls.push(`${command} ${args[0]}`);
      if (command === "git")
        return { stdout: args[0] === "rev-parse" ? (options.head ?? source) : (options.dirty ?? "") };
      assert.equal(command, "terraform");
      assert.match(config.cwd.replaceAll("\\", "/"), /\/infrastructure\/digitalocean\/platform$/);
      assert.equal(config.env.TF_WORKSPACE, "default");
      assert.equal(config.env.TF_DATA_DIR, directory);
      assert.equal(config.env.TF_CLI_ARGS, undefined);
      assert.equal(config.env.DIGITALOCEAN_ACCESS_TOKEN, undefined);
      if (args[0] === "init") {
        assert.deepEqual(args.slice(0, 4), ["init", "-input=false", "-lock=false", "-lockfile=readonly"]);
        assert.deepEqual(
          args.filter((arg) => arg.startsWith("-backend-config=key=")),
          ["-backend-config=key=landing/staging.tfstate"],
        );
        return { stdout: "" };
      }
      assert.deepEqual(args, ["state", "pull"]);
      if (options.failure === "terraform") throw new Error("synthetic-state-secret raw state");
      return { stdout: JSON.stringify(tfState) };
    },
    async makeDirectory(prefix) {
      assert.equal(prefix, join(runnerTemp, "discovery-staging-temp-plan-"));
      return directory;
    },
    async remove(path) {
      calls.push("cleanup");
      assert.equal(path, directory);
      if (options.failure === "cleanup") throw new Error("synthetic-state-secret");
    },
    async fetchCa(input) {
      calls.push("official-ca");
      assert.deepEqual(input, { clusterId: cluster, digitalOceanToken: env.DIGITALOCEAN_ACCESS_TOKEN });
      if (options.failure === "ca") throw new Error("synthetic-provider-token private response");
      return options.ca ?? "synthetic pinned CA";
    },
    async writeCa(path, ca) {
      assert.equal(path, join(directory, "digitalocean-managed-postgres-ca.pem"));
      assert.equal(ca, options.ca ?? "synthetic pinned CA");
    },
    create(url, pgOptions, pgEnv) {
      calls.push("create-client");
      const target = new URL(url);
      assert.equal(target.hostname, tfState.resources[0].instances[0].attributes.host);
      assert.equal(target.port, "25060");
      assert.equal(target.pathname, `/${database}`);
      assert.equal(target.username, owner);
      assert.equal(decodeURIComponent(target.password), password);
      assert.deepEqual(Object.fromEntries(target.searchParams), {
        sslmode: "verify-full",
        uselibpqcompat: "true",
        sslrootcert: join(directory, "digitalocean-managed-postgres-ca.pem"),
      });
      assert.equal(pgEnv.RUNNER_TEMP, directory);
      assert.match(pgOptions.options, /default_transaction_read_only=on/);
      return {
        on(name) {
          assert.equal(name, "error");
        },
        async connect() {
          calls.push("connect");
          if (options.failure === "connect") throw new Error("synthetic password in driver message");
        },
        async end() {
          calls.push("close");
        },
        async query(query) {
          sql.push(query);
          if (query.includes("pg_try_advisory_xact_lock")) return { rows: [{ locked: true }] };
          if (query.startsWith("WITH RECURSIVE")) {
            if (options.failure === "catalog") throw new Error("synthetic raw catalog in driver message");
            const row = {
              ...session,
              ...options.session,
              state: { ...catalog, owner_name: options.databaseOwner ?? owner },
            };
            return { rows: options.noTarget ? [] : [row] };
          }
          return { command: query.split(" ")[0] };
        },
      };
    },
  };
  return { calls, sql, run: () => runDiscoveryStagingTempPlan(options.argv ?? [], env, effects) };
}

test("workflow has only the protected main dispatch and one secret-bearing fixed read step", async () => {
  const { on, jobs, permissions } = parse(await readFile(workflow, "utf8"));
  assert.deepEqual(Object.keys(on), ["workflow_dispatch"]);
  assert.deepEqual(Object.keys(on.workflow_dispatch.inputs).sort(), ["confirm", "staging_postgres_id"]);
  assert.deepEqual(permissions, {});
  assert.deepEqual(Object.keys(jobs), ["plan-public-temp"]);
  const job = jobs["plan-public-temp"];
  assert.match(job.if, /github\.ref == 'refs\/heads\/main' && github\.ref_protected/);
  assert.match(job.if, /inputs\.confirm == 'plan staging Discovery TEMP preservation'/);
  assert.equal(job.environment, "staging");
  assert.ok(job["timeout-minutes"] <= 10);
  assert.deepEqual(job.concurrency, { group: "staging-discovery-public-temp-plan", "cancel-in-progress": false });
  assert.deepEqual(job.permissions, { contents: "read" });
  assert.equal(job.steps[0].with.ref, "${{ github.sha }}");
  assert.equal(job.steps[0].with["persist-credentials"], false);
  assert.equal(job.steps[2].with.terraform_wrapper, false);
  assert.ok(job.steps.slice(0, 3).every((step) => !step.env && !step.run));
  const [read] = job.steps.slice(3);
  assert.equal(job.steps.length, 4);
  assert.equal(
    read.run,
    'set -euo pipefail\nnode --import tsx scripts/discovery-staging-temp-plan.mjs | tee -a "$GITHUB_STEP_SUMMARY"\n',
  );
  const { grants } = JSON.parse(
    await readFile(".github/authority/platform-discovery-staging-temp-plan/plan-public-temp.json", "utf8"),
  );
  const manifest = JSON.parse(await readFile("scripts/managed-postgres-authority-manifest.json", "utf8"));
  assert.deepEqual(
    manifest.grants.filter(({ file }) => file === workflow),
    grants,
  );
  assert.deepEqual(
    Object.values(read.env)
      .filter((value) => value.startsWith("${{"))
      .map((value) => /^\$\{\{ secrets\.(\w+) \}\}$/.exec(value)?.[1])
      .sort(),
    grants.map(({ secretName }) => secretName),
  );
  assert.ok(
    grants.every(
      ({ file, jobId, stepAnchor }) =>
        file === workflow && jobId === "plan-public-temp" && stepAnchor === `name:${read.name}#4`,
    ),
  );
});

test("native source and inputs refuse arbitrary workflows, branches, modes, worktrees, and UUIDs before state access", async () => {
  for (const [options, reason] of [
    ...[
      { GITHUB_REF_PROTECTED: "false" },
      { GITHUB_ACTIONS: "false" },
      { GITHUB_EVENT_NAME: "push" },
      { GITHUB_REF: "refs/heads/untrusted" },
      { GITHUB_REPOSITORY: "synthetic/fork" },
      { GITHUB_WORKFLOW_REF: `${repository}/.github/workflows/other.yml@refs/heads/main` },
      { GITHUB_WORKFLOW_SHA: "b".repeat(40) },
      { DEPLOYMENT_ENVIRONMENT: "production" },
      { NODE_TLS_REJECT_UNAUTHORIZED: "0" },
      { KUBERNETES_SERVICE_HOST: "synthetic-pod" },
    ].map((env) => [{ env }, "dispatch-refused"]),
    [{ argv: ["apply"] }, "dispatch-refused"],
    [{ mutateEvent: (e) => (e.inputs.apply = true) }, "dispatch-refused"],
    [{ mutateEvent: (e) => (e.ref = "refs/tags/main") }, "dispatch-refused"],
    [{ mutateEvent: (e) => (e.inputs.confirm = "plan staging Discovery PUBLIC TEMP") }, "dispatch-refused"],
    [{ mutateEvent: (e) => (e.inputs.staging_postgres_id = "synthetic-wrong") }, "dispatch-refused"],
    [{ head: "b".repeat(40) }, "source-refused"],
    [{ dirty: " M scripts/discovery-staging-temp-plan.mjs\n" }, "source-refused"],
  ]) {
    const f = fixture(options);
    assert.equal((await f.run()).reason, reason);
    assert.ok(!f.calls.includes("terraform init"));
  }
});

test("the native dispatch only reads one exact, current Terraform resource pair", async () => {
  for (const mutateState of [
    (s) => (s.resources[0].instances[0].attributes.id = "99999999-2222-4333-8444-555555555555"),
    (s) => (s.resources[1].instances[0].attributes.cluster_id = "99999999-2222-4333-8444-555555555555"),
    (s) => (s.resources[1].instances[0].attributes.name = "chase_sets_staging_other"),
    (s) => s.resources.push(structuredClone(s.resources[0])),
    (s) => s.resources[0].instances.push({ ...s.resources[0].instances[0], deposed: "synthetic" }),
    (s) => (s.resources[0].instances[0].index_key = 1),
    (s) => (s.resources[0].instances[0].deposed = "synthetic"),
    (s) => (s.resources[1].instances[0].deposed = "synthetic"),
    (s) => s.resources[1].instances.push({ ...s.resources[1].instances[0], index_key: "other" }),
    (s) => (s.resources[0].instances[0].attributes.host = "synthetic.db.ondigitalocean.com.example"),
    (s) => (s.resources[0].instances[0].attributes.host = "synthetic.-l.db.ondigitalocean.com"),
    (s) => (s.resources[0].instances[0].attributes.host = `${"a".repeat(64)}.db.ondigitalocean.com`),
    (s) => (s.resources[1].module = "module.wrong"),
  ]) {
    const f = fixture({ mutateState });
    assert.equal((await f.run()).reason, "state-target-refused");
    assert.deepEqual(f.calls.slice(-3), ["terraform init", "terraform state", "cleanup"]);
  }
});

test("the planner accepts a managed direct endpoint with an intermediate DNS label", async () => {
  const f = fixture({
    mutateState: (state) =>
      (state.resources[0].instances[0].attributes.host = "synthetic-primary.l.db.ondigitalocean.com"),
  });
  assert.equal((await f.run()).outcome, "planned");
  assert.ok(f.calls.includes("create-client"));
});

test("the planner couples the exact checkout, read-only SQL snapshot, state revision and pinned trust", async () => {
  const f = fixture();
  const receipt = await f.run();
  assert.equal(receipt.outcome, "planned");
  assert.equal(receipt.clusterLoginIsOwner, true);
  assert.equal(receipt.sourceRevision, source);
  assert.match(receipt.snapshot, /^[0-9a-f]{64}$/);
  assert.equal(receipt.impact.publicConnect, true);
  assert.equal(receipt.impact.publicOnlyEligible.intendedListener, 1);
  assert.match(receipt.preservation.digest, /^[0-9a-f]{64}$/);
  assert.deepEqual(receipt.preservation.explicitTemp, {
    login: 1,
    noLogin: 0,
    listener: true,
    databaseOwnerAlias: false,
  });
  assert.equal(receipt.plan, undefined);
  assert.deepEqual(f.calls.slice(-4), ["create-client", "connect", "close", "cleanup"]);
  assert.equal(f.sql[0], "BEGIN ISOLATION LEVEL READ COMMITTED READ ONLY");
  assert.equal(f.sql.at(-1), "ROLLBACK");
  assert.ok(!f.sql.some((sql) => /^(?:GRANT|REVOKE|ALTER|CREATE|COMMIT)/.test(sql)));
  assert.notEqual((await fixture({ mutateState: (s) => s.serial++ }).run()).snapshot, receipt.snapshot);
  assert.notEqual((await fixture({ ca: "synthetic different CA" }).run()).snapshot, receipt.snapshot);
  const differentSource = "b".repeat(40);
  const changed = await fixture({
    head: differentSource,
    env: { GITHUB_SHA: differentSource, GITHUB_WORKFLOW_SHA: differentSource },
  }).run();
  assert.equal(changed.outcome, "planned");
  assert.notEqual(changed.snapshot, receipt.snapshot);
});

test("SQL checks the cluster login is the actual owner rather than trusting its Terraform provenance", async () => {
  for (const [options, ownerFact] of [
    [{ session: { owner_session: false }, databaseOwner: "synthetic_actual_database_owner" }, false],
    [{ session: { owner_session: false } }, null],
    [{ databaseOwner: "synthetic_other_owner" }, null],
    [{ session: { direct_session: false } }, null],
    [{ session: { session_role: "synthetic_other_login" } }, null],
    [{ session: { read_only: false } }, null],
    [{ noTarget: true }, null],
  ]) {
    const f = fixture(options);
    const receipt = await f.run();
    assert.equal(receipt.reason, "owner-session-refused");
    assert.equal(receipt.clusterLoginIsOwner, ownerFact);
    assert.equal(receipt.impact, null);
    assert.equal(f.sql.at(-1), "ROLLBACK");
  }
});

test("Terraform, CA, driver, catalog and cleanup errors produce only one sanitized refusal", async () => {
  for (const [failure, reason] of [
    ["terraform", "state-unavailable"],
    ["ca", "trust-refused"],
    ["connect", "connection-refused"],
    ["catalog", "operation-failed"],
    ["cleanup", "cleanup-unconfirmed"],
  ]) {
    const f = fixture({ failure });
    const receipt = await f.run();
    assert.deepEqual(receipt, {
      outcome: "refused",
      reason,
      clusterLoginIsOwner: null,
      snapshot: null,
      impact: null,
      preservation: null,
      sourceRevision: source,
    });
    assert.equal(f.calls.at(-1), "cleanup");
    assert.doesNotMatch(JSON.stringify(receipt), /synthetic|postgresql/);
  }
});
