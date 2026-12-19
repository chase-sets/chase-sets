import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, rmdirSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "vitest";
import { parse } from "yaml";
import { runProtectedDiscoveryReaderProvision } from "./discovery-staging-reader-provision-cli.mjs";
import { discoveryStagingReaderRole } from "./discovery-staging-reader-provision.mjs";
import { runDiscoveryStagingTempPlan } from "./discovery-staging-temp-plan.mjs";
import { runProtectedDiscoveryTempPreservation } from "./discovery-staging-temp-preserve.mjs";

const source = "a".repeat(40);
const cluster = "11111111-2222-4333-8444-555555555555";
const repository = "chase-sets/chase-sets";
const workflow = ".github/workflows/platform-discovery-staging-temp-plan.yml";
const preserveWorkflow = ".github/workflows/platform-discovery-staging-temp-preserve.yml";
const provisionWorkflow = ".github/workflows/platform-discovery-staging-reader-provision.yml";
const credentialRevision = "discovery-suggestion-reader-0000000000000001";
const database = "chase_sets_staging_discovery";
const owner = "synthetic_cluster_login";
const password = "synthetic :/?#@%";
const host = "synthetic-primary.db.ondigitalocean.com";
const runnerTemp = resolve("synthetic-runner-temp");
const directory = join(runnerTemp, "discovery-staging-temp-plan-synthetic");
const doks = "22222222-3333-4444-8555-666666666666";
const imageDigest = `sha256:${"b".repeat(64)}`;
const image = `registry.digitalocean.com/chase-sets/chase-sets-platform@${imageDigest}`;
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

function workload() {
  const snapshot = {
    clusterId: doks,
    deployments: { items: [] },
    rollouts: { items: [] },
    replicaSets: { items: [] },
    pods: { items: [] },
  };
  for (const component of ["platform-worker", "platform-api"]) {
    const metadata = {
      namespace: "chase-sets-platform",
      labels: {
        "app.kubernetes.io/instance": "chase-sets-platform",
        "app.kubernetes.io/component": component,
      },
    };
    const name = `chase-sets-platform-chase-sets-platform-${component}`;
    const containers = [{ name: component, image }];
    const volumes = [
      {
        name: "managed-postgres-ca",
        secret: {
          secretName: "chase-sets-platform-runtime",
          items: [{ key: "managed-postgres-ca.crt", path: "ca.crt" }],
        },
      },
    ];
    const template = { spec: { containers, volumes } };
    containers[0].volumeMounts = [
      {
        name: "managed-postgres-ca",
        mountPath: "/var/run/secrets/chase-sets/managed-postgres",
        readOnly: true,
      },
    ];
    const owner = (kind, uid) => ({ controller: true, kind, uid });
    snapshot.deployments.items.push({
      metadata: { ...metadata, uid: name, name, generation: 2 },
      spec: { replicas: 1, template },
      status: { observedGeneration: 2, replicas: 1, updatedReplicas: 1, readyReplicas: 1, availableReplicas: 1 },
    });
    snapshot.replicaSets.items.push({
      metadata: { ...metadata, uid: `${name}-rs`, ownerReferences: [owner("Deployment", name)] },
      spec: { template },
    });
    snapshot.pods.items.push({
      metadata: { ...metadata, uid: `${name}-pod`, ownerReferences: [owner("ReplicaSet", `${name}-rs`)] },
      spec: { containers, volumes },
      status: {
        phase: "Running",
        conditions: [{ type: "Ready", status: "True" }],
        containerStatuses: [
          {
            name: component,
            image,
            imageID: image,
            containerID: "containerd://synthetic",
            restartCount: 0,
            ready: true,
            state: { running: {} },
          },
        ],
      },
    });
  }
  return snapshot;
}

