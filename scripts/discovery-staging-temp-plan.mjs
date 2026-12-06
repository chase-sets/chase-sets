import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import { fileURLToPath, format } from "node:url";
import { promisify } from "node:util";

import { admitPostgresClientConnection, createPgClient } from "../infrastructure/event-core-postgres/pool.ts";
import { planDiscoveryStagingTempPreservation } from "./discovery-staging-temp-policy.mjs";
import {
  fetchDigitalOceanManagedPostgresCa,
  managedPostgresConnectionUrl,
  managedPostgresRunnerCaPath,
  writeManagedPostgresCa,
} from "./terraform-state-database-urls.mjs";

const repository = "chase-sets/chase-sets";
const workflow = ".github/workflows/platform-discovery-staging-temp-plan.yml";
const main = "refs/heads/main";
const confirmation = "plan staging Discovery TEMP preservation";
const database = "chase_sets_staging_discovery";
const stateKey = "landing/staging.tfstate";
const provider = 'provider["registry.terraform.io/digitalocean/digitalocean"]';
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const root = fileURLToPath(new URL("../", import.meta.url));
const platform = join(root, "infrastructure/digitalocean/platform");
const run = promisify(execFile);

function refused(reason) {
  return { outcome: "refused", reason, clusterLoginIsOwner: null, snapshot: null, impact: null, preservation: null };
}

export function protectedDiscoveryTempDispatch(argv, env, workflowPath = workflow) {
  return (
    argv.length === 0 &&
    env.GITHUB_ACTIONS === "true" &&
    env.GITHUB_REPOSITORY === repository &&
    env.GITHUB_EVENT_NAME === "workflow_dispatch" &&
    env.GITHUB_REF === main &&
    env.GITHUB_REF_PROTECTED === "true" &&
    env.GITHUB_WORKFLOW_REF === `${repository}/${workflowPath}@${main}` &&
    /^[0-9a-f]{40}$/.test(env.GITHUB_SHA ?? "") &&
    env.GITHUB_WORKFLOW_SHA === env.GITHUB_SHA &&
    env.DEPLOYMENT_ENVIRONMENT === "staging" &&
    !env.KUBERNETES_SERVICE_HOST &&
    env.NODE_TLS_REJECT_UNAUTHORIZED !== "0" &&
    isAbsolute(env.GITHUB_EVENT_PATH ?? "") &&
    isAbsolute(env.RUNNER_TEMP ?? "")
  );
}

function approvedId(event) {
  const inputs = event?.inputs;
  return event?.repository?.full_name === repository &&
    ["main", main].includes(event.ref) &&
    inputs &&
    Object.keys(inputs).sort().join(",") === "confirm,staging_postgres_id" &&
    inputs.confirm === confirmation &&
    typeof inputs.staging_postgres_id === "string" &&
    uuid.test(inputs.staging_postgres_id)
    ? inputs.staging_postgres_id
    : null;
}

function exactInstance(state, type, name, matches, index, single = false) {
  const resources = state.resources.filter((entry) => entry.type === type && entry.name === name);
  const [resource] = resources;
  if (
    resources.length !== 1 ||
    resource.mode !== "managed" ||
    Object.hasOwn(resource, "module") ||
    resource.provider !== provider ||
    !Array.isArray(resource.instances) ||
    (single && resource.instances.length !== 1)
  )
    return null;
  const instances = resource.instances.filter(matches);
  const [instance] = instances;
  return instances.length === 1 &&
    instance.index_key === index &&
    !Object.hasOwn(instance, "deposed") &&
    !Object.hasOwn(instance, "status")
    ? instance.attributes
    : null;
}

export function selectDiscoveryTempStateTarget(state, clusterId) {
  if (
    state?.version !== 4 ||
    !Array.isArray(state.resources) ||
    typeof state.lineage !== "string" ||
    !uuid.test(state.lineage) ||
    !Number.isSafeInteger(state.serial) ||
    state.serial < 0
  )
    return null;
  const cluster = exactInstance(state, "digitalocean_database_cluster", "postgres", () => true, 0, true);
  const db = exactInstance(
    state,
    "digitalocean_database_db",
    "contexts",
    (entry) => entry.index_key === "discovery" || entry.attributes?.name === database,
    "discovery",
  );
  if (
    cluster?.id !== clusterId ||
    cluster.name !== "chase-sets-staging-postgres" ||
    cluster.engine !== "pg" ||
    db?.name !== database ||
    db.cluster_id !== clusterId ||
    typeof cluster.host !== "string" ||
    cluster.host.length > 253 ||
    !/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+db\.ondigitalocean\.com$/.test(cluster.host) ||
    !Number.isSafeInteger(cluster.port) ||
    cluster.port < 1 ||
    cluster.port > 65535 ||
    typeof cluster.user !== "string" ||
    !/^[a-z_][a-z0-9_]*$/.test(cluster.user) ||
    typeof cluster.password !== "string" ||
    !cluster.password
  )
    return null;
  return { host: cluster.host, port: cluster.port, user: cluster.user, password: cluster.password };
}

const backend = [
  "-backend-config=bucket=chase-sets-terraform-state",
  `-backend-config=key=${stateKey}`,
  "-backend-config=region=us-east-1",
  '-backend-config=endpoints={s3="https://nyc3.digitaloceanspaces.com"}',
  "-backend-config=skip_credentials_validation=true",
  "-backend-config=skip_metadata_api_check=true",
  "-backend-config=skip_region_validation=true",
  "-backend-config=skip_requesting_account_id=true",
  "-backend-config=use_path_style=true",
  "-backend-config=use_lockfile=true",
];

