import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual, promisify } from "node:util";

import { createPgClient } from "../infrastructure/event-core-postgres/pool.ts";
import {
  discoveryWriterRuntimeSecret,
  readBoundDiscoveryWriterCaRevision,
  readBoundDiscoveryWriterWorkloads,
} from "./discovery-staging-owner-cli.mjs";
import { assertDiscoveryWriterWorkloads } from "./discovery-staging-owner-operation.mjs";
import {
  prepareDiscoveryTempConnection,
  protectedDiscoveryTempDispatch,
  pullDiscoveryTempState,
  requireDiscoveryTempSource,
  selectDiscoveryTempStateTarget,
} from "./discovery-staging-temp-plan.mjs";
import { runDiscoveryStagingTempPreservation } from "./discovery-staging-temp-policy.mjs";
import { proveDiscoveryStagingWriter } from "./discovery-staging-writer-authority.mjs";
import {
  fetchDigitalOceanManagedPostgresCa,
  managedPostgresRunnerCaPath,
  writeManagedPostgresCa,
} from "./terraform-state-database-urls.mjs";

const workflow = ".github/workflows/platform-discovery-staging-temp-preserve.yml";
const database = "chase_sets_staging_discovery";
const stateKey = "landing/staging.tfstate";
const doksRoot = fileURLToPath(new URL("../infrastructure/digitalocean/doks", import.meta.url));
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const digest = /^[0-9a-f]{64}$/;
const run = promisify(execFile);

function parseDispatch(event) {
  const { inputs } = event ?? {};
  if (
    event?.repository?.full_name !== "chase-sets/chase-sets" ||
    !["main", "refs/heads/main"].includes(event.ref) ||
    !inputs ||
    Object.keys(inputs)
      .filter((key) => key !== "reviewed_plan")
      .sort()
      .join(",") !== "confirm,mode,staging_doks_id,staging_postgres_id,writer_attempt,writer_head,writer_run" ||
    Object.values(inputs).some((value) => typeof value !== "string") ||
    !uuid.test(inputs.staging_doks_id) ||
    !uuid.test(inputs.staging_postgres_id) ||
    !/^[0-9a-f]{40}$/.test(inputs.writer_head) ||
    !/^[1-9][0-9]{0,19}$/.test(inputs.writer_run) ||
    !/^[1-9][0-9]{0,2}$/.test(inputs.writer_attempt) ||
    Number(inputs.writer_attempt) > 100
  )
    return null;
  const applying = inputs.mode === "apply";
  // The optional workflow input can be omitted from the native event when empty.
  const plan = inputs.reviewed_plan ?? "";
  if (
    applying
      ? inputs.confirm !== "apply staging Discovery TEMP preservation in reserved window" || !digest.test(plan)
      : inputs.mode !== "dry-run" || inputs.confirm !== "dry-run staging Discovery TEMP preservation" || plan !== ""
  )
    return null;
  return {
    mode: inputs.mode,
    reviewedPlan: applying ? plan : undefined,
    clusterId: inputs.staging_postgres_id,
    doksId: inputs.staging_doks_id,
    head: inputs.writer_head,
    runId: inputs.writer_run,
    runAttempt: Number(inputs.writer_attempt),
  };
}

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.keys(value)
      .sort()
      .map((key) => [key, canonical(value[key])]),
  );
}

function workloadConfiguration(snapshot) {
  const pods = snapshot.pods.items;
  const activeSets = new Set(
    pods.flatMap((pod) =>
      pod.metadata.ownerReferences.filter((owner) => owner.controller === true).map((owner) => owner.uid),
    ),
  );
  return [
    snapshot.deployments.items,
    snapshot.rollouts.items,
    snapshot.replicaSets.items.filter((set) => activeSets.has(set.metadata.uid)),
    pods,
  ].map((items) =>
    items
      .map((item) => [
        item.metadata.uid,
        item.metadata.generation ?? null,
        item.spec,
        item.status?.containerStatuses
          ?.map(({ name, containerID, imageID, restartCount }) => [name, containerID, imageID, restartCount])
          .sort(([a], [b]) => a.localeCompare(b)) ?? [],
      ])
      .sort(([a], [b]) => a.localeCompare(b)),
  );
}

