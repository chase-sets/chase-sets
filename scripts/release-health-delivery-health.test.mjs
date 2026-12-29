import { deflateRawSync } from "node:zlib";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { beforeAll, describe, expect, it, vi } from "vitest";
import {
  DELIVERY_HEALTH_VERSION,
  buildDeliveryHealth,
  collectDeliveryHealth,
  createGitHubClient,
  DELIVERY_HEALTH_MAX_TIMEOUT_MS,
  fetchPullFiles,
  normalizeDeliveryConclusion,
  parseSliMarker,
  percentileSummary,
  publishSliIssues,
  readDeliveryHealthPolicy,
  readEphemeralVerificationArchive,
  readBoundedQualificationArchive,
  readQualificationArchive,
  readStagingAdvisoryArchive,
  renderSliIssue,
  renderSliMarker,
  unzipJsonEntries,
  validateEphemeralVerificationRecord,
  runDeliveryHealthCommand,
} from "./release-health-delivery-health.mjs";
import {
  buildMergeQualificationCandidate,
  buildMergeQualificationDecision,
  buildMergeQualificationEvent,
  reconcileMergeQualificationProducerAttempt,
  resolveMergeQualificationTerminalReplay,
} from "./merge-qualification.mjs";
import { SUBCOMMANDS } from "./ops.mjs";
import { renderCircuitMarker } from "./release-health-merge-group-failure-signatures.mjs";
import { classifyDeploymentRootCause } from "./platform-deploy-incident.mjs";
import { buildReleaseHealthReport } from "./release-health-report.mjs";
import { parse } from "yaml";

let policy;
let stagingFixture;
let realStagingFixture;

const qualificationRepository = "chase-sets/chase-sets";
const qualificationCheckedAt = "2026-07-21T12:00:00.000Z";
async function fixtureJsonPage(path) {
  return { payload: await this.json(path), link: "" };
}

function qualificationTransport({
  attempts = [1],
  omitted = false,
  malformed = false,
  disabled = false,
  conclusion = "success",
  advisoryId = 5000,
  terminalState = "passed",
  orphan = false,
  lateAdvisory = false,
  repository = qualificationRepository,
} = {}) {
  const qualificationRepository = repository;
  const ledger = [];
  const policyContent = JSON.stringify({
    schemaVersion: "merge-qualification-policy/v1",
    enabled: !disabled,
    owner: disabled ? null : "synthetic-owner",
    ceiling: disabled ? null : { dollarCeilingUsd: 25, maxQualificationsPerDay: 20 },
    enabledAt: disabled ? null : "2026-07-20T00:00:00Z",
    expiresAt: disabled ? null : "2026-08-10T00:00:00Z",
  });
  const run = (attempt) => ({
    id: advisoryId,
    run_attempt: attempt,
    workflow_id: 77,
    path: ".github/workflows/platform-merge-qualification.yml",
    event: "workflow_dispatch",
    status: "completed",
    conclusion,
    head_sha: "a".repeat(40),
    repository: { full_name: qualificationRepository },
    display_title: "Merge Qualification producer 4000-1",
    created_at: lateAdvisory ? "2026-07-21T10:40:00.000Z" : "2026-07-21T10:00:00.000Z",
    run_started_at: lateAdvisory ? "2026-07-21T10:40:00.000Z" : "2026-07-21T10:00:00.000Z",
  });
  const decision = buildMergeQualificationDecision({
    repository: qualificationRepository,
    workflowId: "77",
    workflowPath: run(1).path,
    runId: "5000",
    runAttempt: "1",
    parentWorkflowId: "11",
    parentWorkflowPath: ".github/workflows/platform-pr.yml",
    parentRunId: "4000",
    parentRunAttempt: "1",
    candidateSha: "b".repeat(40),
    candidateTreeSha: "c".repeat(40),
    builtImageDigest: `sha256:${"d".repeat(64)}`,
    policyRevision: "a".repeat(40),
    policyEnabled: true,
    classifierClass: "isolated",
    classifierReasonCodes: ["application_runtime"],
    observedAt: run(1).run_started_at,
  });
  const cancelled = terminalState === "cancelled_evicted";
  const built = buildMergeQualificationEvent({
    ...decision.decision,
    terminalState,
    reasonCodes: [cancelled ? "candidate_evicted" : "gate_passed"],
    builtImageDigest: cancelled ? null : decision.decision.builtImageDigest,
    imageDigest: cancelled ? null : `sha256:${"d".repeat(64)}`,
    gateCandidateSha: cancelled ? null : "b".repeat(40),
    gateCandidateTreeSha: cancelled ? null : "c".repeat(40),
    provisioned: !cancelled,
    startedAt: run(1).run_started_at,
    completedAt: lateAdvisory ? "2026-07-21T10:50:00.000Z" : "2026-07-21T10:10:00.000Z",
    evidenceLinks: ["https://example.invalid/synthetic-qualification/5000/1"],
    providerHeadroom: null,
  });
  const event = malformed ? { ...built.event, secretMarker: "PRIVATE_SECRET_MARKER" } : built.event;
  const candidate = buildMergeQualificationCandidate({
    repository: qualificationRepository,
    workflowId: "11",
    workflowPath: ".github/workflows/platform-pr.yml",
    runId: "4000",
    runAttempt: "1",
    queueBaseSha: "e".repeat(40),
    pullRequests: [{ number: 1, headSha: "f".repeat(40) }],
    candidateSha: "b".repeat(40),
    candidateTreeSha: "c".repeat(40),
    builtImageDigest: `sha256:${"d".repeat(64)}`,
    policyRevision: "a".repeat(40),
    capturedAt: "2026-07-21T10:00:00.000Z",
  });
  const parent = {
    id: 4000,
    run_attempt: 1,
    workflow_id: 11,
    path: ".github/workflows/platform-pr.yml",
    event: "merge_group",
    status: "completed",
    conclusion: "success",
    head_sha: "b".repeat(40),
    repository: { full_name: qualificationRepository },
    created_at: "2026-07-21T10:00:00.000Z",
    run_started_at: "2026-07-21T10:00:00.000Z",
    updated_at: "2026-07-21T10:10:00.000Z",
  };
  const loss = reconcileMergeQualificationProducerAttempt({
    producer: parent,
    candidate: candidate.record,
    policy: { enabled: true },
    now: new Date(qualificationCheckedAt),
  }).event;
  const archives = new Map([
    [503, buildZip([["event.json", JSON.stringify(loss), 8]])],
    [500, buildZip([["candidate.json", JSON.stringify(candidate.record), 8]])],
    [501, buildZip([["decision.json", JSON.stringify(decision.decision), 8]])],
    [
      502,
      buildZip([
        ["event.json", JSON.stringify(event), 8],
        ["sibling.json", "x".repeat(1_000_000), 8],
      ]),
    ],
  ]);
  const artifact = (id, name, writer) => ({
    id,
    name,
    expired: false,
    workflow_run: { id: writer },
    size_in_bytes: archives.get(id).length,
  });
  const decisionArtifact = artifact(501, "merge-qualification-decision-5000-1", 5000);
  const candidateArtifact = artifact(500, "merge-qualification-candidate-4000-1", 4000);
  const terminalArtifact = orphan
    ? artifact(503, "merge-qualification-producer-terminal-4000-1", 9000)
    : artifact(502, "merge-qualification-terminal-5000-1", 9000);
  const terminalArtifacts = lateAdvisory
    ? [terminalArtifact, artifact(503, "merge-qualification-producer-terminal-4000-1", 9000)]
    : [terminalArtifact];
  const fetchImpl = async (url, request = {}) => {
    const parsed = new URL(url);
    const path = parsed.pathname.replace(`/repos/${qualificationRepository}`, "");
    ledger.push({ path, search: parsed.search, method: request.method ?? "GET" });
    let body;
    if (path === "/graphql")
      body = {
        data: {
          search: {
            issueCount: 0,
            nodes: [],
            pageInfo: { hasNextPage: false, endCursor: null },
          },
        },
      };
    else if (path.startsWith("/contents/"))
      body = { encoding: "base64", content: Buffer.from(policyContent).toString("base64") };
    else if (path.includes("/workflows/platform-merge-qualification.yml/runs"))
      body = { total_count: orphan ? 0 : attempts.length, workflow_runs: orphan ? [] : attempts.map(run) };
    else if (
      (orphan || lateAdvisory) &&
      path.includes("/workflows/platform-pr.yml/runs") &&
      parsed.searchParams.has("created")
    )
      body = { total_count: 1, workflow_runs: [parent] };
    else if (path.includes("/workflows/")) body = { total_count: 0, workflow_runs: [] };
    else if (path === "/search/issues") body = { total_count: 0, items: [] };
    else if (path === "/actions/artifacts") {
      const artifacts = omitted
        ? []
        : terminalArtifacts.filter((item) => item.name === parsed.searchParams.get("name"));
      body = { total_count: artifacts.length, artifacts };
    } else if (path === "/actions/runs/4000/attempts/1") body = parent;
    else if (path === "/actions/runs/5000/attempts/1") body = run(1);
    else if (path === "/actions/runs/4000/attempts/1/jobs")
      body = {
        total_count: 1,
        jobs: [
          {
            id: 600,
            name: "Docker Image Build",
            conclusion: "success",
            steps: [{ name: "Push boot-smoked merge-group image", conclusion: "success" }],
          },
        ],
      };
    else if (path === "/commits")
      body = [{ sha: "a".repeat(40), commit: { committer: { date: "2026-07-21T09:00:00Z" } } }];
    else if (path === `/commits/${"a".repeat(40)}/pulls`)
      body = [{ id: 700, base: { ref: "main" }, merged_at: "2026-07-21T09:30:00Z", merge_commit_sha: "a".repeat(40) }];
    else if (path === "/actions/runs/4000/artifacts") body = { total_count: 1, artifacts: [candidateArtifact] };
    else if (path === "/actions/runs/5000/artifacts") body = { total_count: 1, artifacts: [decisionArtifact] };
    else if (path === "/actions/runs/9000/artifacts")
      body = { total_count: terminalArtifacts.length, artifacts: terminalArtifacts };
    else if (path === "/actions/runs/9000")
      body = {
        id: 9000,
        repository: { full_name: qualificationRepository },
        head_repository: { full_name: qualificationRepository },
        head_branch: "main",
        path: ".github/workflows/platform-merge-qualification-observer.yml",
        event: "schedule",
      };
    else if (/\/actions\/artifacts\/\d+\/zip$/.test(path))
      return new Response(archives.get(Number(path.split("/")[3])));
    else throw new Error(`Unexpected synthetic request ${path}${parsed.search}`);
    return new Response(JSON.stringify(body), { status: 200 });
  };
  return { fetchImpl, ledger, decision, built, archives, loss, candidate: candidate.record, parent };
}

function stagingQualificationTransport({ defect = null, incident = null } = {}) {
  const fixture = stagingFixture;
  const base = qualificationTransport({ repository: fixture.repository });
  const candidate = base.candidate;
  const image = {
    releaseCommit: fixture.releaseCommit,
    platformImage: `registry.example.invalid/synthetic-platform:${fixture.releaseCommit}`,
    platformImageDigest: candidate.builtImageDigest,
  };
  const summary = {
    schemaVersion: "staging-advisory-evidence/v2",
    checkedAt: fixture.checkedAt,
    ...image,
    admission: { outcome: "admitted", error: "" },
    freshness: {
      status: "fresh",
      reason: "synthetic complete window",
      requested: { ...image },
      observed: { ...image, supersedingIdentity: false },
      publicationAt: fixture.checkedAt,
      windowCensus: { admissionAt: "2026-07-21T10:30:00.000Z", publicationAt: fixture.checkedAt, overlaps: [] },
    },
    postWindow: { outcome: "success", error: "" },
    scenarioSeed: { outcome: "success" },
    marketplaceE2e: { outcome: "success" },
    failedPhases: [],
  };
  if (incident?.expected.rootCauseCode === "staging-advisory-seed-or-e2e") {
    summary.marketplaceE2e.outcome = "failure";
    summary.failedPhases = ["marketplace-e2e"];
  }
  if (incident?.expected.rootCauseCode === "terraform-provider-or-state") {
    summary.freshness.status = "unknown";
    summary.postWindow = { outcome: "failure", error: incident.input.diagnostics[0].error };
  }
  const deployRun = {
    id: Number(fixture.deployRunId),
    run_attempt: 1,
    workflow_id: Number(fixture.deployWorkflowId),
    path: ".github/workflows/platform-production.yml",
    repository: { full_name: fixture.repository },
    head_sha: fixture.releaseCommit,
    event: "workflow_dispatch",
    status: "completed",
    conclusion: "success",
    created_at: fixture.deployStartedAt,
    updated_at: fixture.deployCompletedAt,
  };
  const evidenceRun = {
    id: Number(fixture.evidenceRunId),
    run_attempt: 1,
    workflow_id: Number(fixture.evidenceWorkflowId),
    path: ".github/workflows/platform-staging-advisory-evidence.yml",
    repository: { full_name: fixture.repository },
    head_sha: fixture.releaseCommit,
    event: "workflow_dispatch",
    status: "completed",
    conclusion: defect?.startsWith("cancelled-staging-")
      ? "cancelled"
      : defect === "failed-staging-with-fresh-artifact"
        ? "failure"
        : "success",
    created_at: "2026-07-21T10:30:00.000Z",
    updated_at: fixture.checkedAt,
  };
  const step = (name, started_at, completed_at) => ({
    name,
    status: "completed",
    conclusion: "success",
    started_at,
    completed_at,
  });
  const job = {
    id: Number(fixture.deployJobId),
    run_id: deployRun.id,
    run_attempt: deployRun.run_attempt,
    head_sha: deployRun.head_sha,
    name: "Deploy Staging",
    status: "completed",
    conclusion: "success",
    started_at: fixture.deployStartedAt,
    completed_at: fixture.deployCompletedAt,
    steps: [
      step(
        "Activate immutable release before staging mutation",
        "2026-07-21T10:16:00.000Z",
        "2026-07-21T10:16:01.000Z",
      ),
      step("Verify immutable active release image", "2026-07-21T10:17:00.000Z", "2026-07-21T10:17:01.000Z"),
      step("Deploy staging Kubernetes release", "2026-07-21T10:18:00.000Z", fixture.deployAppliedAt),
    ],
  };
  if (defect === "skipped-job") job.conclusion = "skipped";
  if (defect === "wrong-job-attempt") job.run_attempt = 2;
  if (defect === "wrong-job-commit") job.head_sha = "2".repeat(40);
  if (defect === "wrong-job-run") job.run_id = 6001;
  if (defect === "skipped-deploy-step") job.steps[2].conclusion = "skipped";
  if (defect === "green-resolver-only")
    job.steps = [step("Resolve Release", fixture.deployStartedAt, fixture.deployAppliedAt)];
  if (defect === "duplicate-step") job.steps.push(structuredClone(job.steps[2]));
  if (defect === "unknown-freshness") summary.freshness.status = "unknown";
  if (defect === "cancelled-check") {
    summary.marketplaceE2e.outcome = "cancelled";
    summary.failedPhases = ["marketplace-e2e"];
  }
  if (defect === "malformed-summary") summary.freshness.observed.privateMarker = "PRIVATE_SECRET_MARKER";
  const releaseRecord = {
    schemaVersion: "release-health/v1",
    releaseCommit: fixture.releaseCommit,
    workflowRunId: fixture.deployRunId,
    workflowRunAttempt: fixture.deployRunAttempt,
    checkedAt: fixture.deployCompletedAt,
    deploymentRequired: true,
    dispatch: { source: "automatic", runId: "5500", attempt: "1", reason: null },
    staging: {
      result: "success",
      applied: true,
      startedAt: fixture.deployStartedAt,
      completedAt: fixture.deployCompletedAt,
    },
    queue: { mergeSha: fixture.releaseCommit },
  };
  if (defect === "queue-candidate-substitution") releaseRecord.queue.mergeSha = candidate.candidateSha;
  if (defect === "pre-activation-evidence") {
    evidenceRun.created_at = "2026-07-19T10:30:00.000Z";
    job.started_at = "2026-07-19T10:15:00.000Z";
    job.completed_at = "2026-07-19T10:25:00.000Z";
    job.steps = job.steps.map((entry) => ({
      ...entry,
      started_at: entry.started_at.replace("2026-07-21", "2026-07-19"),
      completed_at: entry.completed_at.replace("2026-07-21", "2026-07-19"),
    }));
  }
  const summaryText = JSON.stringify(summary);
  let entries = [["summary.json", summaryText, 8]];
  if (defect === "nested-summary") entries = [["nested/summary.json", summaryText, 8]];
  if (defect === "missing-summary") entries = [["notes.json", "{}", 8]];
  if (defect === "duplicate-summary") entries.push(["summary.json", summaryText, 8]);
  if (defect === "unsafe-zip") entries.push(["../unsafe.json", "{}", 0]);
  if (defect === "bad-json") entries = [["summary.json", "{invalid", 8]];
  if (defect === "oversized-summary")
    entries = [["summary.json", summaryText + " ".repeat(64 * 1024 + 1 - Buffer.byteLength(summaryText)), 8]];
  if (defect === "summary-cap-boundary")
    entries = [["summary.json", summaryText + " ".repeat(64 * 1024 - Buffer.byteLength(summaryText)), 8]];
  if (defect === "large-sibling") entries.push(["sibling.json", "x".repeat(11 * 1024 * 1024), 0]);
  const archive = buildZip(entries);
  const artifact = {
    id: Number(fixture.artifactId),
    name: `staging-advisory-evidence-${fixture.evidenceRunId}-${fixture.evidenceRunAttempt}`,
    expired: false,
    created_at: "2026-07-21T11:00:01.000Z",
    expires_at: "2026-08-20T11:00:01.000Z",
    size_in_bytes: archive.length,
    workflow_run: { id: evidenceRun.id },
    digest: `sha256:${createHash("sha256").update(archive).digest("hex")}`,
  };
  if (defect === "expired-artifact") artifact.expired = true;
  if (defect === "wrong-artifact-run") artifact.workflow_run.id = 7001;
  if (defect === "wrong-artifact-digest") artifact.digest = `sha256:${"0".repeat(64)}`;
  if (defect === "oversized-archive") artifact.size_in_bytes = 256 * 1024 * 1024 + 1;
  const response = (body, headers) => new Response(JSON.stringify(body), { headers });
  const fetchImpl = async (url, request = {}) => {
    const parsed = new URL(url);
    const path = parsed.pathname.replace(`/repos/${fixture.repository}`, "");
    const track = () => base.ledger.push({ path, search: parsed.search, method: request.method ?? "GET" });
    if (path.includes("/workflows/platform-staging-advisory-evidence.yml/runs")) {
      track();
      if (defect === "truncated-staging-runs") return response({ total_count: 1000, workflow_runs: [evidenceRun] });
      if (defect === "missing-staging-total") return response({ workflow_runs: [evidenceRun] });
      return response({
        total_count: defect === "omitted-staging-gather" ? 0 : 1,
        workflow_runs: defect === "omitted-staging-gather" ? [] : [evidenceRun],
      });
    }
    if (path.includes("/workflows/platform-production.yml/runs")) {
      track();
      return response({ total_count: 1, workflow_runs: [deployRun] });
    }
    if (path === "/actions/runs/6000/jobs" || path === "/actions/runs/6000/attempts/1/jobs") {
      track();
      return response({ total_count: 1, jobs: [job] });
    }
    if (path === "/actions/runs/6000/artifacts") {
      track();
      return response({
        total_count: 1,
        artifacts: [{ id: 601, name: "staging-release-health", size_in_bytes: 100, expired: false }],
      });
    }
    if (path === "/actions/artifacts/601/zip") {
      track();
      return new Response(buildZip([["staging-release.json", JSON.stringify(releaseRecord), 8]]));
    }
    if (path === "/actions/runs/7000/artifacts") {
      track();
      if (
        [
          "paged-artifacts",
          "changed-artifact-total",
          "malformed-artifact-link",
          "shifted-artifact-page",
          "duplicate-artifact-id",
        ].includes(defect)
      ) {
        const page = Number(parsed.searchParams.get("page"));
        const siblings = Array.from({ length: 100 }, (_, index) => ({
          id: 800 + index,
          name: `synthetic-sibling-${index}`,
        }));
        const headers = {};
        if (page === 1) {
          const next = new URL(parsed);
          next.searchParams.set("page", "2");
          if (defect === "shifted-artifact-page") next.searchParams.set("per_page", "10");
          headers.link = defect === "malformed-artifact-link" ? "invalid-link" : `<${next.href}>; rel="next"`;
        }
        return response(
          {
            total_count: defect === "changed-artifact-total" && page === 2 ? 102 : 101,
            artifacts:
              page === 1 ? siblings : [defect === "duplicate-artifact-id" ? { ...artifact, id: 800 } : artifact],
          },
          headers,
        );
      }
      const artifacts =
        defect === "omitted-staging-artifact" || defect === "cancelled-staging-without-artifact"
          ? []
          : defect === "duplicate-artifact"
            ? [artifact, { ...artifact, id: 702 }]
            : [artifact];
      return response({ total_count: defect === "truncated-artifacts" ? 101 : artifacts.length, artifacts });
    }
    if (path === "/actions/artifacts/701/zip") {
      track();
      return new Response(archive);
    }
    if (path === `/git/commits/${candidate.candidateSha}` || path === `/git/commits/${fixture.releaseCommit}`) {
      track();
      return response({
        sha: path.split("/").at(-1),
        tree: { sha: candidate.candidateTreeSha },
        parents: [{ sha: candidate.queueBaseSha }],
      });
    }
    if (path === "/actions/runs/4000") {
      track();
      return response({
        ...base.parent,
        run_attempt: defect === "superseded-attempt" ? 2 : 1,
        workflow_id: defect === "wrong-latest-workflow" ? 12 : base.parent.workflow_id,
        conclusion: defect === "contradictory-latest-result" ? "failure" : base.parent.conclusion,
      });
    }
    if (path === `/commits/${fixture.releaseCommit}/pulls`) {
      track();
      return response([{ id: 1, number: 1 }]);
    }
    if (path === "/pulls/1") {
      track();
      return response({
        number: 1,
        head: { sha: defect === "superseded-pr" ? "2".repeat(40) : candidate.pullRequests[0].headSha },
        base: { ref: "main", repo: { full_name: fixture.repository } },
        merge_commit_sha: fixture.releaseCommit,
        merged_at: fixture.mergedAt,
      });
    }
    if (path === "/issues/1/timeline") {
      track();
      return response([
        {
          ...(defect === "identityless-timeline" ? {} : { id: 1 }),
          event: "added_to_merge_queue",
          created_at: fixture.queuedAt,
        },
        {
          ...(defect === "identityless-timeline" ? {} : { id: 2 }),
          event: "merged",
          commit_id: fixture.releaseCommit,
          created_at: fixture.mergedAt,
        },
        ...(defect === "merged-removal"
          ? [{ id: 3, event: "removed_from_merge_queue", created_at: fixture.mergedAt }]
          : []),
      ]);
    }
    if (defect === "omitted-s-gather" && path.includes("/workflows/platform-merge-qualification.yml/runs")) {
      track();
      return response({ total_count: 0, workflow_runs: [] });
    }
    return base.fetchImpl(url, request);
  };
  return { ...base, fetchImpl, summary, archive, releaseRecord };
}

