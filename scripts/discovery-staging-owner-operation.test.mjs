import { expect, it, vi } from "vitest";

import { runDiscoveryStagingOwnerOperation } from "./discovery-staging-owner-operation.mjs";

const expectedDoksId = "11111111-1111-4111-8111-111111111111";
const expectedDatabaseId = "22222222-2222-4222-8222-222222222222";
const writer = { head: "a".repeat(40), imageDigest: `sha256:${"b".repeat(64)}`, runId: "100", runAttempt: 1 };
const image = `registry.digitalocean.com/chase-sets/chase-sets-platform@${writer.imageDigest}`;
const namespace = "chase-sets-platform";
const input = { ...writer, expectedDoksId, expectedDatabaseId };

const ownerReference = (kind, uid) => ({ kind, uid, controller: true });
const inventory = (items) => ({ metadata: {}, items });

function workload(component) {
  const labels = { "app.kubernetes.io/instance": namespace, "app.kubernetes.io/component": component };
  const deploymentUid = `${component}-deployment`;
  const replicaSetUid = `${component}-replicaset`;
  const containers = [{ name: component, image }];
  const template = { spec: { containers } };
  return {
    deployment: {
      metadata: {
        namespace,
        name: `${namespace}-${namespace}-${component}`,
        generation: 3,
        uid: deploymentUid,
        labels,
      },
      spec: { replicas: 1, template },
      status: { replicas: 1, updatedReplicas: 1, readyReplicas: 1, availableReplicas: 1, observedGeneration: 3 },
    },
    replicaSet: {
      metadata: {
        namespace,
        uid: replicaSetUid,
        labels,
        ownerReferences: [ownerReference("Deployment", deploymentUid)],
      },
      spec: { template },
    },
    pod: {
      metadata: {
        namespace,
        uid: `${component}-pod`,
        labels,
        ownerReferences: [ownerReference("ReplicaSet", replicaSetUid)],
      },
      spec: { containers: structuredClone(containers) },
      status: {
        phase: "Running",
        conditions: [{ type: "Ready", status: "True" }],
        containerStatuses: [
          { name: component, ready: true, state: { running: {} }, image, imageID: `sha256:${"c".repeat(64)}` },
        ],
      },
    },
  };
}

function fixture({ argo = false } = {}) {
  const components = [workload("platform-api"), workload("platform-worker")];
  const [api, worker] = components;
  const hash = "6dd64489c4";
  if (argo) {
    api.deployment.status = {
      ...api.deployment.status,
      observedGeneration: "3",
      phase: "Healthy",
      currentPodHash: hash,
      stableRS: hash,
    };
    api.replicaSet.metadata.labels = { ...api.replicaSet.metadata.labels, "rollouts-pod-template-hash": hash };
    api.replicaSet.metadata.ownerReferences[0].kind = "Rollout";
    api.pod.metadata.labels = { ...api.pod.metadata.labels, "rollouts-pod-template-hash": hash };
  }
  const snapshot = {
    clusterId: expectedDoksId,
    deployments: inventory((argo ? [worker] : components).map(({ deployment }) => deployment)),
    rollouts: inventory(argo ? [api.deployment] : []),
    replicaSets: inventory(components.map(({ replicaSet }) => replicaSet)),
    pods: inventory(components.map(({ pod }) => pod)),
  };
  const client = { end: vi.fn(async () => {}) };
  const authority = { clusterId: expectedDatabaseId, connectionString: "synthetic connection detail" };
  const deps = {
    selectWriter: vi.fn(async () => writer),
    readStagingWorkloads: vi.fn(async () => snapshot),
    exportStagingDiscoveryOwner: vi.fn(async () => authority),
    openOwner: vi.fn(async () => client),
    install: vi.fn(async () => {}),
  };
  return { snapshot, authority, client, deps };
}

it("waits for both exact ready writers before exporting or connecting, and returns an allowlisted receipt", async () => {
  const { deps, client, authority } = fixture();
  deps.selectWriter.mockResolvedValue({ ...writer, extra: "not part of the receipt" });
  await expect(runDiscoveryStagingOwnerOperation(input, deps)).resolves.toEqual({ ...writer, installed: true });
  expect(deps.readStagingWorkloads).toHaveBeenCalledExactlyOnceWith(expectedDoksId);
  expect(deps.readStagingWorkloads).toHaveBeenCalledBefore(deps.exportStagingDiscoveryOwner);
  expect(deps.exportStagingDiscoveryOwner).toHaveBeenCalledExactlyOnceWith(expectedDatabaseId);
  expect(deps.openOwner).toHaveBeenCalledExactlyOnceWith(authority);
  expect(deps.install).toHaveBeenCalledExactlyOnceWith(client);
  expect(client.end).toHaveBeenCalledTimes(1);
});

it("accepts the fully promoted API Rollout, the Deployment worker, and matching named runtime image IDs", async () => {
  const { snapshot, deps } = fixture({ argo: true });
  snapshot.pods.items[0].status.containerStatuses[0].imageID = `docker-pullable://${image}`;
  snapshot.pods.items[1].status.containerStatuses[0].imageID = `containerd://${image}`;
  await expect(runDiscoveryStagingOwnerOperation(input, deps)).resolves.toEqual({ ...writer, installed: true });
  expect(deps.readStagingWorkloads).toHaveBeenCalledBefore(deps.exportStagingDiscoveryOwner);
});

