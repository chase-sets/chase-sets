import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import { test } from "vitest";
import { parse } from "yaml";
import { pinned } from "../../doks-cluster-addons.mjs";
import { captureStagingIngressMaintenanceCommand } from "../../doks-capture-staging-maintenance-receipt.mjs";
import { stagingIngressHelmReceipt } from "../../staging-ingress-helm-payload.mjs";
import { exactReducers } from "../../staging-ingress-rollback-capture.mjs";
import {
  stagingIngressEvidenceFiles,
  stagingIngressEvidenceMaxBytes,
} from "../../staging-ingress-rollback-evidence.mjs";
import { stagingIngressTransitionFixture } from "../../staging-ingress-rollback-evidence.test-support.mjs";
import { syntheticObject, syntheticProductionArgoDeployment } from "./direct-health.test-support.mjs";
import { helmChartDigest } from "./chart-content.mjs";
import * as readback from "./readback.mjs";
import { createDoksStagingIngressReceipt } from "./staging-ingress-receipt.mjs";

const markerKey = "chasesets.com/ingress-apply-id";
const time = "2026-12-05T10:00:00Z";
const archivePin = "0fa89dcaf2878a18a9aabd3c43d36394cc672e13c526dbd72f65a73c36b58cef";
const ingressSelector = {
  "app.kubernetes.io/name": "ingress-nginx",
  "app.kubernetes.io/instance": "ingress-nginx",
  "app.kubernetes.io/component": "controller",
};

function storedSecret({ name, namespace, revision }, chart, config, manifest = "", status = "deployed") {
  const encoded = gzipSync(
    JSON.stringify({
      name,
      namespace,
      version: revision,
      info: { status },
      chart,
      config,
      manifest,
    }),
  ).toString("base64");
  return {
    apiVersion: "v1",
    kind: "Secret",
    type: "helm.sh/release.v1",
    metadata: {
      name: `sh.helm.release.v1.${name}.v${revision}`,
      namespace,
      labels: { name, owner: "helm", status, version: String(revision) },
    },
    data: { release: Buffer.from(encoded).toString("base64") },
  };
}

