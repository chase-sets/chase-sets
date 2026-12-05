import assert from "node:assert/strict";
import { test } from "vitest";
import { stagingIngressHelmReceipt } from "./staging-ingress-helm-payload.mjs";
import { helmReleaseSecret } from "./staging-ingress-helm-payload.test-support.mjs";
import {
  reconcileStagingIngressReadback,
  rollbackTarget,
  verifyRestoration,
} from "./staging-ingress-rollback-evidence.mjs";
import { stagingIngressRollbackSubmitter } from "./staging-ingress-rollback-submit.mjs";
import { restoreReconciledStagingIngress, restoreStagingIngress } from "./staging-ingress-rollback.mjs";
import { stagingIngressTransitionFixture as fixture } from "./staging-ingress-rollback-evidence.test-support.mjs";

test("selects only the prior ingress revision and does not describe it as executed", () => {
  const { binding, artifacts, current } = fixture();
  const result = rollbackTarget(binding, artifacts, current);
  assert.equal(result.result, "target-matched-not-executed");
  assert.equal(result.release, "ingress-nginx");
  assert.equal(result.namespace, "ingress-nginx");
  assert.equal(result.targetRevision, 14);
  assert.equal(result.currentRevision, 15);
  assert.equal(result.expectedRestorationRevision, 16);
});

function failedReadbackFixture() {
  const fixtureValue = fixture();
  const { artifacts, current } = fixtureValue;
  current.currentManifestRolloutPolicy = structuredClone(current.controller.rolloutPolicy);
  artifacts.afterPod = null;
  artifacts.success.result = "unverified";
  artifacts.success.reason = "rollout-evidence-unverified";
  const repository = "registry.k8s.io/ingress-nginx/controller";
  const pin = `sha256:${"f".repeat(64)}`;
  current.controller.declaredImage = `${repository}:v1.15.1@${pin}`;
  const [pod] = current.controller.pods;
  pod.image = `sha256:${"9".repeat(64)}`;
  pod.imageID = `${repository}@${pin}`;
  artifacts.controllerDiagnostics = [
    {
      pod: pod.pod,
      podReady: true,
      controllerReady: true,
      declaredImage: current.controller.declaredImage,
      image: pod.image,
      imageID: pod.imageID,
    },
  ];
  return fixtureValue;
}

test("reconciles only the failed readback of the still-active applied revision, never as a successful source", () => {
  const { binding, artifacts, current } = failedReadbackFixture();
  assert.throws(() => rollbackTarget(binding, artifacts, current), /upgrade-readback-mismatch/u);
  const receipt = reconcileStagingIngressReadback(binding, artifacts, current);
  assert.equal(receipt.result, "live-readback-reconciled-not-executed");
  assert.equal(receipt.target.targetRevision, 14);
  assert.equal(receipt.target.currentRevision, 15);
  assert.equal(artifacts.success.result, "unverified");
});

test("policy drift prevents the real one-shot submitter from reserving or calling Helm", async () => {
  for (const paused of [false, true]) {
    const { binding, artifacts, current, restored } = failedReadbackFixture();
    current.controller.rolloutPolicy.paused = paused;
    const effects = [];
    const submitOnce = stagingIngressRollbackSubmitter({
      ...binding,
      applyId: "staging-ingress-200-1",
      run(tool, args, input) {
        if (tool === "kubectl" && args[0] === "get") {
          return JSON.stringify({
            apiVersion: "v1",
            kind: "Namespace",
            metadata: { name: "kube-system", uid: binding.clusterUID },
            status: { phase: "Active" },
          });
        }
        if (tool === "kubectl" && args[0] === "create") {
          const record = JSON.parse(input);
          effects.push(`reserve:${record.data.targetRevision}`);
          Object.assign(record.metadata, { uid: binding.clusterUID, resourceVersion: "1" });
          return JSON.stringify(record);
        }
        assert.equal(tool, "helm");
        effects.push(`helm:${args[2]}`);
      },
    });
    const work = restoreReconciledStagingIngress(binding, artifacts, {
      capture({ currentRevision, baselineRevision, reconciled }) {
        effects.push(`capture:${currentRevision}`);
        assert.equal(reconciled, baselineRevision ? true : undefined);
        return baselineRevision ? current : restored;
      },
      submitOnce,
    });
    if (paused) await assert.rejects(work, { message: "fresh-staging-rollout-policy-mismatch" });
    else assert.equal((await work).restoredRevision, 16);
    assert.deepEqual(effects, paused ? ["capture:15"] : ["capture:15", "reserve:14", "helm:14", "capture:16"]);
  }
});