it("accepts opaque CRI status images only with matching named manifest IDs", async () => {
  const { snapshot, deps } = fixture();
  for (const pod of snapshot.pods.items) {
    const container = pod.status.containerStatuses[0];
    container.image = `sha256:${"c".repeat(64)}`;
    container.imageID = image;
  }
  await expect(runDiscoveryStagingOwnerOperation(input, deps)).resolves.toEqual({ ...writer, installed: true });
  expect(deps.readStagingWorkloads).toHaveBeenCalledBefore(deps.exportStagingDiscoveryOwner);
});

it.each([
  ["wrong staging Kubernetes cluster", (s) => (s.clusterId = expectedDatabaseId)],
  ["truncated inventory", (s) => (s.pods.metadata.continue = "next")],
  ["mixed worker pod image", (s) => (s.pods.items[1].spec.containers[0].image = "other")],
  [
    "contradictory worker runtime image",
    (s) => {
      const container = s.pods.items[1].status.containerStatuses[0];
      container.image = image.replace(writer.imageDigest, `sha256:${"d".repeat(64)}`);
      container.imageID = image;
    },
  ],
  [
    "opaque worker CRI image without a named manifest ID",
    (s) => {
      const container = s.pods.items[1].status.containerStatuses[0];
      container.image = `sha256:${"c".repeat(64)}`;
      container.imageID = writer.imageDigest;
    },
  ],
  [
    "opaque worker CRI image with a different named manifest ID",
    (s) => {
      const container = s.pods.items[1].status.containerStatuses[0];
      container.image = `sha256:${"c".repeat(64)}`;
      container.imageID = image.replace(writer.imageDigest, `sha256:${"d".repeat(64)}`);
    },
  ],
  [
    "contradictory worker runtime image ID",
    (s) =>
      (s.pods.items[1].status.containerStatuses[0].imageID = `docker-pullable://${image.replace(writer.imageDigest, `sha256:${"d".repeat(64)}`)}`),
  ],
  ["worker runtime image omitted", (s) => delete s.pods.items[1].status.containerStatuses[0].image],
  ["unexpected Worker Rollout", (s) => s.rollouts.items.push(s.deployments.items[1])],
  [
    "deploy-log image string instead of the rendered Deployment digest",
    (s) => (s.pods.items[1].spec.containers[0].image = image.replace("@", `:${writer.head}@`)),
  ],
  ["terminating old writer", (s) => (s.pods.items[1].metadata.deletionTimestamp = "now")],
  ["unobserved deployment", (s) => (s.deployments.items[1].status.observedGeneration = 2)],
  [
    "pod not owned by the current Deployment",
    (s) => (s.replicaSets.items[1].metadata.ownerReferences[0].uid = "other"),
  ],
])("refuses %s before database authority is exported", async (_, edit) => {
  const { snapshot, deps } = fixture();
  edit(snapshot);
  await expect(runDiscoveryStagingOwnerOperation(input, deps)).rejects.toThrow(/^discovery-staging-/);
  expect(deps.exportStagingDiscoveryOwner).not.toHaveBeenCalled();
  expect(deps.install).not.toHaveBeenCalled();
});

it.each([
  ["pending promotion", (s) => (s.rollouts.items[0].status.stableRS = "oldHash")],
  ["paused controller", (s) => (s.rollouts.items[0].status.phase = "Paused")],
  ["stale controller generation", (s) => (s.rollouts.items[0].status.observedGeneration = "2")],
  [
    "wrong stable ReplicaSet hash",
    (s) => (s.replicaSets.items[0].metadata.labels["rollouts-pod-template-hash"] = "oldHash"),
  ],
  ["wrong stable pod hash", (s) => (s.pods.items[0].metadata.labels["rollouts-pod-template-hash"] = "oldHash")],
  ["competing API Deployment", (s) => s.deployments.items.push(s.rollouts.items[0])],
])("rejects an API Rollout with %s before exporting", async (_, edit) => {
  const { snapshot, deps } = fixture({ argo: true });
  edit(snapshot);
  await expect(runDiscoveryStagingOwnerOperation(input, deps)).rejects.toThrow("platform-api-writer-not-ready");
  expect(deps.exportStagingDiscoveryOwner).not.toHaveBeenCalled();
});

it("does not connect if the canonical owner export is for a different database cluster", async () => {
  const { authority, deps } = fixture();
  authority.clusterId = expectedDoksId;
  await expect(runDiscoveryStagingOwnerOperation(input, deps)).rejects.toThrow(
    "discovery-staging-database-cluster-mismatch",
  );
  expect(deps.openOwner).not.toHaveBeenCalled();
});

it("does not replay after a close failure following a successful install", async () => {
  const { client, deps } = fixture();
  client.end.mockRejectedValue(new Error("synthetic connection detail"));
  await expect(runDiscoveryStagingOwnerOperation(input, deps)).rejects.toThrow(
    /^discovery-staging-owner-connection-close-unconfirmed$/,
  );
  expect(deps.install).toHaveBeenCalledTimes(1);
});