function fixture({
  environment = "staging",
  restore = false,
  reconciled = false,
  baselineMarker = null,
  argoRolloutsEnabled = true,
  productionUID = "11111111-2222-4333-8444-555555555555",
  kubeconfig: snapshot,
} = {}) {
  const { binding, artifacts, current: applied, restored } = stagingIngressTransitionFixture();
  const stage = environment === "staging";
  const kubeContext = stage ? binding.context : "fixture-production";
  const clusterUID = stage ? binding.clusterUID : productionUID;
  const kubeconfig = snapshot ?? path.resolve(`synthetic-${clusterUID}.kubeconfig`);
  const inputs = [];
  const calls = [];
  const readbackMarker = stage ? (restore ? baselineMarker : artifacts.transition.applyId) : null;
  const review = {
    version: "4.11.3",
    appVersion: "1.11.3",
    values: {
      controller: { ...(baselineMarker === null ? {} : { annotations: { [markerKey]: baselineMarker } }) },
      historical: "reviewed baseline, not the installed record",
    },
  };
  if (restore) {
    artifacts.beforePod.applyId = baselineMarker;
    restored.controller.applyId = baselineMarker;
  }
  for (const capture of [applied.controller, artifacts.afterPod])
    capture.declaredImage = pinned.ingressNginx.controllerImage;

  function ingressDeployment(capture) {
    const object = syntheticProductionArgoDeployment();
    object.metadata.name = "ingress-nginx-controller";
    object.metadata.namespace = "ingress-nginx";
    object.metadata.uid = capture?.deploymentUID ?? object.metadata.uid;
    object.spec.replicas = 1;
    for (const field of ["replicas", "updatedReplicas", "readyReplicas", "availableReplicas"]) object.status[field] = 1;
    object.metadata.annotations = {
      "meta.helm.sh/release-name": "ingress-nginx",
      "meta.helm.sh/release-namespace": "ingress-nginx",
      ...(capture && { "deployment.kubernetes.io/revision": String(capture.revision) }),
      ...(capture?.applyId && { [markerKey]: capture.applyId }),
    };
    object.spec.selector = { matchLabels: ingressSelector };
    object.spec.template.metadata = { labels: ingressSelector };
    object.spec.template.spec.containers = [
      { name: "controller", image: capture?.declaredImage ?? pinned.ingressNginx.controllerImage },
    ];
    return object;
  }

  const loadValues = (pin) => parse(readFileSync(pin.valuesFile, "utf8"));
  const ingress = loadValues(pinned.ingressNginx);
  ingress.defaultBackend = { enabled: true };
  ingress.controller.service.annotations["service.beta.kubernetes.io/do-loadbalancer-name"] =
    `chase-sets-${environment}-doks-ingress`;
  if (stage) ingress.controller.annotations = { [markerKey]: artifacts.transition.applyId };
  const slots = [
    ["ingress-nginx", "ingress-nginx", "4.15.1", "1.15.1", ingress],
    ["cert-manager", "cert-manager", "v1.16.2", "v1.16.2", loadValues(pinned.certManager)],
    [
      "chase-sets-doks-ingress",
      "cert-manager",
      "0.1.0",
      "0.1.0",
      {
        clusterIssuers: {
          production: { dns01: { enabled: true, dnsZones: [stage ? "preview.chasesets.com" : "chasesets.com"] } },
        },
        ...(stage && { previewWildcardCertificate: { enabled: true } }),
      },
    ],
    ...(!stage ? [["argo-rollouts", "argo-rollouts", "2.41.0", "v1.9.0", loadValues(pinned.argoRollouts)]] : []),
  ];
  if (restore) slots[0].splice(2, 3, review.version, review.appVersion, review.values);
  const releases = new Map(
    slots.map(([name, namespace, version, appVersion, values], i) => [
      name,
      {
        metadata: {
          name,
          namespace,
          chart: name,
          version,
          appVersion,
          status: "deployed",
          revision: i ? 40 + i : restore ? 16 : 15,
          deployedAt: time,
        },
        values: structuredClone(values),
        history: null,
      },
    ]),
  );
  for (const row of releases.values()) {
    const { chart, version, revision, appVersion, name } = row.metadata;
    row.history = {
      chart: `${chart}-${version}`,
      revision,
      app_version: appVersion,
      status: "deployed",
      updated: time,
      description: restore && name === "ingress-nginx" ? "Rollback to 14" : "Upgrade complete",
    };
    row.chart = {
      metadata: { name: chart, version, appVersion },
      templates: [{ name: "templates/synthetic.yaml", data: "YQ==" }],
    };
    row.storedValues = structuredClone(row.values);
  }
  const ingressRow = releases.get("ingress-nginx");
  const baselineMeta = { ...ingressRow.metadata, revision: 14, version: review.version, appVersion: review.appVersion };
  const baselineChart = {
    ...ingressRow.chart,
    metadata: { name: "ingress-nginx", version: review.version, appVersion: review.appVersion },
  };
  const baselineManifest = JSON.stringify(ingressDeployment(artifacts.beforePod));
  const appliedManifest = JSON.stringify(ingressDeployment(applied.controller));
  const baseline = storedSecret(baselineMeta, baselineChart, review.values, baselineManifest, "superseded");
  const appliedChart = {
    ...ingressRow.chart,
    metadata: { name: "ingress-nginx", version: "4.15.1", appVersion: "1.15.1" },
  };
  const appliedSecret = storedSecret({ ...ingressRow.metadata, revision: 15 }, appliedChart, ingress, appliedManifest);
  if (stage) {
    const old = stagingIngressHelmReceipt(JSON.stringify(baseline), 14);
    const next = stagingIngressHelmReceipt(JSON.stringify(appliedSecret), 15);
    Object.assign(artifacts.baseline, { digest: old.digest, payloadDigest: old.payloadDigest });
    Object.assign(artifacts.success.attemptedTemplate, { digest: next.digest, payloadDigest: next.payloadDigest });
    Object.assign(applied, {
      baselineManifestDigest: old.digest,
      baselinePayloadDigest: old.payloadDigest,
      currentManifestDigest: next.digest,
      currentPayloadDigest: next.payloadDigest,
    });
    Object.assign(restored, { currentManifestDigest: old.digest, currentPayloadDigest: old.payloadDigest });
    artifacts.beforePod.manifestComparableDigest = restored.controller.manifestComparableDigest = old.digest;
    artifacts.afterPod.manifestComparableDigest = applied.controller.manifestComparableDigest = next.digest;
    if (reconciled) {
      artifacts.afterPod = null;
      Object.assign(artifacts.success, { result: "unverified", reason: "rollout-evidence-unverified" });
      applied.currentManifestRolloutPolicy = structuredClone(applied.controller.rolloutPolicy);
      const [pod] = applied.controller.pods;
      pod.image = `sha256:${"9".repeat(64)}`;
      const [repository, digest] = pinned.ingressNginx.controllerImage.split("@");
      pod.imageID = `${repository.replace(/:[^:]+$/u, "")}@${digest}`;
      artifacts.controllerDiagnostics = [
        {
          pod: pod.pod,
          image: pod.image,
          imageID: pod.imageID,
          podReady: true,
          controllerReady: true,
          declaredImage: applied.controller.declaredImage,
        },
      ];
    }
  }
  const reviewedChartDigests = new Map([...releases].map(([name, entry]) => [name, helmChartDigest(entry.chart)]));
  ingressRow.manifest = stage ? (restore ? baselineManifest : appliedManifest) : "";
  const renderSlots = slots.filter(([name]) => !(restore && name === "ingress-nginx"));
  const opts = {
    environment,
    kubeContext,
    clusterUID,
    argoRolloutsEnabled,
    ...(stage && {
      stagingIngress: {
        binding,
        artifacts,
        applied,
        ...(restore && { restored, reviewedBaseline: review, reconciled }),
      },
    }),
    async renderHelm(args) {
      assert.equal(args[0], "template");
      assert.equal(args[1], "doks-values-probe");
      assert.deepEqual(args.slice(-2), ["--show-only", "templates/values.tpl"]);
      const [name, , , , values] = renderSlots[inputs.length];
      inputs.push({ name, args });
      return `---\n# Source: doks-values-probe/templates/values.tpl\n${JSON.stringify({
        apiVersion: "v1",
        kind: "ConfigMap",
        metadata: { name: "doks-values-probe" },
        data: { "values.json": JSON.stringify(values) },
      })}\n`;
    },
    async readHelm(args) {
      calls.push(["helm", ...args]);
      const [verb, action, release] = args;
      const row = releases.get(verb === "history" ? action : release);
      assert.ok(row);
      assert.deepEqual(args.slice(-5), [
        "--namespace",
        row.metadata.namespace,
        `--kube-context=${kubeContext}`,
        "--output",
        "json",
      ]);
      if (verb === "history") {
        assert.deepEqual(args.slice(2, 4), ["--max", "1"]);
        return JSON.stringify([row.history]);
      }
      assert.equal(verb, "get");
      if (action === "metadata") return JSON.stringify(row.metadata);
      assert.equal(action, "values");
      assert.deepEqual(args.slice(3, 5), ["--revision", String(row.metadata.revision)]);
      return JSON.stringify(row.values);
    },
    async readKubectl(args) {
      calls.push(["kubectl", ...args]);
      const [verb, kind, name, ...scope] = args;
      assert.equal(verb, "get");
      assert.deepEqual(scope.slice(0, 3), [`--context=${kubeContext}`, "--request-timeout=15s", "--output=json"]);
      if (kind === "namespace") {
        assert.equal(name, "kube-system");
        return JSON.stringify({
          apiVersion: "v1",
          kind: "Namespace",
          metadata: { name, uid: clusterUID },
          status: { phase: "Active" },
        });
      }
      if (kind === "secret") {
        if (name === baseline.metadata.name) return JSON.stringify(baseline);
        for (const row of releases.values()) {
          const secret = storedSecret(row.metadata, row.chart, row.storedValues, row.manifest);
          if (secret.metadata.name === name) return JSON.stringify(secret);
        }
        assert.fail("No synthetic Secret at requested revision");
      }
      if (name === "ingress-nginx-controller") {
        return JSON.stringify(ingressDeployment(stage ? (restore ? restored : applied).controller : undefined));
      }
      const object =
        !stage && name === "argo-rollouts" ? syntheticProductionArgoDeployment() : syntheticObject(kind, name);
      if (name === "keda-operator") object.metadata.labels = { "app.kubernetes.io/managed-by": "Helm" };
      return JSON.stringify(object);
    },
  };
  const connection = {
    kubeContext,
    clusterUID,
    kubeconfig,
    renderHelm: opts.renderHelm,
    async readLocalChart({ release, archiveSha256 }) {
      if (release === "cert-manager") assert.equal(archiveSha256, archivePin);
      return reviewedChartDigests.get(release);
    },
    run(tool, args, limits) {
      assert.equal(args.at(-1), `--kubeconfig=${kubeconfig}`);
      return (tool === "helm" ? opts.readHelm : opts.readKubectl)(args.slice(0, -1), limits);
    },
  };
  const request = (read, override) => {
    const { readHelm: _helm, readKubectl: _kube, renderHelm: _render, ...request } = opts;
    return read({ ...request, ...override });
  };
  const read = readback.createDoksAddonMaintenanceReadback(connection);
  const reviewedCommit = binding.commit;
  const verify = (override) => request(read, override);
  const capture = (override, reviewedSourceSha = reviewedCommit) =>
    request(createDoksStagingIngressReceipt(connection, reviewedSourceSha), override);
  return { opts, releases, inputs, calls, marker: readbackMarker, verify, capture, connection, baseline };
}

