import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { test } from "vitest";
import { captureIngressRollback, exactReducers } from "./staging-ingress-rollback-capture.mjs";
import { helmReleaseSecret } from "./staging-ingress-helm-payload.test-support.mjs";

const context = "do-nyc3-chase-sets-staging";
const clusterUID = "018fb168-1dce-43ae-a520-027ee8f4b28e";
const namespace = "ingress-nginx";
const controllerName = "ingress-nginx-controller";
const selector = {
  "app.kubernetes.io/component": "controller",
  "app.kubernetes.io/instance": namespace,
  "app.kubernetes.io/name": namespace,
};
const ownership = { "meta.helm.sh/release-name": namespace, "meta.helm.sh/release-namespace": namespace };
const repoRoot = process.env.EXACT_INGRESS_REDUCER_FIXTURE_ROOT ?? fileURLToPath(new URL("../", import.meta.url));
const reduce = exactReducers(repoRoot, (tool, args, input) =>
  execFileSync(tool, args, {
    input,
    encoding: "utf8",
    stdio: ["pipe", "pipe", "pipe"],
    timeout: 15_000,
    maxBuffer: 4 * 1024 * 1024,
  }),
);

function fixture({
  wrongCluster = false,
  changedEnd = false,
  changedService = false,
  nullClosingReadiness = false,
  liveTargetPort = 8080,
  publishNotReadyAddresses,
  strategy,
  liveRollout,
  storedRollout,
  reconciled,
  wrongOwner = false,
  wrongManifest = false,
  baselineTargetPort = 8080,
  changedClosingPayload = false,
  restored = false,
  version = "v4.2.3",
} = {}) {
  const selectedRevision = restored ? 16 : 15;
  const image = restored ? "controller:stable" : "controller:upgraded";
  const template = { metadata: { labels: selector }, spec: { containers: [{ name: "controller", image }] } };
  const status = { observedGeneration: 3, replicas: 1, availableReplicas: 1, readyReplicas: 1 };
  const revision = { "deployment.kubernetes.io/revision": restored ? "13" : "12" };
  const deployment = {
    apiVersion: "apps/v1",
    kind: "Deployment",
    metadata: {
      name: controllerName,
      namespace,
      uid: "deployment",
      generation: 3,
      annotations: {
        ...ownership,
        ...revision,
        ...(restored ? {} : { "chasesets.com/ingress-apply-id": "staging-ingress-200-1" }),
      },
    },
    spec: { replicas: 1, selector: { matchLabels: selector }, template, strategy, ...liveRollout },
    status: { ...status, updatedReplicas: 1 },
  };
  const owner = (kind, name, ownerUID) => [{ apiVersion: "apps/v1", kind, name, uid: ownerUID, controller: true }];
  const labels = { ...selector, "pod-template-hash": restored ? "old" : "new" };
  const replicasets = {
    items: [
      {
        apiVersion: "apps/v1",
        kind: "ReplicaSet",
        metadata: {
          name: "rs",
          namespace,
          uid: "rs",
          generation: 3,
          annotations: revision,
          ownerReferences: owner("Deployment", controllerName, "deployment"),
        },
        spec: { replicas: 1, selector: { matchLabels: labels }, template: { ...template, metadata: { labels } } },
        status,
      },
    ],
  };
  const pods = {
    items: [
      {
        apiVersion: "v1",
        kind: "Pod",
        metadata: {
          name: "pod",
          namespace,
          uid: "pod",
          labels,
          ownerReferences: owner("ReplicaSet", "rs", wrongOwner ? "foreign" : "rs"),
        },
        spec: template.spec,
        status: {
          phase: "Running",
          conditions: [{ type: "Ready", status: "True" }],
          containerStatuses: [{ name: "controller", image, imageID: "synthetic-runtime", ready: true }],
        },
      },
    ],
  };
  const service = {
    apiVersion: "v1",
    kind: "Service",
    metadata: {
      name: controllerName,
      namespace,
      uid: "service",
      annotations: {
        ...ownership,
        "service.beta.kubernetes.io/do-loadbalancer-name": "chase-sets-staging-doks-ingress",
        "service.beta.kubernetes.io/do-loadbalancer-type": "REGIONAL_NETWORK",
        "service.beta.kubernetes.io/do-loadbalancer-size-unit": "1",
      },
    },
    spec: {
      selector,
      type: "LoadBalancer",
      externalTrafficPolicy: "Local",
      clusterIP: "10.0.0.1",
      publishNotReadyAddresses,
      ports: [
        { name: "http", port: 80, protocol: "TCP", targetPort: liveTargetPort, nodePort: 31080 },
        { name: "https", port: 443, protocol: "TCP", targetPort: "https", nodePort: 31443 },
      ],
    },
    status: { loadBalancer: { ingress: [{ ip: "192.0.2.1" }] } },
  };
  const live = {
    name: namespace,
    namespace,
    revision: String(selectedRevision),
    status: "deployed",
    chart: restored ? "ingress-nginx-4.11.3" : "ingress-nginx-4.15.1",
    app_version: restored ? "1.11.3" : "1.15.1",
  };
  const calls = [];
  let clusters = 0;
  let histories = 0;
  let services = 0;
  let releaseReads = 0;
  const run = (tool, args) => {
    calls.push([tool, ...args]);
    assert(args.includes(context));
    const json = JSON.stringify;
    if (tool === "helm") {
      switch (args[0]) {
        case "version":
          return version;
        case "list":
          assert(args.includes("^ingress-nginx$"));
          assert.equal(args.includes("--all"), version.startsWith("v3."));
          return json([live]);
        case "history":
          assert(args.includes("--max"));
          return json([
            {
              ...live,
              description:
                ++histories === 2 && changedEnd ? "Rollback to 13" : restored ? "Rollback to 14" : "Upgrade complete",
            },
          ]);
        default:
          assert.fail("unapproved Helm operation");
      }
    }
    assert.equal(tool, "kubectl");
    assert.equal(args[4], "get");
    return json(
      {
        namespace: () => ({
          apiVersion: "v1",
          kind: "Namespace",
          metadata: { name: "kube-system", uid: ++clusters === 1 && wrongCluster ? "foreign" : clusterUID },
          status: { phase: "Active" },
        }),
        deployment: () => deployment,
        secret: () => {
          const how = Number(/^sh\.helm\.release\.v1\.ingress-nginx\.v([0-9]+)$/u.exec(args[6])?.[1]);
          assert([14, selectedRevision].includes(how));
          const active = how === selectedRevision;
          const manifestDeployment = structuredClone(deployment);
          manifestDeployment.spec = {
            replicas: 1,
            selector: { matchLabels: selector },
            template: structuredClone(template),
            ...storedRollout,
          };
          if (!active || wrongManifest)
            manifestDeployment.spec.template.spec.containers[0].image = "controller:baseline";
          const targetPort = active ? (changedClosingPayload && releaseReads >= 2 ? 8081 : 8080) : baselineTargetPort;
          releaseReads++;
          const manifest = `${json(manifestDeployment)}\n---\n${json({
            kind: "Service",
            spec: { ports: [{ port: 80, targetPort }] },
          })}`;
          return helmReleaseSecret(how, manifest, { status: active ? "deployed" : "superseded" });
        },
        replicasets: () => replicasets,
        pods: () => pods,
        service: () => {
          if (++services !== 2) return service;
          if (changedService) return { ...service, metadata: { ...service.metadata, uid: "replaced" } };
          if (nullClosingReadiness) return { ...service, spec: { ...service.spec, publishNotReadyAddresses: null } };
          return service;
        },
      }[args[5]](),
    );
  };
  return {
    input: {
      context,
      clusterUID,
      currentRevision: selectedRevision,
      baselineRevision: restored ? undefined : 14,
      reconciled,
      run,
      reduce,
    },
    calls,
  };
}

