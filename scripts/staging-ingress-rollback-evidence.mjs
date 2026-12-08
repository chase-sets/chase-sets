import { isDeepStrictEqual as equal } from "node:util";

export const stagingIngressRepository = "chase-sets/chase-sets";
export const stagingIngressWorkflowRef = `${stagingIngressRepository}/.github/workflows/platform-staging-cluster-addons.yml@refs/heads/main`;
export const stagingIngressEvidenceMaxBytes = 128 * 1024;
export const stagingIngressEvidenceFiles = Object.freeze({
  evidence: "staging-cluster-addons-evidence.json",
  baseline: "ingress-nginx-template-before.json",
  beforeHistory: "ingress-nginx-history-before.json",
  afterHistory: "ingress-nginx-history-after.json",
  transition: "ingress-nginx-release-transition.json",
  success: "ingress-nginx-success-readback.json",
  beforePod: "ingress-nginx-controller-images-before.json",
  afterPod: "ingress-nginx-controller-images.json",
  beforeService: "ingress-nginx-load-balancer-before.json",
  afterService: "ingress-nginx-load-balancer-after.json",
});
const release = "ingress-nginx";

function assert(condition, reason) {
  if (!condition) throw new Error(reason);
}

const number = (value) => typeof value === "string" && /^[1-9][0-9]*$/.test(value) && !/\s/.test(value);
const revision = (value) => Number.isSafeInteger(value) && value > 0 && value < 2_147_483_647;
const sha = (value, length) =>
  typeof value === "string" && value.length === length && /^[0-9a-f]+$/.test(value) && !/^0+$/.test(value);
const text = (value) => typeof value === "string" && value.length > 0 && value.length <= 253 && !/\s/.test(value);
const tuple = ({ revision, chart, app_version }) => ({ revision, chart, app_version });
const images = (controller) => controller.pods.map(({ image, imageID }) => `${image}\u0000${imageID}`).sort();
const nonnegativeInteger = (value) => Number.isInteger(value) && value >= 0 && value <= 2_147_483_647;
const surgeValue = (value) => nonnegativeInteger(value) || (typeof value === "string" && /^[0-9]{1,10}%$/u.test(value));
const portNumber = (value) => Number.isInteger(value) && value >= 1 && value <= 65535;
const portTarget = (value) =>
  portNumber(value) ||
  (typeof value === "string" && /^[a-z0-9]([a-z0-9-]{0,13}[a-z0-9])?$/u.test(value) && /[a-z]/u.test(value));

function rolloutPolicy(policy) {
  return (
    policy &&
    typeof policy.paused === "boolean" &&
    nonnegativeInteger(policy.minReadySeconds) &&
    nonnegativeInteger(policy.progressDeadlineSeconds) &&
    policy.progressDeadlineSeconds > 0 &&
    nonnegativeInteger(policy.revisionHistoryLimit) &&
    ((policy.type === "Recreate" && policy.rollingUpdate === null) ||
      (policy.type === "RollingUpdate" &&
        surgeValue(policy.rollingUpdate?.maxSurge) &&
        surgeValue(policy.rollingUpdate?.maxUnavailable)))
  );
}

function history(rows) {
  return (
    Array.isArray(rows) &&
    rows.length > 0 &&
    rows.length <= 3 &&
    rows.every(
      (row, i) =>
        revision(row?.revision) &&
        text(row.chart) &&
        text(row.app_version) &&
        text(row.status) &&
        (row.rollbackTo === null || revision(row.rollbackTo)) &&
        (i === 0 || rows[i - 1].revision + 1 === row.revision),
    ) &&
    rows.at(-1).status === "deployed"
  );
}

