import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { readCompletePages } from "./production-release-marker.mjs";
import { unzipJsonEntries } from "./release-health-delivery-health.mjs";
import { isStagingLineageInstant } from "./release-health-github-metadata.mjs";

const repository = "chase-sets/chase-sets";
const workflow = ".github/workflows/platform-staging-cluster-addons.yml";
const applyJob = "Apply Staging Cluster Add-ons";
const requiredSteps = [
  "Capture Helm releases before apply",
  "Apply staging cluster add-ons",
  "Capture Helm releases after apply",
  "Write staging cluster add-on evidence",
  "Scan evidence for the DigitalOcean token",
  "Upload staging cluster add-on evidence",
];
export const stagingIngressRollbackArchiveMaxBytes = 4 * 1024 * 1024;
const artifactFiles = {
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
};
const names = new Set(Object.values(artifactFiles));
const diagnosticsFile = "ingress-nginx-controller-diagnostics.json";
const failedReadbackNames = new Set([...names, diagnosticsFile]);
const captureAfter = "Capture Helm releases after apply";
const decimal = (value) => typeof value === "string" && /^[1-9][0-9]{0,19}$/u.test(value);
const sha = (value) => typeof value === "string" && /^[0-9a-f]{40}$/u.test(value) && !/^0+$/u.test(value);
const namespaceUid = (value) =>
  typeof value === "string" && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u.test(value);
const githubId = (value) => Number.isSafeInteger(value) && value > 0;
const completedWith = (value, conclusion = "success") =>
  value?.status === "completed" && value.conclusion === conclusion;

function requireProof(valid, reason) {
  if (!valid) throw new Error(reason);
}

function runMatches(run, workflowId, { runId, runAttempt, commit }, failure) {
  return (
    completedWith(run, failure ? "failure" : "success") &&
    githubId(run.id) &&
    String(run.id) === runId &&
    githubId(run.run_attempt) &&
    String(run.run_attempt) === runAttempt &&
    run.workflow_id === workflowId &&
    run.path === workflow &&
    run.event === "workflow_dispatch" &&
    run.head_branch === "main" &&
    run.head_sha === commit &&
    run.repository?.full_name === repository &&
    githubId(run.repository.id) &&
    run.head_repository?.full_name === repository &&
    run.head_repository.id === run.repository.id
  );
}

function uploadStep(job, { runId, runAttempt, commit }, failure) {
  requireProof(
    completedWith(job, failure ? "failure" : "success") &&
      githubId(job.id) &&
      githubId(job.run_id) &&
      String(job.run_id) === runId &&
      githubId(job.run_attempt) &&
      String(job.run_attempt) === runAttempt &&
      job.head_sha === commit &&
      Array.isArray(job.steps),
    "staging-ingress-apply-job-invalid",
  );
  let priorNumber = 0;
  let upload;
  for (const name of requiredSteps) {
    const steps = job.steps.filter((step) => step?.name === name);
    const step = steps[0];
    requireProof(
      steps.length === 1 &&
        completedWith(step, failure && name === captureAfter ? "failure" : "success") &&
        githubId(step.number) &&
        step.number > priorNumber,
      "staging-ingress-apply-step-incomplete",
    );
    priorNumber = step.number;
    upload = step;
  }
  if (failure) {
    const failed = job.steps.filter((step) => step?.conclusion === "failure");
    requireProof(
      failed.length === 1 &&
        failed[0].name === captureAfter &&
        job.steps.every(
          (step) => step?.status === "completed" && ["success", "failure", "skipped"].includes(step.conclusion),
        ),
      "staging-ingress-not-readback-only-failure",
    );
  }
  requireProof(
    isStagingLineageInstant(upload.started_at) &&
      isStagingLineageInstant(upload.completed_at) &&
      Date.parse(upload.started_at) <= Date.parse(upload.completed_at),
    "staging-ingress-upload-window-invalid",
  );
  return upload;
}

function artifactIdentity(artifact, binding, repoId, upload, now) {
  requireProof(
    githubId(artifact?.id) &&
      artifact.name === `staging-cluster-addons-${binding.runId}-${binding.runAttempt}` &&
      artifact.expired === false &&
      Number.isSafeInteger(artifact.size_in_bytes) &&
      artifact.size_in_bytes > 0 &&
      artifact.size_in_bytes <= stagingIngressRollbackArchiveMaxBytes &&
      typeof artifact.digest === "string" &&
      /^sha256:[0-9a-f]{64}$/u.test(artifact.digest) &&
      githubId(artifact.workflow_run?.id) &&
      String(artifact.workflow_run.id) === binding.runId &&
      artifact.workflow_run.head_sha === binding.commit &&
      artifact.workflow_run.head_branch === "main" &&
      artifact.workflow_run.repository_id === repoId &&
      artifact.workflow_run.head_repository_id === repoId &&
      isStagingLineageInstant(artifact.created_at) &&
      isStagingLineageInstant(artifact.expires_at) &&
      Date.parse(upload.started_at) <= Date.parse(artifact.created_at) &&
      Date.parse(artifact.created_at) <= Date.parse(upload.completed_at) &&
      Date.parse(artifact.created_at) <= now &&
      now < Date.parse(artifact.expires_at),
    "staging-ingress-artifact-authority-invalid",
  );
  return [artifact.id, artifact.size_in_bytes, artifact.digest, artifact.created_at, artifact.expires_at];
}

