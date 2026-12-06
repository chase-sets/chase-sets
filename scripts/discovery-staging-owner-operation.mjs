import { installStagingDiscoverySuggestionViews } from "../bounded-contexts/discovery/features/search/read-model/suggestion-reader-owner-install.ts";
import {
  openExportedDiscoveryStagingOwner,
  readExportedDiscoveryStagingOwner,
} from "./discovery-staging-owner-connection.mjs";
import { proveDiscoveryStagingWriter } from "./discovery-staging-writer-authority.mjs";

const namespace = "chase-sets-platform";
const release = "chase-sets-platform";
const platform = "registry.digitalocean.com/chase-sets/chase-sets-platform";
const writers = ["platform-api", "platform-worker"];
const clusterId = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const rolloutHashLabel = "rollouts-pod-template-hash";

function list(value) {
  if (!Array.isArray(value?.items) || value.metadata?.continue)
    throw new Error("discovery-staging-writer-inventory-incomplete");
  return value.items;
}

function belongsTo(object, component) {
  return (
    object.metadata?.namespace === namespace &&
    object.metadata?.labels?.["app.kubernetes.io/instance"] === release &&
    object.metadata?.labels?.["app.kubernetes.io/component"] === component
  );
}

function controlledBy(object, kind, uid) {
  const references = object.metadata?.ownerReferences;
  if (!Array.isArray(references)) return false;
  const controllers = references.filter(({ controller }) => controller === true);
  return controllers?.length === 1 && controllers[0].kind === kind && controllers[0].uid === uid;
}

function namedContainer(containers, component) {
  if (!Array.isArray(containers)) return undefined;
  const matches = containers.filter(({ name }) => name === component);
  return matches?.length === 1 ? matches[0] : undefined;
}