function fixture(options = {}) {
  const provisioning = options.provisioning;
  const mode = provisioning ? "apply" : options.mode;
  const application = provisioning ? "discovery-staging-reader-provision" : "discovery-staging-temp-preserve";
  const directoryForRun = mode ? join(runnerTemp, `${application}-synthetic`) : directory;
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
  if (mode) {
    env.GITHUB_WORKFLOW_REF = `${repository}/${provisioning ? provisionWorkflow : preserveWorkflow}@refs/heads/main`;
    env.GITHUB_TOKEN = "synthetic-github-token";
    env.GITHUB_RUN_ATTEMPT = "1";
    env.BOUND_DISCOVERY_STAGING_DOKS_ID = doks;
    env.KUBECONFIG = join(runnerTemp, "discovery-owner-staging.kubeconfig");
    Object.assign(env, options.env);
    event.inputs = {
      confirm:
        mode === "apply"
          ? "apply staging Discovery TEMP preservation in reserved window"
          : "dry-run staging Discovery TEMP preservation",
      mode,
      reviewed_plan: options.reviewedPlan ?? "",
      staging_doks_id: doks,
      staging_postgres_id: cluster,
      writer_head: source,
      writer_run: "1234",
      writer_attempt: "1",
    };
    if (provisioning) {
      delete event.inputs.mode;
      delete event.inputs.reviewed_plan;
      event.inputs.confirm = "provision staging Discovery suggestion reader once";
    }
  }
  options.mutateEvent?.(event);
  options.mutateState?.(tfState);
  const calls = [];
  const sql = [];
  let snapshots = 0;
  let granted = false;
  let revoked = false;
  let readerCreated = false;
  let readerSecretUrl;
  const cleanAcl = Object.fromEntries(
    `database_acl_implicit serving_view_exists object_acl_unknown
      public_database_create public_database_temporary public_schema_create public_relation_read public_relation_dml
      public_sequence public_definer_execute public_large_object public_default_relation public_default_sequence
      public_default_schema_create reader_present reader_login reader_inherit reader_privileged reader_membership
      reader_connect reader_database_create reader_database_temporary reader_schema_usage reader_owns_objects
      reader_schema_create reader_relation_read reader_relation_dml reader_sequence reader_definer_execute
      reader_large_object reader_default_acl`
      .split(/\s+/)
      .map((name) => [name, false]),
  );
  cleanAcl.source_relations_present = true;
  const effects = {
    kubeCommand(exe, args, config) {
      calls.push("secret-create");
      assert.equal(exe, "kubectl");
      assert.equal(args[4], "--raw");
      assert.equal(args[5], "/api/v1/namespaces/chase-sets-platform/secrets");
      assert.equal(config.env.GITHUB_TOKEN, undefined);
      const { stringData, ...secret } = JSON.parse(config.input);
      readerSecretUrl = new URL(stringData.DISCOVERY_SUGGESTION_DATABASE_URL);
      assert.equal(readerSecretUrl.username, discoveryStagingReaderRole);
      assert.equal(readerSecretUrl.hostname, host);
      assert.equal(readerSecretUrl.pathname, `/${database}`);
      assert.equal(readerSecretUrl.searchParams.get("sslmode"), "verify-full");
      if (options.failure === "secret") return { status: 1, stderr: readerSecretUrl.href };
      if (options.reservations?.has(secret.metadata.name)) return { status: 1, stderr: "AlreadyExists" };
      options.reservations?.add(secret.metadata.name);
      return {
        status: 0,
        stdout: JSON.stringify({
          ...secret,
          metadata: { ...secret.metadata, uid: doks, resourceVersion: "123" },
          data: { DISCOVERY_SUGGESTION_DATABASE_URL: Buffer.from(readerSecretUrl.href).toString("base64") },
        }),
      };
    },
    async selectWriter({ head, runId, runAttempt, token, now }) {
      assert.equal(head, source);
      assert.equal(runId, "1234");
      assert.equal(runAttempt, 1);
      assert.equal(token, env.GITHUB_TOKEN);
      assert.ok(!Number.isNaN(Date.parse(now)));
      calls.push("writer");
      return { head, runId, runAttempt, imageDigest };
    },
    async readWorkloads(id) {
      assert.equal(id, doks);
      calls.push("workloads");
      const observation = workload();
      options.mutateWorkload?.(observation, ++snapshots);
      return observation;
    },
    async read(path) {
      calls.push("native-event");
      assert.equal(path, env.GITHUB_EVENT_PATH);
      return JSON.stringify(event);
    },
    async command(command, args, config) {
      calls.push(`${command} ${args[0]}`);
      if (command === "git")
        return { stdout: args[0] === "rev-parse" ? (options.head ?? source) : (options.dirty ?? "") };
      if (command === "kubectl") {
        calls.push("ca-revision");
        assert.equal(args[1], env.KUBECONFIG);
        assert.deepEqual(args.slice(2, 8), [
          "--namespace",
          "chase-sets-platform",
          "--request-timeout=15s",
          "get",
          "secret",
          "chase-sets-platform-runtime",
        ]);
        assert.match(args[8], /^--output=jsonpath=\{\.metadata\.uid\}.*\{\.metadata\.resourceVersion\}$/);
        return {
          stdout: options.caRevisionRefused
            ? "invalid"
            : `${doks} ${revoked && options.caRevisionDrift ? "124" : "123"}`,
          stderr: "",
        };
      }
      assert.equal(command, "terraform");
      if (config.cwd.replaceAll("\\", "/").endsWith("/infrastructure/digitalocean/doks")) {
        calls.push("doks-state");
        assert.deepEqual(args, ["state", "pull"]);
        assert.equal(config.env.TF_WORKSPACE, "default");
        assert.equal(config.env.DIGITALOCEAN_ACCESS_TOKEN, undefined);
        assert.equal(config.env.TF_CLI_ARGS, undefined);
        const doksState = {
          version: 4,
          lineage: "dddddddd-bbbb-4ccc-8ddd-eeeeeeeeeeee",
          serial: 9,
          outputs: { cluster_id: { value: doks } },
        };
        if (revoked && options.doksDrift === "cluster") doksState.outputs.cluster_id.value = cluster;
        if (revoked && options.doksDrift === "serial") doksState.serial++;
        return { stdout: JSON.stringify(doksState) };
      }
      assert.match(config.cwd.replaceAll("\\", "/"), /\/infrastructure\/digitalocean\/platform$/);
      assert.equal(config.env.TF_WORKSPACE, "default");
      assert.equal(config.env.TF_DATA_DIR, directoryForRun);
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
      if (mode) calls.push("platform-state");
      if (options.failure === "terraform") throw new Error("synthetic-state-secret raw state");
      if (revoked && options.stateDrift) tfState.serial++;
      return { stdout: JSON.stringify(tfState) };
    },
    async makeDirectory(prefix) {
      assert.equal(prefix, join(runnerTemp, mode ? `${application}-` : "discovery-staging-temp-plan-"));
      return directoryForRun;
    },
    async remove(path) {
      calls.push("cleanup");
      assert.equal(path, directoryForRun);
      if (options.failure === "cleanup") throw new Error("synthetic-state-secret");
    },
    async fetchCa(input) {
      calls.push("official-ca");
      assert.deepEqual(input, { clusterId: cluster, digitalOceanToken: env.DIGITALOCEAN_ACCESS_TOKEN });
      if (options.failure === "ca") throw new Error("synthetic-provider-token private response");
      return options.ca ?? "synthetic pinned CA";
    },
    async writeCa(path, ca) {
      assert.equal(path, join(directoryForRun, "digitalocean-managed-postgres-ca.pem"));
      assert.equal(ca, options.ca ?? "synthetic pinned CA");
    },
    create(url, pgOptions, pgEnv) {
      calls.push("create-client");
      const target = new URL(url);
      assert.equal(target.hostname, tfState.resources[0].instances[0].attributes.host);
      assert.equal(target.port, "25060");
      const siblings = options.readerSiblings ?? ["defaultdb", "postgres"];
      const name = target.pathname.slice(1);
      if (target.username === discoveryStagingReaderRole) {
        assert.ok(name === database || siblings.includes(name));
      } else {
        assert.equal(name, database);
      }
      if (target.username === discoveryStagingReaderRole) {
        assert.equal(pgOptions.application_name, "discovery-staging-reader-login-proof");
        assert.equal(pgOptions.options, "-c default_transaction_read_only=on -c search_path=pg_catalog,pg_temp");
        assert.equal(target.password, readerSecretUrl.password);
        assert.equal(
          target.searchParams.get("sslrootcert"),
          join(directoryForRun, "digitalocean-managed-postgres-ca.pem"),
        );
        assert.ok(calls.includes("close"));
        return {
          on() {},
          async connect() {
            calls.push("reader-connect");
          },
          async query(query, values) {
            if (name !== database) {
              if (query.includes("pg_stat_ssl")) {
                assert.deepEqual(values, [name]);
                calls.push(`sibling-session:${name}`);
                return { rows: [{ ok: true }] };
              }
              assert.match(query, /pg_user_mappings/);
              calls.push(`sibling-policy:${name}`);
              return { rows: [{ ok: options.siblingPrivilege !== name }] };
            }
            if (query.includes("array_agg")) {
              calls.push("reader-siblings");
              return { rows: [{ names: siblings }] };
            }
            assert.match(query, /pg_stat_ssl/);
            assert.doesNotMatch(query, /pg_database/);
            calls.push("reader-policy");
            return { rows: [{ ok: options.failure !== "reader" }] };
          },
          async end() {
            calls.push("reader-close");
          },
        };
      }
      assert.equal(target.username, owner);
      assert.equal(decodeURIComponent(target.password), password);
      assert.deepEqual(Object.fromEntries(target.searchParams), {
        sslmode: "verify-full",
        uselibpqcompat: "true",
        sslrootcert: join(directoryForRun, "digitalocean-managed-postgres-ca.pem"),
      });
      assert.equal(pgEnv.RUNNER_TEMP, directoryForRun);
      assert.ok(pgOptions.options.includes(`default_transaction_read_only=${mode === "apply" ? "off" : "on"}`));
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
        async query(query, values) {
          sql.push(provisioning && query.startsWith("CREATE ROLE ") ? "CREATE ROLE [verifier omitted]" : query);
          if (provisioning) {
            calls.push(query.split(" ")[0]);
            if (query.startsWith("WITH namespaces AS")) {
              assert.deepEqual(values, [discoveryStagingReaderRole]);
              return {
                rows: [
                  readerCreated
                    ? {
                        ...cleanAcl,
                        reader_present: true,
                        reader_login: true,
                        reader_connect: true,
                        reader_schema_usage: true,
                      }
                    : cleanAcl,
                ],
              };
            }
            if (query.startsWith("WITH sibling AS")) {
              return {
                rows: [
                  {
                    siblingDatabases: 2,
                    publicConnect: options.publicSibling || options.publicSiblingCreate ? 1 : 0,
                    publicConnectAndTemporary: 0,
                    publicConnectAndCreate: options.publicSiblingCreate ? 1 : 0,
                  },
                ],
              };
            }
            if (query.startsWith("SELECT")) {
              if (query.includes("session_user::text")) assert.deepEqual(values, [owner]);
              if (query.includes("has_any_column_privilege")) {
                assert.deepEqual(values, [
                  discoveryStagingReaderRole,
                  ["discovery_suggestion_items", "discovery_suggestion_vocabulary_candidates"],
                ]);
                return { rows: [{ ok: !options.installerDenied }] };
              }
              return { rows: [{ ok: true }] };
            }
            if (query.startsWith("CREATE ROLE ")) {
              assert.match(query, / PASSWORD 'SCRAM-SHA-256\$/);
              assert.ok(readerSecretUrl && !query.includes(readerSecretUrl.password));
              readerCreated = true;
            }
          }
          if (query.includes("pg_try_advisory_xact_lock")) return { rows: [{ locked: true }] };
          if (query.startsWith("WITH RECURSIVE")) {
            if (options.failure === "catalog") throw new Error("synthetic raw catalog in driver message");
            const state = structuredClone({ ...catalog, owner_name: options.databaseOwner ?? owner });
            if (revoked) {
              assert.equal(granted, true);
              state.acl.splice(1, 1);
              state.acl.push([10, 30, "TEMPORARY", false]);
              state.roles[2].retained_temp = true;
            }
            const row = {
              ...session,
              read_only: mode !== "apply",
              ...options.session,
              state,
            };
            return { rows: options.noTarget ? [] : [row] };
          }
          if (query.startsWith("GRANT ")) granted = true;
          if (query.startsWith("REVOKE ")) revoked = true;
          if (query === "COMMIT" && options.failure === "commit") throw new Error("synthetic owner credential");
          return { command: query.split(" ")[0] };
        },
      };
    },
  };
  const runner = provisioning
    ? runProtectedDiscoveryReaderProvision
    : mode
      ? runProtectedDiscoveryTempPreservation
      : runDiscoveryStagingTempPlan;
  return { calls, sql, run: () => runner(options.argv ?? [], env, effects), secret: () => readerSecretUrl?.password };
}