test("actual pinned reducers capture pre-rollback proof without a write", () => {
  for (const version of ["v3.19.4", "v4.2.3"]) {
    const { input, calls } = fixture({ version });
    const result = captureIngressRollback(input);
    assert.equal(result.history[0].revision, 15);
    assert.equal(result.controller.manifestComparableDigest, result.currentManifestDigest);
    assert.notEqual(result.baselineManifestDigest, result.currentManifestDigest);
    assert.equal(result.service.uid, "service");
    assert.equal(result.clusterUID, clusterUID);
    assert.equal(calls.filter((c) => c[0] === "kubectl" && c[6] === "secret").length, 4);
    assert.equal(calls.filter((c) => c[0] === "kubectl" && c[6] === "namespace").length, 2);
  }
});

test("restoration captures a single manifest and the observed rollback target", () => {
  const { input, calls } = fixture({ restored: true });
  const result = captureIngressRollback(input);
  assert.equal(result.history[0].rollbackTo, 14);
  assert(!Object.hasOwn(result, "baselineManifestDigest"));
  assert.equal(calls.filter((c) => c[0] === "kubectl" && c[6] === "secret").length, 2);
});

test("the actual staged capture binds predecessor Service targetPort beyond the Pod template", () => {
  const baseline = captureIngressRollback(fixture().input);
  const drifted = captureIngressRollback(fixture({ baselineTargetPort: 8081 }).input);
  assert.equal(drifted.baselineManifestDigest, baseline.baselineManifestDigest);
  assert.notEqual(drifted.baselinePayloadDigest, baseline.baselinePayloadDigest);
  assert.equal(drifted.currentPayloadDigest, baseline.currentPayloadDigest);
});