function matchesRuntimeImage(status, image) {
  if (typeof status?.image !== "string" || typeof status.imageID !== "string") return false;
  const id = status.imageID.replace(/^(?:docker-pullable|docker|containerd|cri-o):\/\//, "");
  const opaqueDigest = /^sha256:[0-9a-f]{64}$/;
  if (status.image === image) return id === image || opaqueDigest.test(id);
  // CRI may put the config ID in image. Then imageID must prove the full manifest reference.
  return opaqueDigest.test(status.image) && id === image;
}

/** Read only the fixed deployment/rollout/replicaset/pod snapshot from the bound staging context. */
export function assertDiscoveryWriterWorkloads(writer, snapshot, expectedClusterId) {
  if (!clusterId.test(expectedClusterId) || snapshot?.clusterId !== expectedClusterId) {
    throw new Error("discovery-staging-kubernetes-cluster-mismatch");
  }
  const deployments = list(snapshot.deployments);
  const rollouts = list(snapshot.rollouts);
  const replicaSets = list(snapshot.replicaSets);
  const pods = list(snapshot.pods);
  if (!/^[0-9a-f]{40}$/.test(writer?.head) || !/^sha256:[0-9a-f]{64}$/.test(writer?.imageDigest)) {
    throw new Error("discovery-staging-writer-image-unpinned");
  }
  // Deploy logs display tag@digest for attribution; the chart's digest mode renders repository@digest.
  const image = `${platform}@${writer.imageDigest}`;
  for (const component of writers) {
    const refuse = () => new Error(`discovery-staging-${component}-writer-not-ready`);
    const matchingDeployments = deployments.filter((deployment) => belongsTo(deployment, component));
    const matchingRollouts = rollouts.filter((rollout) => belongsTo(rollout, component));
    if (
      matchingDeployments.length + matchingRollouts.length !== 1 ||
      (matchingRollouts.length && component !== "platform-api")
    )
      throw refuse();
    const rollout = matchingRollouts[0];
    const kind = rollout ? "Rollout" : "Deployment";
    const { metadata, spec, status } = rollout ?? matchingDeployments[0];
    const desired = spec?.replicas;
    const stableHash = rollout ? status?.stableRS : null;
    if (
      metadata.name !== `${release}-${namespace}-${component}` ||
      !metadata.uid ||
      metadata.deletionTimestamp ||
      !Number.isSafeInteger(metadata.generation) ||
      metadata.generation < 1 ||
      !Number.isSafeInteger(desired) ||
      desired < 1 ||
      status?.observedGeneration !== (rollout ? String(metadata.generation) : metadata.generation) ||
      (rollout &&
        (spec.paused === true ||
          status.phase !== "Healthy" ||
          status.abort === true ||
          typeof stableHash !== "string" ||
          !stableHash ||
          stableHash !== status.currentPodHash)) ||
      status?.replicas !== desired ||
      status?.updatedReplicas !== desired ||
      status?.readyReplicas !== desired ||
      status?.availableReplicas !== desired ||
      (status?.unavailableReplicas ?? 0) !== 0 ||
      namedContainer(spec?.template?.spec?.containers, component)?.image !== image
    )
      throw refuse();

    const currentSets = replicaSets.filter(
      (set) =>
        belongsTo(set, component) &&
        set.metadata.uid &&
        !set.metadata.deletionTimestamp &&
        controlledBy(set, kind, metadata.uid) &&
        (!rollout || set.metadata.labels[rolloutHashLabel] === stableHash) &&
        namedContainer(set.spec?.template?.spec?.containers, component)?.image === image,
    );
    const writerPods = pods.filter((pod) => belongsTo(pod, component));
    const seen = new Set();
    if (writerPods.length !== desired) throw refuse();
    for (const pod of writerPods) {
      const running = namedContainer(pod.status?.containerStatuses, component);
      if (
        !pod.metadata.uid ||
        seen.has(pod.metadata.uid) ||
        pod.metadata.deletionTimestamp ||
        (rollout && pod.metadata.labels[rolloutHashLabel] !== stableHash) ||
        !currentSets.some((set) => controlledBy(pod, "ReplicaSet", set.metadata.uid)) ||
        namedContainer(pod.spec?.containers, component)?.image !== image ||
        pod.status?.phase !== "Running" ||
        !pod.status?.conditions?.some(({ type, status }) => type === "Ready" && status === "True") ||
        running?.ready !== true ||
        !running.state?.running ||
        !matchesRuntimeImage(running, image)
      )
        throw refuse();
      seen.add(pod.metadata.uid);
    }
  }
}

export async function proveDiscoveryStagingOwnerReadiness(
  { expectedDoksId, expectedDatabaseId, ...approval },
  { selectWriter = proveDiscoveryStagingWriter, readStagingWorkloads },
) {
  if (!clusterId.test(expectedDoksId) || !clusterId.test(expectedDatabaseId)) {
    throw new Error("discovery-staging-owner-cluster-input-invalid");
  }
  const writer = await selectWriter(approval);
  let snapshot;
  try {
    snapshot = await readStagingWorkloads(expectedDoksId);
  } catch {
    throw new Error("discovery-staging-writer-readback-unavailable");
  }
  assertDiscoveryWriterWorkloads(writer, snapshot, expectedDoksId);
  return writer;
}

/** For the separately authorized staging runner and its fixed Kubernetes readback. */
export async function runDiscoveryStagingOwnerOperation(
  input,
  {
    selectWriter = proveDiscoveryStagingWriter,
    readStagingWorkloads,
    exportStagingDiscoveryOwner = readExportedDiscoveryStagingOwner,
    openOwner = openExportedDiscoveryStagingOwner,
    install = installStagingDiscoverySuggestionViews,
  },
) {
  const writer = await proveDiscoveryStagingOwnerReadiness(input, { selectWriter, readStagingWorkloads });
  const { expectedDatabaseId } = input;
  let authority;
  try {
    authority = await exportStagingDiscoveryOwner(expectedDatabaseId);
  } catch {
    throw new Error("discovery-staging-owner-authority-unavailable");
  }
  if (authority?.clusterId !== expectedDatabaseId) throw new Error("discovery-staging-database-cluster-mismatch");

  let client;
  try {
    client = await openOwner(authority);
  } catch {
    throw new Error("discovery-staging-owner-connection-refused");
  }
  let installed = false;
  try {
    await install(client);
    installed = true;
  } finally {
    try {
      await client.end();
    } catch {
      // Once committed, even cleanup failure must never authorize a replay.
      if (installed) throw new Error("discovery-staging-owner-connection-close-unconfirmed");
    }
  }
  return {
    head: writer.head,
    runId: writer.runId,
    runAttempt: writer.runAttempt,
    imageDigest: writer.imageDigest,
    installed: true,
  };
}