function twentyCandidateTransport({ incident, defect = null } = {}) {
  const base = stagingQualificationTransport({ incident });
  const raw = [{ candidate: base.candidate, decision: base.decision.decision, event: base.built.event }];
  const archives = new Map();
  const artifacts = [];
  const runs = [];
  const parents = new Map();
  const decisions = new Map();
  for (let index = 1; index < 20; index += 1) {
    const candidate = buildMergeQualificationCandidate({
      ...stagingFixture.candidateInput,
      runId: String(4000 + index),
      runAttempt: index === 1 ? "2" : "1",
      candidateSha: (32 + index).toString(16).padStart(40, "0"),
      candidateTreeSha: (64 + index).toString(16).padStart(40, "0"),
      builtImageDigest: `sha256:${(96 + index).toString(16).padStart(64, "0")}`,
      pullRequests: [{ number: index + 1, headSha: (128 + index).toString(16).padStart(40, "0") }],
    });
    expect(candidate.errors).toEqual([]);
    const decision = buildMergeQualificationDecision({
      ...base.decision.decision,
      runId: String(5000 + index),
      runAttempt: index === 1 ? "2" : "1",
      parentRunId: candidate.record.runId,
      parentRunAttempt: candidate.record.runAttempt,
      candidateSha: candidate.record.candidateSha,
      candidateTreeSha: candidate.record.candidateTreeSha,
      builtImageDigest: candidate.record.builtImageDigest,
    });
    expect(decision.errors).toEqual([]);
    const terminalState = ["passed", "failed", "infrastructure_error", "cancelled_evicted"][index % 4];
    const proof = ["passed", "failed"].includes(terminalState);
    const event = buildMergeQualificationEvent({
      ...decision.decision,
      terminalState,
      reasonCodes: [
        {
          passed: "gate_passed",
          failed: "gate_failed",
          infrastructure_error: "advisory_result_missing",
          cancelled_evicted: "candidate_evicted",
        }[terminalState],
      ],
      builtImageDigest: proof ? candidate.record.builtImageDigest : null,
      imageDigest: proof ? candidate.record.builtImageDigest : null,
      gateCandidateSha: proof ? candidate.record.candidateSha : null,
      gateCandidateTreeSha: proof ? candidate.record.candidateTreeSha : null,
      provisioned: proof,
      startedAt: "2026-07-21T10:00:00.000Z",
      completedAt: new Date(Date.parse("2026-07-21T10:00:00.000Z") + (60 + index * 31) * 1000).toISOString(),
      evidenceLinks: [`https://example.invalid/synthetic-twenty-candidate/${index}`],
      providerHeadroom: index % 2 ? null : { headroomRuns: index },
    });
    expect(event.errors).toEqual([]);
    raw.push({ candidate: candidate.record, decision: decision.decision, event: event.event });
    const run = {
      id: Number(decision.decision.runId),
      run_attempt: Number(decision.decision.runAttempt),
      workflow_id: 77,
      path: decision.decision.workflowPath,
      event: "workflow_dispatch",
      status: "completed",
      conclusion:
        terminalState === "passed" ? "success" : terminalState === "cancelled_evicted" ? "cancelled" : "failure",
      head_sha: "a".repeat(40),
      repository: { full_name: stagingFixture.repository },
      display_title: `Merge Qualification producer ${candidate.record.runId}-${candidate.record.runAttempt}`,
      created_at: event.event.startedAt,
      run_started_at: event.event.startedAt,
    };
    runs.push(run);
    if (index === 1) runs.push({ ...run, run_attempt: 1, conclusion: "success" });
    parents.set(candidate.record.runId, {
      ...base.parent,
      id: Number(candidate.record.runId),
      run_attempt: Number(candidate.record.runAttempt),
      head_sha: candidate.record.candidateSha,
    });
    decisions.set(decision.decision.runId, run);
    for (const [offset, name, writer, fileName, record] of [
      [
        0,
        `merge-qualification-candidate-${candidate.record.runId}-${candidate.record.runAttempt}`,
        Number(candidate.record.runId),
        "candidate.json",
        candidate.record,
      ],
      [1, `merge-qualification-decision-${run.id}-${run.run_attempt}`, run.id, "decision.json", decision.decision],
      [2, `merge-qualification-terminal-${run.id}-${run.run_attempt}`, 9000, "event.json", event.event],
    ]) {
      const id = 10000 + index * 3 + offset;
      const bytes = buildZip([[fileName, JSON.stringify(record), 8]]);
      archives.set(id, bytes);
      artifacts.push({ id, name, expired: false, workflow_run: { id: writer }, size_in_bytes: bytes.length });
    }
  }
  if (defect === "conflicting-terminals") {
    const conflict = { ...raw[1].event, terminalState: "passed", reasonCodes: ["gate_passed"] };
    const bytes = buildZip([["event.json", JSON.stringify(conflict), 8]]);
    archives.set(19999, bytes);
    artifacts.push({
      ...artifacts.find((artifact) => artifact.name === "merge-qualification-terminal-5001-2"),
      id: 19999,
      workflow_run: { id: 9001 },
      size_in_bytes: bytes.length,
    });
  }
  const response = (body) => new Response(JSON.stringify(body));
  const fetchImpl = async (url, request = {}) => {
    const parsed = new URL(url);
    const path = parsed.pathname.replace(`/repos/${stagingFixture.repository}`, "");
    const track = () => base.ledger.push({ path, search: parsed.search, method: request.method ?? "GET" });
    if (path.includes("/workflows/platform-merge-qualification.yml/runs")) {
      track();
      const first = await (await base.fetchImpl(url, request)).json();
      const all = [...runs.slice(8), ...first.workflow_runs, ...runs.slice(0, 8)].reverse();
      return response({ total_count: all.length, workflow_runs: all });
    }
    if (path === "/actions/artifacts") {
      const selected = artifacts.filter((artifact) => artifact.name === parsed.searchParams.get("name"));
      if (selected.length) {
        track();
        if (defect === "missing-latest" && selected[0].name === "merge-qualification-terminal-5001-2")
          return response({ total_count: 0, artifacts: [] });
        return response({ total_count: selected.length, artifacts: selected });
      }
    }
    const attempt = /^\/actions\/runs\/(\d+)\/attempts\/(\d+)$/.exec(path);
    if (attempt && (parents.has(attempt[1]) || decisions.has(attempt[1]))) {
      track();
      return response(parents.get(attempt[1]) ?? decisions.get(attempt[1]));
    }
    if (path === "/actions/runs/9001") {
      track();
      const original = await (await base.fetchImpl(url.replace("/runs/9001", "/runs/9000"), request)).json();
      return response({ ...original, id: 9001 });
    }
    const listing = /^\/actions\/runs\/(\d+)\/artifacts$/.exec(path);
    if (listing && (parents.has(listing[1]) || decisions.has(listing[1]) || ["9000", "9001"].includes(listing[1]))) {
      track();
      const selected = artifacts.filter((artifact) => String(artifact.workflow_run.id) === listing[1]);
      if (listing[1] === "9000") {
        const original = await (await base.fetchImpl(url, request)).json();
        selected.push(...original.artifacts);
      }
      return response({ total_count: selected.length, artifacts: selected });
    }
    const archive = /^\/actions\/artifacts\/(\d+)\/zip$/.exec(path);
    if (archive && archives.has(Number(archive[1]))) {
      track();
      return new Response(archives.get(Number(archive[1])));
    }
    return base.fetchImpl(url, request);
  };
  return { ...base, raw, fetchImpl };
}