test("the actual reducers retain live Service targetPort and Deployment strategy independently of image and template", () => {
  const base = captureIngressRollback(fixture().input);
  const rerouted = captureIngressRollback(fixture({ liveTargetPort: 8081 }).input);
  const recreated = captureIngressRollback(fixture({ strategy: { type: "Recreate" } }).input);
  assert.equal(base.service.routing.ports[0].targetPort, 8080);
  assert.equal(rerouted.service.routing.ports[0].targetPort, 8081);
  assert.equal(rerouted.service.uid, base.service.uid);
  assert.equal(recreated.controller.rolloutPolicy.type, "Recreate");
  assert.equal(recreated.controller.manifestComparableDigest, base.controller.manifestComparableDigest);
  assert.equal(recreated.currentPayloadDigest, base.currentPayloadDigest);
});

test("omitted and explicit Kubernetes rollout defaults compare the same", () => {
  const base = captureIngressRollback(fixture().input);
  const explicit = captureIngressRollback(
    fixture({
      strategy: { type: "RollingUpdate", rollingUpdate: { maxSurge: "25%", maxUnavailable: "25%" } },
    }).input,
  );
  assert.deepEqual(explicit.controller.rolloutPolicy, base.controller.rolloutPolicy);
});

test("recovery derives expected policy from the stored Helm revision, not the live Deployment", () => {
  const storedRollout = {
    strategy: { type: "RollingUpdate", rollingUpdate: { maxSurge: 1, maxUnavailable: "10%" } },
    minReadySeconds: 4,
    progressDeadlineSeconds: 300,
    revisionHistoryLimit: 2,
  };
  for (const rollout of [{}, storedRollout, { strategy: { type: "Recreate" } }]) {
    const observed = captureIngressRollback(
      fixture({ reconciled: true, storedRollout: rollout, liveRollout: rollout }).input,
    );
    assert.deepEqual(observed.currentManifestRolloutPolicy, observed.controller.rolloutPolicy);
    const paused = captureIngressRollback(
      fixture({ reconciled: true, storedRollout: rollout, liveRollout: { ...rollout, paused: true } }).input,
    );
    assert.equal(paused.currentManifestDigest, observed.currentManifestDigest);
    assert.equal(paused.currentPayloadDigest, observed.currentPayloadDigest);
    assert.deepEqual(paused.currentManifestRolloutPolicy, observed.controller.rolloutPolicy);
    assert.deepEqual(paused.controller.rolloutPolicy, { ...observed.controller.rolloutPolicy, paused: true });
  }
});

test("malformed Helm rollout policy refuses reconciliation without changing the ordinary capture", () => {
  const options = { storedRollout: { paused: "false" } };
  assert.doesNotThrow(() => captureIngressRollback(fixture(options).input));
  assert.throws(() => captureIngressRollback(fixture({ ...options, reconciled: true }).input));
});

test("the actual reducer binds endpoint readiness and normalizes the Kubernetes default", () => {
  const omitted = captureIngressRollback(fixture().input).service;
  const explicit = captureIngressRollback(fixture({ publishNotReadyAddresses: false }).input).service;
  const routesToUnready = captureIngressRollback(fixture({ publishNotReadyAddresses: true }).input).service;
  assert.deepEqual(explicit, omitted);
  assert.equal(omitted.routing.publishNotReadyAddresses, false);
  assert.deepEqual(routesToUnready, {
    ...omitted,
    routing: { ...omitted.routing, publishNotReadyAddresses: true },
  });
});

for (const options of [
  { wrongCluster: true },
  { changedEnd: true },
  { changedService: true },
  { wrongOwner: true },
  { wrongManifest: true },
  { changedClosingPayload: true },
  { liveTargetPort: 0 },
  { publishNotReadyAddresses: "false" },
  { publishNotReadyAddresses: null },
  { nullClosingReadiness: true },
  { strategy: { type: "Recreate", rollingUpdate: {} } },
  { strategy: { type: false } },
]) {
  test(`refuses ${Object.keys(options)[0]}`, () => {
    const { input, calls } = fixture(options);
    assert.throws(() => captureIngressRollback(input));
    if (options.wrongCluster) assert.equal(calls.length, 1);
  });
}

test("refuses a production or malformed context and non-adjacent revisions before process calls", () => {
  for (const patch of [
    { context: "production-chase-sets-staging" },
    { context: "--chase-sets-staging;cmd" },
    { baselineRevision: 9 },
  ]) {
    const { input, calls } = fixture();
    assert.throws(() => captureIngressRollback({ ...input, ...patch }));
    assert.equal(calls.length, 0);
  }
});