function controller(sample) {
  return (
    text(sample?.deploymentUID) &&
    text(sample.replicaSetUID) &&
    text(sample.templateHash) &&
    revision(sample.revision) &&
    sha(sample.manifestComparableDigest, 64) &&
    rolloutPolicy(sample.rolloutPolicy) &&
    text(sample.declaredImage) &&
    Number.isInteger(sample.replicas) &&
    sample.replicas > 0 &&
    sample.replicas <= 40 &&
    Array.isArray(sample.pods) &&
    sample.pods.length === sample.replicas &&
    sample.pods.every(
      (pod) => text(pod?.uid) && text(pod.pod) && text(pod.image) && text(pod.imageID) && pod.ready === true,
    ) &&
    new Set(sample.pods.map((pod) => pod.uid)).size === sample.replicas &&
    new Set(sample.pods.map((pod) => pod.pod)).size === sample.replicas
  );
}

function service(sample) {
  const ports = sample?.routing?.ports;
  return (
    sample &&
    Array.isArray(ports) &&
    ports.length === 2 &&
    ports.every(
      (entry, index) =>
        entry?.name === ["http", "https"][index] &&
        entry.port === [80, 443][index] &&
        entry.protocol === "TCP" &&
        portTarget(entry.targetPort) &&
        (entry.nodePort === null || portNumber(entry.nodePort)),
    ) &&
    Array.isArray(sample.routing.clusterIPs) &&
    sample.routing.clusterIPs[0] === sample.clusterIP &&
    typeof sample.routing.publishNotReadyAddresses === "boolean" &&
    text(sample.uid) &&
    text(sample.clusterIP) &&
    text(sample.loadBalancerIPv4) &&
    sample.loadBalancerIPv4.split(".").length === 4 &&
    sample.loadBalancerIPv4.split(".").every((octet) => /^[0-9]{1,3}$/.test(octet) && Number(octet) <= 255)
  );
}

export function validateStagingIngressBinding({ runId, runAttempt, commit, context, clusterUID }) {
  assert(
    number(runId) &&
      number(runAttempt) &&
      sha(commit, 40) &&
      text(context) &&
      /^[a-z0-9][a-z0-9._-]*$/iu.test(context) &&
      context.includes("chase-sets-staging") &&
      !/production/i.test(context) &&
      typeof clusterUID === "string" &&
      /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u.test(clusterUID),
    "staging-binding-invalid",
  );
}

function confirmRecoveredImage(afterPod, diagnostics) {
  const expected = afterPod?.declaredImage?.match(
    /^(registry\.k8s\.io\/ingress-nginx\/controller):[^/@]+@(sha256:[a-f0-9]{64})$/u,
  );
  return (
    expected &&
    Array.isArray(diagnostics) &&
    diagnostics.length === afterPod.pods?.length &&
    afterPod.pods.every(
      ({ pod, image, imageID }) =>
        /^sha256:[a-f0-9]{64}$/u.test(image) &&
        [`${expected[1]}@${expected[2]}`, `docker-pullable://${expected[1]}@${expected[2]}`].includes(imageID) &&
        diagnostics.filter(
          (sample) =>
            sample?.pod === pod &&
            sample.podReady === true &&
            sample.controllerReady === true &&
            sample.declaredImage === afterPod.declaredImage &&
            sample.image === image &&
            sample.imageID === imageID,
        ).length === 1,
    )
  );
}