for (const [name, change, reply, expected, error] of [
  ["exact source", () => {}, "acknowledged", ["capture:15", "helm:14", "capture:16"]],
  [
    "a skipped attempt after uncertain submission",
    () => {},
    "reserved-outcome-unconfirmed",
    ["capture:15", "helm:14"],
    "rollback-command-not-acknowledged",
  ],
  [
    "changed current Service routing",
    (f) => (f.current.service.routing.ports[0].targetPort = 8081),
    "acknowledged",
    ["capture:15"],
    "fresh-staging-capture-mismatch",
  ],
  [
    "paused live Deployment",
    (f) => (f.current.controller.rolloutPolicy.paused = true),
    "acknowledged",
    ["capture:15"],
    "fresh-staging-rollout-policy-mismatch",
  ],
  [
    "changed surge policy",
    (f) => (f.current.controller.rolloutPolicy.rollingUpdate.maxSurge = 1),
    "acknowledged",
    ["capture:15"],
    "fresh-staging-rollout-policy-mismatch",
  ],
  [
    "missing expected Helm rollout policy",
    (f) => delete f.current.currentManifestRolloutPolicy,
    "acknowledged",
    ["capture:15"],
    "fresh-staging-rollout-policy-mismatch",
  ],
  [
    "a different after-apply failure",
    (f) => (f.artifacts.success.reason = "helm-template-unchanged"),
    "acknowledged",
    ["capture:15"],
    "upgrade-readback-mismatch",
  ],
  [
    "an already-restored release",
    (f) => (f.current = f.restored),
    "acknowledged",
    ["capture:15"],
    "upgrade-readback-mismatch",
  ],
  [
    "wrong post-restore payload",
    (f) => (f.restored.currentPayloadDigest = "1".repeat(64)),
    "acknowledged",
    ["capture:15", "helm:14", "capture:16"],
    "restored-controller-mismatch",
  ],
]) {
  test(`protected reconciled restore: ${name}`, async () => {
    const f = failedReadbackFixture();
    change(f);
    const effects = [];
    const work = restoreReconciledStagingIngress(f.binding, f.artifacts, {
      async capture({ currentRevision, baselineRevision }) {
        effects.push(`capture:${currentRevision}`);
        return baselineRevision ? f.current : f.restored;
      },
      async submitOnce({ tool, args, attempt }) {
        assert.deepEqual(attempt, { clusterUID: f.binding.clusterUID, applyId: "staging-ingress-200-1" });
        assert.deepEqual(args.slice(0, 3), ["rollback", "ingress-nginx", "14"]);
        effects.push(`${tool}:${args[2]}`);
        return reply;
      },
    });
    if (error) await assert.rejects(work, { message: error });
    else {
      const result = await work;
      assert.equal(result.result, "restoration-readback-matched-smoke-not-verified");
      assert.equal(result.sourceVerification, "verification-only-failure-reconciled");
      assert.equal(result.restoredRevision, 16);
    }
    assert.equal(f.artifacts.success.result, "unverified");
    assert.deepEqual(effects, expected);
  });
}