test("protected reader provisioning writes one staging Secret before the SQL role and proves a fresh TLS login after commit", async () => {
  const f = fixture({ provisioning: true });
  const receipt = await f.run();
  assert.deepEqual(receipt, {
    outcome: "provisioned",
    reason: null,
    sourceRevision: source,
    secretDisposition: "confirmed",
    credential: { name: credentialRevision, uid: doks, resourceVersion: "123" },
  });
  assert.equal(f.calls.filter((call) => call === "secret-create").length, 1);
  assert.ok(f.calls.indexOf("secret-create") < f.calls.indexOf("CREATE"));
  assert.ok(f.calls.indexOf("COMMIT") < f.calls.indexOf("reader-connect"));
  assert.equal(f.calls.filter((call) => call === "workloads").length, 3);
  assert.deepEqual(f.calls.slice(f.calls.indexOf("reader-connect")), [
    "reader-connect",
    "reader-policy",
    "reader-siblings",
    ...["defaultdb", "postgres"].flatMap((name) => [
      "create-client",
      "reader-connect",
      `sibling-session:${name}`,
      `sibling-policy:${name}`,
      "reader-close",
    ]),
    "reader-close",
    "cleanup",
  ]);
  assert.ok(!JSON.stringify(receipt).includes(f.secret()));
});