async function workflowFixture(onTestFinished) {
  const dir = mkdtempSync(path.join(tmpdir(), "doks-staging-candidate-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const kubeconfig = path.join(dir, "snapshot.kubeconfig");
  const f = fixture({ kubeconfig });
  const { binding, artifacts, applied } = f.opts.stagingIngress;
  writeFileSync(kubeconfig, "synthetic connection snapshot");
  const env = {
    PATH: process.env.PATH,
    GH_TOKEN: "synthetic-not-for-child-processes",
    HELM_DRIVER: "synthetic-ambient-override",
    GITHUB_ACTIONS: "true",
    GITHUB_REPOSITORY: "chase-sets/chase-sets",
    GITHUB_EVENT_NAME: "workflow_dispatch",
    GITHUB_REF: "refs/heads/main",
    GITHUB_WORKFLOW_REF: artifacts.evidence.workflowRef,
    GITHUB_SHA: binding.commit,
    GITHUB_WORKFLOW_SHA: binding.commit,
    RELEASE_REF: binding.commit,
    GITHUB_RUN_ID: binding.runId,
    GITHUB_RUN_ATTEMPT: binding.runAttempt,
    INGRESS_APPLY_ID: artifacts.transition.applyId,
    INGRESS_NGINX_ONLY: "true",
    PREFLIGHT_ONLY: "false",
    INGRESS_RESTORE_MODE: "false",
    KUBE_CONTEXT: binding.context,
    KUBECONFIG: kubeconfig,
    KUBE_SYSTEM_UID: binding.clusterUID,
    DOKS_CLUSTER_IDENTITY: binding.clusterUID,
    DOKS_ARGO_ROLLOUTS_ENABLED: "true",
    DOKS_CERT_MANAGER_ARCHIVE: path.join(dir, "cert-manager-v1.16.2.tgz"),
    EVIDENCE_DIR: dir,
  };
  const { commit: _commit, context: _context, clusterUID: _clusterUID, ...evidence } = artifacts.evidence;
  artifacts.evidence = {
    ...evidence,
    jobStartedAt: time,
    plannerStartedAt: time,
    endedAt: time,
    plannerStep: { ...evidence.plannerStep, name: "Apply staging cluster add-ons" },
  };
  const capture = applied.controller;
  const kubeArgs = (kind, name) => [
    "get",
    kind,
    name,
    `--context=${binding.context}`,
    "--request-timeout=15s",
    "--output=json",
  ];
  const deployment = JSON.parse(await f.opts.readKubectl(kubeArgs("deployment.apps", "ingress-nginx-controller")));
  const namespace = "ingress-nginx";
  const labels = { ...ingressSelector, "pod-template-hash": capture.templateHash };
  const ownership = (kind, name, uid) => [{ apiVersion: "apps/v1", kind, name, uid, controller: true }];
  const replicaSets = {
    items: [
      {
        apiVersion: "apps/v1",
        kind: "ReplicaSet",
        metadata: {
          name: "controller-replicaset",
          namespace,
          uid: capture.replicaSetUID,
          generation: deployment.metadata.generation,
          annotations: { "deployment.kubernetes.io/revision": String(capture.revision) },
          ownerReferences: ownership("Deployment", deployment.metadata.name, deployment.metadata.uid),
        },
        spec: {
          replicas: 1,
          selector: { matchLabels: labels },
          template: { ...deployment.spec.template, metadata: { labels } },
        },
        status: deployment.status,
      },
    ],
  };
  const pods = {
    items: capture.pods.map((pod) => ({
      apiVersion: "v1",
      kind: "Pod",
      metadata: {
        name: pod.pod,
        uid: pod.uid,
        namespace,
        labels,
        ownerReferences: ownership("ReplicaSet", "controller-replicaset", capture.replicaSetUID),
      },
      spec: deployment.spec.template.spec,
      status: {
        phase: "Running",
        conditions: [{ type: "Ready", status: "True" }],
        containerStatuses: [
          {
            name: "controller",
            image: capture.declaredImage,
            imageID: `containerd://sha256:${"a".repeat(64)}`,
            ready: true,
          },
        ],
      },
    })),
  };
  const service = {
    apiVersion: "v1",
    kind: "Service",
    metadata: {
      name: "ingress-nginx-controller",
      namespace,
      uid: applied.service.uid,
      annotations: {
        "meta.helm.sh/release-name": namespace,
        "meta.helm.sh/release-namespace": namespace,
        "service.beta.kubernetes.io/do-loadbalancer-name": "chase-sets-staging-doks-ingress",
        "service.beta.kubernetes.io/do-loadbalancer-type": "REGIONAL_NETWORK",
        "service.beta.kubernetes.io/do-loadbalancer-size-unit": "1",
      },
    },
    spec: {
      type: "LoadBalancer",
      externalTrafficPolicy: "Local",
      selector: ingressSelector,
      clusterIP: applied.service.clusterIP,
      ports: applied.service.routing.ports,
    },
    status: { loadBalancer: { ingress: [{ ip: applied.service.loadBalancerIPv4 }] } },
  };
  const json = JSON.stringify;
  const reduce = exactReducers(fileURLToPath(new URL("../../../", import.meta.url)), (tool, args, input) =>
    execFileSync(tool, args, { input, encoding: "utf8", timeout: 15_000 }),
  );
  artifacts.afterPod = reduce("controller", [json(deployment), json(replicaSets), json(pods)]);
  artifacts.beforeService = artifacts.afterService = reduce("service", json(service));
  const history = artifacts.afterHistory.map((row) => ({ ...row, description: "Upgrade complete" }));
  const { metadata, chart, storedValues, manifest } = f.releases.get(namespace);
  const byKind = {
    namespace: json({
      apiVersion: "v1",
      kind: "Namespace",
      metadata: { name: "kube-system", uid: binding.clusterUID },
      status: { phase: "Active" },
    }),
    deployment: json(deployment),
    replicasets: json(replicaSets),
    pods: json(pods),
  };
  const clusterReads = [];
  const renderCalls = [];
  const write = (key, value) => writeFileSync(path.join(dir, stagingIngressEvidenceFiles[key]), json(value));
  for (const [key, value] of Object.entries(artifacts)) write(key, value);
  const result = ({ runtime = {}, head = binding.commit, currentService = service, currentUID } = {}) =>
    captureStagingIngressMaintenanceCommand({
      env: { ...env, ...runtime },
      executeSync(tool, args, options) {
        assert.equal(options.env.GH_TOKEN, undefined);
        assert.equal(options.env.HELM_DRIVER, undefined);
        assert.equal(options.env.KUBECONFIG, undefined);
        if (tool === "git") {
          assert.deepEqual(args, ["rev-parse", "HEAD"]);
          return head;
        }
        if (tool === "jq" || tool === process.execPath) {
          assert.ok(options.input);
          return execFileSync(tool, args, {
            ...options,
            env: {
              ...options.env,
              ...(process.env.NODE_OPTIONS && { NODE_OPTIONS: process.env.NODE_OPTIONS }),
            },
          });
        }
        clusterReads.push([tool, ...args]);
        assert.equal(args.at(-1), `--kubeconfig=${kubeconfig}`);
        assert.ok(args.includes(binding.context));
        if (tool === "helm") {
          if (args[0] === "version") return "v4.2.3";
          if (args[0] === "list") return json([{ ...history.at(-1), name: namespace, namespace }]);
          assert.equal(args[0], "history");
          return json(history);
        }
        assert.equal(tool, "kubectl");
        assert.equal(args[4], "get");
        if (args[5] === "namespace" && currentUID) {
          const object = JSON.parse(byKind.namespace);
          object.metadata.uid = currentUID;
          return json(object);
        }
        if (args[5] === "service") return json(currentService);
        if (args[5] === "secret") {
          if (args[6] === f.baseline.metadata.name) return json(f.baseline);
          assert.equal(args[6], "sh.helm.release.v1.ingress-nginx.v15");
          return json(storedSecret(metadata, chart, storedValues, manifest));
        }
        return byKind[args[5]];
      },
      async execute(tool, args, options) {
        assert.equal(options.env.GH_TOKEN, undefined);
        assert.equal(options.env.HELM_DRIVER, undefined);
        assert.equal(options.env.KUBECONFIG, undefined);
        if (tool === "helm" && args[0] === "template") {
          assert.ok(!args.some((arg) => arg.startsWith("--kube")));
          renderCalls.push(args);
          return { stdout: await f.connection.renderHelm(args, options) };
        }
        clusterReads.push([tool, ...args]);
        assert.equal(args.at(-1), `--kubeconfig=${kubeconfig}`);
        const stdout = await f.connection.run(tool, args, options);
        return { stdout };
      },
      readLocalChart: f.connection.readLocalChart,
    });
  return { env, artifacts, service, result, clusterReads, renderCalls, write };
}

test("the staging workflow entry emits a candidate after reduced capture and fixed readback", async ({
  onTestFinished,
}) => {
  const f = await workflowFixture(onTestFinished);
  const value = await f.result();
  assert.equal(value.status, "candidate");
  assert.deepEqual(value.receipt.source, { commit: f.env.GITHUB_SHA, runId: "200", attempt: "1" });
  assert.equal(value.receipt.ingress.applyId, f.env.INGRESS_APPLY_ID);
  assert.equal(value.receipt.clusterUID, f.env.DOKS_CLUSTER_IDENTITY);
  assert.equal(value.receipt.helmDeployments.length, 3);
  assert.equal(f.renderCalls.length, 3);
  assert.equal(f.clusterReads.filter(([, ...args]) => args.includes("kube-system")).length, 4);
  assert.ok(Buffer.byteLength(JSON.stringify(value.receipt)) <= 2048);
});

test("the workflow entry refuses wrong source, attempt, target and non-forward or unbounded companions before a cluster read", async ({
  onTestFinished,
}) => {
  const f = await workflowFixture(onTestFinished);
  for (const change of [
    { head: "b".repeat(40) },
    { runtime: { GITHUB_WORKFLOW_REF: "synthetic-other-workflow" } },
    { runtime: { GITHUB_RUN_ATTEMPT: "2" } },
    { runtime: { GITHUB_RUN_ATTEMPT: "2", INGRESS_APPLY_ID: "staging-ingress-200-2" } },
    { runtime: { RELEASE_REF: "b".repeat(40) } },
    { runtime: { DOKS_CLUSTER_IDENTITY: "11111111-2222-4333-8444-555555555555" } },
    { runtime: { KUBE_CONTEXT: "do-nyc3-chase-sets-staging-other" } },
    { runtime: { INGRESS_RESTORE_MODE: "true" } },
    { runtime: { PREFLIGHT_ONLY: "true" } },
  ]) {
    assert.equal((await f.result(change)).status, "unknown", JSON.stringify(change));
  }
  for (const [key, value] of [
    ["evidence", { ...f.artifacts.evidence, checkedOutSha: "b".repeat(40) }],
    ["evidence", { ...f.artifacts.evidence, plannerStep: { ...f.artifacts.evidence.plannerStep, outcome: "failure" } }],
    ["transition", { ...f.artifacts.transition, result: "verified-template-rollback" }],
    ["success", { ...f.artifacts.success, result: "unverified" }],
    ["beforeService", { ...f.artifacts.beforeService, uid: "different-service" }],
    ["beforeService", "x".repeat(stagingIngressEvidenceMaxBytes)],
  ]) {
    f.write(key, value);
    assert.equal((await f.result()).reason, "receipt-capture-evidence-unverified", key);
    f.write(key, f.artifacts[key]);
  }
  assert.deepEqual(f.clusterReads, []);
  assert.deepEqual(f.renderCalls, []);
});

test("the workflow entry does not accept a captured cluster or service that drifted from the workflow", async ({
  onTestFinished,
}) => {
  const f = await workflowFixture(onTestFinished);
  for (const change of [
    { currentUID: "11111111-2222-4333-8444-555555555555" },
    { currentService: { ...f.service, metadata: { ...f.service.metadata, uid: "different-service" } } },
  ]) {
    assert.equal((await f.result(change)).status, "unknown");
  }
  assert.ok(f.clusterReads.length > 0);
  assert.deepEqual(f.renderCalls, []);
});

test("staging ingress receipt round trips an actual verified fixture as candidate evidence only", async () => {
  const f = fixture();
  const cert = f.releases.get("cert-manager");
  cert.metadata.deployedAt = "2026-12-05T04:00:00-06:00";
  const stagingIngress = JSON.parse(JSON.stringify(f.opts.stagingIngress));
  const { binding, artifacts, applied } = stagingIngress;
  const candidate = await f.capture({ stagingIngress });
  assert.equal(candidate.status, "candidate", JSON.stringify(candidate));
  const wire = JSON.stringify(candidate.receipt);
  assert.ok(Buffer.byteLength(wire) <= 2048);
  assert.deepEqual(JSON.parse(wire), {
    schema: "doks-staging-ingress-receipt-candidate/v1",
    environment: "staging",
    kubeContext: binding.context,
    clusterUID: binding.clusterUID,
    argoRolloutsEnabled: true,
    source: { commit: binding.commit, runId: binding.runId, attempt: binding.runAttempt },
    ingress: {
      kind: "apply",
      revision: 15,
      applyId: artifacts.transition.applyId,
      payloadDigest: applied.currentPayloadDigest,
      manifestDigest: applied.currentManifestDigest,
    },
    helmDeployments: [
      { release: "ingress-nginx", namespace: "ingress-nginx", revision: 15, deployedAt: "2026-12-05T10:00:00.000Z" },
      { release: "cert-manager", namespace: "cert-manager", revision: 41, deployedAt: "2026-12-05T10:00:00.000Z" },
      {
        release: "chase-sets-doks-ingress",
        namespace: "cert-manager",
        revision: 42,
        deployedAt: "2026-12-05T10:00:00.000Z",
      },
    ],
  });
  const calls = f.calls.length;
  const capture = createDoksStagingIngressReceipt(f.connection, binding.commit);
  assert.equal((await capture(JSON.parse(wire))).reason, "staging-receipt-source-mismatch");
  assert.equal(f.calls.length, calls, "candidate JSON cannot stand in for fresh readback");
});

test("staging ingress receipt refuses wrong target, unreviewed source and invalid apply evidence", async () => {
  for (const [options, alter, reason] of [
    [{ environment: "production" }, () => {}, "staging-receipt-target-invalid"],
    [{}, (f) => (f.opts.clusterUID = "11111111-2222-4333-8444-555555555555"), "invalid-maintenance-target"],
    [{}, (f) => (f.opts.stagingIngress.binding.commit = "f".repeat(40)), "staging-receipt-source-mismatch"],
    [{}, (f) => (f.opts.stagingIngress.artifacts.success = null), "staging-transition-unverified"],
    [{}, (f) => (f.opts.stagingIngress.applied.currentPayloadDigest = "0".repeat(64)), "staging-transition-unverified"],
    [
      {},
      (f) => (f.opts.stagingIngress.artifacts.evidence.plannerStep.outcome = "failure"),
      "staging-transition-unverified",
    ],
    [{ reconciled: true }, () => {}, "staging-transition-unverified"],
    [{ restore: true }, () => {}, "staging-receipt-apply-required"],
    [{ restore: true, reconciled: true }, () => {}, "staging-receipt-apply-required"],
  ]) {
    const f = fixture(options);
    alter(f);
    const result = await f.capture();
    assert.equal(result.status, "unknown");
    assert.equal(result.reason, reason);
    assert.equal(Object.hasOwn(result, "receipt"), false);
    assert.deepEqual(f.calls, []);
  }
  const f = fixture();
  assert.throws(() => f.capture({}, "unreviewed"), /Invalid reviewed DOKS maintenance source/u);
});

test("staging ingress receipt cannot turn drift or malformed readback into a candidate", async () => {
  for (const [release, alter, status, reason] of [
    ["ingress-nginx", (row) => (row.metadata.revision += 1), "drift", "transition-revision-mismatch"],
    ["cert-manager", (row) => (row.history.app_version = "synthetic-drift"), "drift", "history-mismatch"],
    ["cert-manager", (row) => (row.metadata.revision = "41"), "unknown", "metadata-unavailable"],
  ]) {
    const f = fixture();
    alter(f.releases.get(release));
    assert.deepEqual(await f.capture(), { status, check: release, reason });
  }
});

test("both protected readbacks use the environment's Helm and controller ownership", async () => {
  for (const environment of ["staging", "production"]) {
    for (const argoRolloutsEnabled of [true, false]) {
      const f = fixture({ environment, argoRolloutsEnabled });
      const result = await f.verify();
      assert.equal(result.status, "verified", JSON.stringify(result));
      assert.equal(result.clusterUID, f.opts.clusterUID);
      assert.equal(result.releases.length, environment === "staging" ? 3 : 4);
      assert.equal(
        result.direct.status,
        environment === "production" && !argoRolloutsEnabled ? "not-required" : "verified",
      );
      assert.equal(
        result.direct.resources.some(({ name }) => name === "argo-rollouts"),
        environment === "staging" && argoRolloutsEnabled,
      );
      assert.equal(
        f.calls.filter(([tool, verb, kind, name]) => tool === "kubectl" && name === "argo-rollouts").length,
        Number(environment === "production" || argoRolloutsEnabled),
      );
      assert.equal(
        result.releases.find(({ release }) => release === "cert-manager").expectedArtifactSha256,
        archivePin,
      );
      assert.ok(
        f.inputs
          .find(({ name }) => name === "chase-sets-doks-ingress")
          .args.includes(
            `clusterIssuers.production.dns01.dnsZones[0]=${environment === "production" ? "chasesets.com" : "preview.chasesets.com"}`,
          ),
      );
    }
  }
});

test("staging restore and reconciled restore bind independently reviewed predecessor values and marker", async () => {
  for (const [baselineMarker, reconciled] of [
    [null, false],
    ["staging-ingress-198-1", false],
    [null, true],
  ]) {
    const f = fixture({ restore: true, baselineMarker, reconciled });
    const result = await f.verify();
    assert.equal(result.status, "verified", JSON.stringify(result));
    assert.equal(result.stagingIngress.baselineRevision, 14);
    assert.equal(result.stagingIngress.revision, 16);
    assert.equal(result.stagingIngress.applyId, baselineMarker);
    assert.equal(result.stagingIngress.source.runId, f.opts.stagingIngress.binding.runId);
    assert.ok(!f.inputs.some(({ name }) => name === "ingress-nginx"));
  }
});

test("refuses superseded, substituted and unreviewed staging inputs", async () => {
  for (const [label, change, expected, restore = false] of [
    [
      "substituted apply marker",
      (f) => {
        f.releases.get("ingress-nginx").values.controller.annotations[markerKey] = "staging-ingress-201-1";
      },
      "values-mismatch",
    ],
    [
      "restored values drift",
      (f) => {
        f.releases.get("ingress-nginx").values.historical = "unrelated drift";
      },
      "values-mismatch",
      true,
    ],
    [
      "restored failed marker",
      (f) => {
        f.releases.get("ingress-nginx").values.controller.annotations = { [markerKey]: "staging-ingress-200-1" };
      },
      "values-mismatch",
      true,
    ],
    [
      "unchanged release identity at unrelated revision",
      (f) => {
        f.releases.get("ingress-nginx").metadata.revision++;
      },
      "transition-revision-mismatch",
    ],
    [
      "unverified restore payload",
      (f) => {
        f.opts.stagingIngress.restored.currentPayloadDigest = "9".repeat(64);
      },
      "staging-transition-unverified",
      true,
    ],
    [
      "unknown baseline marker",
      (f) => {
        delete f.opts.stagingIngress.restored.controller.applyId;
      },
      "staging-transition-unverified",
      true,
    ],
    [
      "missing reviewed baseline values",
      (f) => {
        delete f.opts.stagingIngress.reviewedBaseline;
      },
      "staging-transition-unverified",
      true,
    ],
    [
      "wrong archived cluster",
      (f) => {
        f.opts.stagingIngress.artifacts.evidence.kubeSystemUID = "not-this-cluster";
      },
      "staging-transition-unverified",
    ],
  ]) {
    const f = fixture({ restore });
    change(f);
    const result = await f.verify();
    assert.equal(result.reason, expected, label);
  }
});

test("same-revision Helm metadata and history fields are independent in both environments", async () => {
  for (const environment of ["staging", "production"]) {
    for (const [kind, change, reason] of [
      ["metadata", { appVersion: "v0.0.0" }, "metadata-mismatch"],
      ["history", { chart: "other-chart-v1.16.2" }, "history-mismatch"],
      ["history", { app_version: "v0.0.0" }, "history-mismatch"],
      ["history", { revision: 99 }, "revision-changed"],
    ]) {
      const f = fixture({ environment });
      Object.assign(f.releases.get("cert-manager")[kind], { description: "unchanged", ...change });
      assert.deepEqual(await f.verify(), {
        status: reason === "revision-changed" ? "unknown" : "drift",
        check: "cert-manager",
        reason,
      });
    }
  }
});

test("readback refuses ownership drift, incomplete controller health and a changed cluster", async () => {
  for (const [environment, resource, change, status, reason] of [
    [
      "staging",
      "argo-rollouts",
      (obj) => {
        obj.metadata.annotations = { "meta.helm.sh/release-name": "argo-rollouts" };
      },
      "drift",
      "direct-ownership-mismatch",
    ],
    [
      "production",
      "argo-rollouts",
      (obj) => {
        delete obj.metadata.annotations;
      },
      "drift",
      "deployment-ownership-mismatch",
    ],
    [
      "production",
      "keda-operator",
      () => {
        throw new Error("private provider detail");
      },
      "unknown",
      "resource-unavailable",
    ],
    [
      "production",
      "cert-manager-webhook",
      (obj) => {
        obj.status.readyReplicas = 0;
      },
      "drift",
      "deployment-not-ready",
    ],
    [
      "staging",
      "ingress-nginx-controller",
      (obj) => {
        obj.metadata.annotations[markerKey] = "staging-ingress-201-1";
      },
      "drift",
      "deployment-apply-mismatch",
    ],
    [
      "staging",
      "kube-system",
      (obj) => {
        obj.metadata.uid = "11111111-2222-4333-8444-555555555555";
      },
      "unknown",
      "cluster-identity-mismatch",
    ],
  ]) {
    const f = fixture({ environment });
    const read = f.opts.readKubectl;
    f.opts.readKubectl = async (args, { signal, maxBuffer }) => {
      assert.equal(signal.aborted, false);
      assert.equal(maxBuffer, 2 * 1024 * 1024);
      const obj = JSON.parse(await read(args));
      if (args[2] === resource && (resource !== "kube-system" || f.calls.length > 1)) change(obj);
      return JSON.stringify(obj);
    };
    const result = await f.verify();
    assert.equal(result.status, status, JSON.stringify(result));
    assert.equal(result.reason, reason);
    assert.doesNotMatch(JSON.stringify(result), /private provider detail/u);
  }
});

test("F1 refuses a Helm port from a different target with the same context name", async () => {
  const a = fixture({ environment: "production" });
  const b = fixture({ environment: "production", productionUID: "22222222-2222-4333-8444-555555555555" });
  assert.equal(a.opts.kubeContext, b.opts.kubeContext);
  const foreign = b.releases.get("ingress-nginx");
  foreign.metadata.revision = foreign.history.revision = 99;
  const rejected = { status: "unknown", check: "target", reason: "invalid-maintenance-target" };
  assert.deepEqual(await a.verify({ readHelm: b.opts.readHelm }), rejected);
  assert.deepEqual(await a.verify({ kubeconfig: b.connection.kubeconfig }), rejected);
  assert.deepEqual(await a.verify({ clusterUID: b.opts.clusterUID }), rejected);
  assert.deepEqual(a.calls, []);
  assert.deepEqual(b.calls, []);
  // Construction captures the transport and target, not mutable request ports.
  a.connection.kubeconfig = b.connection.kubeconfig;
  a.connection.run = b.connection.run;
  for (const [fixture, revision] of [
    [a, 15],
    [b, 99],
  ]) {
    const result = await fixture.verify();
    assert.equal(result.status, "verified", JSON.stringify(result));
    assert.equal(result.clusterUID, fixture.opts.clusterUID);
    assert.equal(result.releases[0].revision, revision);
  }
  const wrongCluster = fixture({ environment: "production" });
  wrongCluster.opts.readKubectl = b.opts.readKubectl;
  assert.deepEqual(await wrongCluster.verify(), {
    status: "unknown",
    check: "target",
    reason: "cluster-identity-mismatch",
  });
  assert.equal(wrongCluster.calls.length, 0, "no Helm reads after the opening UID check failed");
});

test("F3 refuses a different ingress rollout with the old marker and image", async () => {
  for (const [change, reason] of [
    [
      (object) => {
        object.metadata.annotations["deployment.kubernetes.io/revision"] = "99";
      },
      "deployment-rollout-mismatch",
    ],
    [
      (object) => {
        object.spec.template.spec.containers[0].args = ["--synthetic-substitution"];
      },
      "deployment-template-mismatch",
    ],
  ]) {
    const f = fixture();
    const read = f.opts.readKubectl;
    f.opts.readKubectl = async (args) => {
      const object = JSON.parse(await read(args));
      if (args[2] === "ingress-nginx-controller") change(object);
      return JSON.stringify(object);
    };
    assert.deepEqual(await f.verify(), { status: "drift", check: "ingress-nginx-controller", reason });
  }
});

for (const [transition, options] of [
  ["apply", {}],
  ["restore", { restore: true }],
  ["reconciled restore", { restore: true, reconciled: true }],
]) {
  test(`F3 refuses ingress rollout policy drift after ${transition} with the same revision and template`, async () => {
    const f = fixture(options);
    const read = f.opts.readKubectl;
    f.opts.readKubectl = async (args) => {
      const object = JSON.parse(await read(args));
      if (args[2] === "ingress-nginx-controller") {
        assert.equal(object.spec.minReadySeconds ?? 0, 0);
        object.spec.minReadySeconds = 42;
        object.metadata.generation += 1;
        object.status.observedGeneration = object.metadata.generation;
      }
      return JSON.stringify(object);
    };
    assert.deepEqual(await f.verify(), {
      status: "drift",
      check: "ingress-nginx-controller",
      reason: "deployment-rollout-policy-mismatch",
    });
  });
}

test("F3 refuses a different rollback target and substituted predecessor values", async () => {
  for (const [change, reason] of [
    [
      (f) => {
        f.releases.get("ingress-nginx").history.description = "Rollback to 13";
      },
      "rollback-target-mismatch",
    ],
    [
      (f) => {
        f.opts.stagingIngress.reviewedBaseline.values.historical = "synthetic substitute";
        f.releases.get("ingress-nginx").values.historical = "synthetic substitute";
      },
      "predecessor-values-mismatch",
    ],
    [
      (f) => {
        f.releases.get("ingress-nginx").storedValues.historical = "synthetic substitute";
      },
      "stored-payload-mismatch",
    ],
    [
      (f) => {
        const row = f.releases.get("ingress-nginx");
        const manifest = JSON.parse(row.manifest);
        manifest.spec.template.spec.containers[0].args = ["--synthetic-predecessor-drift"];
        const substitute = storedSecret(
          { ...row.metadata, revision: 14 },
          row.chart,
          f.opts.stagingIngress.reviewedBaseline.values,
          JSON.stringify(manifest),
          "superseded",
        );
        f.baseline.data = substitute.data;
      },
      "predecessor-payload-mismatch",
    ],
  ]) {
    const f = fixture({ restore: true });
    change(f);
    assert.deepEqual(await f.verify(), { status: "drift", check: "ingress-nginx", reason });
  }
});

test("F4 refuses a foreign controlling owner on a direct Deployment", async () => {
  const f = fixture();
  const read = f.opts.readKubectl;
  f.opts.readKubectl = async (args) => {
    const object = JSON.parse(await read(args));
    if (args[2] === "keda-operator") {
      object.metadata.ownerReferences = [
        {
          apiVersion: "apps/v1",
          kind: "Deployment",
          name: "synthetic-foreign",
          uid: "synthetic-uid",
          controller: true,
        },
      ];
    }
    return JSON.stringify(object);
  };
  assert.equal((await f.verify()).reason, "direct-ownership-mismatch");
});

test("F5 returns a bounded refusal for a null health condition after Available=True", async () => {
  const f = fixture();
  const read = f.opts.readKubectl;
  f.opts.readKubectl = async (args) => {
    const object = JSON.parse(await read(args));
    if (args[2] === "cert-manager-webhook") object.status.conditions.push({ type: "Ready", status: "True" }, null);
    return JSON.stringify(object);
  };
  assert.deepEqual(await f.verify(), {
    status: "drift",
    check: "cert-manager-webhook",
    reason: "deployment-not-ready",
  });
});