export async function pullDiscoveryTempState(command, env, directory, { initialize = true } = {}) {
  const options = {
    cwd: platform,
    timeout: 90_000,
    maxBuffer: 32 * 1024 * 1024,
    env: {
      PATH: env.PATH,
      HOME: env.HOME,
      AWS_ACCESS_KEY_ID: env.AWS_ACCESS_KEY_ID,
      AWS_SECRET_ACCESS_KEY: env.AWS_SECRET_ACCESS_KEY,
      AWS_EC2_METADATA_DISABLED: "true",
      TF_IN_AUTOMATION: "true",
      TF_INPUT: "false",
      TF_WORKSPACE: "default",
      TF_DATA_DIR: directory,
    },
  };
  if (initialize)
    await command("terraform", ["init", "-input=false", "-lock=false", "-lockfile=readonly", ...backend], options);
  return JSON.parse((await command("terraform", ["state", "pull"], options)).stdout);
}

export async function prepareDiscoveryTempConnection({ clusterId, authority, env, directory, fetchCa, writeCa }) {
  const certificate = await fetchCa(
    { clusterId, digitalOceanToken: env.DIGITALOCEAN_ACCESS_TOKEN },
    { fetch: (url, options) => fetch(url, { ...options, redirect: "error", signal: AbortSignal.timeout(10_000) }) },
  );
  const caPath = managedPostgresRunnerCaPath(directory);
  await writeCa(caPath, certificate);
  const clientEnv = { GITHUB_ACTIONS: "true", DEPLOYMENT_ENVIRONMENT: "staging", RUNNER_TEMP: directory };
  const connectionString = managedPostgresConnectionUrl(
    format({
      protocol: "postgresql:",
      slashes: true,
      hostname: authority.host,
      port: authority.port,
      auth: `${authority.user}:${authority.password}`,
      pathname: `/${database}`,
    }),
    caPath,
  );
  const transport = admitPostgresClientConnection(connectionString, clientEnv).transport;
  return { transport, clientEnv, connectionString, caDigest: createHash("sha256").update(certificate).digest("hex") };
}

export async function requireDiscoveryTempSource(command, env) {
  const git = { cwd: root, timeout: 10_000, env: { PATH: env.PATH, HOME: env.HOME } };
  if (
    (await command("git", ["rev-parse", "HEAD"], git)).stdout.trim() !== env.GITHUB_SHA ||
    (await command("git", ["status", "--porcelain", "--untracked-files=no"], git)).stdout !== ""
  )
    throw new Error("source-refused");
}

export async function runDiscoveryStagingTempPlan(
  argv,
  env,
  {
    command = run,
    read = readFile,
    makeDirectory = mkdtemp,
    remove = rm,
    fetchCa = fetchDigitalOceanManagedPostgresCa,
    writeCa = writeManagedPostgresCa,
    create = createPgClient,
  } = {},
) {
  if (!protectedDiscoveryTempDispatch(argv, env)) return refused("dispatch-refused");
  let receipt;
  let reason = "dispatch-refused";
  let directory;
  try {
    const clusterId = approvedId(JSON.parse(await read(env.GITHUB_EVENT_PATH, "utf8")));
    if (!clusterId) return refused(reason);
    reason = "source-refused";
    await requireDiscoveryTempSource(command, env);

    reason = "state-unavailable";
    if (!env.AWS_ACCESS_KEY_ID || !env.AWS_SECRET_ACCESS_KEY || !env.DIGITALOCEAN_ACCESS_TOKEN) return refused(reason);
    directory = await makeDirectory(join(env.RUNNER_TEMP, "discovery-staging-temp-plan-"));
    const state = await pullDiscoveryTempState(command, env, directory);
    reason = "state-target-refused";
    const authority = selectDiscoveryTempStateTarget(state, clusterId);
    if (!authority) throw new Error();

    reason = "trust-refused";
    const { transport, clientEnv, connectionString, caDigest } = await prepareDiscoveryTempConnection({
      clusterId,
      authority,
      env,
      directory,
      fetchCa,
      writeCa,
    });
    const dispatchRevision = createHash("sha256")
      .update(
        JSON.stringify([
          workflow,
          env.GITHUB_SHA,
          stateKey,
          state.lineage,
          state.serial,
          clusterId,
          authority.host,
          authority.port,
          database,
          caDigest,
        ]),
      )
      .digest("hex");

    reason = "connection-refused";
    const client = create(
      connectionString,
      {
        application_name: "discovery-staging-temp-plan",
        connectionTimeoutMillis: 10_000,
        query_timeout: 18_000,
        options: "-c default_transaction_read_only=on -c search_path=pg_catalog,pg_temp",
      },
      clientEnv,
    );
    let connectionFailed = false;
    client.on("error", () => {
      connectionFailed = true;
    });
    try {
      await client.connect();
    } catch {
      try {
        await client.end();
      } catch {
        reason = "connection-close-unconfirmed";
      }
      throw new Error();
    }
    receipt = await planDiscoveryStagingTempPreservation(clusterId, {
      openStagingOwner: async () => ({
        client,
        target: {
          environment: "staging",
          stateKey,
          clusterId,
          database,
          connectionMode: "direct",
          transport,
          ownerRole: authority.user,
          dispatchRevision,
        },
      }),
    });
    if (connectionFailed) receipt = refused("connection-close-unconfirmed");
  } catch {
    receipt = refused(reason);
  } finally {
    if (directory) {
      try {
        await remove(directory, { recursive: true, force: true });
      } catch {
        receipt = refused("cleanup-unconfirmed");
      }
    }
  }
  return { ...receipt, sourceRevision: env.GITHUB_SHA };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const receipt = await runDiscoveryStagingTempPlan(process.argv.slice(2), process.env);
  process.stdout.write(`${JSON.stringify(receipt)}\n`);
  process.exitCode = receipt.outcome === "planned" ? 0 : 1;
}