describe("canonical advisory collection", () => {
  const collect = async (fixture, checkedAt = qualificationCheckedAt) =>
    collectDeliveryHealth(
      {
        repository: fixture.candidate?.repository ?? qualificationRepository,
        checkedAt,
        publicationMode: "hourly",
        updateIssues: false,
        fetchImpl: fixture.fetchImpl,
        sleep: async () => {},
      },
      { policy },
    );

  it("scheduled collection joins S records without replacing source", async () => {
    const workflow = await readFile(
      new URL("../.github/workflows/platform-delivery-health.yml", import.meta.url),
      "utf8",
    );
    expect(workflow).toContain("pnpm run ops -- release-health:delivery-health");
    expect(workflow).toContain("--update-issues true");
    expect(SUBCOMMANDS["release-health:delivery-health"].script).toBe("release-health-delivery-health.mjs");
    const fixture = stagingQualificationTransport();
    expect(buildMergeQualificationCandidate(stagingFixture.candidateInput).record).toEqual(fixture.candidate);
    const directory = await mkdtemp(join(tmpdir(), "synthetic-staging-lineage-command-"));
    const spy = vi.spyOn(globalThis, "fetch").mockImplementation(fixture.fetchImpl);
    try {
      const out = join(directory, "health.json");
      const markdownOut = join(directory, "health.md");
      const summaryOut = join(directory, "summary.md");
      expect(
        await runDeliveryHealthCommand(
          [
            "--repository",
            stagingFixture.repository,
            "--checked-at",
            qualificationCheckedAt,
            "--out",
            out,
            "--markdown-out",
            markdownOut,
            "--github-summary",
            summaryOut,
            "--update-issues",
            "false",
          ],
          {},
          { policy },
        ),
      ).toBe(0);
      const record = JSON.parse(await readFile(out, "utf8"));
      expect(record.qualification).toMatchObject({
        schemaVersion: "delivery-health-qualification/v3",
        status: "complete",
        candidates: [fixture.candidate],
        stagingJoins: [
          {
            status: "joined",
            candidateSha: fixture.candidate.candidateSha,
            mergeSha: stagingFixture.releaseCommit,
            stagingRunId: "6000",
            evidenceRunId: "7000",
          },
        ],
      });
      expect(record.qualification.events).toEqual([fixture.built.event]);
      expect(record.qualification.metrics).toMatchObject({
        schemaVersion: "advisory-qualification-metrics/v1",
        counts: { success: 1, cancellation: 0, infrastructure: 0, application: 0, unknown: 0 },
        elapsedSeconds: { sampleCount: 1, p50: 600, p90: 600, p95: 600 },
        staging: { denominator: 1, catches: 0, orphans: 0, unknown: 0 },
        headroom: { sampleCount: 0, unknownCount: 1, min: null, max: null },
      });
      expect(record.qualification.stagingEvidence[0].summary).toEqual(fixture.summary);
      expect(record.qualification.metrics.latestOutcomes[0]).toMatchObject({
        runId: "5000",
        runAttempt: "1",
        eligible: true,
        classifierClass: "isolated",
        identityAvailable: true,
      });
      const markdown = await readFile(markdownOut, "utf8");
      expect(markdown).toContain("5000 / 1 | joined | staging-lineage-joined");
      expect(markdown).toContain(stagingFixture.releaseCommit);
      expect(markdown).toContain("Qualification staging catches: 0 / 1; orphans: 0; unknown disposition: 0");
      expect(markdown).toContain(`| ${fixture.candidate.builtImageDigest} |`);
      expect(await readFile(summaryOut, "utf8")).toContain("6000 / 1 | 7000 / 1");
      expect(
        fixture.ledger.some((entry) => entry.path.includes("/workflows/platform-staging-advisory-evidence.yml/runs")),
      ).toBe(true);
      expect(fixture.ledger.some((entry) => entry.path === "/actions/artifacts/701/zip")).toBe(true);
      expect(fixture.ledger.some((entry) => entry.path === "/actions/runs/6000/attempts/1/jobs")).toBe(true);
      expect(fixture.ledger.some((entry) => entry.path === "/actions/artifacts/500/zip")).toBe(true);
      expect(fixture.ledger.some((entry) => entry.path === "/issues/1/timeline")).toBe(true);
      expect(fixture.ledger.every((entry) => entry.method === "GET" || entry.path === "/graphql")).toBe(true);
    } finally {
      spy.mockRestore();
      await rm(directory, { recursive: true, force: true });
    }
    for (const defect of ["omitted-staging-gather", "omitted-staging-artifact", "omitted-s-gather", "superseded-pr"]) {
      const omitted = await collect(stagingQualificationTransport({ defect }));
      expect(
        omitted.record.qualification.stagingJoins.some((entry) => entry.status === "joined"),
        defect,
      ).toBe(false);
      if (defect !== "omitted-s-gather") expect(omitted.record.qualification.status, defect).toBe("partial");
      expect(omitted.record.qualification.metrics.staging.denominator, defect).toBe(0);
      if (defect === "omitted-s-gather") expect(omitted.record.qualification.metrics.counts.success).toBe(0);
    }
  });

  it.each(["collection", "publication"])(
    "keeps partial evidence and exits as failed when the hosted %s deadline is reached",
    async (phase) => {
      const workflow = parse(
        await readFile(new URL("../.github/workflows/platform-delivery-health.yml", import.meta.url), "utf8"),
      );
      const collector = workflow.jobs.publish.steps.find((step) => step.id === "collect");
      expect(Number(collector.env.DELIVERY_HEALTH_TIMEOUT_MS)).toBeLessThan(
        (workflow.jobs.publish["timeout-minutes"] - 3) * 60_000,
      );
      expect(Number(collector.env.DELIVERY_HEALTH_TIMEOUT_MS)).toBeLessThanOrEqual(DELIVERY_HEALTH_MAX_TIMEOUT_MS);
      expect(workflow.jobs.publish.steps.find((step) => step.name === "Upload delivery-health record").if).toBe(
        "always()",
      );
      expect(workflow.jobs.reporter.if).toBe("${{ always() && needs.publish.result == 'failure' }}");
      const fixture = qualificationTransport({ disabled: true });
      const directory = await mkdtemp(join(tmpdir(), "delivery-health-deadline-"));
      const out = join(directory, "health.json");
      const markdownOut = join(directory, "health.md");
      const outputs = join(directory, "outputs");
      const summary = join(directory, "summary");
      let stalled = 0;
      let aborted = 0;
      const writes = [];
      const error = vi.spyOn(console, "error").mockImplementation(() => {});
      const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation((input, request) => {
        const url = new URL(input);
        if (url.pathname.includes("/issues") && request.method !== "GET") writes.push(request.method);
        const publication =
          url.pathname.endsWith("/search/issues") && url.searchParams.get("q").includes("delivery-health-sli/v1");
        const collection = url.pathname.endsWith("/workflows/platform-pr.yml/runs");
        if ((phase === "collection" && collection) || (phase === "publication" && publication)) {
          stalled += 1;
          return new Promise((_, reject) => {
            const signal = request.signal;
            const refuse = () => {
              aborted += 1;
              reject(signal.reason);
            };
            if (signal.aborted) refuse();
            else signal.addEventListener("abort", refuse, { once: true });
          });
        }
        return fixture.fetchImpl(input, request);
      });
      try {
        expect(
          await runDeliveryHealthCommand(
            [
              "--repository",
              qualificationRepository,
              "--checked-at",
              qualificationCheckedAt,
              "--out",
              out,
              "--markdown-out",
              markdownOut,
              "--github-output",
              outputs,
              "--github-summary",
              summary,
              "--update-issues",
              "true",
            ],
            { DELIVERY_HEALTH_TIMEOUT_MS: "250" },
            { policy },
          ),
        ).toBe(2);
        expect(stalled).toBe(1);
        expect(aborted).toBe(1);
        expect(writes).toEqual([]);
        const record = JSON.parse(await readFile(out, "utf8"));
        expect(record.completeness.status).toBe("partial");
        expect(record.completeness.reasons).toContain(`source:${phase}-deadline`);
        expect(record.slis.every((sli) => sli.status === "insufficient-data")).toBe(true);
        expect(await readFile(markdownOut, "utf8")).toContain("completeness: **partial**");
        expect(await readFile(summary, "utf8")).toContain(`source:${phase}-deadline`);
        expect(await readFile(outputs, "utf8")).toContain("p0_breach_count=0");
        expect(error).toHaveBeenCalledWith(expect.stringContaining(`${phase} deadline`));
      } finally {
        fetchSpy.mockRestore();
        error.mockRestore();
        await rm(directory, { recursive: true, force: true });
      }
    },
  );

  it("renders independent twenty-candidate metrics without aggregate injection", async () => {
    const incident = JSON.parse(
      await readFile(
        new URL("./fixtures/platform-deploy-incidents/staging-advisory-e2e-authentication.json", import.meta.url),
        "utf8",
      ),
    );
    const fixture = twentyCandidateTransport({ incident });
    const result = await collect(fixture);
    const metrics = result.record.qualification.metrics;
    expect(result.record.qualification.status).toBe("partial");
    const totals = { success: 0, cancellation: 0, infrastructure: 0, application: 0 };
    const elapsed = [];
    const headroom = [];
    let namespaces = 0;
    for (const { event } of fixture.raw) {
      if (event.terminalState === "passed") totals.success += 1;
      if (event.terminalState === "cancelled_evicted") totals.cancellation += 1;
      if (event.terminalState === "infrastructure_error") totals.infrastructure += 1;
      if (event.terminalState === "failed") totals.application += 1;
      elapsed.push((new Date(event.completedAt).getTime() - new Date(event.startedAt).getTime()) / 1000);
      if (event.providerHeadroom !== null) headroom.push(event.providerHeadroom.headroomRuns);
      if (event.provisioned) namespaces += 1;
    }
    elapsed.sort((a, b) => a - b);
    expect(totals).toEqual({ success: 5, cancellation: 5, infrastructure: 5, application: 5 });
    expect(metrics).toMatchObject({
      candidateCount: 20,
      counts: { ...totals, unknown: 0 },
      success: { numerator: 5, denominator: 15, rate: 1 / 3 },
      namespaceCount: namespaces,
      namespaceUnknownCount: 0,
      elapsedSeconds: { sampleCount: elapsed.length, p50: elapsed[9], p90: elapsed[17], p95: elapsed[18] },
      staging: { catches: 1, denominator: 1, orphans: 0, unknown: 4, application: 1, infrastructure: 0 },
      headroom: {
        sampleCount: headroom.length,
        unknownCount: 20 - headroom.length,
        min: Math.min(...headroom),
        max: Math.max(...headroom),
      },
      completeness: { status: "partial", terminalCount: 20, unknownCount: 0 },
    });
    expect(metrics.latestOutcomes).toHaveLength(20);
    expect(new Set(metrics.latestOutcomes.map((entry) => entry.candidateSha)).size).toBe(20);
    expect(metrics.latestOutcomes.find((entry) => entry.runId === "5001").runAttempt).toBe("2");
    expect(result.record.qualification.candidates.find((entry) => entry.runId === "4001").runAttempt).toBe("2");
    expect(
      (await collect(twentyCandidateTransport({ incident }), "2026-07-22T12:00:00.000Z")).record.qualification.metrics,
    ).toEqual(metrics);
    expect(
      metrics.latestOutcomes
        .filter((entry) => entry.outcome === "cancellation")
        .every((entry) => !entry.provisioned && entry.staging.status === "not-eligible"),
    ).toBe(true);
    expect(result.markdown).toContain("success: 5; cancellation: 5; infrastructure: 5; application: 5; unknown: 0");
    expect(result.markdown).toContain("staging-advisory-seed-or-e2e");
    expect(fixture.ledger.filter((entry) => /\/zip$/.test(entry.path)).length).toBeGreaterThan(60);
    expect(fixture.ledger.some((entry) => entry.path === "/actions/artifacts/10004/zip")).toBe(true);
    expect(fixture.ledger.some((entry) => entry.path === "/actions/runs/5001/attempts/1")).toBe(false);
    for (const defect of ["missing-latest", "conflicting-terminals"]) {
      const control = twentyCandidateTransport({ incident, defect });
      const refused = await collect(control);
      expect(refused.record.qualification.status, defect).toBe("partial");
      expect(refused.record.qualification.metrics.counts, defect).toMatchObject({ application: 4, unknown: 1 });
      expect(refused.record.qualification.metrics.success.rate, defect).toBeNull();
      expect(refused.record.qualification.metrics.namespaceUnknownCount, defect).toBe(1);
      expect(
        refused.record.qualification.metrics.latestOutcomes.find((entry) => entry.runId === "5001"),
        defect,
      ).toMatchObject({
        provisioned: null,
        staging: { status: "unknown" },
      });
      expect(refused.markdown, defect).toContain("unknown provisioning: 1");
      expect(refused.record.qualification.reasons, defect).toContain(
        `qualification:5001/2:${defect === "missing-latest" ? "missing" : "invalid"}`,
      );
      if (defect === "conflicting-terminals") {
        expect(control.ledger.some((entry) => entry.path === "/actions/artifacts/19999/zip")).toBe(true);
        expect(
          resolveMergeQualificationTerminalReplay({
            decision: control.raw[1].decision,
            records: [
              JSON.stringify(control.raw[1].event),
              JSON.stringify({ ...control.raw[1].event, terminalState: "passed", reasonCodes: ["gate_passed"] }),
            ],
          }).errors,
        ).toEqual(["terminal_payload_conflict"]);
      }
      expect(
        refused.record.qualification.metrics.latestOutcomes.find((entry) => entry.runId === "5001").runAttempt,
      ).toBe("2");
    }
    const empty = qualificationTransport({ repository: stagingFixture.repository });
    const transport = empty.fetchImpl;
    empty.fetchImpl = async (url, request) =>
      new URL(url).pathname.includes("/workflows/platform-merge-qualification.yml/runs")
        ? new Response(JSON.stringify({ total_count: 0, workflow_runs: [] }))
        : transport(url, request);
    const zero = (await collect(empty)).record.qualification.metrics;
    expect(zero).toMatchObject({
      candidateCount: 0,
      success: { denominator: 0, rate: null },
      elapsedSeconds: { sampleCount: 0, p50: null, p90: null, p95: null },
      headroom: { sampleCount: 0, unknownCount: 0, min: null, max: null },
    });
  });

  it("maps H-level catch classes without changing canonical denominators", async () => {
    const workflowUrl = new URL("../.github/workflows/platform-production.yml", import.meta.url);
    const before = await readFile(workflowUrl, "utf8");
    const jobs = parse(before).jobs;
    const graph = Object.fromEntries(Object.entries(jobs).map(([name, job]) => [name, job.needs ?? []]));
    expect(jobs["deploy-staging"].name).toBe("Deploy Staging");
    expect(graph["deploy-production"]).toContain("deploy-staging");
    const source = representativeSource();
    const canonical = (qualification) =>
      buildDeliveryHealth({
        checkedAt: qualificationCheckedAt,
        repository: stagingFixture.repository,
        policy,
        source: { ...source, qualification },
        apiStatus: {},
      });
    const baseline = canonical(undefined).record;
    const releaseBefore = buildReleaseHealthReport({
      records: source.deployRuns.flatMap((run) => run.releaseArtifacts ?? []),
      checkedAt: qualificationCheckedAt,
    });
    for (const [name, expected] of [
      ["staging-advisory-e2e-authentication", "application"],
      ["terraform-provider-state", "infrastructure"],
    ]) {
      const incident = JSON.parse(
        await readFile(new URL(`./fixtures/platform-deploy-incidents/${name}.json`, import.meta.url), "utf8"),
      );
      expect(classifyDeploymentRootCause(incident.input)).toMatchObject(incident.expected);
      const result = await collect(stagingQualificationTransport({ incident }));
      expect(result.record.qualification.metrics.stagingOutcomes).toEqual([
        {
          runId: "7000",
          runAttempt: "1",
          classification: expected,
          rootCauseCode: incident.expected.rootCauseCode,
          joined: expected === "application",
        },
      ]);
      expect(result.record.qualification.metrics.staging.catches).toBe(expected === "application" ? 1 : 0);
      expect(result.record.qualification.metrics.staging.denominator).toBe(expected === "application" ? 1 : 0);
      const projected = canonical(result.record.qualification).record;
      const prior = structuredClone(result.record.qualification);
      prior.schemaVersion = "delivery-health-qualification/v2";
      delete prior.metrics;
      expect(projected.windows).toEqual(baseline.windows);
      expect(projected.slis).toEqual(canonical(prior).record.slis);
      if (expected === "application") expect(projected.slis).toEqual(baseline.slis);
      expect(
        buildReleaseHealthReport({
          records: source.deployRuns.flatMap((run) => run.releaseArtifacts ?? []),
          checkedAt: qualificationCheckedAt,
        }),
      ).toEqual(releaseBefore);
    }
    expect(await readFile(workflowUrl, "utf8")).toBe(before);
    expect(
      Object.fromEntries(
        Object.entries(parse(await readFile(workflowUrl, "utf8")).jobs).map(([name, job]) => [name, job.needs ?? []]),
      ),
    ).toEqual(graph);
  });

  it("keeps cancelled checks and merged removals unknown rather than inventing catches or evictions", async () => {
    for (const defect of ["cancelled-check", "merged-removal"]) {
      const result = await collect(stagingQualificationTransport({ defect }));
      expect(result.record.qualification.metrics).toMatchObject({
        counts: { success: 1, cancellation: 0 },
        staging: { catches: 0, denominator: 0, unknown: 1 },
      });
      expect(result.record.qualification.metrics.latestOutcomes[0].staging.catch).toBe(false);
      if (defect === "merged-removal") {
        expect(result.record.qualification.stagingJoins[0].reason).toBe("staging-causality-refused");
        expect(result.record.qualification.metrics.staging.orphans).toBe(1);
      }
    }
  });

  it("reads exact real transport ZIP bytes as unknown orphan evidence without inventing S", async () => {
    const real = realStagingFixture;
    const archive = Buffer.from(real.archiveBase64, "base64");
    expect(createHash("sha256").update(archive).digest("hex")).toBe(real.archiveSha256);
    const parsed = readStagingAdvisoryArchive(archive);
    expect(parsed.summarySha256).toBe(real.summarySha256);
    expect(createHash("sha256").update(real.summaryJson, "utf8").digest("hex")).toBe(real.summarySha256);
    expect(parsed.summary).toEqual(JSON.parse(real.summaryJson));
    expect(parsed.summary.platformImageDigest).toBe(
      "sha256:053ea5cc75fb22d233bda8cb7f6cc47f68267a7fe7565d755a13fd748a605c00",
    );
    expect(parsed.summary.freshness.status).toBe("unknown");
    expect(parsed.summary.postWindow.outcome).toBe("failure");
    const producer = await readFile(
      new URL("../.github/workflows/platform-staging-advisory-evidence.yml", import.meta.url),
      "utf8",
    );
    expect(producer).toContain("name: staging-advisory-evidence-${{ github.run_id }}-${{ github.run_attempt }}");
    expect(producer).toContain("artifacts/staging-advisory-evidence/summary.json");
    expect(producer).toContain("artifacts/hosted-responsive-evidence");
    expect(real.deployJob.steps.find((step) => step.name === "Deploy staging Kubernetes release")).toMatchObject({
      status: "completed",
      conclusion: "success",
    });
    const ledger = [];
    const result = await collectDeliveryHealth(
      {
        repository: real.evidenceRun.repository.full_name,
        checkedAt: "2026-11-05T12:00:00Z",
        publicationMode: "hourly",
        updateIssues: false,
        sleep: async () => {},
        fetchImpl: async (url) => {
          const path = new URL(url).pathname.replace("/repos/chase-sets/chase-sets", "");
          ledger.push(path);
          const response = (body) => new Response(JSON.stringify(body));
          if (path === "/graphql")
            return response({
              data: { search: { issueCount: 0, nodes: [], pageInfo: { hasNextPage: false, endCursor: null } } },
            });
          if (path.startsWith("/contents/"))
            return response({
              encoding: "base64",
              content: Buffer.from(
                JSON.stringify({
                  schemaVersion: "merge-qualification-policy/v1",
                  enabled: true,
                  owner: "synthetic-transport-control",
                  ceiling: { dollarCeilingUsd: 25, maxQualificationsPerDay: 20 },
                  enabledAt: "2026-10-20T00:00:00Z",
                  expiresAt: "2026-11-10T00:00:00Z",
                }),
              ).toString("base64"),
            });
          if (path.includes("/workflows/platform-staging-advisory-evidence.yml/runs"))
            return response({ total_count: 1, workflow_runs: [real.evidenceRun] });
          if (path.includes("/workflows/")) return response({ total_count: 0, workflow_runs: [] });
          if (path === "/search/issues") return response({ total_count: 0, items: [] });
          if (path === `/actions/runs/${real.evidenceRun.id}/artifacts`)
            return response({ total_count: 1, artifacts: [real.artifact] });
          if (path === `/actions/artifacts/${real.artifact.id}/zip`) return new Response(archive);
          throw new Error(`unexpected real replay request ${path}`);
        },
      },
      { policy },
    );
    expect(result.record.qualification).toMatchObject({
      status: "partial",
      events: [],
      candidates: [],
      stagingJoins: [],
      reasons: ["qualification:staging:orphan-unknown-freshness"],
      stagingEvidence: [{ deployment: null, summarySha256: real.summarySha256 }],
    });
    expect(ledger).toContain(`/actions/artifacts/${real.artifact.id}/zip`);
    expect(result.markdown).toContain("qualification:staging:orphan-unknown-freshness");
    expect(result.record.qualification.metrics.staging).toMatchObject({ catches: 0, denominator: 0, orphans: 1 });
  });

  it.each(["cancelled-staging-without-artifact", "cancelled-staging-with-fresh-artifact"])(
    "does not qualify %s",
    async (defect) => {
      const fixture = stagingQualificationTransport({ defect });
      const { record, markdown } = await collect(fixture);
      expect(record.qualification.stagingJoins.some((entry) => entry.status === "joined")).toBe(false);
      expect(record.qualification).toMatchObject({
        status: "partial",
        stagingEvidence: [],
        metrics: { staging: { denominator: 0, catches: 0 } },
      });
      expect(record.qualification.reasons).toContain("qualification:staging:7000/1:cancelled");
      expect(markdown).toContain("qualification:staging:7000/1:cancelled");
      expect(fixture.ledger.some(({ path }) => path === "/actions/runs/7000/artifacts")).toBe(false);
    },
  );

  it("still collects a fresh staging window when a separate advisory phase failed", async () => {
    const { record } = await collect(stagingQualificationTransport({ defect: "failed-staging-with-fresh-artifact" }));
    expect(record.qualification.stagingJoins[0].status).toBe("joined");
  });

  it("staging source refuses unsafe archives, incomplete artifacts and nonexecuted deployment authority", async () => {
    expect(
      (await collect(stagingQualificationTransport({ defect: "large-sibling" }))).record.qualification.stagingJoins[0]
        .status,
    ).toBe("joined");
    for (const defect of ["summary-cap-boundary", "paged-artifacts", "identityless-timeline"])
      expect(
        (await collect(stagingQualificationTransport({ defect }))).record.qualification.stagingJoins[0].status,
        defect,
      ).toBe("joined");
    for (const defect of [
      "nested-summary",
      "missing-summary",
      "duplicate-summary",
      "unsafe-zip",
      "bad-json",
      "oversized-summary",
      "expired-artifact",
      "wrong-artifact-run",
      "wrong-artifact-digest",
      "oversized-archive",
      "duplicate-artifact",
      "truncated-artifacts",
      "truncated-staging-runs",
      "missing-staging-total",
      "changed-artifact-total",
      "malformed-artifact-link",
      "shifted-artifact-page",
      "duplicate-artifact-id",
      "skipped-deploy-step",
      "wrong-job-attempt",
      "wrong-job-commit",
      "wrong-job-run",
      "green-resolver-only",
      "duplicate-step",
      "unknown-freshness",
      "malformed-summary",
      "superseded-attempt",
      "wrong-latest-workflow",
      "contradictory-latest-result",
      "queue-candidate-substitution",
    ]) {
      const result = await collect(stagingQualificationTransport({ defect }));
      expect(result.record.qualification.status, defect).toBe("partial");
      expect(
        result.record.qualification.stagingJoins.some((entry) => entry.status === "joined"),
        defect,
      ).toBe(false);
      expect(JSON.stringify(result), defect).not.toContain("PRIVATE_SECRET_MARKER");
    }
    const skipped = await collect(stagingQualificationTransport({ defect: "skipped-job" }));
    expect(skipped.record.qualification.status).toBe("complete");
    expect(skipped.record.qualification.stagingJoins[0].status).toBe("unknown");
    const preActivation = await collect(stagingQualificationTransport({ defect: "pre-activation-evidence" }));
    expect(preActivation.record.qualification.status).toBe("complete");
    expect(preActivation.record.qualification.reasons).toEqual([]);
    expect(preActivation.record.qualification.stagingJoins[0].status).toBe("unknown");
  });

  it("scheduled collection reaches render without replacing source", async () => {
    const workflow = await readFile(
      new URL("../.github/workflows/platform-delivery-health.yml", import.meta.url),
      "utf8",
    );
    expect(workflow).toContain("pnpm run ops -- release-health:delivery-health");
    expect(SUBCOMMANDS["release-health:delivery-health"].script).toBe("release-health-delivery-health.mjs");
    const fixture = qualificationTransport();
    expect(fixture.decision.errors).toEqual([]);
    expect(fixture.built.errors).toEqual([]);
    const directory = await mkdtemp(join(tmpdir(), "10968-impl-g1-command-"));
    const out = join(directory, "health.json");
    const markdownOut = join(directory, "health.md");
    const spy = vi.spyOn(globalThis, "fetch").mockImplementation(fixture.fetchImpl);
    try {
      expect(
        await runDeliveryHealthCommand(
          [
            "--repository",
            qualificationRepository,
            "--checked-at",
            qualificationCheckedAt,
            "--out",
            out,
            "--markdown-out",
            markdownOut,
            "--github-summary",
            join(directory, "summary.md"),
            "--update-issues",
            "false",
          ],
          {},
          { policy },
        ),
      ).toBe(0);
      const record = JSON.parse(await readFile(out, "utf8"));
      expect(record.qualification).toMatchObject({
        status: "complete",
        attempts: [{ runId: "5000", runAttempt: "1", status: "terminal", terminalState: "passed" }],
      });
      expect(record.qualification.events).toEqual([fixture.built.event]);
      const markdown = await readFile(markdownOut, "utf8");
      expect(markdown).toContain("5000 / 1 | success | terminal | passed");
      expect(markdown.indexOf("| rolling24h |")).toBeLessThan(markdown.indexOf("### Advisory qualification evidence"));
      expect(fixture.ledger.filter((entry) => entry.path.endsWith("/zip")).map((entry) => entry.path)).toEqual([
        "/actions/artifacts/501/zip",
        "/actions/artifacts/500/zip",
        "/actions/artifacts/502/zip",
      ]);
      expect(fixture.ledger.every((entry) => entry.method === "GET" || entry.path === "/graphql")).toBe(true);
    } finally {
      spy.mockRestore();
      await rm(directory, { recursive: true, force: true });
    }
    const omitted = await collect(qualificationTransport({ omitted: true }));
    expect(omitted.record.qualification.status).toBe("partial");
    expect(omitted.record.qualification.events).toEqual([]);
  });

  it("latest attempt inventory preserves terminal conclusions and zero-event renders", async () => {
    for (const attempts of [
      [1, 2],
      [2, 1],
    ]) {
      const fixture = qualificationTransport({ attempts });
      const result = await collect(fixture);
      expect(result.record.qualification.attempts).toEqual([
        {
          runId: "5000",
          runAttempt: "2",
          conclusion: "success",
          status: "invalid",
          terminalState: null,
          classifierClass: null,
          eligible: null,
          identityAvailable: null,
        },
      ]);
      expect(result.record.qualification.events).toEqual([]);
      expect(result.record.qualification.reasons).toEqual(["qualification:5000/2:invalid"]);
      expect(result.markdown).toContain("5000 / 2 | success | invalid | unknown");
    }
    for (const conclusion of [
      "success",
      "failure",
      "neutral",
      "cancelled",
      "skipped",
      "timed_out",
      "action_required",
      "stale",
      "startup_failure",
      "future_unknown",
    ]) {
      const result = await collect(qualificationTransport({ conclusion, omitted: true }));
      expect(result.record.qualification.attempts).toMatchObject([
        { conclusion: conclusion === "future_unknown" ? "unknown" : conclusion, status: "missing" },
      ]);
      expect(result.record.qualification.status).toBe("partial");
      expect(result.record.qualification.events).toEqual([]);
    }
    for (const id of ["9007199254740993", "9007199254740992"]) {
      const result = await collect(qualificationTransport({ advisoryId: id }));
      expect(result.record.qualification).toMatchObject({
        status: "partial",
        attempts: [{ runId: id, status: "invalid" }],
        events: [],
      });
      expect(result.markdown).toContain(`${id} / 1`);
    }
    const fixture = qualificationTransport({ terminalState: "cancelled_evicted", conclusion: "cancelled" });
    expect(fixture.built.errors).toEqual([]);
    const evicted = await collect(fixture);
    expect(evicted.record.qualification.events).toMatchObject([
      { terminalState: "cancelled_evicted", provisioned: false, identityAvailable: false },
    ]);
    expect(evicted.record.windows.rolling24h.releases.ephemeral.denominator).toBe(0);
  });

  it("gathers a synthetic dispatch-loss terminal through the canonical producer reader", async () => {
    const fixture = qualificationTransport({ orphan: true });
    expect(fixture.loss).toBeTruthy();
    const result = await collect(fixture);
    expect(result.record.qualification).toMatchObject({
      status: "complete",
      attempts: [
        {
          kind: "producer",
          runId: "4000",
          runAttempt: "1",
          status: "terminal",
          terminalState: "infrastructure_error",
          eligible: true,
        },
      ],
    });
    expect(result.record.qualification.producerEvents).toEqual([fixture.loss]);
    expect(fixture.ledger.some((entry) => entry.path === "/actions/artifacts/503/zip")).toBe(true);
    expect(fixture.ledger.some((entry) => entry.path === "/commits")).toBe(true);
  });

  it("preserves a late-advisory cleanup conflict instead of accepting dispatch loss", async () => {
    const fixture = qualificationTransport({ lateAdvisory: true });
    expect(fixture.built.errors).toEqual([]);
    const result = await collect(fixture);
    expect(result.record.qualification).toMatchObject({
      status: "partial",
      attempts: [
        { runId: "5000", runAttempt: "1", status: "terminal", terminalState: "passed" },
        { kind: "producer", runId: "4000", runAttempt: "1", status: "conflict", terminalState: null },
      ],
      producerEvents: [],
      reasons: ["qualification:4000/1:advisory_cleanup_complete"],
    });
    expect(fixture.ledger.some((entry) => entry.path === "/actions/runs/5000/attempts/1")).toBe(true);
  });

  it("does not demand a terminal for proven scope-skipped decisions", async () => {
    for (const [classifierClass, reason] of [
      ["not_applicable", "docs_or_test_only"],
      ["persistent_required", "migration_schema"],
    ]) {
      const fixture = qualificationTransport({ omitted: true });
      fixture.archives.set(
        501,
        buildZip([
          [
            "decision.json",
            JSON.stringify({ ...fixture.decision.decision, classifierClass, classifierReasonCodes: [reason] }),
            8,
          ],
        ]),
      );
      const result = await collect(fixture);
      expect(result.record.qualification).toMatchObject({
        status: "complete",
        attempts: [{ status: "not-required", eligible: false, classifierClass }],
        events: [],
      });
      expect(fixture.ledger.some((entry) => entry.path === "/actions/artifacts")).toBe(false);
    }
  });

  it("paged collection rejects truncation and exact-payload violations", async () => {
    const control = qualificationTransport();
    const text = JSON.stringify(control.built.event);
    control.archives.set(
      502,
      buildZip([
        ["event.json", text + " ".repeat(64 * 1024 - Buffer.byteLength(text)), 8],
        ["sibling.json", "x".repeat(11 * 1024 * 1024), 0],
      ]),
    );
    expect(Buffer.byteLength(readQualificationArchive(control.archives.get(502)))).toBe(64 * 1024);
    expect(() =>
      readQualificationArchive(
        buildZip([["event.json", text + " ".repeat(64 * 1024 + 1 - Buffer.byteLength(text)), 8]]),
      ),
    ).toThrow("exceeds its byte bound");
    expect((await collect(control)).record.qualification.status).toBe("complete");
    for (const entries of [
      [["nested/event.json", text, 8]],
      [["notes.json", "{}", 8]],
      [["event.json", "{not-json", 8]],
      [
        ["event.json", text, 8],
        ["event.json", text, 8],
      ],
      [["event.json", text + " ".repeat(64 * 1024 + 1 - Buffer.byteLength(text)), 8]],
      [
        ["event.json", text, 8],
        ["../unsafe.json", "{}", 0],
      ],
      [["event.json", JSON.stringify({ ...control.built.event, schemaVersion: "merge-qualification-event/v999" }), 8]],
    ]) {
      const fixture = qualificationTransport();
      fixture.archives.set(502, buildZip(entries));
      const result = await collect(fixture);
      expect(result.record.qualification.status).toBe("partial");
      expect(result.record.qualification.events).toEqual([]);
    }
    await expect(
      readBoundedQualificationArchive(
        new Response("tiny", { headers: { "content-length": String(256 * 1024 * 1024 + 1) } }),
      ),
    ).rejects.toThrow("qualification_archive_size_invalid");
    let cancelled = false;
    await expect(
      readBoundedQualificationArchive({
        body: {
          getReader: () => ({
            read: async () => ({ done: false, value: { byteLength: 256 * 1024 * 1024 + 1 } }),
            cancel: async () => {
              cancelled = true;
            },
            releaseLock: () => {},
          }),
        },
      }),
    ).rejects.toThrow("qualification_archive_size_invalid");
    expect(cancelled).toBe(true);
  });

  it("mixed windows preserve legacy alerts and isolate one malformed record", async () => {
    const valid = await collect(qualificationTransport());
    const invalid = await collect(qualificationTransport({ malformed: true }));
    const source = representativeSource();
    const health = (qualification) =>
      buildDeliveryHealth({
        checkedAt: "2026-07-18T12:00:00.000Z",
        publicationMode: "hourly",
        repository: qualificationRepository,
        policy,
        source: { ...source, qualification },
        apiStatus: {},
      });
    const legacy = health(undefined);
    const disabled = await collect(qualificationTransport({ disabled: true }));
    expect(health(disabled.record.qualification).record.slis).toEqual(legacy.record.slis);
    expect(health(valid.record.qualification).record.slis).toEqual(legacy.record.slis);
    const joined = (await collect(stagingQualificationTransport())).record.qualification;
    const qualifiedHealth = (qualification) =>
      buildDeliveryHealth({
        checkedAt: qualificationCheckedAt,
        repository: stagingFixture.repository,
        policy,
        source: { ...source, qualification },
        apiStatus: {},
      });
    const qualifiedLegacy = qualifiedHealth(undefined);
    for (const [reason, mutate, restore] of [
      [
        "qualification:record-invalid",
        (value) => {
          value.stagingEvidence.push({ ...value.stagingEvidence[0], extra: true });
        },
        (value) => {
          value.stagingEvidence.pop();
        },
      ],
      [
        "qualification:metrics-invalid",
        (value) => {
          value.metrics.latestOutcomes.push({ ...value.metrics.latestOutcomes[0], extra: true });
        },
        (value) => {
          value.metrics.latestOutcomes.pop();
        },
      ],
    ]) {
      const mixed = structuredClone(joined);
      mutate(mixed);
      const malformed = qualifiedHealth(mixed);
      expect(malformed.record.completeness.reasons).toEqual([reason]);
      expect(malformed.record.slis).toEqual(withWholeReportTargetsSuppressed(qualifiedLegacy.record.slis));
      restore(mixed);
      expect(qualifiedHealth(mixed).record.slis).toEqual(qualifiedLegacy.record.slis);
    }
    const malformed = health(invalid.record.qualification);
    expect(malformed.record.completeness.reasons).toEqual(["qualification:5000/1:invalid"]);
    expect(malformed.record.slis).toEqual(withWholeReportTargetsSuppressed(legacy.record.slis));
    expect(JSON.stringify(invalid)).not.toContain("PRIVATE_SECRET_MARKER");
    expect(health(valid.record.qualification).record.slis).toEqual(legacy.record.slis);
  });

  it("mixed windows isolate an eligible malformed lineage record beside complete legacy v1 evidence", async () => {
    const joined = await collect(stagingQualificationTransport());
    const source = representativeSource();
    const legacyRecords = structuredClone(source.deployRuns);
    const health = (qualification) =>
      buildDeliveryHealth({
        checkedAt: "2026-07-18T12:00:00.000Z",
        publicationMode: "hourly",
        repository: stagingFixture.repository,
        policy,
        source: { ...source, qualification },
        apiStatus: {},
      });
    const baseline = health(undefined);
    expect(health(joined.record.qualification).record.slis).toEqual(baseline.record.slis);
    const mixed = structuredClone(joined.record.qualification);
    const malformed = structuredClone(mixed.stagingEvidence[0]);
    malformed.deployment.mapping.release.pullRequests[0].extra = "PRIVATE_SECRET_MARKER";
    mixed.stagingEvidence.push(malformed);
    const refused = health(mixed);
    expect(refused.record.completeness.reasons).toEqual(["qualification:record-invalid"]);
    expect(refused.record.slis).toEqual(withWholeReportTargetsSuppressed(baseline.record.slis));
    expect(JSON.stringify(refused)).not.toContain("PRIVATE_SECRET_MARKER");
    mixed.stagingEvidence.pop();
    expect(health(mixed).record.slis).toEqual(baseline.record.slis);
    expect(source.deployRuns).toEqual(legacyRecords);
    expect(joined.record.qualification.stagingEvidence[0].deployment.mapping.release.mergeSha).toBe(
      stagingFixture.releaseCommit,
    );
    const legacy = qualificationTransport({ repository: stagingFixture.repository });
    const v1 = structuredClone((await collect(legacy)).record.qualification);
    v1.schemaVersion = "delivery-health-qualification/v1";
    delete v1.enabledAt;
    delete v1.candidates;
    delete v1.stagingEvidence;
    delete v1.stagingJoins;
    delete v1.metrics;
    expect(health(v1).record.slis).toEqual(baseline.record.slis);
  });

  it("refuses future, open, inconsistent and oversized persisted lineage envelopes", async () => {
    const valid = (await collect(stagingQualificationTransport())).record.qualification;
    const health = (qualification) =>
      buildDeliveryHealth({
        checkedAt: qualificationCheckedAt,
        publicationMode: "hourly",
        repository: stagingFixture.repository,
        policy,
        source: { qualification },
        apiStatus: {},
      });
    for (const mutate of [
      (value) => {
        value.schemaVersion = "delivery-health-qualification/v999";
      },
      (value) => {
        value.extra = "PRIVATE_SECRET_MARKER";
      },
      (value) => {
        value.enabledAt = "2026-02-30T00:00:00Z";
      },
      (value) => {
        value.stagingEvidence[0].summarySha256 = "0".repeat(64);
      },
      (value) => {
        value.stagingEvidence[0].summaryJson += " ";
      },
      (value) => {
        value.stagingEvidence[0].workflowPath = ".github/workflows/other.yml";
      },
      (value) => {
        value.stagingEvidence[0].deployment.mapping.release.pullRequests[0].mergedAt = "2026-02-30T00:00:00Z";
      },
      (value) => {
        value.stagingJoins[0].mergeSha = value.candidates[0].candidateSha;
      },
      (value) => {
        value.candidates[0].repository = "synthetic-other/fixture";
      },
      (value) => {
        value.stagingEvidence = Array(1025).fill(value.stagingEvidence[0]);
      },
      (value) => {
        value.stagingJoins = [];
      },
    ]) {
      const value = structuredClone(valid);
      mutate(value);
      const result = health(value);
      expect(result.record.completeness.reasons).toEqual(["qualification:record-invalid"]);
      expect(JSON.stringify(result)).not.toContain("PRIVATE_SECRET_MARKER");
    }
  });

  it("recursively closes metrics and rejects contradictory counts, percentiles, headroom and completeness", async () => {
    const valid = (await collect(stagingQualificationTransport())).record.qualification;
    const health = (qualification) =>
      buildDeliveryHealth({
        checkedAt: qualificationCheckedAt,
        repository: stagingFixture.repository,
        policy,
        source: { qualification },
        apiStatus: {},
      });
    const mutations = [
      (value) => {
        value.metrics.schemaVersion = "advisory-qualification-metrics/v999";
      },
      (value) => {
        value.metrics.counts.success = "1";
      },
      (value) => {
        value.metrics.success.denominator = 0;
      },
      (value) => {
        value.metrics.success.rate = 2;
      },
      (value) => {
        value.metrics.namespaceUnknownCount = 1;
      },
      (value) => {
        value.metrics.elapsedSeconds.p50 = -1;
      },
      (value) => {
        value.metrics.elapsedSeconds.p90 = 601;
      },
      (value) => {
        value.metrics.elapsedSeconds.p95 = Infinity;
      },
      (value) => {
        value.metrics.elapsedSeconds.sampleCount = 0;
      },
      (value) => {
        value.metrics.headroom.min = 0;
      },
      (value) => {
        value.metrics.headroom.unknownCount = 0;
      },
      (value) => {
        value.metrics.staging.catches = 1;
      },
      (value) => {
        value.metrics.completeness.status = "partial";
      },
      (value) => {
        value.metrics.completeness.terminalCount = 2;
      },
      (value) => {
        value.metrics.latestOutcomes[0].runAttempt = "2";
      },
      (value) => {
        value.metrics.latestOutcomes[0].staging.catch = true;
      },
      (value) => {
        value.metrics.stagingOutcomes[0].joined = false;
      },
      (value) => {
        value.metrics.latestOutcomes = Array(1025).fill(value.metrics.latestOutcomes[0]);
      },
    ];
    const closeObjects = (value, path = []) => {
      if (!value || typeof value !== "object") return;
      if (!Array.isArray(value))
        mutations.push((record) => {
          let target = record.metrics;
          for (const key of path) target = target[key];
          target.extra = "PRIVATE_SECRET_MARKER";
        });
      for (const [key, child] of Object.entries(value)) closeObjects(child, [...path, key]);
    };
    closeObjects(valid.metrics);
    for (const mutate of mutations) {
      const value = structuredClone(valid);
      mutate(value);
      const result = health(value);
      expect(result.record.completeness.reasons).toEqual(["qualification:metrics-invalid"]);
      expect(JSON.stringify(result)).not.toContain("PRIVATE_SECRET_MARKER");
    }
    expect(health(valid).record.qualification.metrics).toEqual(valid.metrics);
    for (const headroom of [null, { headroomRuns: -1 }, { headroomRuns: "2" }, { headroomRuns: 1, extra: true }]) {
      const fixture = qualificationTransport();
      const event = { ...fixture.built.event, providerHeadroom: headroom };
      fixture.archives.set(502, buildZip([["event.json", JSON.stringify(event), 8]]));
      const result = await collect(fixture);
      expect(result.record.qualification.metrics.headroom).toEqual({
        sampleCount: 0,
        unknownCount: 1,
        min: null,
        max: null,
      });
      expect(result.record.qualification.status).toBe(headroom === null ? "complete" : "partial");
    }
  });

  it("default-off real-scale command preserves legacy alerts, old retries and independent last-N cohorts", async () => {
    const fixture = qualificationTransport({ disabled: true });
    const epoch = Date.parse("2026-01-01T00:00:00Z");
    const timestamps = Array.from({ length: 14624 }, (_, index) => new Date(epoch + index * 1000).toISOString());
    const old = (index) => timestamps[index];
    const pulls = Array.from({ length: 4207 }, (_, index) => ({
      number: index + 1,
      state: "MERGED",
      isDraft: false,
      createdAt: old(index),
      updatedAt: old(index + 1),
      mergedAt: old(index + 1),
      changedFiles: 1,
      files: { totalCount: 1, nodes: [{ path: "scripts/example.mjs", additions: 1, deletions: 0 }] },
      reviews: { totalCount: 0, nodes: [] },
    }));
    const historicalRun = run(10000, "push", "success");
    const runs = Array.from({ length: 14623 }, (_, index) => ({
      ...historicalRun,
      id: index + 10000,
      created_at: old(index),
      run_started_at: old(index),
      updated_at: old(index + 1),
    }));
    for (let index = 0; index < 10; index += 1) {
      Object.assign(runs[index], {
        event: "pull_request",
        conclusion: "failure",
        created_at: "2026-07-21T10:00:00Z",
        run_started_at: "2026-07-21T10:00:00Z",
        updated_at: "2026-07-21T11:00:00Z",
        repository: { full_name: qualificationRepository },
        workflow_id: 12,
        head_sha: "a".repeat(40),
        status: "completed",
      });
    }
    Object.assign(runs[10], {
      event: "pull_request",
      run_attempt: 2,
      run_started_at: "2026-07-21T11:20:00Z",
      updated_at: "2026-07-21T11:30:00Z",
      repository: { full_name: qualificationRepository },
      workflow_id: 12,
      head_sha: "a".repeat(40),
      status: "completed",
    });
    for (let index = 11; index < 32; index += 1)
      Object.assign(runs[index], {
        event: "merge_group",
        run_started_at: "2026-07-01T10:50:00Z",
        updated_at: "2026-07-01T11:00:00Z",
      });
    const requests = [];
    const partitions = [];
    const selectRange = (values, timestamp) => {
      const indexed = values
        .map((value) => ({ value, created: Date.parse(timestamp(value)) }))
        .sort((left, right) => left.created - right.created);
      const lowerBound = (target) => {
        let left = 0;
        let right = indexed.length;
        while (left < right) {
          const midpoint = Math.floor((left + right) / 2);
          if (indexed[midpoint].created < target) left = midpoint + 1;
          else right = midpoint;
        }
        return left;
      };
      const cache = new Map();
      return (range) => {
        if (!cache.has(range)) {
          const [start, end] = range ? range.split("..").map(Date.parse) : [-Infinity, Infinity];
          const first = lowerBound(start);
          const last = lowerBound(end + 1);
          cache.set(range, {
            length: last - first,
            slice: (from, to) =>
              indexed
                .slice(Math.max(first, last - to), Math.max(first, last - from))
                .reverse()
                .map(({ value }) => value),
          });
        }
        return cache.get(range);
      };
    };
    const selectPulls = selectRange(pulls, (pull) => pull.createdAt);
    const selectRuns = selectRange(runs, (entry) => entry.created_at);
    const response = (values, total, url, key) => {
      const page = Number(url.searchParams.get("page") ?? 1);
      const headers = {};
      if (page * 100 < total) {
        const next = new URL(url);
        next.searchParams.set("page", String(page + 1));
        headers.link = `<${next.href}>; rel="next"`;
      }
      return new Response(JSON.stringify({ total_count: total, [key]: values.slice((page - 1) * 100, page * 100) }), {
        headers,
      });
    };
    const fetchImpl = async (input, request = {}) => {
      const url = new URL(input);
      requests.push({ path: url.pathname, search: url.search, body: request.body });
      if (url.pathname === "/graphql") {
        const variables = JSON.parse(request.body).variables;
        const range = /created:([^ ]+)/.exec(variables.query ?? "")?.[1];
        const selected = selectPulls(range);
        const offset = Number(variables.cursor ?? 0);
        const connection = {
          issueCount: selected.length,
          totalCount: selected.length,
          nodes: selected.slice(offset, offset + 100),
          pageInfo: { hasNextPage: offset + 100 < selected.length, endCursor: String(offset + 100) },
        };
        return new Response(JSON.stringify({ data: { search: connection } }));
      }
      if (url.pathname.endsWith("/workflows/platform-pr.yml/runs")) {
        const range = url.searchParams.get("created");
        const selected = selectRuns(range);
        // Synthetic rows, matching the recorded provider's saturated 2500 counts.
        const total = Math.min(selected.length, 2500);
        if (!url.searchParams.has("page")) partitions.push({ range, total });
        return response(selected, total, url, "workflow_runs");
      }
      if (url.pathname.endsWith(`/runs/${runs[10].id}/attempts/1`))
        return new Response(JSON.stringify({ ...runs[10], run_attempt: 1, updated_at: runs[10].created_at }));
      return fixture.fetchImpl(input, request);
    };
    const directory = await mkdtemp(join(tmpdir(), "10968-impl-g3-scale-"));
    const out = join(directory, "health.json");
    const markdownOut = join(directory, "health.md");
    const spy = vi.spyOn(globalThis, "fetch").mockImplementation(fetchImpl);
    try {
      expect(
        await runDeliveryHealthCommand(
          [
            "--repository",
            qualificationRepository,
            "--checked-at",
            qualificationCheckedAt,
            "--out",
            out,
            "--markdown-out",
            markdownOut,
            "--github-summary",
            join(directory, "summary.md"),
            "--update-issues",
            "false",
          ],
          {},
          { policy },
        ),
      ).toBe(0);
      const record = JSON.parse(await readFile(out, "utf8"));
      expect(record.completeness).toMatchObject({ status: "complete", reasons: [] });
      expect(record.qualification).toMatchObject({ status: "disabled" });
      expect(record.slis).toContainEqual(
        expect.objectContaining({ id: "pull-request-ci-success", status: "breaching", sample: 11 }),
      );
      expect(record.windows.rolling24h.prs.platformPr.pullRequest).toMatchObject({
        runCount: 11,
        numerator: 1,
        denominator: 11,
      });
      expect(record.windows.lastN.prs.platformPr.mergeGroup.runCount).toBe(20);
      expect(record.windows.lastN.prs.created).toBe(20);
      expect(record.windows.lastN.prs.merged).toBe(20);
      expect(await readFile(markdownOut, "utf8")).not.toContain("Alerts are suppressed");
      expect(requests.some((entry) => entry.search.includes("created="))).toBe(true);
      expect(requests.some((entry) => entry.path.endsWith(`/runs/${runs[10].id}/attempts/1`))).toBe(true);
      expect(partitions[0].total).toBe(2500);
      expect(
        partitions.some(({ range, total }) => {
          if (total !== 2500) return false;
          const [start, end] = range.split("..").map(Date.parse);
          const midpoint = Math.floor((start / 1000 + Math.floor(end / 1000)) / 2) * 1000;
          return [
            [start, midpoint + 999],
            [midpoint + 1000, end],
          ].every(([from, to]) =>
            partitions.some((child) => {
              const bounds = child.range.split("..").map(Date.parse);
              return child.total === 2500 && bounds[0] === from && bounds[1] === to;
            }),
          );
        }),
      ).toBe(true);
    } finally {
      spy.mockRestore();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("uses the partition probe as page one and validates its link and later totals", async () => {
    const fixture = qualificationTransport({ disabled: true });
    const created = "2026-07-21T10:00:00.000Z";
    const runs = Array.from({ length: 101 }, (_, index) =>
      run(index + 40000, "push", "success", { created_at: created, updated_at: created }),
    );
    for (const defect of [null, "next-link", "page-two-total"]) {
      const requestedPages = [];
      const result = await collectDeliveryHealth(
        {
          repository: qualificationRepository,
          checkedAt: qualificationCheckedAt,
          publicationMode: "hourly",
          updateIssues: false,
          sleep: async () => {},
          fetchImpl: async (input, request) => {
            const url = new URL(input);
            if (!url.pathname.endsWith("/workflows/platform-pr.yml/runs")) return fixture.fetchImpl(input, request);
            const page = Number(url.searchParams.get("page") ?? 1);
            requestedPages.push(page);
            const next = new URL(url);
            next.searchParams.set("page", "2");
            if (defect === "next-link") next.hostname = "fixture.invalid";
            return Response.json(
              {
                total_count: page === 2 && defect === "page-two-total" ? 102 : runs.length,
                workflow_runs: runs.slice((page - 1) * 100, page * 100),
              },
              { headers: page === 1 ? { link: `<${next.href}>; rel="next"` } : {} },
            );
          },
        },
        { policy },
      );
      expect(requestedPages, defect).toEqual(defect === "next-link" ? [1] : [1, 2]);
      expect(result.record.query.sourceRunIds.platformPr, defect).toHaveLength(defect ? 0 : runs.length);
      expect(result.record.completeness.reasons.includes("source:platform-pr-runs"), defect).toBe(Boolean(defect));
    }
  });

  it.each([null, "wrong-attempt", "no-quota", "unknown-quota", "transient"])(
    "uses only exact attempt timing and leaves out an old run whose metadata changed today (%s)",
    async (defect) => {
      const fixture = qualificationTransport({ disabled: true });
      const pull = {
        id: 26196733348,
        workflow_id: 274293632,
        event: "pull_request",
        repository: { full_name: qualificationRepository },
        head_sha: "a".repeat(40),
        status: "completed",
        conclusion: "success",
        run_attempt: 1,
        created_at: "2026-05-20T23:50:58Z",
        run_started_at: "2026-05-20T23:50:58Z",
        updated_at: "2026-07-21T11:00:00Z",
      };
      const rerun = {
        ...pull,
        id: pull.id + 1,
        run_attempt: 2,
        run_started_at: "2026-07-21T10:00:00Z",
        updated_at: "2026-07-21T10:55:00Z",
      };
      const merge = {
        ...pull,
        id: pull.id + 2,
        event: "merge_group",
        run_started_at: "2026-07-17T10:00:00Z",
        updated_at: "2026-07-17T10:59:00Z",
      };
      const attempted = [];
      const { record } = await collectDeliveryHealth(
        {
          repository: qualificationRepository,
          checkedAt: qualificationCheckedAt,
          updateIssues: false,
          publicationMode: "hourly",
          sleep: async () => {},
          fetchImpl: async (input, request) => {
            const path = new URL(input).pathname;
            let response;
            if (path.endsWith("/workflows/platform-pr.yml/runs"))
              response = Response.json({ total_count: 3, workflow_runs: [pull, rerun, merge] });
            else if (path.endsWith(`/runs/${rerun.id}/attempts/1`))
              response = Response.json({ ...rerun, run_attempt: 1 });
            else if (path.includes("/attempts/")) {
              attempted.push(path);
              if (path.endsWith(`/runs/${rerun.id}/attempts/2`))
                response =
                  defect === "transient"
                    ? new Response(null, { status: 503 })
                    : Response.json({
                        ...rerun,
                        updated_at: "2026-07-21T10:02:23Z",
                        run_attempt: defect === "wrong-attempt" ? 1 : 2,
                      });
              else if (path.endsWith(`/runs/${merge.id}/attempts/1`))
                response = Response.json({ ...merge, updated_at: "2026-07-17T10:03:00Z" });
              else throw new Error("unexpected historical timing lookup");
            } else response = await fixture.fetchImpl(input, request);
            if (path.endsWith("/workflows/platform-pr.yml/runs") && defect !== "unknown-quota")
              response.headers.set("x-ratelimit-remaining", defect === "no-quota" ? "50" : "1000");
            // Search has its own, much smaller quota and must not stand in for the core one.
            if (path === "/search/issues") {
              response.headers.set("x-ratelimit-remaining", "27");
              response.headers.set("x-ratelimit-resource", "search");
            }
            return response;
          },
        },
        { policy: { ...policy, windows: { ...policy.windows, lastN: 1 } } },
      );
      expect(record.windows.rolling24h.prs.platformPr.combined.runCount).toBe(1);
      expect(record.windows.rolling24h.prs.platformPr.pullRequest.firstAttempt.runIds).toEqual([rerun.id]);
      expect(record.windows.rolling24h.prs.platformPr.combined.executionSeconds).toEqual({
        sampleCount: defect ? 0 : 1,
        p50: defect ? null : 143,
        p90: defect ? null : 143,
        collectionComplete: !defect,
      });
      expect(record.windows.rolling7d.prs.platformPr.combined.executionSeconds.p90).toBe(defect ? null : 180);
      expect(record.windows.lastN.prs.platformPr.combined.executionSeconds.p90).toBe(defect ? null : 143);
      expect(attempted.sort()).toEqual(
        defect === "no-quota" || defect === "unknown-quota"
          ? []
          : [
              `/repos/${qualificationRepository}/actions/runs/${rerun.id}/attempts/2`,
              `/repos/${qualificationRepository}/actions/runs/${merge.id}/attempts/1`,
            ],
      );
    },
  );

  it.each([
    [350, 350, true],
    [901, 900, false],
  ])("times a busy day up to the lookup limit (%i runs, %i lookups)", async (count, lookups, complete) => {
    const fixture = qualificationTransport({ disabled: true });
    const runs = Array.from({ length: count }, (_, index) => ({
      id: index + 60000,
      workflow_id: 274293632,
      event: index % 2 ? "merge_group" : "pull_request",
      repository: { full_name: qualificationRepository },
      head_sha: "a".repeat(40),
      status: "completed",
      conclusion: "success",
      run_attempt: 1,
      created_at: "2026-07-21T10:00:00Z",
      run_started_at: "2026-07-21T10:00:00Z",
      updated_at: "2026-07-21T10:10:00Z",
    }));
    // Finished between the cutoff and the history read, so it was still running at the cutoff.
    const afterCutoff = new Date(Date.parse(qualificationCheckedAt) + 60_000).toISOString();
    Object.assign(runs[0], { run_started_at: "2026-07-21T10:30:00Z", updated_at: afterCutoff });
    let timed = 0;
    const { record } = await collectDeliveryHealth(
      {
        repository: qualificationRepository,
        checkedAt: qualificationCheckedAt,
        updateIssues: false,
        publicationMode: "hourly",
        sleep: async () => {},
        fetchImpl: async (input, request) => {
          const url = new URL(input);
          const attempt = /\/actions\/runs\/(\d+)\/attempts\/1$/.exec(url.pathname);
          if (attempt) {
            timed += 1;
            return Response.json(runs[Number(attempt[1]) - 60000]);
          }
          if (!url.pathname.endsWith("/workflows/platform-pr.yml/runs")) return fixture.fetchImpl(input, request);
          const page = Number(url.searchParams.get("page") ?? 1);
          const next = new URL(url);
          next.searchParams.set("page", String(page + 1));
          return Response.json(
            { total_count: count, workflow_runs: runs.slice((page - 1) * 100, page * 100) },
            {
              headers: {
                "x-ratelimit-remaining": "5000",
                ...(page * 100 < count && { link: `<${next.href}>; rel="next"` }),
              },
            },
          );
        },
      },
      { policy },
    );
    expect(timed).toBe(lookups);
    expect(record.windows.rolling24h.prs.platformPr.combined.executionSeconds).toEqual({
      sampleCount: lookups - 1,
      p50: complete ? 600 : null,
      p90: complete ? 600 : null,
      collectionComplete: complete,
    });
  });

  it("does not turn missing rate-limit headers into an exhausted quota or a retriable permission refusal", async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(Response.json({}))
      .mockResolvedValueOnce(
        Response.json({}, { headers: { "x-ratelimit-remaining": "400", "x-ratelimit-reset": "1784635016" } }),
      )
      .mockResolvedValueOnce(new Response(null, { status: 403 }))
      .mockResolvedValueOnce(Response.json({}, { headers: { "x-ratelimit-remaining": "0" } }));
    const client = createGitHubClient({ repository: qualificationRepository, fetchImpl, sleep: async () => {} });
    await client.json("/example");
    expect(client.status()).toMatchObject({ rateLimitRemaining: null, rateLimitResetAt: null });
    await client.json("/example");
    await expect(client.json("/example")).rejects.toThrow();
    expect(client.status()).toMatchObject({ rateLimitRemaining: 400, rateLimited: false, retryCount: 0 });
    await client.json("/example");
    expect(client.status()).toMatchObject({ rateLimitRemaining: 0, rateLimited: false, retryCount: 0 });
    expect(fetchImpl).toHaveBeenCalledTimes(4);
  });

  it.each([false, true])(
    "enriches deploy attempt starts without treating late metadata edits as deployments (missing rerun start: %s)",
    async (missingRerunStart) => {
      const fixture = qualificationTransport({ disabled: true });
      const old = deployRun(26129505326, "success", {
        created_at: "2026-05-19T22:36:37Z",
        run_started_at: "2026-05-19T22:36:37Z",
        updated_at: "2026-07-21T11:59:00Z",
      });
      const rerun = deployRun(29129505326, "success", {
        created_at: "2026-05-18T13:00:00Z",
        run_started_at: missingRerunStart ? null : "2026-07-18T13:00:00Z",
        updated_at: "2026-07-18T13:03:00Z",
        run_attempt: 2,
      });
      const recovery = deployRun(30129505326, "success", {
        created_at: "2026-07-21T10:00:00Z",
        run_started_at: "2026-07-21T10:01:00Z",
        updated_at: "2026-07-21T10:03:00Z",
        display_title: "Platform Deploy (staging recovery only)",
      });
      const deployReads = [];
      const { record } = await collectDeliveryHealth(
        {
          repository: qualificationRepository,
          checkedAt: qualificationCheckedAt,
          publicationMode: "hourly",
          updateIssues: false,
          sleep: async () => {},
          fetchImpl: async (input, request) => {
            const path = new URL(input).pathname;
            if (path.endsWith("/workflows/platform-production.yml/runs"))
              return Response.json({ total_count: 3, workflow_runs: [old, rerun, recovery] });
            const match = /\/actions\/runs\/(\d+)\/(jobs|artifacts)$/.exec(path);
            if (match) {
              const [, id, endpoint] = match;
              deployReads.push(`${id}/${endpoint}`);
              if (endpoint === "jobs")
                return Response.json({
                  total_count: 1,
                  jobs: [{ id: Number(id), name: "Deploy Staging", conclusion: "success" }],
                });
              return Response.json({ total_count: 0, artifacts: [] });
            }
            return fixture.fetchImpl(input, request);
          },
        },
        { policy: { ...policy, windows: { ...policy.windows, lastN: 1 } } },
      );
      expect(record.query.sourceRunIds.platformDeploy).toEqual(missingRerunStart ? [] : [rerun.id, recovery.id]);
      expect(record.windows.rolling24h.releases.actual.runCount).toBe(0);
      expect(record.windows.rolling7d.releases.actual.runCount).toBe(missingRerunStart ? 0 : 1);
      expect(record.windows.lastN.releases.actual.runCount).toBe(missingRerunStart ? 0 : 1);
      expect(record.completeness.reasons.includes("source:platform-deploy-runs")).toBe(missingRerunStart);
      expect(deployReads.sort()).toEqual(
        missingRerunStart
          ? []
          : [`${rerun.id}/artifacts`, `${rerun.id}/jobs`, `${recovery.id}/artifacts`, `${recovery.id}/jobs`],
      );
    },
  );

  it("partitioned history reconciles exact parents split by the page policy", async () => {
    const end = Date.parse(qualificationCheckedAt);
    const runs = Array.from({ length: 201 }, (_, index) => {
      const created = new Date(Math.floor((index * end) / 201_000) * 1000).toISOString();
      return run(index + 40000, "push", "success", { created_at: created, updated_at: created });
    });
    for (const changed of [false, true]) {
      const fixture = qualificationTransport({ disabled: true });
      const fetchImpl = async (input, request) => {
        const url = new URL(input);
        if (!url.pathname.endsWith("/workflows/platform-pr.yml/runs")) return fixture.fetchImpl(input, request);
        const [start, finish] = url.searchParams.get("created").split("..").map(Date.parse);
        const selected = runs.filter((entry) => {
          const created = Date.parse(entry.created_at);
          return created >= start && created <= finish;
        });
        return new Response(
          JSON.stringify({
            total_count: selected.length + (changed && start === 0 && finish === end + 999 ? 1 : 0),
            workflow_runs: selected.slice(0, 100),
          }),
        );
      };
      const result = await collectDeliveryHealth(
        {
          repository: qualificationRepository,
          checkedAt: qualificationCheckedAt,
          publicationMode: "hourly",
          updateIssues: false,
          fetchImpl,
          sleep: async () => {},
        },
        { policy: { ...policy, collection: { ...policy.collection, maxPages: 1 } } },
      );
      expect(result.record.completeness.reasons, String(changed)).toEqual(changed ? ["source:platform-pr-runs"] : []);
      expect(result.record.completeness.status, String(changed)).toBe(changed ? "partial" : "complete");
    }
  });

  it.each([
    { oldPrefix: true, changedTotal: false },
    { oldPrefix: true, changedTotal: true },
    { oldPrefix: false, changedTotal: false },
  ])(
    "reconciles overlapping deploy reads (old prefix: $oldPrefix; changed total: $changedTotal)",
    async ({ oldPrefix, changedTotal }) => {
      const fixture = qualificationTransport({ disabled: true });
      const end = Date.parse(qualificationCheckedAt);
      const pivot = end - 366 * 86_400_000;
      const rows = [oldPrefix ? "1990-01-01T00:00:00Z" : "2025-12-01T00:00:00Z", "2026-07-20T00:00:00Z"].flatMap(
        (created, group) =>
          Array.from({ length: 60 }, (_, offset) =>
            deployRun(52000 + group * 60 + offset, "success", {
              created_at: created,
              run_started_at: created,
              updated_at: created,
            }),
          ),
      );
      if (oldPrefix)
        Object.assign(rows[0], {
          run_attempt: 2,
          run_started_at: "2026-07-20T00:05:00Z",
          updated_at: "2026-07-20T00:10:00Z",
        });
      let active = 0;
      let peak = 0;
      const attempted = [];
      const result = await collectDeliveryHealth(
        {
          repository: qualificationRepository,
          checkedAt: qualificationCheckedAt,
          publicationMode: "hourly",
          updateIssues: false,
          sleep: async () => {},
          fetchImpl: async (input, request) => {
            const url = new URL(input);
            if (!url.pathname.endsWith("/workflows/platform-production.yml/runs"))
              return fixture.fetchImpl(input, request);
            const range = url.searchParams.get("created");
            const [start, finish] = range.split("..").map(Date.parse);
            const root = start === 0 && finish === end + 999;
            attempted.push(range);
            active += 1;
            peak = Math.max(peak, active);
            try {
              await new Promise((resolve) => setTimeout(resolve, start === 0 ? 10 : 2));
              const selected = rows.filter(
                (row) => Date.parse(row.created_at) >= start && Date.parse(row.created_at) <= finish,
              );
              return Response.json({
                total_count: selected.length + (!root && start > 0 && changedTotal ? 1 : 0),
                workflow_runs: selected.slice(0, 100),
              });
            } finally {
              active -= 1;
            }
          },
        },
        { policy: { ...policy, collection: { ...policy.collection, maxPages: 1 } } },
      );
      expect(peak).toBe(2);
      expect(active).toBe(0);
      expect(new Set(attempted).size).toBe(attempted.length);
      expect(attempted).toHaveLength(oldPrefix ? 3 : 5);
      const ranges = attempted.map((range) => range.split("..").map(Date.parse));
      expect(ranges).toContainEqual([0, pivot - 1]);
      expect(ranges).toContainEqual([pivot, end + 999]);
      expect(result.record.query.sourceRunIds.platformDeploy).toEqual(
        changedTotal ? [] : [...(oldPrefix ? [rows[0].id] : []), ...rows.slice(60).map((row) => row.id)],
      );
      expect(result.record.completeness.reasons.includes("source:platform-deploy-runs")).toBe(changedTotal);
    },
  );

  it("partitioned history refuses changed totals, shifted rows, unsplittable caps and budget exhaustion", async () => {
    for (const defect of [
      null,
      "parent-total",
      "parent-total-low",
      "saturated-deficit",
      "shifted-row",
      "capped-second",
      "budget",
    ]) {
      const fixture = qualificationTransport({ disabled: true });
      const runs = Array.from({ length: 1001 }, (_, index) =>
        run(index + 30000, "push", "success", {
          created_at: new Date(
            Date.parse("2026-01-01T00:00:00Z") + (defect === "capped-second" ? 0 : index * 1000),
          ).toISOString(),
          run_started_at: "2026-01-02T00:00:00Z",
          updated_at: "2026-01-02T00:00:00Z",
        }),
      );
      const calls = [];
      const fetchImpl = async (input, request) => {
        const url = new URL(input);
        if (!url.pathname.endsWith("/workflows/platform-pr.yml/runs")) return fixture.fetchImpl(input, request);
        const range = url.searchParams.get("created");
        const [start, end] = range.split("..").map(Date.parse);
        const selected = runs.filter((run) => Date.parse(run.created_at) >= start && Date.parse(run.created_at) <= end);
        const page = Number(url.searchParams.get("page") ?? 1);
        const values = selected.slice((page - 1) * 100, page * 100);
        let total = selected.length;
        if (start === 0 && end === Date.parse(qualificationCheckedAt) + 999) {
          if (defect === "parent-total") total += 1;
          if (defect === "parent-total-low") total -= 1;
          if (defect === "saturated-deficit") total = 2500;
        }
        if (defect === "shifted-row" && selected.length < 1000 && values.length)
          values[0] = { ...values[0], created_at: "1970-01-01T00:00:00Z" };
        calls.push({ range, page, probe: !url.searchParams.has("page"), count: selected.length });
        const headers = {};
        if (page * 100 < selected.length) {
          const next = new URL(url);
          next.searchParams.set("page", String(page + 1));
          headers.link = `<${next.href}>; rel="next"`;
        }
        return new Response(
          JSON.stringify({
            total_count: total,
            workflow_runs: values,
          }),
          { headers },
        );
      };
      const result = await collectDeliveryHealth(
        {
          repository: qualificationRepository,
          checkedAt: qualificationCheckedAt,
          publicationMode: "hourly",
          updateIssues: false,
          fetchImpl,
          sleep: async () => {},
        },
        { policy: defect === "budget" ? { ...policy, collection: { ...policy.collection, maxPages: 1 } } : policy },
      );
      expect(result.record.completeness.reasons, defect).toEqual(defect ? ["source:platform-pr-runs"] : []);
      expect(result.record.completeness.status, defect).toBe(defect ? "partial" : "complete");
      expect(result.record.query.sourceRunIds.platformPr, defect).toHaveLength(defect ? 0 : 20);
      if (defect === "capped-second")
        expect(calls.at(-1).range.split("..").map(Date.parse)).toEqual([
          Date.parse("2026-01-01T00:00:00Z"),
          Date.parse("2026-01-01T00:00:00.999Z"),
        ]);
      if (defect === "budget") expect(calls.filter((call) => call.probe)).toHaveLength(8);
    }
  });

  it("refuses recursively open workflow collection policy before requesting data", async () => {
    for (const collection of [
      { ...policy.collection, surprise: true },
      { ...policy.collection, workflowSources: { ...policy.collection.workflowSources, surprise: "other.yml" } },
      { ...policy.collection, maxPages: 21 },
    ]) {
      const fetchImpl = vi.fn();
      await expect(
        collectDeliveryHealth(
          {
            repository: qualificationRepository,
            checkedAt: qualificationCheckedAt,
            publicationMode: "hourly",
            fetchImpl,
          },
          { policy: { ...policy, collection } },
        ),
      ).rejects.toThrow("Invalid delivery-health collection policy.");
      expect(fetchImpl).not.toHaveBeenCalled();
    }
  });
});

beforeAll(async () => {
  policy = await readDeliveryHealthPolicy();
  stagingFixture = JSON.parse(
    await readFile(new URL("./fixtures/release-health/synthetic-staging-lineage.json", import.meta.url), "utf8"),
  );
  realStagingFixture = JSON.parse(
    await readFile(
      new URL("./fixtures/release-health/real-staging-advisory-evidence-40606948173.json", import.meta.url),
      "utf8",
    ),
  );
});

describe("first-attempt workflow success", () => {
  const checkedAt = "2026-10-04T12:00:00.000Z";
  const repository = "chase-sets/chase-sets";
  const options = {
    repository,
    checkedAt,
    publicationMode: "hourly",
    updateIssues: false,
    fetchImpl: globalThis.fetch,
  };
  const synthetic = (id = 1001, overrides = {}) => ({
    id,
    workflow_id: 123,
    event: "pull_request",
    head_sha: "a".repeat(40),
    repository: { full_name: repository },
    run_attempt: 1,
    status: "completed",
    conclusion: "success",
    created_at: "2026-09-01T00:00:00Z",
    run_started_at: "2026-10-04T10:30:00Z",
    updated_at: "2026-10-04T11:00:00Z",
    ...overrides,
  });
  const clientFor = (runs, attempts = {}, { truncated = false, unavailable = false } = {}) => {
    const calls = [];
    return {
      calls,
      jsonPage: fixtureJsonPage,
      json: async (request) => {
        calls.push(request);
        if (request === "https://api.github.com/graphql")
          return {
            data: { search: { issueCount: 0, pageInfo: { hasNextPage: false }, nodes: [] } },
          };
        if (request.includes("/attempts/1")) {
          if (unavailable) throw new Error("inaccessible");
          return attempts[request.split("/")[3]];
        }
        if (request.includes("platform-pr.yml")) return { total_count: runs.length, workflow_runs: runs };
        return { total_count: 0, workflow_runs: [] };
      },
      paginate: async (request) => (request.includes("platform-pr.yml") ? runs : []),
      markTruncated: () => {},
      status: () => ({
        truncated: truncated ? [`workflow:${policy.collection.workflowSources.platformPr}`] : [],
        errors: [],
      }),
    };
  };
  const collect = (runs, attempts, flags, customPolicy = policy) =>
    collectDeliveryHealth(options, { policy: customPolicy, client: clientFor(runs, attempts, flags) });
  const metric = (result, window = "rolling24h", event = "pullRequest") =>
    result.record.windows[window].prs.platformPr[event];

  it.each([
    ["success", "completed", 1, 1, null, 0],
    ...["failure", "timed_out", "startup_failure", "action_required"].map((value) => [
      value,
      "completed",
      0,
      1,
      null,
      0,
    ]),
    ...["cancelled", "skipped", "neutral"].map((value) => [value, "completed", 0, 0, value, 0]),
    ...["queued", "in_progress", "waiting", "requested", "pending"].map((status) => [null, status, 0, 0, "pending", 0]),
    [null, "completed", 0, 0, null, 1],
    ["unrecognized", "completed", 0, 0, null, 1],
  ])(
    "classifies %s / %s without inventing a zero-denominator rate",
    async (conclusion, status, numerator, denominator, excluded, unknown) => {
      const first = metric(await collect([synthetic(1001, { conclusion, status })])).firstAttempt;
      expect(first).toMatchObject({
        numerator,
        denominator,
        unknown,
        successRate: denominator ? numerator / denominator : null,
      });
      if (excluded) expect(first.excluded[excluded]).toBe(1);
    },
  );

  it("preserves the observed retry-success / first-failure pair through the real collector", async () => {
    const fixture = JSON.parse(
      await readFile(new URL("./fixtures/delivery-health-first-attempt.json", import.meta.url), "utf8"),
    );
    const result = await collectDeliveryHealth(
      { ...options, checkedAt: "2026-09-27T12:00:00Z" },
      {
        policy,
        client: clientFor([fixture.latest, fixture.mergeGroupLatest], {
          [fixture.latest.id]: fixture.firstAttempt,
        }),
      },
    );
    expect(metric(result)).toMatchObject({
      numerator: 1,
      denominator: 1,
      retries: 1,
      firstAttempt: { numerator: 0, denominator: 1, successRate: 0 },
    });
    expect(metric(result, "rolling24h", "mergeGroup").firstAttempt).toMatchObject({ numerator: 0, denominator: 1 });
  });

  it("keeps synthetic first success when a later attempt fails and caches across windows", async () => {
    const latest = synthetic(1001, { run_attempt: 2, conclusion: "failure" });
    const client = clientFor([latest], { 1001: synthetic() });
    const result = await collectDeliveryHealth(options, { policy, client });
    for (const window of ["rolling24h", "rolling7d", "lastN"]) {
      expect(metric(result, window)).toMatchObject({
        numerator: 0,
        denominator: 1,
        firstAttempt: { numerator: 1, denominator: 1 },
      });
    }
    expect(client.calls.filter((call) => call.includes("/attempts/1"))).toHaveLength(1);
  });

  it.each([
    ["missing", undefined],
    ["id", { id: 1002 }],
    ["workflow", { workflow_id: 456 }],
    ["event", { event: "merge_group" }],
    ["head", { head_sha: "b".repeat(40) }],
    ["attempt", { run_attempt: 2 }],
    ["repository", { repository: { full_name: "other/repo" } }],
    ["incomplete", { status: undefined }],
    ["incomplete pending", { status: "queued", conclusion: undefined }],
    ["unrecognized status", { status: "invalid" }],
    ["inconsistent pending", { status: "queued", conclusion: "success" }],
  ])("makes %s authority unknown while retaining partial observed counts", async (_name, overrides) => {
    const attempt = overrides ? synthetic(1001, overrides) : undefined;
    const first = metric(
      await collect([synthetic(1001, { run_attempt: 2 }), synthetic(1002)], { 1001: attempt }),
    ).firstAttempt;
    expect(first).toMatchObject({ numerator: 1, denominator: 1, unknown: 1, coverage: "partial", successRate: null });
  });

  it("keeps inaccessible and truncated authority unavailable without changing latest SLIs", async () => {
    const runs = [synthetic(1001, { run_attempt: 2 })];
    const good = await collect(runs, { 1001: synthetic() });
    const missing = await collect(runs, {}, { unavailable: true });
    expect(missing.record.slis).toEqual(good.record.slis);
    expect(metric(missing).firstAttempt).toMatchObject({ unknown: 1, successRate: null });
    const truncated = await collect([synthetic()], {}, { truncated: true });
    expect(metric(truncated).firstAttempt).toMatchObject({
      numerator: 1,
      denominator: 1,
      collectionComplete: false,
      coverage: "partial",
      successRate: null,
    });
  });

  it("isolates inaccessible advisory authority through the production HTTP client and keeps canonical issues unchanged", async () => {
    const collectHttp = async (attemptStatus) => {
      const calls = [];
      const optionsHttp = {
        ...options,
        updateIssues: true,
        sleep: async () => {},
        fetchImpl: async (url, request) => {
          calls.push({ url, method: request.method, body: request.body });
          const path = new URL(url).pathname;
          if (path.endsWith("/attempts/1"))
            return new Response(JSON.stringify(synthetic(Number(/\/runs\/(\d+)\/attempts\/1$/.exec(path)[1]))), {
              status: attemptStatus,
            });
          const body =
            path === "/graphql"
              ? {
                  data: {
                    search: { issueCount: 0, pageInfo: { hasNextPage: false }, nodes: [] },
                  },
                }
              : path.includes("platform-pr.yml")
                ? {
                    total_count: 10,
                    workflow_runs: Array.from({ length: 10 }, (_, index) =>
                      synthetic(1001 + index, { run_attempt: 2 }),
                    ),
                  }
                : path.includes("/actions/workflows/")
                  ? { total_count: 0, workflow_runs: [] }
                  : path === "/search/issues"
                    ? /delivery-health-sli\/v1|\[Delivery health\]/.test(new URL(url).searchParams.get("q"))
                      ? {
                          total_count: 1,
                          incomplete_results: false,
                          items: [canonicalSliIssue("pull-request-ci-success", 2001)],
                        }
                      : { total_count: 0, incomplete_results: false, items: [] }
                    : path.includes("/jobs")
                      ? { total_count: 0, jobs: [] }
                      : path.includes("/contents/")
                        ? {
                            encoding: "base64",
                            content: Buffer.from(JSON.stringify({ enabled: false })).toString("base64"),
                          }
                        : [];
          return new Response(JSON.stringify(body), { status: 200 });
        },
      };
      const result = await collectDeliveryHealth(optionsHttp, { policy });
      return { result, calls };
    };
    const good = await collectHttp(200);
    const missing = await collectHttp(404);
    expect(metric(missing.result).firstAttempt).toMatchObject({ unknown: 10, coverage: "partial", successRate: null });
    expect(missing.result.record.completeness).toEqual(good.result.record.completeness);
    expect(missing.result.record.slis).toEqual(good.result.record.slis);
    expect(missing.result.issueUpdates).toEqual(good.result.issueUpdates);
    expect(missing.result.issueUpdates).toContainEqual({
      sli: "pull-request-ci-success",
      action: "closed",
      issueNumber: 2001,
    });
    expect(missing.calls.filter((call) => call.method !== "GET")).toEqual(
      good.calls.filter((call) => call.method !== "GET"),
    );
  });

  it("rejects duplicate run identities and unsafe latest authority without attempt I/O", async () => {
    const client = clientFor([synthetic(), synthetic(), synthetic(1002, { head_sha: "invalid", run_attempt: 2 })]);
    const result = await collectDeliveryHealth(options, { policy, client });
    expect(metric(result).firstAttempt).toMatchObject({ numerator: 0, denominator: 0, unknown: 3, successRate: null });
    expect(client.calls.filter((call) => call.includes("/attempts/1"))).toEqual([]);
  });

  it("keeps an empty cohort unavailable", async () => {
    expect(metric(await collect([])).firstAttempt).toMatchObject({
      runCount: 0,
      numerator: 0,
      denominator: 0,
      successRate: null,
    });
  });

  it("selects 24h, 7d and independent last-N runs by latest attempt start for both views", async () => {
    const runs = [
      synthetic(1001),
      synthetic(1002, { run_started_at: "2026-10-02T10:30:00Z", conclusion: "failure" }),
      synthetic(1003, { run_started_at: "2026-09-26T10:30:00Z" }),
      synthetic(1004, { event: "merge_group" }),
    ];
    const result = await collect(runs, {}, {}, { ...policy, windows: { ...policy.windows, lastN: 1 } });
    for (const [window, ids] of [
      ["rolling24h", [1001]],
      ["rolling7d", [1001, 1002]],
      ["lastN", [1001]],
    ]) {
      expect(metric(result, window).runCount).toBe(ids.length);
      expect(metric(result, window).firstAttempt.runIds).toEqual(ids);
      expect(metric(result, window)).toMatchObject({ numerator: 1, denominator: ids.length });
      expect(metric(result, window).firstAttempt).toMatchObject({ numerator: 1, denominator: ids.length });
      expect(metric(result, window, "mergeGroup").firstAttempt.runIds).toEqual([1004]);
    }
  });

  it("publishes via the actual scheduled command seam, with omitted authority as a negative control", async () => {
    const directory = await mkdtemp(join(tmpdir(), "delivery-health-8266-"));
    try {
      const out = join(directory, "delivery-health.json");
      const markdown = join(directory, "delivery-health.md");
      const summary = join(directory, "summary.md");
      const output = join(directory, "output.txt");
      const runs = [synthetic(1001, { run_attempt: 2 }), synthetic(1002, { event: "merge_group" })];
      const args = [
        "--repository",
        repository,
        "--checked-at",
        checkedAt,
        "--publication-mode",
        "hourly",
        "--out",
        out,
        "--markdown-out",
        markdown,
        "--github-summary",
        summary,
        "--github-output",
        output,
      ];
      const deps = { policy, client: clientFor(runs, { 1001: synthetic(1001, { conclusion: "failure" }) }) };
      expect(await runDeliveryHealthCommand(args, {}, deps)).toBe(0);
      const good = JSON.parse(await readFile(out, "utf8"));
      const rendered = await readFile(markdown, "utf8");
      expect(await readFile(summary, "utf8")).toContain(rendered);
      expect(rendered).toContain("runs whose latest attempt started in the window");
      expect(rendered).toContain("completed attempt-1 success over determinate completed success/failure outcomes");
      expect(rendered).toContain("pull_request | 100% (1/1) | 0/1 (0.0%) | complete | 0");
      expect(rendered).toContain("merge_group | 100% (1/1) | 1/1 (100.0%) | complete | 0");
      expect(rendered).toContain("Exclusions (cancelled / skipped / neutral / pending)");
      expect(await runDeliveryHealthCommand(args, {}, { policy, client: clientFor(runs) })).toBe(0);
      const missing = JSON.parse(await readFile(out, "utf8"));
      expect(missing.slis).toEqual(good.slis);
      expect(missing.slis).toHaveLength(8);
      expect(await readFile(markdown, "utf8")).toContain("0/0 (unavailable) | partial | 1");
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});

describe("delivery health conclusion normalization", () => {
  it.each([
    [{ conclusion: "success", runAttempt: 1 }, "success"],
    [{ conclusion: "success", runAttempt: 2 }, "retry-pass/flake"],
    [{ conclusion: "failure" }, "deterministic-failure"],
    [{ conclusion: "cancelled", reason: "candidate superseded by latest main" }, "intentional-superseded/coalesced"],
    [{ conclusion: "cancelled", reason: "cancelled by newer candidate" }, "cancelled-by-newer-candidate"],
    [{ conclusion: "skipped", eligible: false }, "skipped/not-eligible"],
    [{ conclusion: "cancelled" }, "unknown"],
  ])("normalizes %j", (input, expected) => {
    expect(normalizeDeliveryConclusion(input)).toBe(expected);
  });

  it("uses nearest-rank percentiles and keeps empty samples explicit", () => {
    expect(percentileSummary([])).toEqual({ sampleCount: 0, p50: null, p90: null });
    expect(percentileSummary([10, 50, 20, 40, 30])).toEqual({ sampleCount: 5, p50: 30, p90: 50 });
  });
});

describe("GitHub collection conventions", () => {
  it("accepts provider-shaped multi-page search links but refuses a changed search path", async () => {
    const execute = async (changed) => {
      const client = createGitHubClient(
        {
          repository: "chase-sets/chase-sets",
          fetchImpl: async (url) => {
            const parsed = new URL(url);
            const page = Number(parsed.searchParams.get("page"));
            const headers = {};
            if (page === 1) {
              const next = new URL(parsed);
              if (changed) next.pathname += "X";
              next.searchParams.set("page", "2");
              headers.link = `<${next.href}>; rel="next"`;
            }
            return new Response(JSON.stringify({ total_count: 2, items: [{ id: page }] }), { headers });
          },
          sleep: async () => {},
        },
        { maxPages: 2, retries: 0 },
      );
      return client.paginate(
        "https://api.github.com/search/issues?q=repo%3Achase-sets%2Fchase-sets&per_page=1",
        (payload) => payload.items,
        {
          source: "search",
          requireTotal: true,
        },
      );
    };
    await expect(execute(false)).resolves.toHaveLength(2);
    await expect(execute(true)).rejects.toThrow("collection_incomplete");
  });

  it("uses REST filename as pull-file identity when provider omits ids", async () => {
    const client = createGitHubClient(
      {
        repository: qualificationRepository,
        fetchImpl: async () =>
          new Response(JSON.stringify([{ filename: "pnpm-lock.yaml" }, { filename: "src/feature.ts" }])),
        sleep: async () => {},
      },
      { maxPages: 1, retries: 0 },
    );
    await expect(fetchPullFiles(client, 1, 1)).resolves.toHaveLength(2);
  });

  it("keeps selected PR enrichment bounded and partial per PR", async () => {
    let active = 0;
    let maxActive = 0;
    const queries = [];
    const pulls = Array.from({ length: 8 }, (_, index) => ({
      number: index + 1,
      state: "MERGED",
      isDraft: true,
      createdAt: "2026-07-20T00:00:00Z",
      updatedAt: "2026-07-20T02:00:00Z",
      mergedAt: "2026-07-20T01:00:00Z",
      timelineItems: { nodes: [{ createdAt: "2026-07-20T01:00:00Z" }] },
    }));
    const enter = async () => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      await Promise.resolve();
      active -= 1;
    };
    const client = {
      jsonPage: fixtureJsonPage,
      json: async (path, request = {}) => {
        if (path === "https://api.github.com/graphql") queries.push(request.body.query);
        if (path === "https://api.github.com/graphql")
          return {
            data: {
              search: { issueCount: pulls.length, pageInfo: { hasNextPage: false, endCursor: null }, nodes: pulls },
            },
          };
        if (String(path).endsWith("/pulls/8")) throw new Error("GitHub API request failed: 403");
        await enter();
        if (String(path).includes("/workflows/")) return { total_count: 0, workflow_runs: [] };
        return { changed_files: 2 };
      },
      paginate: async (path, _select, pagination = {}) => {
        if (String(path).includes("/pulls/") && String(path).includes("/files")) {
          const files = [
            { filename: "pnpm-lock.yaml", additions: 500, deletions: 0 },
            { filename: "src/feature.ts", additions: 10, deletions: 2 },
          ];
          for (const file of files) expect(() => pagination.identity(file)).not.toThrow();
          await enter();
          return files;
        }
        if (String(path).includes("/pulls/") && String(path).includes("/reviews")) {
          await enter();
          return [];
        }
        return [];
      },
      status: () => ({ truncated: [], errors: [] }),
    };
    const result = await collectDeliveryHealth(
      {
        repository: qualificationRepository,
        checkedAt: qualificationCheckedAt,
        publicationMode: "hourly",
        updateIssues: false,
        fetchImpl: async () => new Response("{}"),
      },
      { policy, client },
    );
    expect(maxActive).toBeLessThanOrEqual(policy.collection.concurrency);
    expect(queries.every((query) => !query.includes("files(") && !query.includes("reviews("))).toBe(true);
    expect(queries.some((query) => query.includes("READY_FOR_REVIEW_EVENT"))).toBe(true);
    expect(result.record.completeness.reasons).toContain("truncated:pull-request-nested-data");
    expect(result.record.completeness.reasons).not.toContain("source:pull-requests");
    expect(result.record.windows.rolling7d.prs.created).toBe(8);
    expect(result.record.windows.rolling7d.prs.nonGeneratedChurn.p50).toBe(12);
    expect(result.record.windows.rolling7d.prs.creationToReadySeconds.p50).toBe(3600);
  });

  it.each([
    ["breaching", "breaching", 7200, 10, "complete"],
    ["passing", "passing", 600, 10, "complete"],
    ["below minimum", "insufficient-data", 7200, 9, "complete"],
    ["missing merge timestamp", "insufficient-data", null, 9, "partial"],
    ["incomplete history", "insufficient-data", null, 0, "partial"],
  ])("uses only the core merge history for the %s case", async (scenario, status, value, sample, completeness) => {
    const pulls = Array.from({ length: scenario === "below minimum" ? 9 : 10 }, (_, index) => ({
      number: index + 1,
      state: "MERGED",
      createdAt: scenario === "passing" ? "2026-07-14T11:50:00Z" : "2026-07-14T10:00:00Z",
      mergedAt: "2026-07-14T12:00:00Z",
      updatedAt: index === 0 ? "2026-07-22T12:00:00Z" : "2026-07-20T12:00:00Z",
    }));
    if (scenario === "missing merge timestamp") pulls[0].mergedAt = null;
    const client = {
      jsonPage: fixtureJsonPage,
      json: async (path) => {
        if (path === "https://api.github.com/graphql") {
          return {
            data: {
              search: {
                issueCount: pulls.length + (scenario === "incomplete history" ? 1 : 0),
                pageInfo: { hasNextPage: false, endCursor: null },
                nodes: pulls,
              },
            },
          };
        }
        if (path.startsWith("/pulls/")) throw new Error("PR enrichment unavailable");
        if (path.includes("/workflows/")) return { total_count: 0, workflow_runs: [] };
        return {};
      },
      paginate: async () => [],
      status: () => ({ truncated: [], errors: [] }),
    };
    const { record } = await collectDeliveryHealth(
      {
        repository: qualificationRepository,
        checkedAt: qualificationCheckedAt,
        publicationMode: "hourly",
        updateIssues: false,
        fetchImpl: async () => new Response("{}"),
      },
      { policy, client },
    );
    const sli = record.slis.find(({ id }) => id === "creation-to-merge-p90");
    expect(record.completeness.status).toBe("partial");
    if (completeness === "complete")
      expect(record.completeness.reasons).toContain("truncated:pull-request-nested-data");
    expect(sli).toMatchObject({ status, ...(value === null ? {} : { value }), sample });
    expect(renderSliIssue(record, sli)).toContain(`Completeness: ${completeness}`);
  });

  it("paginates beyond one API page and reports the observed rate limit", async () => {
    const calls = [];
    const client = createGitHubClient(
      {
        repository: "chase-sets/chase-sets",
        token: "test-token",
        fetchImpl: async (url) => {
          calls.push(url);
          const page = Number(new URL(url).searchParams.get("page"));
          return new Response(
            JSON.stringify(page === 1 ? Array.from({ length: 100 }, (_, id) => ({ id })) : [{ id: 100 }]),
            {
              status: 200,
              headers: { "content-type": "application/json", "x-ratelimit-remaining": "4321" },
            },
          );
        },
        sleep: async () => {},
      },
      { maxPages: 3, retries: 1 },
    );

    const result = await client.paginate("/issues?per_page=100", (value) => value, { source: "fixture" });

    expect(result).toHaveLength(101);
    expect(calls).toHaveLength(2);
    expect(client.status()).toMatchObject({ truncated: [], rateLimitRemaining: 4321 });
  });

  it("accepts provider repository-id Link paths while pinning one repository id", async () => {
    const client = createGitHubClient(
      {
        repository: "chase-sets/chase-sets",
        fetchImpl: async (url) => {
          const parsed = new URL(url);
          const page = Number(parsed.searchParams.get("page"));
          const headers = {};
          if (page === 1) {
            const next = new URL(parsed);
            next.pathname = "/repositories/1151866225/issues";
            next.searchParams.set("page", "2");
            headers.link = `<${next.href}>; rel="next"`;
          }
          return new Response(JSON.stringify({ total_count: 2, items: [{ id: page }] }), { headers });
        },
        sleep: async () => {},
      },
      { maxPages: 2, retries: 0 },
    );
    await expect(client.paginate("/issues?per_page=1", (payload) => payload.items)).resolves.toHaveLength(2);
  });

  it("refuses a provider repository-id Link that changes identity between pages", async () => {
    const client = createGitHubClient(
      {
        repository: "chase-sets/chase-sets",
        fetchImpl: async (url) => {
          const parsed = new URL(url);
          const page = Number(parsed.searchParams.get("page"));
          const headers = {};
          if (page === 1) {
            const next = new URL(parsed);
            next.pathname = "/repositories/100/issues";
            next.searchParams.set("page", "2");
            headers.link = `<${next.href}>; rel="next"`;
          } else if (page === 2) {
            const next = new URL(parsed);
            next.pathname = "/repositories/200/issues";
            next.searchParams.set("page", "3");
            headers.link = `<${next.href}>; rel="next"`;
          }
          return new Response(JSON.stringify({ items: page < 3 ? [{ id: page }] : [] }), { headers });
        },
        sleep: async () => {},
      },
      { maxPages: 3, retries: 0 },
    );
    await expect(
      client.paginate("https://api.github.com/repositories/100/issues?per_page=1", (payload) => payload.items),
    ).rejects.toThrow("collection_incomplete");
  });

  it("refuses a repository-id Link whose suffix changes", async () => {
    const client = createGitHubClient(
      {
        repository: "chase-sets/chase-sets",
        fetchImpl: async (url) => {
          const parsed = new URL(url);
          const page = Number(parsed.searchParams.get("page"));
          if (page === 1) {
            const next = new URL(parsed);
            next.pathname = "/repositories/100/pulls";
            next.searchParams.set("page", "2");
            return new Response(JSON.stringify({ items: [{ id: 1 }] }), {
              headers: { link: `<${next.href}>; rel="next"` },
            });
          }
          return new Response(JSON.stringify({ items: [] }));
        },
        sleep: async () => {},
      },
      { maxPages: 2, retries: 0 },
    );
    await expect(
      client.paginate("https://api.github.com/repositories/100/issues?per_page=1", (payload) => payload.items),
    ).rejects.toThrow("collection_incomplete");
  });

  it("retries an empty successful body inside the request budget", async () => {
    let calls = 0;
    const client = createGitHubClient(
      {
        repository: "chase-sets/chase-sets",
        fetchImpl: async () => new Response(++calls === 1 ? "" : JSON.stringify({ ok: true })),
        sleep: async () => {},
      },
      { retries: 1 },
    );
    await expect(client.json("/synthetic-empty-body")).resolves.toEqual({ ok: true });
    expect(calls).toBe(2);
  });

  it("refuses a persistent empty successful body", async () => {
    let calls = 0;
    const client = createGitHubClient(
      {
        repository: "chase-sets/chase-sets",
        fetchImpl: async () => {
          calls += 1;
          return new Response("");
        },
        sleep: async () => {},
      },
      { retries: 1 },
    );
    await expect(client.json("/synthetic-empty-body")).rejects.toThrow("github-response-invalid");
    expect(calls).toBe(2);
  });

  it("makes max-page truncation visible", async () => {
    const client = createGitHubClient(
      {
        repository: "chase-sets/chase-sets",
        fetchImpl: async () =>
          new Response(JSON.stringify(Array.from({ length: 100 }, (_, id) => ({ id }))), { status: 200 }),
        sleep: async () => {},
      },
      { maxPages: 1, retries: 0 },
    );
    await expect(client.paginate("/issues?per_page=100", (value) => value, { source: "fixture" })).rejects.toThrow(
      "collection_incomplete",
    );
    expect(client.status().truncated).toEqual(["fixture"]);
  });
});

describe("delivery-health/v1", () => {
  it.each([
    {
      label: "staging-only success without a promotion artifact",
      conclusion: "success",
      applied: "success",
      successes: 1,
      failures: 0,
    },
    { label: "staging-only failure", conclusion: "failure", applied: "skipped", successes: 0, failures: 1 },
    {
      label: "current staging failure with a stale resolver",
      conclusion: "failure",
      runAttempt: 2,
      resolveAttempt: 1,
      successes: 0,
      failures: 1,
    },
    {
      label: "current staging failure with no resolver",
      conclusion: "failure",
      runAttempt: 2,
      noResolver: true,
      successes: 0,
      failures: 1,
    },
    {
      label: "stale staging failure with proof from the current resolver",
      conclusion: "failure",
      runAttempt: 2,
      stageAttempt: 1,
      successes: 0,
      failures: 0,
    },
    {
      label: "current staging success with a stale resolver",
      conclusion: "success",
      runAttempt: 2,
      resolveAttempt: 1,
      successes: 0,
      failures: 0,
    },
    {
      label: "current staging success with no resolver",
      conclusion: "success",
      runAttempt: 2,
      noResolver: true,
      successes: 0,
      failures: 0,
    },
    {
      label: "staging-only cancellation",
      conclusion: "cancelled",
      applied: "skipped",
      successes: 0,
      failures: 0,
      stageCancelled: 1,
    },
    { label: "skipped staging apply", conclusion: "success", applied: "skipped", successes: 0, failures: 0 },
    {
      label: "failed resolution before staging",
      conclusion: "failure",
      resolve: "failure",
      stage: "skipped",
      successes: 0,
      failures: 0,
    },
    { label: "cancelled before any jobs", conclusion: "cancelled", noJobs: true, successes: 0, failures: 0 },
    { label: "missing identity", conclusion: "success", title: "", successes: 0, failures: 0, unresolved: true },
    {
      label: "arbitrary title substring",
      conclusion: "success",
      title: "Untrusted: Platform Deploy (staging recovery only)",
      successes: 0,
      failures: 0,
      unresolved: true,
    },
    {
      label: "conflicting full title and validation",
      conclusion: "success",
      title: "Platform Deploy",
      successes: 0,
      failures: 0,
      unresolved: true,
    },
    {
      label: "conflicting production job",
      conclusion: "success",
      production: "success",
      successes: 0,
      failures: 0,
      unresolved: true,
    },
    {
      label: "conflicting production artifact",
      conclusion: "success",
      artifacts: [releaseRecord("success")],
      successes: 0,
      failures: 0,
      unresolved: true,
    },
    { label: "staging receipt from another run", conclusion: "success", stageRunId: 101, successes: 0, failures: 0 },
    {
      label: "staging receipt from another attempt",
      conclusion: "success",
      stageAttempt: 2,
      successes: 0,
      failures: 0,
    },
    { label: "ordinary main success", conclusion: "success", full: true, actual: 1, successes: 1, failures: 0 },
    {
      label: "ordinary success on another branch",
      conclusion: "success",
      full: true,
      branch: "synthetic-untrusted",
      successes: 0,
      failures: 0,
      unresolved: true,
    },
    {
      label: "ordinary success with missing branch",
      conclusion: "success",
      full: true,
      branch: null,
      successes: 0,
      failures: 0,
      unresolved: true,
    },
  ])("scopes release metrics for $label", ({ label, conclusion, ...control }) => {
    const checkedAt = "2026-07-18T12:00:00.000Z";
    const runAttempt = control.runAttempt ?? 1;
    const actual = control.actual ?? 0;
    const result = buildDeliveryHealth({
      checkedAt,
      publicationMode: "hourly",
      repository: "synthetic/release",
      policy,
      source: {
        deployRuns: [
          {
            id: 100,
            name: "Platform Deploy",
            path: ".github/workflows/platform-production.yml",
            display_title:
              control.title ?? (control.full ? "Platform Deploy" : "Platform Deploy (staging recovery only)"),
            event: "workflow_dispatch",
            head_branch: control.branch === null ? undefined : (control.branch ?? "main"),
            run_attempt: runAttempt,
            created_at: checkedAt,
            run_started_at: checkedAt,
            conclusion,
            jobs: control.noJobs
              ? []
              : [
                  {
                    name: "Resolve Release",
                    conclusion: control.resolve ?? "success",
                    run_attempt: control.resolveAttempt ?? runAttempt,
                    steps: [
                      {
                        name: "Validate staging-only recovery request",
                        conclusion: control.full ? "skipped" : (control.resolve ?? "success"),
                      },
                    ],
                  },
                  {
                    name: "Deploy Staging",
                    conclusion: control.stage ?? conclusion,
                    run_id: control.stageRunId ?? 100,
                    run_attempt: control.stageAttempt ?? runAttempt,
                    steps: [{ name: "Mark staging applied", conclusion: control.applied ?? "success" }],
                  },
                  {
                    name: "Deploy Production",
                    conclusion: control.production ?? (control.full ? "success" : "skipped"),
                  },
                ]
                  .filter((job) => !control.noResolver || job.name !== "Resolve Release")
                  .map((job) => ({ run_id: 100, run_attempt: runAttempt, ...job })),
            releaseArtifacts: control.artifacts ?? (control.full ? [releaseRecord("success")] : []),
          },
        ],
      },
    });
    const releases = result.record.windows.rolling24h.releases;
    expect(releases.actual, label).toMatchObject({ runCount: actual, numerator: actual, denominator: actual });
    expect(releases.staging).toMatchObject({
      numerator: control.successes,
      denominator: control.successes + control.failures,
      applied: control.successes,
      eligible: control.successes + control.failures + (control.stageCancelled ?? 0),
    });
    expect(releases.production).toMatchObject({ numerator: actual, denominator: actual });
    expect(result.record.completeness.reasons.includes("unresolved-release-scope:100")).toBe(
      Boolean(control.unresolved),
    );
    expect(result.record.completeness.reasons).not.toContain("missing-release-health:100");
  });

  it("separates workflow events and release stages with explicit denominators", () => {
    const source = representativeSource();
    source.mutationCircuitReasons = [];
    const result = buildDeliveryHealth({
      checkedAt: "2026-07-18T12:00:00.000Z",
      publicationMode: "hourly",
      repository: "chase-sets/chase-sets",
      policy,
      source,
      apiStatus: { rateLimitRemaining: 4000 },
    });
    const current = result.record.windows.rolling24h;

    expect(result.record.schemaVersion).toBe(DELIVERY_HEALTH_VERSION);
    expect(result.record.baselineComparison).toMatchObject({
      sourceIssue: 5496,
      metrics: { actualReleaseSuccess: { baseline: 0.5333333333, current: 0.9 } },
    });
    expect(result.record.rolloutComparisons).toContainEqual({ issue: 5501, status: "pending", landedAt: null });
    expect(result.record.query.sourceRunIds.platformPr).toHaveLength(32);
    expect(current.prs).toMatchObject({ created: 12, merged: 10, stillOpen: 2 });
    expect(current.prs.changedFiles).toMatchObject({ sampleCount: 12, p50: 6, p90: 11 });
    expect(current.prs.nonGeneratedChurn.p90).toBe(22);
    expect(current.prs.reviews).toEqual({ submitted: 12, approved: 6 });
    expect(current.prs.platformPr.pullRequest).toMatchObject({ numerator: 10, denominator: 12 });
    expect(current.prs.platformPr.mergeGroup).toMatchObject({ numerator: 19, denominator: 20, successRate: 0.95 });
    expect(current.releases.dispatch).toMatchObject({ runCount: 3, denominator: 3 });
    expect(current.releases.actual).toMatchObject({
      runCount: 11,
      numerator: 9,
      denominator: 10,
      supersededOrCoalesced: 1,
      preMutationFailures: 1,
    });
    expect(current.releases.staging).toMatchObject({ eligible: 10, applied: 9, denominator: 10 });
    expect(current.releases.production).toMatchObject({ eligible: 9, numerator: 9, denominator: 9, rollbacks: 0 });
    expect(current.releases.ephemeral).toMatchObject({
      automaticRuns: 20,
      manualRuns: 1,
      eligible: 20,
      success: 19,
      failure: 1,
      skipped: 0,
    });
    expect(current.failureSignatures).toMatchObject({
      sourceCount: 2,
      openMutationCircuitCount: 1,
      rootCauseDistribution: { "staging-dns": 1, unknown: 1 },
      meanTimeToRecoverySeconds: 600,
      detectionSeconds: { sampleCount: 1, p90: 120 },
    });
    expect(result.record.slis).toContainEqual(
      expect.objectContaining({ id: "open-mutation-circuit", status: "breaching", severity: "p0" }),
    );
    expect(result.markdown).toContain(
      "Intentional outcomes remain visible and are excluded from success denominators.",
    );
  });

  it("keeps cancellations visible without reducing actual-release success", () => {
    const source = representativeSource();
    source.deployRuns = source.deployRuns.filter(
      (run) => run.event !== "workflow_dispatch" || run.conclusion !== "failure",
    );
    const record = buildDeliveryHealth({
      checkedAt: "2026-07-18T12:00:00.000Z",
      publicationMode: "daily",
      repository: "chase-sets/chase-sets",
      policy,
      source,
      apiStatus: {},
    }).record;
    expect(record.windows.rolling24h.releases.actual).toMatchObject({
      runCount: 10,
      numerator: 9,
      denominator: 9,
      successRate: 1,
      supersededOrCoalesced: 1,
    });
  });

  it("does not count read-only cutover plans as actual releases", () => {
    const source = representativeSource();
    source.deployRuns.push(
      deployRun(590, "success", {
        jobs: [
          { name: "Production Cutover Live Plans", conclusion: "success" },
          { name: "Resolve Release", conclusion: "skipped" },
          { name: "Deploy Staging", conclusion: "skipped" },
          { name: "Deploy Production", conclusion: "skipped" },
        ],
      }),
    );
    const record = buildDeliveryHealth({
      checkedAt: "2026-07-18T12:00:00.000Z",
      publicationMode: "hourly",
      repository: "chase-sets/chase-sets",
      policy,
      source,
      apiStatus: {},
    }).record;
    expect(record.windows.rolling24h.releases.actual.runCount).toBe(11);
    expect(record.completeness.status).toBe("complete");
  });

  it("reports resolve-only no-deployment decisions without adding them to the release denominator", () => {
    const source = representativeSource();
    source.deployRuns.push(
      deployRun(591, "success", {
        jobs: [
          { name: "Resolve Release", conclusion: "success" },
          { name: "Deploy Staging", conclusion: "skipped" },
          { name: "Deploy Production", conclusion: "skipped" },
        ],
      }),
    );
    const record = buildDeliveryHealth({
      checkedAt: "2026-07-18T12:00:00.000Z",
      publicationMode: "hourly",
      repository: "chase-sets/chase-sets",
      policy,
      source,
      apiStatus: {},
    }).record;
    expect(record.windows.rolling24h.releases.actual).toMatchObject({
      runCount: 12,
      denominator: 10,
      outcomes: { "skipped/not-eligible": 1 },
    });
    expect(record.completeness.status).toBe("complete");
  });

  it("applies last-N independently to each event and release series", () => {
    const source = representativeSource();
    source.platformPrRuns = [
      ...Array.from({ length: 25 }, (_, index) =>
        run(600 + index, "pull_request", "success", { updated_at: iso(index) }),
      ),
      ...Array.from({ length: 25 }, (_, index) =>
        run(700 + index, "merge_group", "success", { updated_at: iso(index) }),
      ),
    ];
    source.deployRuns = [
      ...Array.from({ length: 25 }, (_, index) => run(800 + index, "push", "success", { updated_at: iso(index) })),
      ...Array.from({ length: 25 }, (_, index) =>
        deployRun(900 + index, "success", {
          updated_at: iso(index),
          jobs: [stageJob("Deploy Staging", "success", index), stageJob("Deploy Production", "success", index)],
          releaseArtifacts: [releaseRecord("success", { index })],
        }),
      ),
    ];
    source.ephemeralRuns = Array.from({ length: 25 }, (_, index) =>
      run(1_000 + index, "workflow_dispatch", "success", {
        updated_at: iso(index),
        jobs: [ephemeralJob("success")],
        verificationArtifact: verificationRecord({ workflowRunId: String(1_000 + index) }),
        artifactCollectionStatus: "collected",
      }),
    );
    const lastN = buildDeliveryHealth({
      checkedAt: "2026-07-18T12:00:00.000Z",
      publicationMode: "hourly",
      repository: "chase-sets/chase-sets",
      policy,
      source,
      apiStatus: {},
    }).record.windows.lastN;

    expect(lastN.prs.platformPr.pullRequest.denominator).toBe(20);
    expect(lastN.prs.platformPr.mergeGroup.denominator).toBe(20);
    expect(lastN.releases.dispatch.denominator).toBe(20);
    expect(lastN.releases.actual.denominator).toBe(20);
    expect(lastN.releases.ephemeral.denominator).toBe(20);
  });

  it("treats a complete empty mutation-circuit set as passing", () => {
    const source = representativeSource();
    source.circuits = [];
    source.mutationCircuitReasons = [];
    const record = buildDeliveryHealth({
      checkedAt: "2026-07-18T12:00:00.000Z",
      publicationMode: "hourly",
      repository: "chase-sets/chase-sets",
      policy,
      source,
      apiStatus: {},
    }).record;
    expect(record.slis).toContainEqual(
      expect.objectContaining({ id: "open-mutation-circuit", value: 0, sample: 0, status: "passing" }),
    );
    delete source.mutationCircuitReasons;
    const withoutReceipt = buildDeliveryHealth({
      checkedAt: "2026-07-18T12:00:00.000Z",
      repository: "chase-sets/chase-sets",
      policy,
      source,
    }).record;
    expect(withoutReceipt.slis).toContainEqual(
      expect.objectContaining({ id: "open-mutation-circuit", value: null, status: "insufficient-data" }),
    );
  });

  it("feeds normalized PR scope from the production collector's own per-pull file data, not an injected fixture", () => {
    const smallPull = {
      number: 9001,
      state: "OPEN",
      createdAt: iso(60),
      updatedAt: iso(50),
      changedFiles: 1,
      files: [{ path: "scripts/small-change.mjs", additions: 5, deletions: 2 }],
    };
    const largePull = {
      number: 9002,
      state: "OPEN",
      createdAt: iso(70),
      updatedAt: iso(65),
      changedFiles: 36,
      files: Array.from({ length: 36 }, (_, index) => ({
        path: `bounded-contexts/catalog/domain/f${index}.ts`,
        additions: 10,
        deletions: 0,
      })),
    };
    const record = buildDeliveryHealth({
      checkedAt: "2026-07-18T12:00:00.000Z",
      publicationMode: "hourly",
      repository: "chase-sets/chase-sets",
      policy,
      source: { pulls: [smallPull, largePull] },
      apiStatus: {},
    }).record;

    const prScope = record.windows.rolling24h.prs.prScope;
    expect(prScope.schemaVersion).toBe("pr-scope-policy/v1");
    expect(prScope.evaluated).toBe(2);
    expect(prScope.statusCounts).toEqual({ normal: 1, large: 1 });
    expect(prScope.normalizedFiles.p90).toBe(36);

    // A truncated pull's files are incomplete (not the real changed-file set)
    // and must be skipped rather than silently under-scoped.
    const withTruncation = structuredClone({ pulls: [smallPull, largePull] });
    withTruncation.pulls[1].filesTruncated = true;
    const truncatedRecord = buildDeliveryHealth({
      checkedAt: "2026-07-18T12:00:00.000Z",
      publicationMode: "hourly",
      repository: "chase-sets/chase-sets",
      policy,
      source: withTruncation,
      apiStatus: {},
    }).record;
    const truncatedScope = truncatedRecord.windows.rolling24h.prs.prScope;
    expect(truncatedScope.evaluated).toBe(1);
    expect(truncatedScope.skippedIncomplete).toBe(1);
  });

  it("suppresses alerts when API data is truncated or release artifacts are missing", () => {
    const source = representativeSource();
    source.deployRuns.find(
      (run) => run.event === "workflow_dispatch" && run.conclusion === "success",
    ).releaseArtifacts = [];
    source.pulls[0].nestedDataTruncated = true;
    const record = buildDeliveryHealth({
      checkedAt: "2026-07-18T12:00:00.000Z",
      publicationMode: "hourly",
      repository: "chase-sets/chase-sets",
      policy,
      source,
      apiStatus: { truncated: ["workflow:platform-pr.yml"], rateLimited: true },
    }).record;
    expect(record.completeness).toMatchObject({ status: "partial", api: { rateLimited: true } });
    expect(record.completeness.reasons).toContain("truncated:workflow:platform-pr.yml");
    expect(record.completeness.reasons).toContain("truncated:pull-request-nested-data");
    expect(record.slis.every((sli) => sli.status === "insufficient-data")).toBe(true);
  });

  it.each([
    ["PR file enrichment", { truncated: ["pull-files:9904"] }, []],
    ["PR workflow history", { truncated: ["workflow:platform-pr.yml"] }, ["platformPr"]],
    ["PR workflow request", { failed: ["platform-pr-runs"] }, ["platformPr"]],
    ["deploy workflow history", { truncated: ["workflow:platform-production.yml"] }, ["actualReleases"]],
    ["deploy workflow request", { failed: ["platform-deploy-runs"] }, ["actualReleases"]],
    ["collection deadline", { failed: ["collection-deadline"] }, ["platformPr", "actualReleases"]],
    ["release with an unknown scope, before the last-N window", { gap: "scope", startedAt: iso(600) }, []],
    [
      "release with an unknown scope, inside the last-N window",
      { gap: "scope", startedAt: iso(48) },
      ["actualReleases"],
    ],
    ["release with an unknown scope and no attempt start", { gap: "scope", startedAt: null }, ["actualReleases"]],
    ["release without its record, before the last-N window", { gap: "record", startedAt: iso(600) }, []],
    ["release without its record, inside the last-N window", { gap: "record", startedAt: iso(48) }, ["actualReleases"]],
    ["unread jobs before the last-N window", { gap: "jobs", startedAt: iso(600) }, []],
    ["unread jobs inside the last-N window", { gap: "jobs", startedAt: iso(48) }, ["actualReleases"]],
    ["unread artifacts inside the last-N window", { gap: "artifacts", startedAt: iso(48) }, ["actualReleases"]],
    ["unread artifacts of a verification run", { artifactRunId: 500 }, []],
    ["old gap while the last-N window is short", { gap: "scope", startedAt: iso(600), lastN: 20 }, ["actualReleases"]],
  ])("suppresses only the targets that read the incomplete evidence: %s", (_label, control, partial) => {
    const source = representativeSource();
    source.sourceFailures = (control.failed ?? []).map((entry) => ({ source: entry, error: "refused" }));
    if (control.gap) {
      source.deployRuns.push(
        deployRun(450, "success", {
          run_attempt: control.startedAt ? 1 : 2,
          run_started_at: control.startedAt,
          head_branch: control.gap === "scope" ? "synthetic-untrusted" : "main",
          jobs: control.gap === "jobs" ? [] : [stageJob("Deploy Production", "success", 0)],
          releaseArtifacts: control.gap === "record" ? [] : [releaseRecord("success")],
        }),
      );
      if (control.gap === "jobs") source.sourceFailures.push({ source: "jobs:450", error: "refused" });
      if (control.gap === "artifacts") source.artifactFailures.push({ runId: 450, error: "refused" });
    }
    if (control.artifactRunId) source.artifactFailures.push({ runId: control.artifactRunId, error: "refused" });
    const { record, markdown } = buildDeliveryHealth({
      checkedAt: "2026-07-18T12:00:00.000Z",
      repository: "chase-sets/chase-sets",
      // The fixture holds eleven actual releases, so ten fills the window.
      policy: { ...policy, windows: { ...policy.windows, lastN: control.lastN ?? 10 } },
      source,
      apiStatus: { truncated: control.truncated ?? [] },
    });
    expect(record.completeness.status).toBe("partial");
    for (const [evidence, label, ids] of [
      ["platformPr", "PR workflow", ["pull-request-ci-success", "merge-group-success"]],
      ["actualReleases", "last-N release", ["actual-release-success"]],
    ]) {
      const complete = !partial.includes(evidence);
      expect(record.completeness[evidence].status, evidence).toBe(complete ? "complete" : "partial");
      expect(markdown.includes(`Incomplete ${label} evidence`)).toBe(!complete);
      for (const target of record.slis.filter(({ id }) => ids.includes(id))) {
        expect(target.sample, target.id).toBeGreaterThanOrEqual(target.target.minimumSample);
        expect(target.status === "insufficient-data", target.id).toBe(!complete);
      }
    }
  });

  it("keeps the artifact support-safe and never copies logs or pull request titles", () => {
    const source = representativeSource();
    source.platformPrRuns[0].logs = "Authorization: Bearer secret-value";
    source.pulls[0].title = "private customer incident";
    const record = buildDeliveryHealth({
      checkedAt: "2026-07-18T12:00:00.000Z",
      publicationMode: "hourly",
      repository: "chase-sets/chase-sets",
      policy,
      source,
      apiStatus: {},
    }).record;
    const serialized = JSON.stringify(record);
    expect(serialized).not.toContain("secret-value");
    expect(serialized).not.toContain("private customer incident");
    expect(serialized).not.toContain('"logs"');
  });
});

describe("ephemeral verification release assurance", () => {
  it("closes the retained schema and requires bounded timezone-bearing evidence", () => {
    const valid = verificationRecord();
    expect(validateEphemeralVerificationRecord(valid)).toEqual(valid);
    for (const [name, candidate, error] of [
      ["top-level unknown", { ...valid, unknown: { nested: true } }, "closed schema mismatch"],
      ["nested unknown", { ...valid, workloads: [{ name: "platform-smoke", unknown: true }] }, "workloads"],
      ["date-only", { ...valid, checkedAt: "2026-07-18" }, "checkedAt"],
      ["malformed instant", { ...valid, checkedAt: "not-an-instant" }, "checkedAt"],
      ["out-of-range instant", { ...valid, checkedAt: "2200-01-01T00:00:00.000Z" }, "checkedAt"],
      [
        "missing discriminator",
        Object.fromEntries(Object.entries(valid).filter(([key]) => key !== "trigger")),
        "missing=trigger",
      ],
      ["mutable image identity", { ...valid, imageDigest: "latest" }, "imageDigest"],
    ]) {
      expect(() => validateEphemeralVerificationRecord(candidate), name).toThrow(error);
    }
  });

  it("counts only artifact-proven automatic runs and round-trips their discriminator", () => {
    const source = {
      ephemeralRuns: [
        run(29_788_571_657, "workflow_dispatch", "failure", {
          head_branch: "codex/issue-5828",
          jobs: [ephemeralJob("failure")],
          verificationArtifact: verificationRecord({
            workflowRunId: "29788571657",
            trigger: "manual",
            producerRunId: null,
            producerRunAttempt: null,
            result: "failure",
            failurePhase: "provider-registration",
            persistentStagingResult: "not-applicable",
          }),
          artifactCollectionStatus: "collected",
        }),
        run(29_788_571_658, "workflow_dispatch", "success", {
          jobs: [ephemeralJob("success")],
          verificationArtifact: verificationRecord({ workflowRunId: "29788571658" }),
          artifactCollectionStatus: "collected",
        }),
      ],
    };
    const result = buildDeliveryHealth({
      checkedAt: "2026-07-18T12:00:00.000Z",
      publicationMode: "hourly",
      repository: "chase-sets/chase-sets",
      policy,
      source,
      apiStatus: {},
    });
    expect(result.record.windows.rolling24h.releases.ephemeral).toMatchObject({
      automaticRuns: 1,
      manualRuns: 1,
      numerator: 1,
      denominator: 1,
    });
    const persisted = JSON.parse(JSON.stringify(result.record));
    expect(persisted.query.sourceRuns.ephemeralVerification).toContainEqual(
      expect.objectContaining({
        id: 29_788_571_658,
        trigger: "automatic",
        producerRunId: "400",
        producerRunAttempt: "1",
      }),
    );
    expect(result.markdown).toContain("1 automatic runs; 1 manual proofs");
  });

  it("keeps pending-timeout failures out of the numerator and retains rerun identity", () => {
    const source = {
      ephemeralRuns: [
        run(700, "workflow_dispatch", "failure", {
          jobs: [ephemeralJob("failure")],
          verificationArtifact: verificationRecord({
            workflowRunId: "700",
            result: "failure",
            failurePhase: "promoted-release-handoff-pending-timeout",
            imageRepository: null,
            imageDigest: null,
            releaseCommit: null,
            teardownResult: "not-required",
          }),
          artifactCollectionStatus: "collected",
        }),
        run(701, "workflow_dispatch", "success", {
          run_attempt: 2,
          jobs: [ephemeralJob("success")],
          verificationArtifact: verificationRecord({ workflowRunId: "701", workflowRunAttempt: "2" }),
          artifactCollectionStatus: "collected",
        }),
      ],
    };
    const ephemeral = buildDeliveryHealth({
      checkedAt: "2026-07-18T12:00:00.000Z",
      publicationMode: "hourly",
      repository: "chase-sets/chase-sets",
      policy,
      source,
      apiStatus: {},
    }).record.windows.rolling24h.releases.ephemeral;
    expect(ephemeral).toMatchObject({
      numerator: 1,
      denominator: 2,
      failure: 1,
      outcomes: { "retry-pass/flake": 1, "deterministic-failure": 1 },
    });
  });

  it("windows all counts and separates inferred displacement from other cancellation", () => {
    const source = {
      ephemeralRuns: [
        run(800, "workflow_dispatch", "cancelled", {
          created_at: iso(80),
          run_started_at: iso(79),
          updated_at: iso(60),
          jobs: [ephemeralJob("cancelled")],
          verificationArtifact: verificationRecord({
            workflowRunId: "800",
            result: "failure",
            failurePhase: "workflow-cancelled-or-setup",
          }),
          artifactCollectionStatus: "collected",
        }),
        run(801, "workflow_dispatch", "success", {
          created_at: iso(70),
          updated_at: iso(50),
          jobs: [ephemeralJob("success")],
          verificationArtifact: verificationRecord({ workflowRunId: "801" }),
          artifactCollectionStatus: "collected",
        }),
        run(802, "workflow_dispatch", "cancelled", {
          created_at: iso(40),
          run_started_at: iso(39),
          updated_at: iso(30),
          jobs: [ephemeralJob("cancelled")],
          verificationArtifact: verificationRecord({
            workflowRunId: "802",
            result: "failure",
            failurePhase: "workflow-cancelled-or-setup",
          }),
          artifactCollectionStatus: "collected",
        }),
        run(803, "workflow_dispatch", "success", {
          created_at: iso(1_500),
          run_started_at: iso(1_500),
          jobs: [ephemeralJob("success")],
          verificationArtifact: verificationRecord({ workflowRunId: "803" }),
          artifactCollectionStatus: "collected",
        }),
      ],
    };
    const ephemeral = buildDeliveryHealth({
      checkedAt: "2026-07-18T12:00:00.000Z",
      publicationMode: "hourly",
      repository: "chase-sets/chase-sets",
      policy,
      source,
      apiStatus: {},
    }).record.windows.rolling24h.releases.ephemeral;
    expect(ephemeral).toMatchObject({
      automaticRuns: 3,
      displaced: 1,
      cancelledOther: 1,
      numerator: 1,
      denominator: 2,
    });
  });

  it("collects the discriminator through artifact discovery and fails completeness when the payload is omitted", async () => {
    const archive = buildZip([
      [
        "ephemeral-verification/ephemeral-verification.json",
        JSON.stringify(verificationRecord({ workflowRunId: "900" })),
        8,
      ],
    ]);
    const collect = async (withArtifact) =>
      collectDeliveryHealth(
        {
          repository: "chase-sets/chase-sets",
          checkedAt: "2026-07-18T12:00:00.000Z",
          publicationMode: "hourly",
          updateIssues: false,
          fetchImpl: async () => new Response(),
        },
        { policy, client: collectorClient({ archive, withArtifact }) },
      );

    const collected = await collect(true);
    expect(collected.record.windows.rolling24h.releases.ephemeral).toMatchObject({ numerator: 1, denominator: 1 });
    expect(collected.record.query.sourceRuns.ephemeralVerification).toContainEqual(
      expect.objectContaining({ id: 900, trigger: "automatic", artifactCollectionStatus: "collected" }),
    );

    const omitted = await collect(false);
    expect(omitted.record.completeness.reasons).toContain("missing-ephemeral-evidence:900");
    expect(omitted.record.slis.find((sli) => sli.id === "ephemeral-verification-success")?.status).toBe(
      "insufficient-data",
    );
    expect(omitted.record.slis.find((sli) => sli.id === "open-mutation-circuit")?.status).toBe("passing");
  });

  it.each([
    ["old valid hold", "valid", "breaching"],
    ["malformed mutation marker", "malformed", "insufficient-data"],
    ["marker missing from the body search", "missing", "insufficient-data"],
    ["known open circuit absent from title results", "missing-title-hit", "insufficient-data"],
    ["circuit search refused", "refused", "insufficient-data"],
    ["open-circuit title search refused", "title-refused", "insufficient-data"],
    ["source interval changed between searches", "changed", "insufficient-data"],
    ["unknown state in a valid marker", "unknown", "insufficient-data"],
    ["two markers on a candidate", "duplicate-marker", "insufficient-data"],
    ["closed non-mutation history and documentation", "history", "passing"],
  ])("evaluates mutation circuit evidence separately: %s", async (_label, scenario, expected) => {
    const valid = {
      number: 9010,
      title: "[Delivery circuit] production: Deploy / Apply [0123456789ab]",
      state: "open",
      updated_at: "2026-07-16T09:00:00.000Z",
      body: renderCircuitMarker({
        schemaVersion: "delivery-failure-signature/v1",
        lane: "production",
        state: scenario === "unknown" ? "unrecognized" : "holding",
        firstObservedAt: "2026-07-16T09:00:00.000Z",
        thresholdCrossing: { observedAt: "2026-07-16T09:00:00.000Z", detectedAt: "2026-07-16T09:10:00.000Z" },
      }),
    };
    if (scenario === "duplicate-marker") valid.body += valid.body;
    const malformed = { ...valid, body: "<!-- delivery-failure-signature/v1 {invalid} -->" };
    const history = [
      {
        ...malformed,
        state: "closed",
        title: "[Delivery circuit] merge-group: E2E / Run [0123456789ab]",
      },
      { ...valid, number: 9011, title: "Circuit documentation", body: "Mentions delivery-failure-signature/v1." },
    ];
    const client = collectorClient({ archive: undefined, withArtifact: false });
    const paginate = client.paginate;
    client.paginate = async (path, select, paging) => {
      if (paging?.source === "delivery-failure-signatures") {
        if (scenario === "refused") throw new Error("collection_incomplete");
        if (scenario === "missing") return [];
        return scenario === "history" ? history : [scenario === "malformed" ? malformed : valid];
      }
      if (paging?.source === "open-delivery-circuit-titles") {
        if (scenario === "title-refused") throw new Error("collection_incomplete");
        if (scenario === "history" || scenario === "missing-title-hit") return [];
        if (scenario === "missing") return [{ ...valid, body: "marker removed" }];
        if (scenario === "changed") return [{ ...valid, updated_at: "2026-07-18T10:00:00.000Z" }];
        return [scenario === "malformed" ? malformed : valid];
      }
      return paginate(path, select, paging);
    };
    const { record, markdown } = await collectDeliveryHealth(
      {
        repository: "chase-sets/chase-sets",
        checkedAt: "2026-07-18T12:00:00.000Z",
        publicationMode: "hourly",
        updateIssues: false,
        fetchImpl: async () => new Response(),
      },
      { policy, client },
    );
    expect(record.completeness.reasons).toContain("missing-ephemeral-evidence:900");
    const target = record.slis.find(({ id }) => id === "open-mutation-circuit");
    expect(target).toMatchObject({
      status: expected,
      value: expected === "insufficient-data" ? null : scenario === "valid" ? 1 : 0,
    });
    // The same evidence decides whether the time to notice a repeat is known. Without a repeat there is none.
    const detection = record.slis.find(({ id }) => id === "repeated-failure-detection");
    expect(detection.status).toBe(scenario === "valid" ? "breaching" : "insufficient-data");
    if (scenario === "valid") expect(detection).toMatchObject({ value: 600, sample: 1 });
    expect(record.windows.rolling24h.failureSignatures.sourceCount).toBe(0);
    expect(record.completeness.mutationCircuits.status).toBe(expected === "insufficient-data" ? "partial" : "complete");
    expect(markdown.includes("Incomplete mutation-circuit evidence")).toBe(expected === "insufficient-data");
  });

  it.each([
    ["a staging failure no circuit recorded", {}, "insufficient-data", null],
    ["the same failure once recorded", { circuit: "observed" }, "passing", 0],
    ["a known hold beside an unrecorded failure", { circuit: "holding", circuitJob: 1 }, "breaching", 1],
    ["a failure before any deploy stage", { job: "Build Release Image" }, "passing", 0],
    ["a failed run without readable jobs", { noJobs: true }, "insufficient-data", null],
    ["a cancelled run whose first attempt failed", { run: "cancelled", attempt: 3 }, "insufficient-data", null],
    ["the same first attempt once recorded", { run: "cancelled", attempt: 3, circuit: "observed" }, "passing", 0],
    ["a failed attempt that is being run again", { run: null, attempt: 2 }, "insufficient-data", null],
    ["a failed attempt that a later one passed", { run: "success", attempt: 2, passed: true }, "passing", 0],
    ["a stage that timed out", { stage: "timed_out" }, "insufficient-data", null],
    [
      "a stage stopped at its time limit",
      { run: "cancelled", stage: "cancelled", ran: 180 },
      "insufficient-data",
      null,
    ],
    ["a stage stopped by a person", { run: "cancelled", stage: "cancelled", ran: 20 }, "passing", 0],
    ["a run cancelled while it waited", { run: "cancelled", noJobs: true }, "passing", 0],
    ["a cancelled run whose jobs cannot be read", { run: "cancelled", jobsRefused: true }, "insufficient-data", null],
    ["three later deploys", { later: "success" }, "passing", 0],
    ["three later runs that deployed nothing", { later: "skipped" }, "insufficient-data", null],
    ["an unreadable deploy history", { refused: true }, "insufficient-data", null],
  ])(
    "counts no open mutation circuits only when recent deploy failures are recorded: %s",
    async (_label, c, status, value) => {
      const repository = "chase-sets/chase-sets";
      const later = c.later
        ? [0, 1, 2].map((index) => deployRun(701 + index, "success", { run_started_at: iso(40 - index) }))
        : [];
      const deploys = [
        deployRun(700, c.run === undefined ? "failure" : c.run, {
          run_started_at: iso(50),
          run_attempt: c.attempt ?? 1,
          status: c.run === null ? "in_progress" : "completed",
        }),
        ...later,
      ];
      const job = (runId, id, name, conclusion) => ({ id, name, conclusion, run_id: runId, run_attempt: 1, steps: [] });
      const circuit = c.circuit && {
        number: 9020,
        title: "[Delivery circuit] staging: Deploy Staging / Apply [0123456789ab]",
        state: "open",
        updated_at: iso(30),
        body: renderCircuitMarker({
          schemaVersion: "delivery-failure-signature/v1",
          lane: "staging",
          state: c.circuit,
          firstObservedAt: iso(40),
          observations: [{ runId: 700, runAttempt: 1, jobId: c.circuitJob ?? 7001, observedAt: iso(40) }],
        }),
      };
      const measured = {
        number: 9021,
        title: "[Delivery circuit] merge-group: Unit Tests / Test [abcdef012345]",
        state: "closed",
        updated_at: iso(30),
        body: renderCircuitMarker({
          schemaVersion: "delivery-failure-signature/v1",
          lane: "merge-group",
          state: "recovered",
          thresholdCrossing: { observedAt: iso(40), detectedAt: iso(40) },
          observations: [],
        }),
      };
      const client = collectorClient({ archive: undefined, withArtifact: false });
      const { paginate, jsonPage } = client;
      client.jsonPage = async (path) => {
        if (!String(path).includes("platform-production.yml")) return jsonPage.call(client, path);
        if (c.refused) throw new Error("collection_incomplete");
        return { payload: { total_count: deploys.length, workflow_runs: deploys }, headers: new Headers() };
      };
      client.paginate = async (path, select, paging) => {
        if (String(path).includes("platform-production.yml")) return deploys;
        if (paging?.source === "delivery-failure-signatures") return circuit ? [circuit, measured] : [measured];
        if (circuit && paging?.source === "open-delivery-circuit-titles") return [circuit];
        const runId = Number(String(path).match(/\/actions\/runs\/(7\d\d)\/jobs/)?.[1]);
        if (runId === 700) {
          if (c.jobsRefused) throw new Error("collection_incomplete");
          if (c.noJobs) return [];
          const failed = {
            ...job(700, 7001, c.job ?? "Deploy Staging", c.stage ?? "failure"),
            started_at: "2026-07-17T08:00:00.000Z",
            completed_at: new Date(Date.parse("2026-07-17T08:00:00.000Z") + (c.ran ?? 5) * 60_000).toISOString(),
          };
          const passed = { ...job(700, 7002, "Deploy Staging", "success"), run_attempt: 2 };
          return c.passed ? [failed, passed] : [failed];
        }
        if (runId)
          return [
            job(runId, runId * 10, "Deploy Staging", c.later),
            job(runId, runId * 10 + 1, "Deploy Production", c.later),
          ];
        return paginate(path, select, paging);
      };
      const { record } = await collectDeliveryHealth(
        {
          repository,
          checkedAt: "2026-07-18T12:00:00.000Z",
          publicationMode: "hourly",
          updateIssues: false,
          fetchImpl: async () => new Response(),
        },
        { policy, client },
      );
      expect(record.slis.find(({ id }) => id === "open-mutation-circuit")).toMatchObject({ status, value });
      // A deploy failure no circuit recorded may hide a repeat, so the time to notice one is unknown as well.
      expect(record.slis.find(({ id }) => id === "repeated-failure-detection")).toMatchObject({
        status: status === "insufficient-data" ? status : "passing",
        sample: 1,
      });
      expect(record.completeness.mutationCircuits.reasons).toEqual(
        status !== "insufficient-data"
          ? []
          : [c.refused ? "deploy-history-incomplete" : "unrecorded-deploy-failure:700"],
      );
    },
  );

  it("reads the canonical record without rejecting a large sibling payload", () => {
    const archive = buildZip([
      ["ephemeral-verification/ephemeral-verification.json", JSON.stringify(verificationRecord()), 8],
      ["ephemeral-verification/representative-commerce-state.json", `{"padding":"${"x".repeat(11 * 1024 * 1024)}"}`, 0],
    ]);
    const entries = unzipJsonEntries(archive, {
      include: (name) => name.endsWith("ephemeral-verification.json"),
      maxEntryBytes: 256 * 1024,
    });
    expect([...entries.keys()]).toEqual(["ephemeral-verification/ephemeral-verification.json"]);
  });

  it("rejects an artifact directory whose canonical payload is absent or malformed", () => {
    expect(() => readEphemeralVerificationArchive(buildZip([["notes.json", "{}", 0]]), 91)).toThrow(
      "ephemeral-verification-canonical-payload-absent: artifact 91",
    );
    expect(() =>
      readEphemeralVerificationArchive(
        buildZip([["ephemeral-verification/ephemeral-verification.json", "{not-json", 0]]),
        92,
      ),
    ).toThrow("ephemeral-verification-canonical-payload-malformed: artifact 92");
  });
});

describe("canonical SLI issues", () => {
  it.each([
    ["missing total", "canonical-search-incomplete"],
    ["missing completeness", "canonical-search-incomplete"],
    ["explicitly incomplete", "canonical-search-incomplete"],
    ["duplicate marker", "canonical-marker-duplicate"],
    ["malformed marker", "canonical-marker-malformed"],
    ["wrong repository", "canonical-issue-untrusted"],
    ["untrusted author", "canonical-issue-untrusted"],
    ["title without marker", "canonical-issue-snapshot-mismatch"],
    ["issue edited between searches", "canonical-issue-snapshot-mismatch"],
  ])("refuses %s before any canonical issue mutation", async (defect, reason) => {
    const repository = "chase-sets/chase-sets";
    const first = canonicalSliIssue("merge-group-success", 41);
    const target = canonicalSliIssue("open-mutation-circuit", 42);
    const items = [first, target];
    if (defect === "duplicate marker") items.push({ ...target, id: 43, number: 43 });
    if (defect === "malformed marker") target.body += "\n<!-- delivery-health-sli/v1 {invalid}";
    if (defect === "wrong repository") target.repository_url = "https://api.github.com/repos/elsewhere/elsewhere";
    if (defect === "untrusted author") target.user = { login: "other-user", type: "User" };
    const payload = {
      total_count: defect === "missing total" ? undefined : items.length,
      incomplete_results: defect === "missing completeness" ? undefined : defect === "explicitly incomplete",
      items,
    };
    const writes = [];
    const client = createGitHubClient(
      {
        repository,
        fetchImpl: async (url, request) => {
          if (request.method !== "GET") writes.push(request.method);
          if (request.method === "GET" && new URL(url).searchParams.get("q").endsWith("in:title")) {
            if (defect === "title without marker") {
              return Response.json({
                ...payload,
                total_count: 3,
                items: [
                  ...items,
                  {
                    ...canonicalSliIssue("actual-release-success", 46),
                    body: "Canonical marker was removed.",
                  },
                ],
              });
            }
            if (defect === "issue edited between searches") {
              return Response.json({ ...payload, items: [first, { ...target, updated_at: "2026-07-18T12:30:00Z" }] });
            }
          }
          return Response.json(payload);
        },
      },
      { retries: 0 },
    );
    const record = {
      generatedAt: "2026-07-18T12:00:00.000Z",
      completeness: { status: "complete" },
      slis: [sli("merge-group-success", "passing"), sli("open-mutation-circuit", "breaching")],
    };
    await expect(publishSliIssues({ client, repository, record })).rejects.toThrow(reason);
    expect(writes).toEqual([]);
  });

  it.each([502, 201])("does not repeat a canonical create after an uncertain %s response", async (status) => {
    const repository = "chase-sets/chase-sets";
    const attempts = [];
    const client = createGitHubClient(
      {
        repository,
        sleep: async () => {},
        fetchImpl: async (_url, request) => {
          if (request.method === "GET") {
            return Response.json({ total_count: 0, incomplete_results: false, items: [] });
          }
          attempts.push(request.method);
          return new Response("unreadable reply", { status });
        },
      },
      { retries: 2 },
    );
    const record = {
      generatedAt: "2026-07-18T12:00:00.000Z",
      completeness: { status: "complete" },
      slis: [sli("open-mutation-circuit", "breaching")],
    };
    await expect(publishSliIssues({ client, repository, record })).rejects.toThrow();
    expect(attempts).toEqual(["POST"]);
  });

  it("retains the report and fails the command when the issue lookup is ambiguous", async () => {
    const directory = await mkdtemp(join(tmpdir(), "delivery-health-canonical-"));
    const out = join(directory, "health.json");
    const summary = join(directory, "summary");
    const entry = canonicalSliIssue("open-mutation-circuit", 44);
    const client = {
      paginate: async () => [entry, canonicalSliIssue("open-mutation-circuit", 45)],
      json: vi.fn(),
      status: () => ({}),
    };
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      expect(
        await runDeliveryHealthCommand(
          [
            "--repository",
            "chase-sets/chase-sets",
            "--checked-at",
            "2026-07-18T12:00:00.000Z",
            "--out",
            out,
            "--github-summary",
            summary,
            "--update-issues",
            "true",
          ],
          {},
          { client, policy, source: { mutationCircuitReasons: [] } },
        ),
      ).toBe(2);
      expect(client.json).not.toHaveBeenCalled();
      const retained = JSON.parse(await readFile(out, "utf8"));
      expect(retained.publication.issueUpdates).toEqual({ status: "blocked", reason: "canonical-marker-duplicate" });
      expect(retained.slis).toContainEqual(expect.objectContaining({ id: "open-mutation-circuit", status: "passing" }));
      expect(await readFile(summary, "utf8")).toContain("No issue changes made.");
    } finally {
      error.mockRestore();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it.each([
    ["holding", "production", [], "breaching", "updated"],
    ["repairing", "staging", [], "breaching", "updated"],
    ["recovered", "production", [], "passing", "closed"],
    ["holding", "merge-group", [], "passing", "closed"],
    ["holding", "production", ["pull-files:9904"], "breaching", "updated"],
    ["recovered", "production", ["delivery-failure-signatures"], "insufficient-data", "held-open-insufficient-data"],
  ])(
    "publishes the current %s %s mutation circuit with truncation %j",
    async (state, lane, truncated, status, action) => {
      const id = "open-mutation-circuit";
      const repository = "chase-sets/chase-sets";
      const { record } = buildDeliveryHealth({
        checkedAt: "2026-07-18T12:00:00.000Z",
        repository,
        policy,
        source: {
          circuits: [{ state, lane, firstObservedAt: "2026-07-16T09:00:00.000Z" }],
          mutationCircuitReasons: [],
        },
        apiStatus: { truncated },
      });
      const target = record.slis.find((entry) => entry.id === id);
      expect(target).toMatchObject({ status, sample: 1, severity: "p0" });
      expect(record.windows.rolling24h.failureSignatures.sourceCount).toBe(0);
      const client = {
        paginate: async () => [canonicalSliIssue(id, 55)],
        json: vi.fn(async () => ({ number: 55 })),
      };
      const updates = await publishSliIssues({ client, repository, record: { ...record, slis: [target] } });
      expect(updates).toEqual([{ sli: id, action, issueNumber: 55 }]);
      expect(client.json.mock.calls[0][1].body.state).toBe(
        action === "closed" ? "closed" : action === "updated" ? "open" : undefined,
      );
    },
  );

  it("round-trips hidden markers and updates one existing issue per SLI", async () => {
    const marker = renderSliMarker({ schemaVersion: "delivery-health-sli/v1", sli: "merge-group-success" });
    expect(parseSliMarker(marker)).toEqual({ schemaVersion: "delivery-health-sli/v1", sli: "merge-group-success" });

    const calls = [];
    const client = {
      paginate: async () => [
        canonicalSliIssue("merge-group-success", 55),
        { number: 56, state: "open", body: "not a machine issue" },
      ],
      json: async (path, request) => {
        calls.push({ path, request });
        return {
          number: path === "/issues" ? 57 : Number(path.split("/").at(-1)),
          type: { name: "Bug", is_enabled: true },
        };
      },
    };
    const record = {
      generatedAt: "2026-07-18T12:00:00.000Z",
      completeness: { status: "complete" },
      slis: [sli("merge-group-success", "breaching"), sli("actual-release-success", "breaching")],
    };
    const updates = await publishSliIssues({ client, repository: "chase-sets/chase-sets", record });

    expect(updates).toEqual([
      { sli: "merge-group-success", action: "updated", issueNumber: 55 },
      { sli: "actual-release-success", action: "created", issueNumber: 57 },
    ]);
    expect(calls.map((call) => call.path)).toEqual(["/issues/55", "/issues"]);
    expect(parseSliMarker(calls[0].request.body.body)).toEqual({
      schemaVersion: "delivery-health-sli/v1",
      sli: "merge-group-success",
    });
  });

  it.each([undefined, null, { name: "Slice", is_enabled: true }, { name: "Bug", is_enabled: false }])(
    "fails when the created issue comes back with type %j",
    async (type) => {
      const client = { paginate: async () => [], json: vi.fn(async () => ({ number: 57, type })) };
      const record = {
        generatedAt: "2026-07-18T12:00:00.000Z",
        completeness: { status: "complete" },
        slis: [sli("merge-group-success", "breaching")],
      };
      await expect(publishSliIssues({ client, repository: "chase-sets/chase-sets", record })).rejects.toThrow(
        "ISSUE_CREATION_TYPE_MISMATCH",
      );
      expect(client.json.mock.calls).toMatchObject([["/issues", { method: "POST", body: { type: "Bug" } }]]);
    },
  );
});

// Advisory qualification evidence feeds no target, so only the targets that need the whole report hold.
function withWholeReportTargetsSuppressed(slis) {
  return slis.map((target) =>
    target.id === "ephemeral-verification-success" ? { ...target, status: "insufficient-data" } : target,
  );
}

function canonicalSliIssue(id, number) {
  return {
    id: number,
    number,
    state: "open",
    updated_at: "2026-07-18T11:00:00Z",
    title: `[Delivery health] ${id === "open-mutation-circuit" ? "P0" : "P1"} ${id}`,
    body: renderSliMarker({ schemaVersion: "delivery-health-sli/v1", sli: id }),
    repository_url: "https://api.github.com/repos/chase-sets/chase-sets",
    author_association: "NONE",
    user: { login: "github-actions[bot]", type: "Bot" },
  };
}

describe("release-health artifact archives", () => {
  it("reads only JSON entries from stored and deflated ZIP members", () => {
    const archive = buildZip([
      ["production-release.json", JSON.stringify({ schemaVersion: "release-health/v1" }), 8],
      ["notes.txt", "do not collect raw logs", 0],
      ["staging-release.json", JSON.stringify({ schemaVersion: "release-health/v1", staging: {} }), 0],
    ]);
    const entries = unzipJsonEntries(archive);
    expect([...entries.keys()]).toEqual(["production-release.json", "staging-release.json"]);
    expect(JSON.parse(entries.get("production-release.json").toString("utf8"))).toEqual({
      schemaVersion: "release-health/v1",
    });
  });
});

function representativeSource() {
  const pulls = Array.from({ length: 12 }, (_, index) => ({
    number: index + 1,
    state: index < 10 ? "MERGED" : "OPEN",
    createdAt: iso(index * 60 + 60),
    updatedAt: iso(index * 60 + 50),
    readyForReviewAt: iso(index * 60 + 55),
    mergedAt: index < 10 ? iso(index * 60 + 30) : null,
    changedFiles: index + 1,
    reviewCount: 1,
    approvedReviewCount: index % 2,
    files: [
      { path: `scripts/change-${index}.mjs`, additions: index + 1, deletions: index + 1 },
      { path: "pnpm-lock.yaml", additions: 1000, deletions: 1000 },
    ],
  }));
  const pullRequestRuns = Array.from({ length: 12 }, (_, index) =>
    run(100 + index, "pull_request", index < 9 ? "success" : index === 9 ? "success" : "failure", {
      run_attempt: index === 9 ? 2 : 1,
      jobs: index >= 10 ? [failedJob("Unit Tests", "Run unit tests")] : [],
    }),
  );
  const mergeGroupRuns = Array.from({ length: 20 }, (_, index) =>
    run(200 + index, "merge_group", index < 19 ? "success" : "failure", {
      jobs: index === 19 ? [failedJob("E2E Tests", "Run Playwright")] : [],
    }),
  );
  const dispatchRuns = Array.from({ length: 3 }, (_, index) => run(300 + index, "push", "success"));
  const successfulReleases = Array.from({ length: 9 }, (_, index) =>
    deployRun(400 + index, "success", {
      jobs: [stageJob("Deploy Staging", "success", index), stageJob("Deploy Production", "success", index)],
      releaseArtifacts: [releaseRecord("success", { index })],
    }),
  );
  const failedRelease = deployRun(410, "failure", {
    jobs: [stageJob("Deploy Staging", "failure", 10), stageJob("Deploy Production", "skipped", 10)],
    releaseArtifacts: [
      releaseRecord("failure", {
        index: 10,
        stagingResult: "failure",
        stagingApplied: false,
        productionResult: "skipped",
      }),
    ],
  });
  const coalescedRelease = deployRun(411, "cancelled", {
    jobs: [stageJob("Resolve Release", "success", 11)],
    releaseArtifacts: [
      {
        ...releaseRecord("cancelled", {
          index: 11,
          stagingResult: "skipped",
          stagingApplied: false,
          productionResult: "skipped",
        }),
        attempt: { result: "cancelled", phase: "staging", reason: "superseded-pre-mutation" },
      },
    ],
  });
  const ephemeralRuns = [
    ...Array.from({ length: 19 }, (_, index) =>
      run(500 + index, "workflow_dispatch", "success", {
        jobs: [ephemeralJob("success")],
        verificationArtifact: verificationRecord({ workflowRunId: String(500 + index) }),
        artifactCollectionStatus: "collected",
      }),
    ),
    run(520, "workflow_dispatch", "failure", {
      jobs: [ephemeralJob("failure")],
      verificationArtifact: verificationRecord({
        workflowRunId: "520",
        result: "failure",
        failurePhase: "release-deploy",
      }),
      artifactCollectionStatus: "collected",
    }),
    run(521, "workflow_dispatch", "success", {
      jobs: [ephemeralJob("success")],
      verificationArtifact: verificationRecord({
        workflowRunId: "521",
        trigger: "manual",
        producerRunId: null,
        producerRunAttempt: null,
        persistentStagingResult: "not-applicable",
      }),
      artifactCollectionStatus: "collected",
    }),
  ];
  return {
    pulls,
    platformPrRuns: [...pullRequestRuns, ...mergeGroupRuns],
    deployRuns: [...dispatchRuns, ...successfulReleases, failedRelease, coalescedRelease],
    ephemeralRuns,
    circuits: [
      {
        schemaVersion: "delivery-failure-signature/v1",
        signature: "dns-signature",
        lane: "staging",
        rootCauseCode: "staging-dns",
        state: "holding",
        occurrenceCount: 2,
        firstObservedAt: iso(180),
        lastObservedAt: iso(120),
        canonicalIssueNumber: 5500,
        thresholdCrossing: { observedAt: iso(120), detectedAt: iso(118) },
        observations: [
          { observedAt: iso(180), candidateSha: "a".repeat(40) },
          { observedAt: iso(120), candidateSha: "b".repeat(40) },
        ],
      },
      {
        schemaVersion: "delivery-failure-signature/v1",
        signature: "recovered-signature",
        lane: "merge-group",
        rootCauseCode: "unknown",
        state: "recovered",
        occurrenceCount: 3,
        firstObservedAt: iso(90),
        lastObservedAt: iso(80),
        recoveredAt: iso(80),
        observations: [],
      },
    ],
    artifactFailures: [],
  };
}

function deployRun(id, conclusion, overrides) {
  return run(id, "workflow_dispatch", conclusion, {
    path: ".github/workflows/platform-production.yml",
    name: "Platform Deploy",
    display_title: "Platform Deploy",
    head_branch: "main",
    ...overrides,
  });
}

function run(id, event, conclusion, overrides = {}) {
  return {
    id,
    event,
    conclusion,
    run_attempt: 1,
    created_at: iso(50),
    run_started_at: iso(49),
    updated_at: iso(40),
    jobs: [],
    releaseArtifacts: [],
    ...overrides,
  };
}

function releaseRecord(result, overrides = {}) {
  const index = overrides.index ?? 0;
  return {
    schemaVersion: "release-health/v1",
    attempt: { result, phase: "production", reason: "production-release" },
    staging: {
      result: overrides.stagingResult ?? "success",
      applied: overrides.stagingApplied ?? true,
      startedAt: iso(35 + index),
      completedAt: iso(30 + index),
    },
    production: {
      result: overrides.productionResult ?? result,
      startedAt: iso(25 + index),
      completedAt: iso(20 + index),
    },
    recovery: { mode: "none" },
  };
}

function failedJob(name, step) {
  return { name, conclusion: "failure", steps: [{ name: step, conclusion: "failure" }] };
}

function stageJob(name, conclusion, index) {
  return { name, conclusion, started_at: iso(35 + index), completed_at: iso(30 + index), steps: [] };
}

function ephemeralJob(conclusion) {
  return { name: "Verify Release in Ephemeral Namespace", conclusion, steps: [] };
}

function verificationRecord(overrides = {}) {
  const record = {
    schemaVersion: "ephemeral-verification/v1",
    releaseCommit: "a".repeat(40),
    imageRepository: "registry.digitalocean.com/chase-sets/chase-sets-platform",
    imageDigest: `sha256:${"b".repeat(64)}`,
    producerRunId: "400",
    producerRunAttempt: "1",
    trigger: "automatic",
    namespace: "chase-sets-verify-500-1",
    workflowRunId: "500",
    workflowRunAttempt: "1",
    result: "success",
    failurePhase: null,
    teardownResult: "success",
    persistentStagingResult: "success",
    persistentStagingRetained: true,
    workloads: ["representative-commerce-state", "platform-smoke", "stripe-money-smoke"],
    checkedAt: "2026-07-18T11:20:00.000Z",
    ...overrides,
  };
  if (!Object.hasOwn(overrides, "namespace")) {
    record.namespace = `chase-sets-verify-${record.workflowRunId}-${record.workflowRunAttempt}`;
  }
  return record;
}

function iso(minutesAgo) {
  return new Date(Date.parse("2026-07-18T12:00:00.000Z") - minutesAgo * 60_000).toISOString();
}

function sli(id, status) {
  return {
    id,
    status,
    severity: "p1",
    window: "rolling24h",
    value: 0.5,
    sample: 10,
    target: { operator: "gte", value: 0.9, minimumSample: 10 },
  };
}

function collectorClient({ archive, withArtifact }) {
  const ephemeralRun = run(900, "workflow_dispatch", "success", {
    head_branch: "main",
    created_at: iso(60),
    updated_at: iso(40),
  });
  return {
    jsonPage: fixtureJsonPage,
    json: async (request) => {
      if (request === "https://api.github.com/graphql") {
        return {
          data: {
            search: { issueCount: 0, pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] },
          },
        };
      }
      if (String(request).includes("platform-ephemeral-verification.yml")) {
        return { total_count: 1, workflow_runs: [ephemeralRun] };
      }
      return { total_count: 0, workflow_runs: [] };
    },
    paginate: async (request) => {
      if (String(request).includes("platform-ephemeral-verification.yml")) return [ephemeralRun];
      if (String(request).includes("/actions/runs/900/jobs")) return [ephemeralJob("success")];
      if (String(request).includes("/actions/runs/900/artifacts")) {
        return withArtifact
          ? [
              {
                id: 90,
                name: `ephemeral-verification-${"a".repeat(40)}-900-1`,
                expired: false,
                size_in_bytes: archive.length,
                archive_download_url: "https://example.invalid/artifacts/90.zip",
              },
            ]
          : [];
      }
      return [];
    },
    request: async () => new Response(archive),
    markTruncated: () => {},
    status: () => ({ truncated: [], errors: [] }),
  };
}

function buildZip(entries) {
  const localParts = [];
  const centralParts = [];
  let localOffset = 0;
  for (const [name, text, method] of entries) {
    const nameBytes = Buffer.from(name);
    const contents = Buffer.from(text);
    const compressed = method === 8 ? deflateRawSync(contents) : contents;
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(contents.length, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    localParts.push(local, nameBytes, compressed);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(method, 10);
    central.writeUInt32LE(compressed.length, 20);
    central.writeUInt32LE(contents.length, 24);
    central.writeUInt16LE(nameBytes.length, 28);
    central.writeUInt32LE(localOffset, 42);
    centralParts.push(central, nameBytes);
    localOffset += local.length + nameBytes.length + compressed.length;
  }
  const centralSize = centralParts.reduce((sum, part) => sum + part.length, 0);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralSize, 12);
  end.writeUInt32LE(localOffset, 16);
  return Buffer.concat([...localParts, ...centralParts, end]);
}