for (const [name, mutate] of [
  ["another failure", ({ artifacts }) => (artifacts.success.reason = "helm-template-unchanged")],
  ["replacement Pod", ({ current }) => (current.controller.pods[0].pod = "replacement")],
  ["duplicate diagnostic", ({ artifacts }) => artifacts.controllerDiagnostics.push(artifacts.controllerDiagnostics[0])],
  [
    "matching but wrong runtime index",
    ({ artifacts, current }) => {
      const wrong = `registry.k8s.io/ingress-nginx/controller@sha256:${"3".repeat(64)}`;
      artifacts.controllerDiagnostics[0].imageID = wrong;
      current.controller.pods[0].imageID = wrong;
    },
  ],
  ["intervening Helm writer", ({ current }) => current.history.at(-1).revision++],
  ["changed payload", ({ current }) => (current.currentPayloadDigest = "7".repeat(64))],
]) {
  test(`does not reconcile ${name}`, () => {
    const scenario = failedReadbackFixture();
    mutate(scenario);
    assert.throws(() => reconcileStagingIngressReadback(scenario.binding, scenario.artifacts, scenario.current));
  });
}

for (const [label, edit, reason] of [
  ["production context", (f) => (f.binding.context = "production-chase-sets-staging"), "staging-binding-invalid"],
  ["different checkout", (f) => (f.artifacts.evidence.checkedOutSha = "d".repeat(40)), "apply-provenance-mismatch"],
  ["different attempt", (f) => (f.artifacts.evidence.runAttempt = "2"), "apply-provenance-mismatch"],
  [
    "failure with green-looking suffix",
    (f) => (f.artifacts.evidence.plannerStep.outcome = "failure"),
    "apply-provenance-mismatch",
  ],
  ["unchanged rollout", (f) => (f.artifacts.success.result = "unchanged-rollout"), "upgrade-readback-mismatch"],
  ["stale success template", (f) => (f.artifacts.success.attemptedTemplate.revision = 14), "upgrade-readback-mismatch"],
  [
    "reused Pod UID",
    (f) => (f.artifacts.afterPod.pods[0].uid = f.artifacts.beforePod.pods[0].uid),
    "upgrade-readback-mismatch",
  ],
  ["release revision moved", (f) => (f.current.history.at(-1).revision = 16), "fresh-staging-capture-mismatch"],
  [
    "predecessor template replaced",
    (f) => (f.current.baselineManifestDigest = "d".repeat(64)),
    "fresh-staging-capture-mismatch",
  ],
  ["controller replaced", (f) => (f.current.controller.deploymentUID = "foreign"), "fresh-staging-capture-mismatch"],
  [
    "same context but different cluster UID",
    (f) => (f.current.clusterUID = "018fb168-1dce-43ae-a520-027ee8f4b28f"),
    "fresh-staging-capture-mismatch",
  ],
  ["Service identity changed", (f) => (f.current.service.uid = "foreign"), "fresh-staging-capture-mismatch"],
])
  test(`rejects a rollback target with ${label}`, () => {
    const f = fixture();
    edit(f);
    assert.throws(() => rollbackTarget(f.binding, f.artifacts, f.current), { message: reason });
  });

test("attributes exact restored template, image IDs, and Service to a new rollback revision; smoke remains separate", () => {
  const f = fixture();
  const outcome = verifyRestoration(f.binding, f.artifacts, f.current, f.restored);
  assert.equal(outcome.result, "restoration-readback-matched-smoke-not-verified");
  assert.equal(outcome.restoredRevision, 16);
});