function verifiedTransition(binding, artifacts, afterPod, recoveringReadback) {
  validateStagingIngressBinding(binding);
  const { runId, runAttempt, commit, context } = binding;
  const applyId = `staging-ingress-${runId}-${runAttempt}`;
  const {
    evidence,
    baseline,
    beforeHistory,
    afterHistory,
    transition,
    success,
    beforePod,
    beforeService,
    afterService,
  } = artifacts;
  assert(
    evidence?.schemaVersion === "staging-cluster-addons-evidence/v1" &&
      evidence.mode === "apply" &&
      evidence.preflightOnly === false &&
      evidence.repository === stagingIngressRepository &&
      evidence.workflowRef === stagingIngressWorkflowRef &&
      evidence.job === "apply-staging-cluster-addons" &&
      evidence.runId === runId &&
      evidence.runAttempt === runAttempt &&
      evidence.kubernetesContext === context &&
      [evidence.releaseRef, evidence.releaseCommit, evidence.checkedOutSha].every((value) => value === commit) &&
      evidence.tokenPresenceCount === 1 &&
      evidence.plannerStep?.id === "apply" &&
      evidence.plannerStep.outcome === "success",
    "apply-provenance-mismatch",
  );
  assert(history(beforeHistory) && history(afterHistory), "invalid-history");
  const prior = beforeHistory.at(-1);
  const applied = afterHistory.at(-1);
  const expectedTail = [...beforeHistory.slice(0, -1), { ...prior, status: "superseded" }, applied].slice(-3);
  assert(
    applied.revision === prior.revision + 1 &&
      applied.rollbackTo === null &&
      equal(afterHistory, expectedTail) &&
      transition?.result === "applied" &&
      transition.applyId === applyId &&
      transition.attempt === applied.revision &&
      transition.revision === applied.revision &&
      baseline?.revision === prior.revision &&
      sha(baseline.digest, 64) &&
      sha(baseline.payloadDigest, 64),
    "unexpected-release-transition",
  );
  assert(
    controller(beforePod) &&
      controller(afterPod) &&
      (recoveringReadback
        ? artifacts.afterPod === null &&
          success?.result === "unverified" &&
          success.reason === "rollout-evidence-unverified" &&
          confirmRecoveredImage(afterPod, artifacts.controllerDiagnostics)
        : success?.result === "new-rollout" && success.reason === "helm-template-changed-and-matched") &&
      success.attemptedTemplate?.revision === applied.revision &&
      success.attemptedTemplate.digest === afterPod.manifestComparableDigest &&
      sha(success.attemptedTemplate.payloadDigest, 64) &&
      beforePod.manifestComparableDigest === baseline.digest &&
      beforePod.manifestComparableDigest !== afterPod.manifestComparableDigest &&
      beforePod.deploymentUID === afterPod.deploymentUID &&
      afterPod.revision > beforePod.revision &&
      beforePod.replicaSetUID !== afterPod.replicaSetUID &&
      beforePod.applyId !== applyId &&
      afterPod.applyId === applyId &&
      beforePod.templateHash !== afterPod.templateHash &&
      !afterPod.pods.some((pod) => beforePod.pods.some((previous) => previous.uid === pod.uid)) &&
      service(beforeService) &&
      equal(beforeService, afterService),
    "upgrade-readback-mismatch",
  );
  return {
    schemaVersion: "staging-ingress-rollback-target/v1",
    result: "target-matched-not-executed",
    applyId,
    release,
    namespace: release,
    currentRevision: applied.revision,
    targetRevision: prior.revision,
    expectedRestorationRevision: applied.revision + 1,
    expectedRestoredRelease: tuple(prior),
    expectedRestoredDigest: baseline.digest,
    expectedRestoredPayloadDigest: baseline.payloadDigest,
  };
}

// Check only the workflow companions; this does not establish current cluster state.
export function verifyStagingIngressForwardEvidence(binding, artifacts) {
  assert(
    artifacts.evidence?.ingressNginxOnly === true && artifacts.evidence.kubeSystemUID === binding.clusterUID,
    "staging-ingress-evidence-target-mismatch",
  );
  const { currentRevision, targetRevision: baselineRevision } = verifiedTransition(
    binding,
    artifacts,
    artifacts.afterPod,
    false,
  );
  return { currentRevision, baselineRevision };
}