test("protected reader provisioning admits a PUBLIC CONNECT sibling and checks it as the reader", async () => {
  const f = fixture({ provisioning: true, publicSibling: true });
  assert.equal((await f.run()).outcome, "provisioned");
  assert.ok(f.calls.includes("sibling-policy:postgres"));
});

test("an acknowledged Secret reserves the operation even if the SQL role rolls back", async () => {
  const reservations = new Set();
  const first = fixture({ provisioning: true, installerDenied: true, reservations });
  assert.equal((await first.run()).outcome, "credential-reconciliation-required");
  assert.equal(first.sql.at(-1), "ROLLBACK");
  assert.deepEqual([...reservations], [credentialRevision]);

  const later = fixture({ provisioning: true, reservations });
  const receipt = await later.run();
  assert.equal(receipt.outcome, "credential-reconciliation-required");
  assert.equal(receipt.secretDisposition, "unconfirmed");
  assert.equal(later.sql.at(-1), "ROLLBACK");
  assert.ok(!later.sql.some((query) => query.startsWith("CREATE ROLE ")));

  const retargeted = fixture({
    provisioning: true,
    reservations,
    mutateEvent: (event) => {
      event.inputs.credential_revision = "discovery-suggestion-reader-0000000000000002";
    },
  });
  assert.deepEqual(await retargeted.run(), { outcome: "refused", reason: "dispatch-input-refused" });
  assert.deepEqual(retargeted.calls, ["native-event"]);
  assert.deepEqual([...reservations], [credentialRevision]);
});