function requireWriterCaMounts(pods) {
  for (const pod of pods) {
    const component = pod.metadata.labels["app.kubernetes.io/component"];
    const [volume, ...duplicates] = (pod.spec.volumes ?? []).filter(({ name }) => name === "managed-postgres-ca");
    const writer = pod.spec.containers.find(({ name }) => name === component);
    const [mount, ...otherMounts] = (writer?.volumeMounts ?? []).filter(({ name }) => name === "managed-postgres-ca");
    if (
      duplicates.length ||
      volume?.secret?.secretName !== discoveryWriterRuntimeSecret ||
      volume.secret.optional === true ||
      !isDeepStrictEqual(volume.secret.items, [{ key: "managed-postgres-ca.crt", path: "ca.crt" }]) ||
      otherMounts.length ||
      mount?.mountPath !== "/var/run/secrets/chase-sets/managed-postgres" ||
      mount.readOnly !== true ||
      mount.subPath ||
      mount.subPathExpr
    )
      throw new Error();
  }
}

async function readDoksStateBinding(command, env, expectedId) {
  const { stdout } = await command("terraform", ["state", "pull"], {
    cwd: doksRoot,
    timeout: 15_000,
    maxBuffer: 8 * 1024 * 1024,
    env: {
      PATH: env.PATH,
      HOME: env.HOME,
      AWS_ACCESS_KEY_ID: env.AWS_ACCESS_KEY_ID,
      AWS_SECRET_ACCESS_KEY: env.AWS_SECRET_ACCESS_KEY,
      AWS_EC2_METADATA_DISABLED: "true",
      TF_IN_AUTOMATION: "true",
      TF_INPUT: "false",
      TF_WORKSPACE: "default",
    },
  });
  const state = JSON.parse(stdout);
  if (
    state?.version !== 4 ||
    typeof state.lineage !== "string" ||
    !uuid.test(state.lineage) ||
    !Number.isSafeInteger(state.serial) ||
    state.serial < 0 ||
    state.outputs?.cluster_id?.value !== expectedId
  )
    throw new Error();
  return ["doks/staging.tfstate", state.lineage, state.serial, expectedId];
}