function openVerifiedArchive(bytes, failure) {
  const expected = failure ? failedReadbackNames : names;
  const entries = unzipJsonEntries(bytes, { include: (name) => expected.has(name), maxEntryBytes: 128 * 1024 });
  requireProof(entries.size === expected.size, "staging-ingress-evidence-entry-missing");
  const decoder = new TextDecoder("utf-8", { fatal: true });
  if (failure) {
    requireProof(entries.get(artifactFiles.afterPod)?.length === 0, "staging-ingress-failed-controller-not-empty");
  }
  const parsed = Object.fromEntries(
    Object.entries(artifactFiles).map(([key, file]) => [
      key,
      failure && key === "afterPod" ? null : JSON.parse(decoder.decode(entries.get(file))),
    ]),
  );
  if (failure) parsed.controllerDiagnostics = JSON.parse(decoder.decode(entries.get(diagnosticsFile)));
  return parsed;
}

// The protected caller supplies read-only GitHub ports and the independently
// established staging scope. No point in this lookup initiates a cluster write.
async function readEvidence(binding, { api, download, now = Date.now() }, failure) {
  binding = structuredClone(binding);
  const { runId, runAttempt, commit, context, clusterUID } = binding;
  requireProof(
    decimal(runId) &&
      decimal(runAttempt) &&
      sha(commit) &&
      typeof context === "string" &&
      namespaceUid(clusterUID) &&
      Number.isFinite(now),
    "staging-ingress-source-binding-invalid",
  );
  const source = await api("actions/workflows/platform-staging-cluster-addons.yml");
  requireProof(
    githubId(source?.id) && source.path === workflow && source.state === "active",
    "staging-ingress-workflow-identity-invalid",
  );
  const runPath = `actions/runs/${runId}`;
  const latest = await api(runPath);
  const attemptPath = `${runPath}/attempts/${runAttempt}`;
  const run = await api(attemptPath);
  requireProof(
    runMatches(latest, source.id, binding, failure) &&
      runMatches(run, source.id, binding, failure) &&
      latest.repository.id === run.repository.id,
    "staging-ingress-run-identity-invalid",
  );
  const repositoryId = run.repository.id;
  const jobs = await readCompletePages(api, `${attemptPath}/jobs`, "jobs");
  const candidates = jobs.filter((job) => job?.name === applyJob);
  requireProof(candidates.length === 1, "staging-ingress-apply-job-ambiguous");
  const [job] = candidates;
  if (failure) {
    requireProof(
      jobs.every((entry) => entry === job || completedWith(entry)),
      "staging-ingress-other-job-not-successful",
    );
  }
  const upload = uploadStep(job, binding, failure);
  const artifacts = await readCompletePages(api, `${runPath}/artifacts`, "artifacts");
  const name = `staging-cluster-addons-${runId}-${runAttempt}`;
  const matches = artifacts.filter((artifact) => artifact?.name === name);
  requireProof(matches.length === 1, "staging-ingress-artifact-ambiguous");
  const selected = artifactIdentity(matches[0], binding, repositoryId, upload, now);
  const artifactPath = `actions/artifacts/${selected[0]}`;
  const item = artifactIdentity(await api(artifactPath), binding, repositoryId, upload, now);
  requireProof(isDeepStrictEqual(selected, item), "staging-ingress-artifact-moved");
  const [artifactId, archiveSize, archiveDigest] = item;
  const bytes = await download(`${artifactPath}/zip`, archiveSize);
  requireProof(
    Buffer.isBuffer(bytes) &&
      bytes.length === archiveSize &&
      `sha256:${createHash("sha256").update(bytes).digest("hex")}` === archiveDigest,
    "staging-ingress-archive-digest-mismatch",
  );
  const parsed = openVerifiedArchive(bytes, failure);
  if (failure) {
    requireProof(
      parsed.success?.result === "unverified" &&
        parsed.success.reason === "rollout-evidence-unverified" &&
        Array.isArray(parsed.controllerDiagnostics) &&
        parsed.controllerDiagnostics.length > 0 &&
        parsed.controllerDiagnostics.length <= 40,
      "staging-ingress-failed-readback-invalid",
    );
  }
  const { evidence } = parsed;
  requireProof(
    [parsed.baseline?.payloadDigest, parsed.success?.attemptedTemplate?.payloadDigest].every(
      (digest) => typeof digest === "string" && /^[0-9a-f]{64}$/u.test(digest) && !/^0+$/u.test(digest),
    ),
    "staging-ingress-helm-payload-evidence-missing",
  );
  requireProof(
    evidence?.schemaVersion === "staging-cluster-addons-evidence/v1" &&
      evidence.repository === repository &&
      evidence.workflowRef === `${repository}/${workflow}@refs/heads/main` &&
      evidence.job === "apply-staging-cluster-addons" &&
      evidence.runId === runId &&
      evidence.runAttempt === runAttempt &&
      evidence.mode === "apply" &&
      evidence.preflightOnly === false &&
      evidence.ingressNginxOnly === true &&
      evidence.kubernetesContext === context &&
      evidence.kubeSystemUID === clusterUID &&
      [evidence.releaseRef, evidence.releaseCommit, evidence.checkedOutSha].every((value) => value === commit) &&
      evidence.plannerStep?.id === "apply" &&
      evidence.plannerStep.outcome === "success",
    "staging-ingress-evidence-identity-invalid",
  );
  const closingRun = await api(runPath);
  requireProof(
    runMatches(closingRun, source.id, binding, failure) && closingRun.repository.id === repositoryId,
    "staging-ingress-run-superseded",
  );
  return {
    binding,
    artifacts: parsed,
    native: { workflowId: source.id, jobId: job.id, artifactId, archiveDigest },
  };
}

export async function readStagingIngressUpgradeEvidence(binding, ports) {
  return readEvidence(binding, ports, false);
}

// Failed run provenance stays distinct from successful upgrade evidence.
export async function readStagingIngressFailedReadback(binding, ports) {
  return readEvidence(binding, ports, true);
}