test.each([
  ["provisioned", 0, false, "provisioned", 0],
  ["refused", 1, false, "refused", 1],
  ["provisioned", 0, true, "committed-unverified", 1],
  ["committed-unverified", 1, true, "committed-unverified", 1],
  ["uncertain", 1, true, "uncertain", 1],
])(
  "the actual workflow reports %s only after kubeconfig cleanup (%s/%s)",
  async (outcome, status, fail, expected, code) => {
    const { jobs } = parse(await readFile(provisionWorkflow, "utf8"));
    const step = jobs["provision-reader"].steps[4].run;
    const bash = process.platform === "win32" ? "C:/Program Files/Git/bin/bash.exe" : "bash";
    const dir = mkdtempSync(join(tmpdir(), "discovery-reader-provision-"));
    const report = join(dir, "summary");
    const kubeconfig = join(dir, "discovery-owner-staging.kubeconfig");
    try {
      const result = spawnSync(
        bash,
        [
          "-c",
          `
        terraform() { if [[ "$2" == output ]]; then printf '%s' "$DISCOVERY_STAGING_DOKS_ID"; fi; }
        doctl() { printf 'synthetic disposable kubeconfig'; }
        node() {
          if [[ "$1" == --import ]]; then
            test -s "$KUBECONFIG" || return 52
            printf '%s\\n' "$RECEIPT"
            return "$PROVISION_STATUS"
          fi
          command node "$@"
        }
        rm() {
          if [[ ! -e "$RUNNER_TEMP/cleanup-attempt" ]]; then
            test ! -s "$GITHUB_STEP_SUMMARY" || return 53
            : > "$RUNNER_TEMP/cleanup-attempt"
          fi
          if [[ "$FAIL_CLEANUP" == true ]]; then return 54; fi
          command rm "$@"
        }
        ${step}
      `,
        ],
        {
          encoding: "utf8",
          timeout: 10_000,
          env: {
            ...process.env,
            DISCOVERY_STAGING_DOKS_ID: doks,
            RUNNER_TEMP: dir.replaceAll("\\", "/"),
            GITHUB_STEP_SUMMARY: report.replaceAll("\\", "/"),
            RECEIPT: JSON.stringify({ outcome, reason: null }),
            PROVISION_STATUS: String(status),
            FAIL_CLEANUP: String(fail),
          },
        },
      );
      if (result.error) throw result.error;
      assert.equal(result.status, code, result.stderr);
      assert.equal(result.stdout, "");
      assert.ok(existsSync(join(dir, "cleanup-attempt")));
      assert.equal(existsSync(kubeconfig), fail);
      assert.deepEqual(JSON.parse(readFileSync(report, "utf8")), {
        outcome: expected,
        reason: fail ? "kubeconfig-cleanup-unconfirmed" : null,
      });
    } finally {
      for (const path of [report, kubeconfig, join(dir, "cleanup-attempt")]) rmSync(path, { force: true });
      rmdirSync(dir);
    }
  },
);