function verifiedTarget(binding, artifacts, current, recoveringReadback) {
  const afterPod = recoveringReadback ? current?.controller : artifacts.afterPod;
  const target = verifiedTransition(binding, artifacts, afterPod, recoveringReadback);
  assert(
    current?.context === binding.context &&
      current.clusterUID === binding.clusterUID &&
      equal(current.history, artifacts.afterHistory) &&
      equal(current.controller, afterPod) &&
      equal(current.service, artifacts.afterService) &&
      current.baselineManifestDigest === target.expectedRestoredDigest &&
      current.baselinePayloadDigest === target.expectedRestoredPayloadDigest &&
      current.currentManifestDigest === afterPod.manifestComparableDigest &&
      current.currentPayloadDigest === artifacts.success.attemptedTemplate.payloadDigest,
    "fresh-staging-capture-mismatch",
  );
  if (recoveringReadback) {
    assert(
      equal(current.currentManifestRolloutPolicy, afterPod.rolloutPolicy),
      "fresh-staging-rollout-policy-mismatch",
    );
  }
  return target;
}

export function rollbackTarget(binding, artifacts, current) {
  return verifiedTarget(binding, artifacts, current, false);
}

// These inputs still require independent native run/archive provenance and the
// fenced live capture. This function never grants or executes a rollback.
export function reconcileStagingIngressReadback(binding, artifacts, current) {
  return {
    schemaVersion: "staging-ingress-readback-reconciliation/v1",
    result: "live-readback-reconciled-not-executed",
    target: verifiedTarget(binding, artifacts, current, true),
  };
}

function verifyRestoredTarget(binding, artifacts, current, restored, target) {
  const after = artifacts.afterHistory.at(-1);
  assert(
    restored?.context === binding.context &&
      restored.clusterUID === binding.clusterUID &&
      history(restored.history) &&
      service(restored.service) &&
      equal(restored.service, current.service),
    "restoration-capture-mismatch",
  );
  const latest = restored.history.at(-1);
  assert(
    latest.revision === target.expectedRestorationRevision &&
      latest.rollbackTo === target.targetRevision &&
      equal(tuple(latest), { ...target.expectedRestoredRelease, revision: latest.revision }) &&
      equal(
        restored.history,
        [...artifacts.afterHistory.slice(0, -1), { ...after, status: "superseded" }, latest].slice(-3),
      ),
    "restoration-history-mismatch",
  );
  const baseline = artifacts.beforePod;
  const sample = restored.controller;
  assert(
    controller(sample) &&
      restored.currentManifestDigest === target.expectedRestoredDigest &&
      restored.currentPayloadDigest === target.expectedRestoredPayloadDigest &&
      sample.manifestComparableDigest === target.expectedRestoredDigest &&
      sample.deploymentUID === baseline.deploymentUID &&
      sample.revision > current.controller.revision &&
      sample.replicaSetUID !== current.controller.replicaSetUID &&
      sample.templateHash === baseline.templateHash &&
      sample.applyId === baseline.applyId &&
      equal(sample.rolloutPolicy, baseline.rolloutPolicy) &&
      sample.declaredImage === baseline.declaredImage &&
      !sample.pods.some((pod) => current.controller.pods.some((previous) => previous.uid === pod.uid)) &&
      equal(images(sample), images(baseline)),
    "restored-controller-mismatch",
  );
  return { ...target, result: "restoration-readback-matched-smoke-not-verified", restoredRevision: latest.revision };
}

export function verifyRestoration(binding, artifacts, current, restored) {
  return verifyRestoredTarget(binding, artifacts, current, restored, rollbackTarget(binding, artifacts, current));
}

export function verifyReconciledRestoration(binding, artifacts, current, restored) {
  const proof = reconcileStagingIngressReadback(binding, artifacts, current);
  return {
    ...verifyRestoredTarget(binding, artifacts, current, restored, proof.target),
    sourceVerification: "verification-only-failure-reconciled",
  };
}

export function rollbackRevisionPair(binding, artifacts) {
  validateStagingIngressBinding(binding);
  const targetRevision = artifacts?.beforeHistory?.at(-1)?.revision;
  const currentRevision = artifacts?.afterHistory?.at(-1)?.revision;
  assert(
    revision(targetRevision) &&
      revision(currentRevision) &&
      revision(currentRevision + 1) &&
      currentRevision === targetRevision + 1,
    "invalid-rollback-revision-pair",
  );
  return { targetRevision, currentRevision };
}
