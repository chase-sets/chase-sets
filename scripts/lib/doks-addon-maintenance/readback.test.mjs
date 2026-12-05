import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "vitest";
import { parse } from "yaml";
import { pinned } from "../../doks-cluster-addons.mjs";
import { stagingIngressTransitionFixture } from "../../staging-ingress-rollback-evidence.test-support.mjs";
import { syntheticObject, syntheticProductionArgoDeployment } from "./direct-health.test-support.mjs";
import * as readback from "./readback.mjs";

const markerKey = "chasesets.com/ingress-apply-id";
const time = "2026-12-05T10:00:00Z";
const archivePin = "0fa89dcaf2878a18a9aabd3c43d36394cc672e13c526dbd72f65a73c36b58cef";

function fixture({ environment = "staging", restore = false, baselineMarker = null, argoRolloutsEnabled = true } = {}) {
  const { binding, artifacts, current: applied, restored } = stagingIngressTransitionFixture();
  const stage = environment === "staging";
  const kubeContext = stage ? binding.context : "fixture-production";
  const clusterUID = stage ? binding.clusterUID : "11111111-2222-4333-8444-555555555555";
  const inputs = [];
  const calls = [];
  const readbackMarker = stage ? (restore ? baselineMarker : artifacts.transition.applyId) : null;
  const liveIngress = restore ? restored : applied;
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
    liveIngress.controller.applyId = baselineMarker;
  }

  const loadValues = (pin) => parse(readFileSync(pin.valuesFile, "utf8"));
  const ingress = loadValues(pinned.ingressNginx);
  ingress.defaultBackend = { enabled: true };
  ingress.controller.service.annotations["service.beta.kubernetes.io/do-loadbalancer-name"] =
    `chase-sets-${environment}-doks-ingress`;
  if (stage && !restore) ingress.controller.annotations = { [markerKey]: readbackMarker };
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
    const { chart, version, revision, appVersion } = row.metadata;
    row.history = {
      chart: `${chart}-${version}`,
      revision,
      app_version: appVersion,
      status: "deployed",
      updated: time,
    };
  }
  const renderSlots = slots.filter(([name]) => !(restore && name === "ingress-nginx"));
  const opts = {
    environment,
    kubeContext,
    clusterUID,
    argoRolloutsEnabled,
    ...(stage && {
      stagingIngress: { binding, artifacts, applied, ...(restore && { restored, reviewedBaseline: review }) },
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
      if (name === "ingress-nginx-controller") {
        const object = syntheticProductionArgoDeployment();
        object.metadata.name = name;
        object.metadata.namespace = "ingress-nginx";
        if (stage) object.metadata.uid = liveIngress.controller.deploymentUID;
        object.spec.replicas = 1;
        for (const field of ["replicas", "updatedReplicas", "readyReplicas", "availableReplicas"])
          object.status[field] = 1;
        object.metadata.annotations = {
          "meta.helm.sh/release-name": "ingress-nginx",
          "meta.helm.sh/release-namespace": "ingress-nginx",
          ...(readbackMarker !== null && { [markerKey]: readbackMarker }),
        };
        object.spec.template.spec.containers = [
          {
            name: "controller",
            image: restore ? liveIngress.controller.declaredImage : pinned.ingressNginx.controllerImage,
          },
        ];
        return JSON.stringify(object);
      }
      const object =
        !stage && name === "argo-rollouts" ? syntheticProductionArgoDeployment() : syntheticObject(kind, name);
      if (name === "keda-operator") object.metadata.labels = { "app.kubernetes.io/managed-by": "Helm" };
      return JSON.stringify(object);
    },
  };
  return { opts, releases, inputs, calls, marker: readbackMarker };
}

test("both protected readbacks use the environment's Helm and controller ownership", async () => {
  for (const environment of ["staging", "production"]) {
    for (const argoRolloutsEnabled of [true, false]) {
      const f = fixture({ environment, argoRolloutsEnabled });
      const result = await readback.verifyDoksAddonMaintenanceReadback(f.opts);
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

test("staging restore binds its new Helm revision to independently reviewed predecessor values and marker", async () => {
  for (const baselineMarker of [null, "staging-ingress-198-1"]) {
    const f = fixture({ restore: true, baselineMarker });
    const result = await readback.verifyDoksAddonMaintenanceReadback(f.opts);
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
    const result = await readback.verifyDoksAddonMaintenanceReadback(f.opts);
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
      assert.deepEqual(await readback.verifyDoksAddonMaintenanceReadback(f.opts), {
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
    const result = await readback.verifyDoksAddonMaintenanceReadback(f.opts);
    assert.equal(result.status, status, JSON.stringify(result));
    assert.equal(result.reason, reason);
    assert.doesNotMatch(JSON.stringify(result), /private provider detail/u);
  }
});