test("reader provision workflow exposes one protected first-attempt staging job with the registered secret ingress", async () => {
  const { on, jobs, permissions } = parse(await readFile(provisionWorkflow, "utf8"));
  assert.deepEqual(Object.keys(on), ["workflow_dispatch"]);
  assert.deepEqual(Object.keys(on.workflow_dispatch.inputs).sort(), [
    "confirm",
    "staging_doks_id",
    "staging_postgres_id",
    "writer_attempt",
    "writer_head",
    "writer_run",
  ]);
  assert.deepEqual(permissions, {});
  assert.deepEqual(Object.keys(jobs), ["provision-reader"]);
  const job = jobs["provision-reader"];
  assert.equal(job.environment, "staging");
  assert.match(job.if, /github.ref == 'refs\/heads\/main' && github.ref_protected && github.run_attempt == '1'/);
  assert.match(job.if, /inputs.confirm == 'provision staging Discovery suggestion reader once'/);
  assert.deepEqual(job.concurrency, { group: "platform-deploy-staging", "cancel-in-progress": false });
  assert.deepEqual(job.permissions, { actions: "read", contents: "read" });
  assert.equal(job.steps[0].with.ref, "${{ github.sha }}");
  assert.equal(job.steps[0].with["persist-credentials"], false);
  assert.ok(job.steps.slice(0, 4).every((step) => !step.env && !step.run));
  assert.equal(job.steps.length, 5);
  const step = job.steps[4];
  assert.match(step.run, /set -euo pipefail\numask 077/);
  assert.match(step.run, /-backend-config=key=doks\/staging\.tfstate/);
  assert.match(step.run, /"\$cluster_id" != "\$DISCOVERY_STAGING_DOKS_ID"/);
  const { grants } = JSON.parse(
    await readFile(".github/authority/platform-discovery-staging-reader-provision/provision-reader.json", "utf8"),
  );
  const manifest = JSON.parse(await readFile("scripts/managed-postgres-authority-manifest.json", "utf8"));
  assert.deepEqual(
    manifest.grants.filter(({ file }) => file === provisionWorkflow),
    grants,
  );
  assert.deepEqual(
    Object.values(step.env)
      .flatMap((value) => /^\$\{\{ secrets\.(\w+) \}\}$/.exec(value)?.[1] ?? [])
      .sort(),
    grants.map(({ secretName }) => secretName),
  );
  assert.ok(
    grants.every(
      ({ file, jobId, stepAnchor }) =>
        file === provisionWorkflow && jobId === "provision-reader" && stepAnchor === `name:${step.name}#5`,
    ),
  );
});

test.each([
  [{ publicSiblingCreate: true }, "refused", "sibling-public-create", "not-attempted", "ROLLBACK"],
  [{ failure: "secret" }, "credential-reconciliation-required", "role-create-refused", "unconfirmed", "ROLLBACK"],
  [{ installerDenied: true }, "credential-reconciliation-required", "reader-boundary-refused", "confirmed", "ROLLBACK"],
  [{ failure: "commit" }, "uncertain", "commit-unconfirmed", "confirmed", "COMMIT"],
  [{ failure: "reader" }, "committed-unverified", "reader-login-unconfirmed", "confirmed", "COMMIT"],
  [{ siblingPrivilege: "postgres" }, "committed-unverified", "reader-sibling-privilege-refused", "confirmed", "COMMIT"],
  [{ failure: "cleanup" }, "committed-unverified", "cleanup-unconfirmed", "confirmed", "COMMIT"],
])(
  "protected reader provisioning retains the exact failure boundary (%j)",
  async (options, outcome, reason, disposition, terminal) => {
    const f = fixture({ provisioning: true, ...options });
    const receipt = await f.run();
    assert.equal(receipt.outcome, outcome);
    assert.equal(receipt.reason, reason);
    assert.equal(receipt.secretDisposition, disposition);
    assert.equal(f.calls.filter((call) => call === "secret-create").length, disposition === "not-attempted" ? 0 : 1);
    assert.equal(f.sql.at(-1), terminal);
    if (disposition !== "confirmed") assert.ok(!f.sql.some((query) => query.startsWith("CREATE ROLE ")));
    assert.equal(Boolean(receipt.credential), disposition === "confirmed");
    if (f.secret()) assert.ok(!JSON.stringify(receipt).includes(f.secret()));
  },
);