// The two protected entrypoints each bind their native dispatch before calling this transport.
export async function runBoundDiscoveryStagingOwner(
  input,
  env,
  { purpose, applicationName, execute, failClosed = (_, reason) => ({ outcome: "refused", reason }) },
  {
    command = run,
    makeDirectory = mkdtemp,
    remove = rm,
    selectWriter = proveDiscoveryStagingWriter,
    readWorkloads = (id) => readBoundDiscoveryWriterWorkloads(id, env),
    fetchCa = fetchDigitalOceanManagedPostgresCa,
    writeCa = writeManagedPostgresCa,
    create = createPgClient,
  } = {},
) {
  const refuse = (reason) => ({ outcome: "refused", reason });
  let reason = "dispatch-input-refused";
  let directory;
  let receipt;
  try {
    if (!input) return refuse(reason);
    if (!env.GITHUB_TOKEN) return refuse("github-token-unavailable");
    const { clusterId, doksId, head, runId, runAttempt } = input;
    reason = "source-refused";
    await requireDiscoveryTempSource(command, env);

    reason = "writer-refused";
    const writer = await selectWriter({
      head,
      runId,
      runAttempt,
      token: env.GITHUB_TOKEN,
      now: new Date().toISOString(),
    });
    reason = "state-unavailable";
    if (!env.AWS_ACCESS_KEY_ID || !env.AWS_SECRET_ACCESS_KEY || !env.DIGITALOCEAN_ACCESS_TOKEN) return refuse(reason);
    reason = "doks-state-refused";
    const doksBinding = await readDoksStateBinding(command, env, doksId);
    reason = "writer-refused";
    const observeWorkloads = async () => {
      const snapshot = await readWorkloads(doksId);
      assertDiscoveryWriterWorkloads(writer, snapshot, doksId);
      requireWriterCaMounts(snapshot.pods.items);
      return [workloadConfiguration(snapshot), await readBoundDiscoveryWriterCaRevision(doksId, env, command)];
    };
    const workloads = await observeWorkloads();

    reason = "state-unavailable";
    directory = await makeDirectory(join(env.RUNNER_TEMP, `${applicationName}-`));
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
    const scope = (observed) =>
      createHash("sha256")
        .update(
          JSON.stringify(
            canonical([
              purpose,
              env.GITHUB_SHA,
              stateKey,
              state.lineage,
              state.serial,
              clusterId,
              authority.host,
              authority.port,
              authority.user,
              database,
              caDigest,
              writer,
              doksBinding,
              observed,
            ]),
          ),
        )
        .digest("hex");
    const scopeRevision = scope(workloads);
    reason = "connection-refused";
    let connectionFailed = false;
    const client = create(
      connectionString,
      {
        application_name: applicationName,
        connectionTimeoutMillis: 10_000,
        query_timeout: 18_000,
        options: `-c default_transaction_read_only=${input.mode === "apply" ? "off" : "on"} -c search_path=pg_catalog,pg_temp`,
      },
      clientEnv,
    );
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
    try {
      receipt = await execute({
        client,
        target: {
          environment: "staging",
          stateKey,
          clusterId,
          database,
          connectionMode: "direct",
          transport,
          ownerRole: authority.user,
          scopeRevision,
        },
        endpoint: { host: authority.host, port: authority.port },
        caPath: managedPostgresRunnerCaPath(directory),
        clientEnv,
        async revalidateScope() {
          const current = await pullDiscoveryTempState(command, env, directory, { initialize: false });
          if (
            current.serial !== state.serial ||
            current.lineage !== state.lineage ||
            !isDeepStrictEqual(selectDiscoveryTempStateTarget(current, clusterId), authority)
          )
            return null;
          if (!isDeepStrictEqual(await readDoksStateBinding(command, env, doksId), doksBinding)) return null;
          return scope(await observeWorkloads());
        },
      });
      if (connectionFailed) receipt = failClosed(receipt, "connection-close-unconfirmed");
    } catch (error) {
      // The policy only exposes typed support-safe reasons, never SQL input or driver details.
      receipt = failClosed(
        receipt,
        /^[a-z][a-z-]{1,63}$/.test(error?.reason ?? "") ? error.reason : "operation-failed",
      );
    }
  } catch {
    receipt = refuse(reason);
  } finally {
    if (directory) {
      try {
        await remove(directory, { recursive: true, force: true });
      } catch {
        receipt = failClosed(receipt, "cleanup-unconfirmed");
      }
    }
  }
  return { ...receipt, sourceRevision: env.GITHUB_SHA };
}

export async function runProtectedDiscoveryTempPreservation(argv, env, dependencies = {}) {
  if (!protectedDiscoveryTempDispatch(argv, env, workflow) || env.GITHUB_RUN_ATTEMPT !== "1")
    return { outcome: "refused", reason: "dispatch-context-refused" };
  let input;
  try {
    input = parseDispatch(JSON.parse(await (dependencies.read ?? readFile)(env.GITHUB_EVENT_PATH, "utf8")));
  } catch {
    return { outcome: "refused", reason: "dispatch-input-refused", sourceRevision: env.GITHUB_SHA };
  }
  return runBoundDiscoveryStagingOwner(
    input,
    env,
    {
      purpose: "discovery-staging-temp-workload/v1",
      applicationName: "discovery-staging-temp-preserve",
      execute: ({ client, target, revalidateScope }) =>
        runDiscoveryStagingTempPreservation(
          { mode: input.mode, approvedClusterId: input.clusterId, reviewedPlan: input.reviewedPlan },
          { openStagingOwner: async () => ({ client, target }), revalidateScope },
        ),
    },
    dependencies,
  );
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const receipt = await runProtectedDiscoveryTempPreservation(process.argv.slice(2), process.env);
  process.stdout.write(`${JSON.stringify(receipt)}\n`);
  process.exitCode = receipt.outcome === "refused" ? 1 : 0;
}
