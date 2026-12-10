import { execFile } from "node:child_process";
import { isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import {
  proveDiscoveryStagingOwnerReadiness,
  runDiscoveryStagingOwnerOperation,
} from "./discovery-staging-owner-operation.mjs";

const exec = promisify(execFile);
const kinds = { Deployment: "deployments", Rollout: "rollouts", ReplicaSet: "replicaSets", Pod: "pods" };
const rolloutResource = "rollouts.argoproj.io";
export const discoveryWriterRuntimeSecret = "chase-sets-platform-runtime";

export function readDiscoveryStagingOwnerInputs(mode, env) {
  if (
    !["preflight", "install"].includes(mode) ||
    env.GITHUB_ACTIONS !== "true" ||
    env.GITHUB_REPOSITORY !== "chase-sets/chase-sets" ||
    env.GITHUB_EVENT_NAME !== "workflow_dispatch" ||
    env.GITHUB_REF !== "refs/heads/main" ||
    env.DEPLOYMENT_ENVIRONMENT !== "staging" ||
    env.DISCOVERY_OWNER_CONFIRM !== "install staging Discovery suggestion views" ||
    !/^[1-9][0-9]{0,2}$/.test(env.DISCOVERY_WRITER_ATTEMPT) ||
    Number(env.DISCOVERY_WRITER_ATTEMPT) > 100 ||
    !env.GITHUB_TOKEN
  ) {
    throw new Error("discovery-staging-owner-dispatch-refused");
  }
  return {
    head: env.DISCOVERY_WRITER_HEAD,
    runId: env.DISCOVERY_WRITER_RUN,
    runAttempt: Number(env.DISCOVERY_WRITER_ATTEMPT),
    expectedDoksId: env.DISCOVERY_STAGING_DOKS_ID,
    expectedDatabaseId: env.DISCOVERY_STAGING_POSTGRES_ID,
    token: env.GITHUB_TOKEN,
    now: new Date().toISOString(),
  };
}

function boundStagingKubectl(expectedId, env, run) {
  if (
    env.BOUND_DISCOVERY_STAGING_DOKS_ID !== expectedId ||
    !env.RUNNER_TEMP ||
    !isAbsolute(env.RUNNER_TEMP) ||
    env.KUBECONFIG !== join(env.RUNNER_TEMP, "discovery-owner-staging.kubeconfig")
  ) {
    throw new Error("discovery-staging-kubernetes-cluster-mismatch");
  }
  return (args) =>
    run(
      "kubectl",
      ["--kubeconfig", env.KUBECONFIG, "--namespace", "chase-sets-platform", "--request-timeout=15s", ...args],
      { timeout: 20_000, maxBuffer: 8 * 1024 * 1024, windowsHide: true, encoding: "utf8" },
    );
}

export async function readBoundDiscoveryWriterCaRevision(expectedId, env = process.env, run = exec) {
  const kubectl = boundStagingKubectl(expectedId, env, run);
  // Project only object identity and revision; Secret data never enters Node or a receipt.
  const result = await kubectl([
    "get",
    "secret",
    discoveryWriterRuntimeSecret,
    '--output=jsonpath={.metadata.uid}{" "}{.metadata.resourceVersion}',
  ]);
  const revision = /^([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}) ([0-9]{1,32})$/.exec(result.stdout.trim());
  if (result.stderr?.trim() || !revision) throw new Error("discovery-staging-writer-ca-revision-unavailable");
  return revision.slice(1);
}

export async function readBoundDiscoveryWriterWorkloads(expectedId, env = process.env, run = exec) {
  const kubectl = boundStagingKubectl(expectedId, env, run);
  // Argo's CRD does not exist on staging clusters where it has never been enabled.
  // A failed discovery request is not evidence of absence.
  const discovery = await kubectl([
    "api-resources",
    "--api-group=argoproj.io",
    "--namespaced=true",
    "--cached=false",
    "--output=name",
  ]);
  if (discovery.stderr?.trim()) throw new Error("discovery-staging-writer-inventory-incomplete");
  const hasRollouts = discovery.stdout.split(/\r?\n/).some((resource) => resource === rolloutResource);
  const resources = hasRollouts ? `deployments,replicasets,pods,${rolloutResource}` : "deployments,replicasets,pods";
  const { stdout } = await kubectl([
    "get",
    resources,
    "--chunk-size=0",
    "--output=json",
    "--selector",
    "app.kubernetes.io/instance=chase-sets-platform,app.kubernetes.io/component in (platform-api,platform-worker)",
  ]);
  const list = JSON.parse(stdout);
  if (list?.kind !== "List" || !Array.isArray(list.items) || list.metadata?.continue) {
    throw new Error("discovery-staging-writer-inventory-incomplete");
  }
  const snapshot = {
    clusterId: expectedId,
    deployments: { items: [] },
    rollouts: { items: [] },
    replicaSets: { items: [] },
    pods: { items: [] },
  };
  for (const item of list.items) {
    if (!Object.hasOwn(kinds, item?.kind) || (!hasRollouts && item.kind === "Rollout"))
      throw new Error("discovery-staging-writer-inventory-incomplete");
    snapshot[kinds[item.kind]].items.push(item);
  }
  return snapshot;
}

async function main(argv, env) {
  if (argv.length !== 1) throw new Error("discovery-staging-owner-dispatch-refused");
  const [mode] = argv;
  const input = readDiscoveryStagingOwnerInputs(mode, env);
  const dependencies = { readStagingWorkloads: (id) => readBoundDiscoveryWriterWorkloads(id, env) };
  if (mode === "preflight") {
    await proveDiscoveryStagingOwnerReadiness(input, dependencies);
    return;
  }
  const receipt = await runDiscoveryStagingOwnerOperation(input, dependencies);
  process.stdout.write(`${JSON.stringify(receipt)}\n`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  try {
    await main(process.argv.slice(2), process.env);
  } catch (error) {
    const reason = error?.message;
    console.error(
      /^discovery-(?:staging|reader-owner)-[a-z0-9-]{1,90}$/.test(reason)
        ? reason
        : "discovery-staging-owner-operation-refused",
    );
    process.exitCode = 1;
  }
}