test.each([
  [{ env: { GITHUB_RUN_ATTEMPT: "2" } }, "dispatch-context-refused"],
  [{ env: { DEPLOYMENT_ENVIRONMENT: "production" } }, "dispatch-context-refused"],
  [
    {
      mutateEvent: (event) => {
        event.inputs.extra = "not allowed";
      },
    },
    "dispatch-input-refused",
  ],
  [{ env: { BOUND_DISCOVERY_STAGING_DOKS_ID: cluster } }, "secret-binding-refused"],
])("protected reader provisioning denies invalid dispatch before transport (%j)", async (options, reason) => {
  const f = fixture({ provisioning: true, ...options });
  assert.deepEqual(await f.run(), { outcome: "refused", reason });
  assert.ok(f.calls.every((call) => call === "native-event"));
});

test("protected dry-run and apply bind actual owner, staging state and ready workload with a fresh precommit recheck", async () => {
  const dry = fixture({ mode: "dry-run" });
  const plan = await dry.run();
  assert.equal(plan.outcome, "dry-run");
  assert.match(plan.plan, /^[a-f0-9]{64}$/);
  assert.match(plan.expectedState, /^[a-f0-9]{64}$/);
  assert.deepEqual(plan.explicitTemp, { login: 1, noLogin: 0, listener: true, databaseOwnerAlias: false });
  assert.equal(plan.listenerMembership.asMember.edges, 0);
  assert.equal(plan.listenerMembership.asGrantedRole.edges, 0);
  assert.equal(dry.sql.at(-1), "ROLLBACK");
  assert.equal(dry.calls.filter((call) => call === "workloads").length, 1);
  assert.ok(dry.calls.indexOf("doks-state") < dry.calls.indexOf("workloads"));
  assert.ok(dry.calls.indexOf("workloads") < dry.calls.indexOf("platform-state"));
  const apply = fixture({ mode: "apply", reviewedPlan: plan.plan });
  assert.deepEqual(await apply.run(), { ...plan, outcome: "applied" });
  assert.equal(apply.calls.filter((call) => call === "terraform state").length, 4);
  assert.equal(apply.calls.filter((call) => call === "doks-state").length, 2);
  assert.equal(apply.calls.filter((call) => call === "ca-revision").length, 2);
  assert.equal(apply.calls.filter((call) => call === "workloads").length, 2);
  assert.equal(apply.sql.at(-1), "COMMIT");
  assert.deepEqual(apply.calls.slice(-2), ["close", "cleanup"]);
});

test("wrong workflow, replay, production, and unapproved plan shape refuse before credential use", async () => {
  for (const [entry, reason] of [
    [{ env: { GITHUB_RUN_ATTEMPT: "2" } }, "dispatch-context-refused"],
    [{ env: { GITHUB_WORKFLOW_REF: `${repository}/${workflow}@refs/heads/main` } }, "dispatch-context-refused"],
    [{ env: { DEPLOYMENT_ENVIRONMENT: "production" } }, "dispatch-context-refused"],
    [{ mutateEvent: (event) => (event.inputs.confirm = "apply anyway") }, "dispatch-input-refused"],
    [{ reviewedPlan: "not-a-plan" }, "dispatch-input-refused"],
    [{ env: { GITHUB_TOKEN: "" } }, "github-token-unavailable"],
  ]) {
    const candidate = fixture({ mode: "apply", reviewedPlan: "d".repeat(64), ...entry });
    assert.equal((await candidate.run()).reason, reason);
    assert.deepEqual(candidate.sql, []);
    assert.ok(!candidate.calls.includes("terraform init"));
  }
});

test("only dry-run accepts an omitted optional plan fingerprint, with the same read-only receipt", async () => {
  const withEmpty = fixture({ mode: "dry-run" });
  const omitPlan = (event) => delete event.inputs.reviewed_plan;
  const omitted = fixture({ mode: "dry-run", mutateEvent: omitPlan });
  const receipt = await withEmpty.run();
  assert.equal(receipt.outcome, "dry-run");
  assert.deepEqual(await omitted.run(), receipt);
  assert.deepEqual(omitted.sql, withEmpty.sql);
  assert.ok(omitted.sql.every((query) => !/^(COMMIT|REVOKE|GRANT)\b/u.test(query)));

  for (const options of [
    { mode: "apply", mutateEvent: omitPlan },
    { mode: "apply" },
    { mode: "dry-run", reviewedPlan: "d".repeat(64) },
    { mode: "dry-run", mutateEvent: (event) => (event.inputs.reviewed_plan = null) },
    { mode: "dry-run", mutateEvent: (event) => (event.inputs.unexpected = "") },
  ]) {
    const candidate = fixture(options);
    assert.equal((await candidate.run()).reason, "dispatch-input-refused");
    assert.deepEqual(candidate.calls, ["native-event"]);
    assert.deepEqual(candidate.sql, []);
  }
});