for (const schemaModTime of ["0001-01-01T00:00:00Z", "2026-12-01T00:00:00Z"]) {
  test(`checks Helm 4 readback of a Helm 3 rollback target with schema time ${schemaModTime}`, async () => {
    const f = fixture();
    const manifest = JSON.stringify({
      apiVersion: "apps/v1",
      kind: "Deployment",
      metadata: { name: "ingress-nginx-controller" },
      spec: {
        template: {
          metadata: { labels: { app: "ingress" } },
          spec: { containers: [{ name: "controller", image: "controller:a" }] },
        },
      },
    });
    const chart = { metadata: { name: "ingress-nginx", version: "4.11.3" }, schema: null };
    const before = stagingIngressHelmReceipt(JSON.stringify(helmReleaseSecret(14, manifest, { patch: { chart } })), 14);
    const after = stagingIngressHelmReceipt(
      JSON.stringify(
        helmReleaseSecret(16, manifest, {
          patch: { apply_method: "csa", chart: { ...chart, schemamodtime: schemaModTime } },
        }),
      ),
      16,
    );
    f.artifacts.baseline = before;
    f.artifacts.beforePod.manifestComparableDigest = before.digest;
    f.current.baselineManifestDigest = before.digest;
    f.current.baselinePayloadDigest = before.payloadDigest;
    f.restored.controller.manifestComparableDigest = after.digest;
    f.restored.currentManifestDigest = after.digest;
    f.restored.currentPayloadDigest = after.payloadDigest;
    let submissions = 0;
    const result = restoreStagingIngress(f.binding, f.artifacts, {
      async capture(input) {
        return input.baselineRevision ? f.current : f.restored;
      },
      async submitOnce() {
        submissions++;
        return "acknowledged";
      },
    });
    if (schemaModTime.startsWith("0001-")) {
      assert.equal((await result).result, "restoration-readback-matched-smoke-not-verified");
    } else {
      await assert.rejects(result, { message: "restored-controller-mismatch" });
    }
    assert.equal(submissions, 1);
  });
}

for (const [label, edit, reason] of [
  ["unrelated Helm revision", (r) => (r.history.at(-1).rollbackTo = 13), "restoration-history-mismatch"],
  ["wrong Helm app version", (r) => (r.history.at(-1).app_version = "unknown"), "restoration-history-mismatch"],
  ["reused successor controller", (r) => (r.controller.replicaSetUID = "rs-new"), "restored-controller-mismatch"],
  ["changed restored digest", (r) => (r.currentManifestDigest = "d".repeat(64)), "restored-controller-mismatch"],
  ["changed runtime image ID", (r) => (r.controller.pods[0].imageID = "different"), "restored-controller-mismatch"],
  ["changed Service identity", (r) => (r.service.uid = "different"), "restoration-capture-mismatch"],
  ["different cluster UID", (r) => delete r.clusterUID, "restoration-capture-mismatch"],
])
  test(`rejects a restoration with ${label}`, () => {
    const f = fixture();
    edit(f.restored);
    assert.throws(() => verifyRestoration(f.binding, f.artifacts, f.current, f.restored), { message: reason });
  });

test("submits only the immediate predecessor after fresh capture and verifies after acknowledgement", async () => {
  const f = fixture();
  const effects = [];
  const result = await restoreStagingIngress(f.binding, f.artifacts, {
    async capture(input) {
      effects.push({ capture: input });
      return input.baselineRevision ? f.current : f.restored;
    },
    async submitOnce(input) {
      effects.push({ submit: input });
      return "acknowledged";
    },
  });
  const scope = { context: f.binding.context, clusterUID: f.binding.clusterUID };
  assert.deepEqual(effects, [
    { capture: { ...scope, currentRevision: 15, baselineRevision: 14 } },
    {
      submit: {
        attempt: { clusterUID: f.binding.clusterUID, applyId: "staging-ingress-200-1" },
        tool: "helm",
        args: [
          "rollback",
          "ingress-nginx",
          "14",
          "--namespace",
          "ingress-nginx",
          "--kube-context",
          scope.context,
          "--wait",
          "--timeout",
          "5m",
        ],
      },
    },
    { capture: { ...scope, currentRevision: 16 } },
  ]);
  assert.equal(result.result, "restoration-readback-matched-smoke-not-verified");
});