test("apply refuses preexisting workload drift before DDL and rolls back on precommit state or pod drift", async () => {
  const { plan } = await fixture({ mode: "dry-run" }).run();
  const replacePod = (snapshot) => {
    snapshot.pods.items[0].metadata.uid += "-replaced";
  };
  for (const [options, reason] of [
    [{ mutateWorkload: replacePod }, "plan-changed"],
    [
      {
        mutateWorkload: (snapshot, n) => {
          if (n === 2) replacePod(snapshot);
        },
      },
      "scope-changed",
    ],
    [{ stateDrift: true }, "scope-changed"],
    [{ doksDrift: "cluster" }, "scope-changed"],
    [{ doksDrift: "serial" }, "scope-changed"],
    [{ caRevisionDrift: true }, "scope-changed"],
  ]) {
    const candidate = fixture({ mode: "apply", reviewedPlan: plan, ...options });
    assert.equal((await candidate.run()).reason, reason);
    assert.equal(
      candidate.sql.some((sql) => sql.startsWith("GRANT ")),
      reason === "scope-changed",
    );
    assert.equal(candidate.sql.at(-1), "ROLLBACK");
  }
  const candidate = fixture({ mode: "apply", reviewedPlan: plan, failure: "commit" });
  const receipt = await candidate.run();
  assert.equal(receipt.reason, "commit-unconfirmed");
  assert.equal(receipt.plan, undefined);
  assert.equal(candidate.sql.at(-1), "COMMIT");
  assert.ok(!candidate.sql.includes("ROLLBACK"));
});

test("wrong CA Secret reference or missing CA revision refuse before reaching the database owner", async () => {
  for (const options of [
    { caRevisionRefused: true },
    {
      mutateWorkload: (snapshot) => {
        snapshot.pods.items[0].spec.volumes[0].secret.secretName = "not-the-runtime-secret";
      },
    },
  ]) {
    const candidate = fixture({ mode: "dry-run", ...options });
    assert.equal((await candidate.run()).reason, "writer-refused");
    assert.ok(!candidate.calls.includes("create-client"));
  }
});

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

test("preservation has only a first-attempt manual staging job, with the declared secret ingress and deploy exclusion", async () => {
  const { on, jobs, permissions } = parse(await readFile(preserveWorkflow, "utf8"));
  assert.deepEqual(Object.keys(on), ["workflow_dispatch"]);
  assert.deepEqual(on.workflow_dispatch.inputs.mode.options, ["dry-run", "apply"]);
  assert.equal(on.workflow_dispatch.inputs.reviewed_plan.default, "");
  assert.deepEqual(permissions, {});
  assert.deepEqual(Object.keys(jobs), ["preserve-temp"]);
  const job = jobs["preserve-temp"];
  assert.equal(job.environment, "staging");
  assert.match(job.if, /github.ref_protected && github.run_attempt == '1'/);
  assert.match(job.if, /inputs.reviewed_plan != ''/);
  assert.deepEqual(job.permissions, { actions: "read", contents: "read" });
  assert.deepEqual(job.concurrency, { group: "platform-deploy-staging", "cancel-in-progress": false });
  assert.equal(job.steps[0].with.ref, "${{ github.sha }}");
  assert.equal(job.steps[0].with["persist-credentials"], false);
  assert.ok(job.steps.slice(0, 4).every((step) => !step.env && !step.run));
  const [exec] = job.steps.slice(4);
  assert.equal(job.steps.length, 5);
  assert.match(exec.run, /-backend-config=key=doks\/staging\.tfstate/);
  assert.match(exec.run, /"\$cluster_id" != "\$DISCOVERY_STAGING_DOKS_ID"/);
  assert.match(
    exec.run,
    /node --import tsx scripts\/discovery-staging-temp-preserve\.mjs \| tee -a "\$GITHUB_STEP_SUMMARY"/,
  );
  const { grants } = JSON.parse(
    await readFile(".github/authority/platform-discovery-staging-temp-preserve/preserve-temp.json", "utf8"),
  );
  const manifest = JSON.parse(await readFile("scripts/managed-postgres-authority-manifest.json", "utf8"));
  assert.deepEqual(
    manifest.grants.filter(({ file }) => file === preserveWorkflow),
    grants,
  );
  assert.deepEqual(
    Object.values(exec.env)
      .flatMap((value) => /^\$\{\{ secrets\.(\w+) \}\}$/.exec(value)?.[1] ?? [])
      .sort(),
    grants.map(({ secretName }) => secretName),
  );
  assert.ok(grants.every(({ jobId, stepAnchor }) => jobId === "preserve-temp" && stepAnchor === `name:${exec.name}#5`));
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