for (const [label, edit, expected] of [
  [
    "wrong context before capture",
    (f) => {
      f.binding.context = "do-nyc3-production";
    },
    [0, 0],
  ],
  [
    "non-adjacent revision before capture",
    (f) => {
      f.artifacts.afterHistory.at(-1).revision = 17;
    },
    [0, 0],
  ],
  [
    "artifact from another workflow attempt",
    (f) => {
      f.artifacts.evidence.runAttempt = "2";
    },
    [1, 0],
  ],
  [
    "intervening Helm release",
    (f) => {
      f.current.history.at(-1).revision = 16;
    },
    [1, 0],
  ],
  [
    "a changed predecessor payload under the same template digest",
    (f) => {
      f.current.baselinePayloadDigest = "1".repeat(64);
    },
    [1, 0],
  ],
  [
    "only the live Service targetPort changed",
    (f) => {
      f.current.service.routing.ports[0].targetPort = 8081;
    },
    [1, 0],
  ],
  [
    "only live Service readiness routing changed",
    (f) => {
      f.current.service.routing.publishNotReadyAddresses = true;
    },
    [1, 0],
  ],
  [
    "the source Service receipt omits readiness routing",
    (f) => {
      delete f.artifacts.beforeService.routing.publishNotReadyAddresses;
      delete f.current.service.routing.publishNotReadyAddresses;
    },
    [1, 0],
  ],
  [
    "only the live Deployment strategy changed",
    (f) => {
      Object.assign(f.current.controller.rolloutPolicy, { type: "Recreate", rollingUpdate: null });
    },
    [1, 0],
  ],
  [
    "source cluster receipt does not bind the controller rollout policy",
    (f) => {
      delete f.artifacts.afterPod.rolloutPolicy;
    },
    [1, 0],
  ],
  [
    "source cluster receipt does not bind Service routing",
    (f) => {
      delete f.artifacts.beforeService.routing;
    },
    [1, 0],
  ],
  [
    "a changed current payload under the same template digest",
    (f) => {
      f.current.currentPayloadDigest = "1".repeat(64);
    },
    [1, 0],
  ],
  [
    "a restored release presented to a replayed invocation",
    (f) => {
      f.current = f.restored;
    },
    [1, 0],
  ],
])
  test(`does not submit with ${label}`, async () => {
    const f = fixture();
    edit(f);
    let captures = 0;
    let submissions = 0;
    await assert.rejects(
      restoreStagingIngress(f.binding, f.artifacts, {
        async capture() {
          captures++;
          return f.current;
        },
        async submitOnce() {
          submissions++;
          return "acknowledged";
        },
      }),
    );
    assert.deepEqual([captures, submissions], expected);
  });

for (const response of ["already-spent", "unknown", true]) {
  test(`stops without retry or green receipt after submission result ${response}`, async () => {
    const f = fixture();
    let captures = 0;
    let submissions = 0;
    await assert.rejects(
      restoreStagingIngress(f.binding, f.artifacts, {
        async capture() {
          captures++;
          return f.current;
        },
        async submitOnce() {
          submissions++;
          return response;
        },
      }),
      { message: "rollback-command-not-acknowledged" },
    );
    assert.deepEqual([captures, submissions], [1, 1]);
  });
}

for (const label of [
  "stale restored pods",
  "changed restored payload",
  "changed restored rollout policy",
  "changed restored routing",
  "changed restored readiness routing",
])
  test(`accepted submission with ${label} fails readback without a second submission`, async () => {
    const f = fixture();
    if (label === "stale restored pods") f.restored.controller.pods[0].uid = f.current.controller.pods[0].uid;
    else if (label === "changed restored payload") f.restored.currentPayloadDigest = "1".repeat(64);
    else if (label === "changed restored rollout policy")
      Object.assign(f.restored.controller.rolloutPolicy, { type: "Recreate", rollingUpdate: null });
    else if (label === "changed restored readiness routing") f.restored.service.routing.publishNotReadyAddresses = true;
    else f.restored.service.routing.ports[0].targetPort = 8081;
    let submissions = 0;
    await assert.rejects(
      restoreStagingIngress(f.binding, f.artifacts, {
        async capture(input) {
          return input.baselineRevision ? f.current : f.restored;
        },
        async submitOnce() {
          submissions++;
          return "acknowledged";
        },
      }),
      {
        message: label.endsWith("routing") ? "restoration-capture-mismatch" : "restored-controller-mismatch",
      },
    );
    assert.equal(submissions, 1);
  });
