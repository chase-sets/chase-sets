import { execFile, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  admitPriorProductionJob,
  admitExecutorRun,
  admitMarkerOnlyPolicy,
  markerOnlyLockRefusal,
  admitMarkerSourceRun,
  assertRegistryIdentity,
  githubApi,
  readMarkerWriters,
  main,
  publishReleaseMarker,
  readCompletePages,
  releaseMarkerIdentity,
  stableRecoveryHistory,
  validateTransitionAuthority,
  registryManifestBytes,
  readPriorAuthority,
  rejectInterveningSourceDeployment,
  reconcileReleaseMarker,
  reconcileMarkerOnly,
  readOnlySpawn,
  markerIo,
  output as writeMarkerOutput,
  publisherPushEnv,
  publisherTokenVariable,
} from "./production-release-marker.mjs";
import { apiLimit } from "./github-api-limit.mjs";
import { verifyKubernetesDeploymentTransition } from "./platform-kubernetes-deployment.mjs";
import { releaseLockRefusal, runReleaseLockCheck } from "./release-lock.mjs";
import { ACTIVE_GC_NOT_FOUND_PHRASE } from "./digitalocean-registry-gc-gate.mjs";

// Every mutable control below has unmistakably synthetic identities, never a real hosted job identity.
const commit = "a".repeat(40);
const previousCommit = "b".repeat(40);
const manifest = Buffer.from(
  JSON.stringify({ schemaVersion: 2, mediaType: "application/vnd.oci.image.manifest.v1+json" }),
);
const digest = `sha256:${createHash("sha256").update(manifest).digest("hex")}`;
const run = { id: 900000001, created_at: "2030-01-01T00:00:00Z" };
const identity = {
  runId: run.id,
  workflowHead: commit,
  attempt: 1,
  commit,
  digest,
  tag: releaseMarkerIdentity(run, commit),
  productionCommit: previousCommit,
  release: "synthetic",
  namespace: "synthetic",
};
// A synthetic publisher credential: tests trace where it travels and never authenticate with it.
const publisherToken = "ghs_SYNTHETIC0PUBLISHER0TOKEN0000000000";
const publisherTokenEncoding = Buffer.from(`x-access-token:${publisherToken}`).toString("base64");
const publisherHeader = `AUTHORIZATION: basic ${publisherTokenEncoding}`;
function carriesPublisherAuthority(value) {
  const text = typeof value === "string" ? value : JSON.stringify(value ?? null);
  return text.includes(publisherToken) || text.includes(publisherTokenEncoding);
}
const execFileAsync = promisify(execFile);
const names = [
  "Verify promoted platform runtime image",
  "Capture production rollback target",
  "Deploy production Kubernetes release",
  "Verify production DOKS live hosts and certificate",
  "Production post-deploy readiness gate",
  "Smoke check",
  "Stage 1 production canary",
  "Verify production Kubernetes deployment transition",
  "Upload production Kubernetes deployment transition",
  "Roll back production Kubernetes release",
  "Mark production release",
];
const timestamp = (seconds) => `2030-01-01T00:00:${String(seconds).padStart(2, "0")}Z`;
function syntheticJob() {
  return {
    id: 900000002,
    run_id: run.id,
    run_attempt: 1,
    head_sha: commit,
    name: "Deploy Production",
    status: "completed",
    conclusion: "failure",
    started_at: timestamp(0),
    completed_at: timestamp(50),
    steps: names.map((name, index) => ({
      name,
      number: index + 1,
      status: "completed",
      conclusion: index === 10 ? "failure" : index === 9 ? "skipped" : "success",
      started_at: timestamp(index * 2),
      completed_at: timestamp(index * 2 + 1),
    })),
  };
}
// The shape GitHub reports alike for a cancelled run, a job that reached its timeout and a job cancelled by hand:
// the running step is `cancelled`, later steps without always() are `skipped` and always() steps still complete.
function cancelledJob({ marker = "cancelled", mint = "success" } = {}) {
  const job = syntheticJob();
  job.conclusion = "cancelled";
  const markerStep = job.steps.at(-1);
  job.steps.splice(-1, 0, {
    name: "Mint production marker push token",
    number: markerStep.number,
    status: "completed",
    conclusion: mint,
    started_at: timestamp(19),
    completed_at: timestamp(19),
  });
  markerStep.number += 1;
  markerStep.conclusion = marker;
  job.steps.push({
    name: "Resolve terminal release state",
    number: markerStep.number + 1,
    status: "completed",
    conclusion: "success",
    started_at: timestamp(22),
    completed_at: timestamp(23),
  });
  return job;
}
// The shape left by a runner that stopped answering: the job is ended as `cancelled` after its timeout and grace,
// the running step stays `in_progress` and every later step stays `pending`, all without a conclusion.
function unansweredFrom(job, name) {
  const index = job.steps.findIndex((item) => item.name === name);
  Object.assign(job.steps[index], { status: "in_progress", conclusion: null, completed_at: null });
  for (const item of job.steps.slice(index + 1))
    Object.assign(item, { status: "pending", conclusion: null, started_at: null, completed_at: null });
  return job;
}
const stepNamed = (job, name) => job.steps.find((item) => item.name === name);
// Cancels the named step where it ran: every later step is skipped except the trailing always() step.
function interruptAt(job, name) {
  const index = job.steps.findIndex((item) => item.name === name);
  job.steps[index].conclusion = "cancelled";
  for (const item of job.steps.slice(index + 1, -1)) item.conclusion = "skipped";
  return job;
}
function syntheticTransition() {
  return {
    schemaVersion: "platform-kubernetes-deployment-transition/v1",
    checkedAt: timestamp(15),
    release: identity.release,
    namespace: identity.namespace,
    capturedHeadRevision: 20,
    resultingHeadRevision: 21,
    observedHistory: [
      { revision: 20, status: "superseded", description: "Upgrade complete" },
      { revision: 21, status: "deployed", description: "Upgrade complete" },
    ],
    markerIdentity: {
      runId: run.id,
      attempt: 1,
      jobId: 900000002,
      commit,
      digest,
      tag: identity.tag,
      productionCommit: previousCommit,
    },
  };
}
function syntheticArtifact() {
  return { id: 900000003, expired: false, created_at: timestamp(16), workflow_run: { id: run.id, head_sha: commit } };
}
function publication() {
  const state = { production: previousCommit, tag: null, registry: null };
  const io = {
    readRefs: vi.fn(async () => structuredClone({ production: state.production, tag: state.tag })),
    isAncestor: vi.fn(async () => true),
    readRegistry: vi.fn(async () => state.registry),
    publishRegistry: vi.fn(async () => {
      state.registry = manifest;
    }),
    assertFresh: vi.fn(async () => {}),
    publishGit: vi.fn(async () => {
      state.tag = { annotated: true, commit, object: "c".repeat(40) };
      state.production = commit;
    }),
  };
  return { state, io };
}

describe("stable release identity and conflicting tag refusal", () => {
  it("retains chronological release-* identity across attempt wall clocks", () => {
    expect(releaseMarkerIdentity({ ...run, run_attempt: 1 }, commit)).toBe(
      releaseMarkerIdentity({ ...run, run_attempt: 4 }, commit),
    );
    expect(identity.tag).toBe("release-20300101000000-aaaaaaaa-900000001");
    expect(releaseMarkerIdentity({ ...run, created_at: "2030-01-02T00:00:00Z" }, commit) > identity.tag).toBe(true);
  });
  it.each([
    { annotated: false, commit },
    { annotated: true, commit: previousCommit },
  ])("refuses conflicting Git identity %j", async (tag) => {
    const { io, state } = publication();
    state.tag = tag;
    await expect(publishReleaseMarker(identity, io)).rejects.toThrow("conflicting release tag");
    expect(io.publishRegistry).not.toHaveBeenCalled();
    expect(io.publishGit).not.toHaveBeenCalled();
  });
  it("accepts exact digest or cryptographically hashed linux/amd64 membership only", () => {
    expect(() => assertRegistryIdentity(manifest, digest)).not.toThrow();
    const index = {
      schemaVersion: 2,
      mediaType: "application/vnd.oci.image.index.v1+json",
      manifests: [
        {
          mediaType: "application/vnd.oci.image.manifest.v1+json",
          digest,
          platform: { os: "linux", architecture: "amd64" },
        },
      ],
    };
    expect(() => assertRegistryIdentity(JSON.stringify(index), digest)).not.toThrow();
    index.manifests[0].platform.architecture = "arm64";
    expect(() => assertRegistryIdentity(JSON.stringify(index), digest)).toThrow("linux/amd64");
    index.manifests[0].platform.architecture = "amd64";
    index.manifests[0].digest = `sha256:${"f".repeat(64)}`;
    expect(() => assertRegistryIdentity(JSON.stringify(index), digest)).toThrow("is not the linux/amd64");
  });
  it("removes a buildx display newline only when the remaining bytes hash to the authoritative digest", () => {
    expect(registryManifestBytes(manifest, digest)).toEqual(manifest);
    expect(registryManifestBytes(Buffer.concat([manifest, Buffer.from("\n")]), digest)).toEqual(manifest);
    expect(() => registryManifestBytes(Buffer.from("{}\n"), digest)).toThrow("do not hash");
  });
});

describe("publication interruption and unknown response", () => {
  it.each(["registry", "tag", "both", "no-effect"])("converges after %s interruption", async (phase) => {
    const { io, state } = publication();
    if (phase === "registry")
      io.publishRegistry.mockImplementationOnce(async () => {
        state.registry = manifest;
        throw new Error("response lost");
      });
    else
      io.publishGit.mockImplementationOnce(async () => {
        if (phase !== "no-effect") state.tag = { annotated: true, commit, object: "c".repeat(40) };
        if (phase === "both") state.production = commit;
        throw new Error("response lost");
      });
    expect(await publishReleaseMarker(identity, io)).toMatchObject({
      marker_updated: "true",
      production_marker_commit: commit,
    });
    expect(io.publishRegistry).toHaveBeenCalledTimes(1);
    expect(io.publishGit.mock.calls.length).toBeLessThanOrEqual(2);
  });
  it("accepts interrupted production-only publication after authoritative identity checks", async () => {
    const { io, state } = publication();
    state.production = commit;
    expect(await publishReleaseMarker(identity, io)).toMatchObject({ marker_updated: "true" });
    expect(io.publishGit).toHaveBeenCalledOnce();
  });
  it("bounds retries without claiming PASS for unknown results", async () => {
    const { io } = publication();
    io.publishGit.mockRejectedValue(new Error("unknown"));
    await expect(publishReleaseMarker(identity, io)).rejects.toMatchObject({
      marker: { marker_updated: "false", marker_phase: "publication" },
    });
    expect(io.publishGit).toHaveBeenCalledTimes(3);
  });
  it("lets a registry GC gate refusal escape the authoritative publication catch", async () => {
    const { io } = publication();
    const refusal = new Error("registry GC active");
    refusal.code = "registry-gc-read-only";
    io.assertRegistryWritable = vi.fn().mockRejectedValue(refusal);
    await expect(publishReleaseMarker(identity, io)).rejects.toMatchObject({ code: "registry-gc-read-only" });
    expect(io.assertRegistryWritable).toHaveBeenCalledOnce();
    expect(io.publishRegistry).not.toHaveBeenCalled();
  });
  it.each(["fetch", "registry", "ancestry", "freshness"])("refuses %s failure before mutation", async (failure) => {
    const { io } = publication();
    if (failure === "fetch") io.readRefs.mockRejectedValue(new Error("fetch failed"));
    if (failure === "registry") io.readRegistry.mockRejectedValue(new Error("unavailable"));
    if (failure === "ancestry") io.isAncestor.mockResolvedValue(false);
    if (failure === "freshness") io.assertFresh.mockRejectedValue(new Error("writer conflict"));
    await expect(publishReleaseMarker(identity, io)).rejects.toThrow();
    expect(io.publishRegistry).not.toHaveBeenCalled();
    expect(io.publishGit).not.toHaveBeenCalled();
  });
  it("refuses a changed production ref between checks", async () => {
    const { io } = publication();
    io.readRefs
      .mockResolvedValueOnce({ production: previousCommit, tag: null })
      .mockResolvedValue({ production: "d".repeat(40), tag: null });
    await expect(publishReleaseMarker(identity, io)).rejects.toThrow("production ref moved");
    expect(io.publishGit).not.toHaveBeenCalled();
  });
  it("does not overwrite a wrong registry tag", async () => {
    const { io, state } = publication();
    state.registry = Buffer.from("{}");
    await expect(publishReleaseMarker(identity, io)).rejects.toThrow();
    expect(io.publishRegistry).not.toHaveBeenCalled();
    expect(io.publishGit).not.toHaveBeenCalled();
  });
});

describe("marker-only source recovery", () => {
  it("admits the live REST run shape without a ref field", () => {
    expect(() =>
      admitExecutorRun(
        {
          id: 900000010,
          path: ".github/workflows/platform-production.yml",
          event: "workflow_dispatch",
          head_branch: "main",
          head_sha: commit,
          run_attempt: 1,
          status: "in_progress",
        },
        { runId: 900000010, attempt: 1 },
      ),
    ).not.toThrow();
  });

  it.each([
    ["wrong branch", { head_branch: "feature" }],
    ["wrong event", { event: "push" }],
    ["completed run", { status: "completed" }],
    ["wrong attempt", { run_attempt: 2 }],
    ["wrong workflow", { path: ".github/workflows/other.yml" }],
  ])("refuses executor admission for %s", (_name, patch) => {
    expect(() =>
      admitExecutorRun(
        {
          id: 900000010,
          path: ".github/workflows/platform-production.yml",
          event: "workflow_dispatch",
          head_branch: "main",
          head_sha: commit,
          run_attempt: 1,
          status: "in_progress",
          ...patch,
        },
        { runId: 900000010, attempt: 1 },
      ),
    ).toThrow("unverified production workflow source");
  });

  it("binds the lock check to the retained source commit", async () => {
    const sourceCommit = "c".repeat(40);
    const env = {
      PRODUCTION_RELEASE_LOCKED: "false",
      PRODUCTION_RELEASE_LOCK_EXIT_ROUTE: "synthetic-route",
      PRODUCTION_RELEASE_LOCK_DEADLINE: "2099-05-31T12:00:00Z",
      GITHUB_REPOSITORY: "synthetic/repo",
      GITHUB_TOKEN: "synthetic-token",
    };
    const checkLock = vi.fn(async (options) => {
      expect(options.releaseCommit).toBe(sourceCommit);
      expect(options.releaseLocked).toBe(env.PRODUCTION_RELEASE_LOCKED);
      expect(options.lockExitRoute).toBe(env.PRODUCTION_RELEASE_LOCK_EXIT_ROUTE);
      expect(options.lockDeadline).toBe(env.PRODUCTION_RELEASE_LOCK_DEADLINE);
      expect(options.emergencyBypass).toBe("false");
      return { deploymentAllowed: true, errors: [] };
    });
    await expect(admitMarkerOnlyPolicy({ commit: sourceCommit }, env, { checkLock })).resolves.toMatchObject({
      deploymentAllowed: true,
    });
    expect(checkLock).toHaveBeenCalledOnce();
  });

  it("refuses a locked source", async () => {
    const env = { PRODUCTION_RELEASE_LOCKED: "true" };
    const checkLock = vi.fn(async (options) => {
      expect(options.releaseLocked).toBe(env.PRODUCTION_RELEASE_LOCKED);
      return { deploymentAllowed: false, errors: ["locked"] };
    });
    await expect(admitMarkerOnlyPolicy({ commit }, env, { checkLock })).rejects.toThrow(
      "production release lock refused source",
    );
  });

  it("gives a locked marker-only recovery no emergency bypass and names the supported order", async () => {
    const env = {
      PRODUCTION_RELEASE_LOCKED: "true",
      PRODUCTION_RELEASE_LOCK_REASON: "synthetic marker hold",
      PRODUCTION_RELEASE_LOCK_REFERENCE: "synthetic incident",
      PRODUCTION_RELEASE_LOCK_EXIT_ROUTE: JSON.stringify({
        kind: "host-revert",
        reference: "https://github.com/chase-sets/chase-sets/issues/10391",
      }),
      PRODUCTION_RELEASE_LOCK_DEADLINE: "2099-05-31T12:00:00Z",
      // These bypass a valid lock for a full Platform Deploy. Marker-only recovery must not read them.
      EMERGENCY_RELEASE_BYPASS: "true",
      EMERGENCY_RELEASE_REFERENCE: "https://github.com/chase-sets/chase-sets/issues/10391",
      GITHUB_REPOSITORY: "synthetic/repo",
    };
    let lock;
    const checkLock = async (options) => {
      expect(options.emergencyBypass).toBe("false");
      expect(options.emergencyReference).toBe("");
      return (lock = await runReleaseLockCheck(options));
    };
    await expect(admitMarkerOnlyPolicy({ commit }, env, { checkLock })).rejects.toThrow(markerOnlyLockRefusal);
    expect(lock).toMatchObject({ lockState: "pending", deploymentAllowed: false, releaseMode: "normal" });
    expect(lock.errors ?? []).toEqual([]);
    expect(markerOnlyLockRefusal).toMatch(/^production release lock refused source: /);
    expect(markerOnlyLockRefusal).toContain("have the incident owner lift the lock and dispatch this first");
    expect(markerOnlyLockRefusal).toContain("docs/runbooks/doks-platform-operations.md");
  });

  it.each([
    ["pending", "2099-05-31T12:00:00Z"],
    ["overdue", "2000-05-31T12:00:00Z"],
    ["invalid", "2099-05-31T12:00:00Z", ""],
    ["unlocked", "malformed", "malformed"],
  ])("uses the real lock check for %s marker recovery", async (state, deadline, route) => {
    const exitRoute = JSON.stringify({
      kind: "host-revert",
      reference: "https://github.com/chase-sets/chase-sets/issues/10391",
    });
    const env = {
      PRODUCTION_RELEASE_LOCKED: state === "unlocked" ? "false" : "true",
      PRODUCTION_RELEASE_LOCK_REASON: "synthetic marker hold",
      PRODUCTION_RELEASE_LOCK_REFERENCE: "synthetic incident",
      PRODUCTION_RELEASE_LOCK_EXIT_ROUTE: route ?? exitRoute,
      PRODUCTION_RELEASE_LOCK_DEADLINE: deadline,
      GITHUB_REPOSITORY: "synthetic/repo",
    };
    let lock;
    const checkLock = async (options) => (lock = await runReleaseLockCheck(options));
    const admission = admitMarkerOnlyPolicy({ commit }, env, { checkLock });
    if (state === "unlocked") {
      await expect(admission).resolves.toMatchObject({ deploymentAllowed: true });
    } else {
      await expect(admission).rejects.toThrow("production release lock refused source");
    }
    expect(lock.lockState).toBe(state);
    if (state === "pending" || state === "overdue") {
      if (state === "pending") expect(lock.errors ?? []).toEqual([]);
      else expect(lock.errors).toEqual([expect.stringContaining("has passed; host escalation")]);
      expect(releaseLockRefusal(lock)).toContain(`Exit route: ${exitRoute}`);
      expect(releaseLockRefusal(lock)).toContain(`Deadline: ${deadline}`);
      expect(releaseLockRefusal(lock)).not.toMatch(/PRODUCTION_RELEASE_LOCK_(EXIT_ROUTE|DEADLINE) is required/);
    } else if (state === "invalid") {
      expect(lock.errors).toContain(
        "PRODUCTION_RELEASE_LOCK_EXIT_ROUTE is required when PRODUCTION_RELEASE_LOCKED=true.",
      );
    }
  });

  it("admits an earlier retained authority while requiring a completed matching latest attempt", async () => {
    const sourceRun = {
      id: run.id,
      path: ".github/workflows/platform-production.yml",
      event: "workflow_dispatch",
      run_attempt: 1,
      head_branch: "main",
      head_sha: commit,
      status: "completed",
      conclusion: "failure",
      created_at: run.created_at,
    };
    const latestRun = { ...sourceRun, run_attempt: 3, status: "completed", conclusion: "failure" };
    const api = vi.fn(async (path) => (path.endsWith("/attempts/1") ? sourceRun : latestRun));
    await expect(admitMarkerSourceRun(api, run.id, 1)).resolves.toMatchObject({
      sourceRun,
      latestRun,
    });
    expect(api).toHaveBeenNthCalledWith(1, `actions/runs/${run.id}/attempts/1`);
    expect(api).toHaveBeenNthCalledWith(2, `actions/runs/${run.id}`);
  });

  it.each([
    ["in-progress latest", { status: "in_progress" }],
    ["head mismatch", { head_sha: previousCommit }],
  ])("refuses %s source state", async (_name, latestPatch) => {
    const sourceRun = {
      id: run.id,
      path: ".github/workflows/platform-production.yml",
      event: "workflow_dispatch",
      run_attempt: 1,
      head_branch: "main",
      head_sha: commit,
      status: "completed",
      conclusion: "failure",
      created_at: run.created_at,
    };
    const api = vi.fn(async (path) =>
      path.endsWith("/attempts/1") ? sourceRun : { ...sourceRun, run_attempt: 3, ...latestPatch },
    );
    await expect(admitMarkerSourceRun(api, run.id, 1)).rejects.toThrow("unverified marker source latest attempt");
  });

  it("rejects an intervening deployment and accepts capture-only refusals after the authority", async () => {
    const makeCaptureRefusal = (attempt, deploy = "skipped") => ({
      ...syntheticJob(),
      id: 900000100 + attempt,
      run_attempt: attempt,
      steps: [
        {
          name: "Capture production rollback target",
          status: "completed",
          conclusion: "failure",
          started_at: timestamp(1),
          completed_at: timestamp(2),
        },
        {
          name: "Deploy production Kubernetes release",
          status: "completed",
          conclusion: deploy,
          started_at: timestamp(3),
          completed_at: timestamp(4),
        },
        {
          name: "Roll back production Kubernetes release",
          status: "completed",
          conclusion: "skipped",
          started_at: timestamp(5),
          completed_at: timestamp(6),
        },
      ],
    });
    const api = vi.fn(async (path) => {
      const attempt = Number(path.match(/attempts\/(\d+)/)?.[1]);
      return { total_count: 1, jobs: [{ ...makeCaptureRefusal(attempt), run_attempt: attempt }] };
    });
    await expect(rejectInterveningSourceDeployment(api, { ...identity, latestAttempt: 3 })).resolves.toBeUndefined();
    api.mockImplementation(async (path) => {
      const attempt = Number(path.match(/attempts\/(\d+)/)?.[1]);
      return {
        total_count: 1,
        jobs: [makeCaptureRefusal(attempt, attempt === 2 ? "success" : "skipped")],
      };
    });
    await expect(rejectInterveningSourceDeployment(api, { ...identity, latestAttempt: 3 })).rejects.toThrow(
      "Deploy production Kubernetes release",
    );
  });

  it("publishes only after live source identity and stable retained history checks", async () => {
    const { io, state } = publication();
    const history = [
      { revision: 20, status: "superseded", description: "Upgrade complete" },
      { revision: 21, status: "deployed", description: "Upgrade complete" },
    ];
    const source = { ...identity, resultingHeadRevision: 21 };
    const effects = [];
    const result = await reconcileMarkerOnly(source, {
      ...io,
      readRefs: vi.fn(async () => {
        effects.push("refs");
        return io.readRefs();
      }),
      readRegistry: vi.fn(async () => {
        effects.push("registry-read");
        return io.readRegistry();
      }),
      publishRegistry: vi.fn(async () => {
        effects.push("registry-publish");
        return io.publishRegistry();
      }),
      publishGit: vi.fn(async (...args) => {
        effects.push("git-publish");
        return io.publishGit(...args);
      }),
      readHistory: vi.fn(async () => history),
      readValues: vi.fn(async () => ({ global: { image: { tag: commit } } })),
      assertWriters: vi.fn(async () => effects.push("writers")),
      capture: vi.fn(async () => {
        effects.push("capture");
        return { preDeployHistory: history };
      }),
      assertFresh: vi.fn(async () => {}),
    });
    expect(result).toMatchObject({ marker_updated: "true", production_marker_commit: commit });
    expect(effects).toContain("writers");
    expect(effects).toContain("capture");
    expect(effects).toContain("git-publish");
    expect(effects.indexOf("writers")).toBeLessThan(effects.indexOf("capture"));
    expect(effects.indexOf("capture")).toBeLessThan(effects.indexOf("git-publish"));
    expect(effects.lastIndexOf("writers")).toBeLessThan(effects.indexOf("git-publish"));
    expect(state.production).toBe(commit);
  });

  it("refuses a live Helm identity that is not the retained source commit", async () => {
    const { io } = publication();
    await expect(
      reconcileMarkerOnly(
        { ...identity, resultingHeadRevision: 21 },
        {
          ...io,
          readHistory: async () => [{ revision: 21, status: "deployed", description: "Upgrade complete" }],
          readValues: async () => ({ global: { image: { tag: previousCommit } } }),
          assertWriters: vi.fn(),
          capture: vi.fn(),
        },
      ),
    ).rejects.toThrow("live Helm identity");
    expect(io.publishGit).not.toHaveBeenCalled();
  });
});

describe("same-release retry admission", () => {
  it("admits a failed enclosing job only from exact successful verification steps", () => {
    expect(admitPriorProductionJob(syntheticJob(), identity).id).toBe(900000002);
    expect(
      validateTransitionAuthority(syntheticTransition(), syntheticArtifact(), syntheticJob(), identity)
        .resultingHeadRevision,
    ).toBe(21);
  });
  it("binds millisecond transition time to the verification step's second-precision interval", () => {
    const job = syntheticJob();
    const transition = syntheticTransition();
    const artifact = syntheticArtifact();
    const upload = job.steps.find((item) => item.name === "Upload production Kubernetes deployment transition");
    upload.started_at = timestamp(15);
    upload.completed_at = timestamp(15);
    artifact.created_at = timestamp(15);
    transition.checkedAt = "2030-01-01T00:00:15.635Z";
    expect(validateTransitionAuthority(transition, artifact, job, identity)).toBe(transition);
    transition.checkedAt = timestamp(16);
    expect(() => validateTransitionAuthority(transition, artifact, job, identity)).toThrow("verification step");
  });
  it.each(["missing", "skipped", "duplicate", "failed", "late"])("refuses %s smoke authority", (defect) => {
    const job = syntheticJob();
    const smoke = job.steps.find((item) => item.name === "Smoke check");
    if (defect === "missing") job.steps = job.steps.filter((item) => item !== smoke);
    if (defect === "skipped") smoke.conclusion = "skipped";
    if (defect === "duplicate") job.steps.push({ ...smoke });
    if (defect === "failed") smoke.conclusion = "failure";
    if (defect === "late") smoke.completed_at = timestamp(49);
    expect(() => admitPriorProductionJob(job, identity)).toThrow();
  });
  it.each(["rollback", "attempt", "job-name", "head", "marker-not-begun"])("refuses %s source", (defect) => {
    const job = syntheticJob();
    if (defect === "rollback") job.steps[9].conclusion = "success";
    if (defect === "attempt") job.run_attempt = 2;
    if (defect === "job-name") job.name = "Resolve Release";
    if (defect === "head") job.head_sha = previousCommit;
    if (defect === "marker-not-begun") job.steps[10].conclusion = "skipped";
    expect(() => admitPriorProductionJob(job, identity)).toThrow();
  });
  it.each(["expired", "outside-job", "wrong-run", "wrong-job", "wrong-attempt", "wrong-digest", "missing-identity"])(
    "refuses %s artifact",
    (defect) => {
      const artifact = syntheticArtifact();
      const transition = syntheticTransition();
      if (defect === "expired") artifact.expired = true;
      if (defect === "outside-job") artifact.created_at = timestamp(45);
      if (defect === "wrong-run") artifact.workflow_run.id += 1;
      if (defect === "wrong-job") transition.markerIdentity.jobId += 1;
      if (defect === "wrong-attempt") transition.markerIdentity.attempt += 1;
      if (defect === "wrong-digest") transition.markerIdentity.digest = `sha256:${"f".repeat(64)}`;
      if (defect === "missing-identity") delete transition.markerIdentity;
      expect(() => validateTransitionAuthority(transition, artifact, syntheticJob(), identity)).toThrow();
    },
  );
  describe("transition with retry record", () => {
    // Synthetic chain of the #9662 shape: captured source 20, failed upgrade 21, failed atomic
    // rollback 22, restore 23, then the one retried upgrade 24.
    const admissionCall =
      'cannot patch "synthetic-doks-tls" with kind Certificate: Internal error occurred: failed calling webhook "webhook.cert-manager.io": failed to call webhook: Post "https://cert-manager-webhook.cert-manager.svc:443/validate?timeout=30s": No agent available';
    const captured = [
      { revision: 19, status: "superseded", description: "Upgrade complete" },
      { revision: 20, status: "deployed", description: "Upgrade complete" },
    ];
    const baseline = [
      { ...captured[0] },
      { ...captured[1], status: "superseded" },
      { revision: 21, status: "superseded", description: `Upgrade "synthetic" failed: ${admissionCall}` },
      { revision: 22, status: "failed", description: `Rollback "synthetic" failed: ${admissionCall}` },
      { revision: 23, status: "deployed", description: "Rollback to 20" },
    ];
    const observed = [
      ...baseline.slice(0, -1),
      { ...baseline.at(-1), status: "superseded" },
      { revision: 24, status: "deployed", description: "Upgrade complete" },
    ];
    async function retriedTransition() {
      const transition = await verifyKubernetesDeploymentTransition({
        release: identity.release,
        namespace: identity.namespace,
        checkedAt: timestamp(15),
        rollbackTarget: {
          schemaVersion: "platform-kubernetes-rollback-target/v2",
          sourceRevision: 20,
          sourceStatus: "deployed",
          historyHeadRevision: 20,
          terminalFailedSuffix: [],
          preDeployHistory: captured,
        },
        deployAttempts: {
          schemaVersion: "platform-kubernetes-deploy-attempts/v1",
          release: identity.release,
          namespace: identity.namespace,
          result: "success",
          retry: "performed",
          refusal: null,
          attempts: [
            {
              attempt: 1,
              result: "failure",
              admissionWebhookTransient: `UPGRADE FAILED: an error occurred while rolling back the release. original upgrade error: ${admissionCall}`,
              admissionWebhookTransientCode: "doks-admission-webhook-unreachable",
            },
            { attempt: 2, result: "success", admissionWebhookTransient: null, admissionWebhookTransientCode: null },
          ],
          probeSamples: [
            { outcome: "success", elapsedMs: 0 },
            { outcome: "success", elapsedMs: 10_000 },
          ],
          recovery: { sourceRevision: 20, resultingRevision: 23, rolledBack: true },
          // The record keeps each description only as its SHA-256; the verifier rebuilds the text.
          preRetryHistory: baseline.map(({ revision, status, description }) => ({
            revision,
            status,
            descriptionSha256: `sha256:${createHash("sha256").update(description).digest("hex")}`,
          })),
        },
        spawn: (_command, _args, _options) => {
          const child = new EventEmitter();
          child.stdout = new EventEmitter();
          child.stderr = new EventEmitter();
          queueMicrotask(() => {
            child.stdout.emit("data", JSON.stringify(observed));
            child.emit("close", 0);
          });
          return child;
        },
      });
      return { ...transition, markerIdentity: syntheticTransition().markerIdentity };
    }

    it("passes marker authority with the verifier's final-hop output", async () => {
      const transition = await retriedTransition();
      expect(transition).toMatchObject({
        capturedHeadRevision: 23,
        resultingHeadRevision: 24,
        capturedHistory: baseline,
      });
      expect(validateTransitionAuthority(transition, syntheticArtifact(), syntheticJob(), identity)).toBe(transition);
    });

    it("refuses an output that kept the original captured head", async () => {
      const transition = { ...(await retriedTransition()), capturedHeadRevision: 20, capturedHistory: captured };
      expect(() => validateTransitionAuthority(transition, syntheticArtifact(), syntheticJob(), identity)).toThrow(
        "invalid retained transition revision",
      );
    });
  });

  it("does not inherit enclosing run success for the captured attempt-2 capture-failure shape", () => {
    const job = syntheticJob();
    job.steps[1].conclusion = "failure";
    for (const item of job.steps.slice(2)) item.conclusion = "skipped";
    expect(() => admitPriorProductionJob(job, identity)).toThrow();
  });
  it("bounds pagination and refuses incomplete, duplicate, or moving authority", async () => {
    expect(await readCompletePages(async () => ({ total_count: 1, jobs: [{ id: 1 }] }), "jobs", "jobs")).toEqual([
      { id: 1 },
    ]);
    await expect(readCompletePages(async () => ({ total_count: 1, jobs: [] }), "jobs", "jobs")).rejects.toThrow(
      "incomplete",
    );
    await expect(
      readCompletePages(async () => ({ total_count: 2, jobs: [{ id: 1 }] }), "jobs", "jobs"),
    ).rejects.toThrow("duplicate");
    let page = 0;
    await expect(
      readCompletePages(async () => ({ total_count: 11, jobs: [{ id: ++page }] }), "jobs", "jobs"),
    ).rejects.toThrow("ten-page");
    expect(page).toBe(10);
  });
});

describe("cancelled source admission", () => {
  const source = { runId: run.id, attempt: 1, workflowHead: commit };

  it.each([
    ["the publication was interrupted", {}],
    ["the cancellation landed before the publication started", { marker: "skipped" }],
    ["the cancellation landed on the marker token mint", { marker: "skipped", mint: "cancelled" }],
    ["the runner stopped answering during the publication", { unanswered: "Mark production release" }],
    ["the runner stopped answering during the marker token mint", { unanswered: "Mint production marker push token" }],
    [
      "the runner stopped answering after the publication step was skipped",
      { marker: "skipped", unanswered: "Resolve terminal release state" },
    ],
  ])("admits a cancelled job when %s", (_name, { unanswered, ...shape }) => {
    const job = cancelledJob(shape);
    if (unanswered) unansweredFrom(job, unanswered);
    expect(admitPriorProductionJob(job, source)).toBe(job);
    expect(
      validateTransitionAuthority(syntheticTransition(), syntheticArtifact(), job, identity).resultingHeadRevision,
    ).toBe(21);
  });

  it("admits a cancelled always() step after the marker", () => {
    const job = cancelledJob({ marker: "skipped" });
    job.steps.at(-1).conclusion = "cancelled";
    expect(admitPriorProductionJob(job, source)).toBe(job);
  });

  it.each([
    [
      "the smoke check was interrupted",
      (job) => interruptAt(job, "Smoke check"),
      "post-cutover verification did not finish: Smoke check",
    ],
    [
      "the cancellation landed straight after the Helm upgrade",
      (job) => {
        interruptAt(job, "Verify production DOKS live hosts and certificate");
        stepNamed(job, "Verify production DOKS live hosts and certificate").conclusion = "skipped";
      },
      "post-cutover verification did not finish: Verify production DOKS live hosts and certificate",
    ],
    [
      "the transition upload was interrupted",
      (job) => interruptAt(job, "Upload production Kubernetes deployment transition"),
      "post-cutover verification did not finish: Upload production Kubernetes deployment transition",
    ],
    [
      "the Helm upgrade itself was interrupted",
      (job) => interruptAt(job, "Deploy production Kubernetes release"),
      "unverified authority step: Deploy production Kubernetes release",
    ],
    [
      "the rollback target was never captured",
      (job) => interruptAt(job, "Capture production rollback target"),
      "unverified authority step: Capture production rollback target",
    ],
    [
      "a step failed before the cancellation",
      (job) => (job.steps.at(-1).conclusion = "failure"),
      "cancelled source carries a failed or unreadable step",
    ],
    [
      "a step reports a state GitHub does not document",
      (job) => Object.assign(job.steps.at(-1), { status: "waiting", conclusion: null }),
      "cancelled source carries a failed or unreadable step",
    ],
    [
      "an unfinished step carries a conclusion",
      (job) => Object.assign(job.steps.at(-1), { status: "in_progress", conclusion: "success" }),
      "cancelled source carries a failed or unreadable step",
    ],
    [
      "a step before the marker other than the token mint was cancelled",
      (job) =>
        Object.assign(stepNamed(job, "Mint production marker push token"), {
          name: "Promote production Argo Rollouts",
          conclusion: "cancelled",
        }),
      "interruption is not confined to marker publication",
    ],
    [
      "the runner stopped answering during the smoke check",
      (job) => unansweredFrom(job, "Smoke check"),
      "post-cutover verification did not finish: Smoke check",
    ],
    [
      "the runner stopped answering during the transition upload",
      (job) => unansweredFrom(job, "Upload production Kubernetes deployment transition"),
      "post-cutover verification did not finish: Upload production Kubernetes deployment transition",
    ],
    [
      "the runner stopped answering before the rollback step was decided",
      (job) => unansweredFrom(job, "Roll back production Kubernetes release"),
      "unverified authority step: Roll back production Kubernetes release",
    ],
    [
      "the runner stopped answering during the Helm upgrade",
      (job) => unansweredFrom(job, "Deploy production Kubernetes release"),
      "unverified authority step: Deploy production Kubernetes release",
    ],
    [
      "the interrupted publication claims to start before the job",
      (job) => (stepNamed(job, "Mark production release").started_at = "2029-12-31T23:59:59Z"),
      "step starts outside job: Mark production release",
    ],
    [
      "the automated rollback ran",
      (job) => (stepNamed(job, "Roll back production Kubernetes release").conclusion = "success"),
      "unverified authority step: Roll back production Kubernetes release",
    ],
    [
      "the marker step had already succeeded",
      (job) => (stepNamed(job, "Mark production release").conclusion = "success"),
      "unverified authority step: Mark production release",
    ],
    [
      "the marker step failed",
      (job) => (stepNamed(job, "Mark production release").conclusion = "failure"),
      "unverified authority step: Mark production release",
    ],
    [
      "a verification step is numbered after the marker",
      (job) => (stepNamed(job, "Smoke check").number = stepNamed(job, "Mark production release").number + 5),
      "authority step did not precede marker: Smoke check",
    ],
    [
      "a verification step ended after the interrupted publication began",
      (job) => (stepNamed(job, "Stage 1 production canary").completed_at = timestamp(21)),
      "authority step did not precede marker: Stage 1 production canary",
    ],
    [
      "a verification step is missing",
      (job) => job.steps.splice(job.steps.indexOf(stepNamed(job, "Stage 1 production canary")), 1),
      "missing or duplicate authority step: Stage 1 production canary",
    ],
  ])("refuses a cancelled job when %s", (_name, mutate, refusal) => {
    const job = cancelledJob();
    mutate(job);
    expect(() => admitPriorProductionJob(job, source)).toThrow(refusal);
  });

  it.each(["success", "skipped", "timed_out", "neutral", "action_required", null])(
    "refuses a %s job conclusion whatever its steps say",
    (conclusion) => {
      for (const job of [syntheticJob(), cancelledJob()]) {
        job.conclusion = conclusion;
        expect(() => admitPriorProductionJob(job, source)).toThrow(
          "prior production job is not terminal failure or cancellation",
        );
      }
    },
  );

  it("keeps a failed job's admission on its failed marker step alone", () => {
    for (const conclusion of ["cancelled", "skipped"]) {
      const job = syntheticJob();
      job.steps.at(-1).conclusion = conclusion;
      expect(() => admitPriorProductionJob(job, source)).toThrow("unverified authority step: Mark production release");
    }
    const mixed = cancelledJob();
    mixed.conclusion = "failure";
    stepNamed(mixed, "Mark production release").conclusion = "failure";
    stepNamed(mixed, "Mint production marker push token").conclusion = "cancelled";
    expect(() => admitPriorProductionJob(mixed, source)).toThrow("failure is not confined to marker publication");
  });

  it("admits a cancelled source run and no other non-failure conclusion", async () => {
    const sourceRun = {
      id: run.id,
      path: ".github/workflows/platform-production.yml",
      event: "workflow_dispatch",
      run_attempt: 1,
      head_branch: "main",
      head_sha: commit,
      status: "completed",
      conclusion: "cancelled",
      created_at: run.created_at,
    };
    const api = (selected) => async (path) => (path.endsWith("/attempts/1") ? selected : { ...selected });
    await expect(admitMarkerSourceRun(api(sourceRun), run.id, 1)).resolves.toMatchObject({ sourceRun });
    for (const conclusion of ["success", "timed_out", "skipped", "neutral", null]) {
      await expect(admitMarkerSourceRun(api({ ...sourceRun, conclusion }), run.id, 1)).rejects.toThrow(
        "unverified marker source workflow",
      );
    }
    await expect(
      admitMarkerSourceRun(api({ ...sourceRun, status: "in_progress", conclusion: null }), run.id, 1),
    ).rejects.toThrow("unverified marker source workflow");
  });

  it("refuses a later attempt of the source run that was cancelled, as it refuses any unproven later attempt", async () => {
    const later = cancelledJob();
    later.run_attempt = 2;
    const api = async () => ({ total_count: 1, jobs: [later] });
    await expect(rejectInterveningSourceDeployment(api, { ...identity, latestAttempt: 2 })).rejects.toThrow(
      "unverified intervening source attempt",
    );
  });

  describe("same-run retry", () => {
    const jobsOf = (byAttempt) => async (path) => ({
      total_count: 1,
      jobs: [byAttempt[Number(path.match(/attempts\/(\d+)/)[1])]],
    });

    it("takes a fully verified cancelled attempt as the deployment to mark", async () => {
      const cancelled = cancelledJob({ marker: "skipped" });
      expect(await readPriorAuthority(jobsOf({ 1: cancelled }), { ...identity, attempt: 2 })).toBe(cancelled);
    });

    it("refuses a cancelled attempt whose cutover was never verified", async () => {
      const cancelled = interruptAt(cancelledJob(), "Production post-deploy readiness gate");
      await expect(readPriorAuthority(jobsOf({ 1: cancelled }), { ...identity, attempt: 2 })).rejects.toThrow(
        "post-cutover verification did not finish: Production post-deploy readiness gate",
      );
    });

    it("does not look past a cancelled cutover for an older marker failure", async () => {
      const cancelled = interruptAt(cancelledJob(), "Smoke check");
      cancelled.run_attempt = 2;
      const api = vi.fn(jobsOf({ 1: syntheticJob(), 2: cancelled }));
      await expect(readPriorAuthority(api, { ...identity, attempt: 3 })).rejects.toThrow(
        "post-cutover verification did not finish: Smoke check",
      );
      expect(api).toHaveBeenCalledOnce();
    });

    it("still refuses an attempt cancelled before its cutover", async () => {
      const cancelled = interruptAt(cancelledJob(), "Verify promoted platform runtime image");
      cancelled.run_attempt = 2;
      await expect(
        readPriorAuthority(jobsOf({ 1: syntheticJob(), 2: cancelled }), { ...identity, attempt: 3 }),
      ).rejects.toThrow("unverified intervening attempt");
    });
  });
});

describe("live identity and concurrent state refusal", () => {
  function recovery() {
    const fixture = publication();
    const transition = syntheticTransition();
    return {
      ...fixture,
      io: {
        ...fixture.io,
        readHistory: vi.fn(async () => structuredClone(transition.observedHistory)),
        readValues: vi.fn(async () => ({ global: { image: { tag: commit } } })),
        readAuthority: vi.fn(async () => transition),
        assertWriters: vi.fn(async () => {}),
        capture: vi.fn(async () => ({ preDeployHistory: structuredClone(transition.observedHistory) })),
      },
    };
  }
  it("repairs the verified same-release mismatch before ordinary capture without claiming promotion", async () => {
    const { io, state } = recovery();
    expect(await reconcileReleaseMarker({ ...identity, attempt: 2 }, io)).toBeUndefined();
    expect(state.production).toBe(commit);
    expect(io.capture).toHaveBeenCalled();
    expect(io.publishGit).toHaveBeenCalledOnce();
  });
  it.each([
    "different-commit",
    "wrong-workload",
    "missing-authority",
    "changed-history",
    "writer",
    "active-hook",
    "changed-ref",
    "zero",
    "failed-tail",
  ])("refuses %s before any recovery publication", async (defect) => {
    const { io, state } = recovery();
    if (defect === "different-commit") io.readValues.mockResolvedValue({ global: { image: { tag: "d".repeat(40) } } });
    if (defect === "wrong-workload") io.capture.mockRejectedValue(new Error("workload identity mismatch"));
    if (defect === "missing-authority") io.readAuthority.mockRejectedValue(new Error("missing artifact"));
    if (defect === "writer" || defect === "active-hook") io.assertWriters.mockRejectedValue(new Error(defect));
    if (defect === "changed-ref")
      io.readAuthority.mockImplementation(async () => {
        state.production = "d".repeat(40);
        return syntheticTransition();
      });
    if (["zero", "failed-tail", "changed-history"].includes(defect))
      io.readHistory.mockResolvedValue([
        { revision: 20, status: "superseded", description: "Upgrade complete" },
        { revision: 21, status: defect === "changed-history" ? "deployed" : "failed", description: "Rollback to 20" },
      ]);
    await expect(reconcileReleaseMarker({ ...identity, attempt: 2 }, io)).rejects.toThrow();
    expect(io.publishRegistry).not.toHaveBeenCalled();
    expect(io.publishGit).not.toHaveBeenCalled();
  });
  it("leaves an ordinary aligned failed-tail capture and its existing healing behavior untouched", async () => {
    const { io } = recovery();
    io.readHistory.mockResolvedValue([{ revision: 21, status: "failed", description: "Rollback to 20" }]);
    io.readValues.mockResolvedValue({ global: { image: { tag: previousCommit } } });
    await reconcileReleaseMarker({ ...identity, attempt: 2 }, io);
    expect(io.readAuthority).not.toHaveBeenCalled();
    expect(io.capture).not.toHaveBeenCalled();
    expect(io.publishGit).not.toHaveBeenCalled();
  });
  it("already reconciled retry performs no recovery or authority read", async () => {
    const { io, state } = recovery();
    state.production = commit;
    await reconcileReleaseMarker({ ...identity, attempt: 2 }, io);
    expect(io.readHistory).not.toHaveBeenCalled();
    expect(io.publishGit).not.toHaveBeenCalled();
  });
  it("enforces read-only capture even if Helm changes to a failed rollback tail during the probe", () => {
    const spawn = vi.fn();
    expect(() => readOnlySpawn("helm", ["rollback", "synthetic", "20"], {}, spawn)).toThrow("forbids");
    expect(() => readOnlySpawn("kubectl", ["patch", "deployment", "synthetic"], {}, spawn)).toThrow("forbids");
    expect(spawn).not.toHaveBeenCalled();
    readOnlySpawn("helm", ["history", "synthetic"], {}, spawn);
    expect(spawn).toHaveBeenCalledOnce();
  });
  it.each(["zero", "multiple", "later", "pending", "failed-rollback"])(
    "refuses %s history without a mutation dependency",
    (defect) => {
      const history = syntheticTransition().observedHistory;
      if (defect === "zero") history[1].status = "superseded";
      if (defect === "multiple") history[0].status = "deployed";
      if (defect === "later") history.push({ revision: 22, status: "deployed", description: "Upgrade complete" });
      if (defect === "pending") history[1].status = "pending-upgrade";
      if (defect === "failed-rollback") {
        history[1].status = "superseded";
        history.push({ revision: 22, status: "failed", description: "Rollback to 20" });
      }
      expect(() => stableRecoveryHistory(history, 21)).toThrow();
    },
  );
  it("aligned retry is idempotent", async () => {
    const { io, state } = publication();
    state.registry = manifest;
    state.production = commit;
    state.tag = { annotated: true, commit, object: "c".repeat(40) };
    expect(await publishReleaseMarker(identity, io)).toMatchObject({ marker_updated: "true" });
    expect(io.publishRegistry).not.toHaveBeenCalled();
    expect(io.publishGit).not.toHaveBeenCalled();
  });
  it("marker failure output identifies phase, operation, release and known marker", async () => {
    const { io } = publication();
    io.publishRegistry.mockRejectedValue(new Error("interrupted"));
    await expect(publishReleaseMarker(identity, io)).rejects.toMatchObject({
      marker: {
        marker_updated: "false",
        marker_mismatch: "true",
        marker_phase: "publication",
        release_commit: commit,
        release_tag: identity.tag,
        production_marker_commit: previousCommit,
        marker_operation: "registry-publication",
      },
    });
  });
});

describe("production authority collector", () => {
  it("selects exact attempt 1 through an intervening attempt-2 capture refusal", async () => {
    const source = syntheticJob();
    const captureFailure = syntheticJob();
    captureFailure.id = 900000004;
    captureFailure.run_attempt = 2;
    captureFailure.steps[1].conclusion = "failure";
    for (const item of captureFailure.steps.slice(2)) item.conclusion = "skipped";
    const api = vi.fn(async (path) => ({
      total_count: 1,
      jobs: [path.includes("attempts/2/") ? captureFailure : source],
    }));
    expect(await readPriorAuthority(api, { ...identity, attempt: 3 })).toBe(source);
    expect(api.mock.calls.map(([path]) => path)).toEqual([
      `actions/runs/${run.id}/attempts/2/jobs?per_page=100&page=1`,
      `actions/runs/${run.id}/attempts/1/jobs?per_page=100&page=1`,
    ]);
  });
  it.each(["missing", "duplicate", "intervening-deploy", "wrong-attempt", "unavailable"])(
    "refuses %s at the live collector boundary",
    async (defect) => {
      const job = syntheticJob();
      if (defect === "wrong-attempt") job.run_attempt = 9;
      if (defect === "intervening-deploy") job.steps.at(-1).conclusion = "skipped";
      const jobs = defect === "missing" ? [] : defect === "duplicate" ? [job, { ...job, id: 900000005 }] : [job];
      const api = async () => {
        if (defect === "unavailable") throw new Error("HTTP 403");
        return { total_count: jobs.length, jobs };
      };
      await expect(readPriorAuthority(api, { ...identity, attempt: 2 })).rejects.toThrow();
    },
  );
});

describe("bounded GitHub authority reads", () => {
  const token = "synthetic-secret-token-0000";
  const secretBody = '{"message":"SYNTHETIC-SECRET-BODY"}';
  const authorityEnv = { GITHUB_TOKEN: token, GITHUB_REPOSITORY: "synthetic/marker" };
  const base = "https://api.github.com/repos/synthetic/marker/";
  const failures = {
    transport: () => {
      throw new TypeError("fetch failed", { cause: Object.assign(new Error(secretBody), { code: "UND_ERR_SOCKET" }) });
    },
    "mid-body transport": () => ({
      ok: true,
      status: 200,
      body: null,
      json: async () => {
        throw new TypeError("terminated");
      },
    }),
    timeout: () => {
      throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
    },
    abort: () => {
      throw new DOMException("This operation was aborted", "AbortError");
    },
    "HTTP 429": () => new Response(secretBody, { status: 429 }),
    "HTTP 500": () => new Response(secretBody, { status: 500 }),
    "HTTP 503": () => new Response(secretBody, { status: 503 }),
  };
  const failureClass = {
    transport: "transport error (UND_ERR_SOCKET)",
    "mid-body transport": "transport error",
    timeout: "timeout",
    abort: "aborted",
    "HTTP 429": "HTTP 429",
    "HTTP 500": "HTTP 500",
    "HTTP 503": "HTTP 503",
  };
  // Each path consumes its scripted outcomes in order; an unscripted read is a test failure, never a default.
  function authority(outcomes) {
    const fetch = vi.fn(async (url) => {
      const next = outcomes[url.slice(base.length)]?.shift();
      if (next === undefined) throw new Error(`unscripted authority read ${url}`);
      return typeof next === "function" ? next() : new Response(JSON.stringify(next), { status: 200 });
    });
    const deps = { fetch, sleep: vi.fn(async () => {}), log: vi.fn() };
    return { ...deps, deps, paths: () => fetch.mock.calls.map(([url]) => url.slice(base.length)) };
  }
  function expectNoLeak(text) {
    expect(text).not.toContain(token);
    expect(text).not.toContain("SYNTHETIC-SECRET-BODY");
  }

  it.each(Object.keys(failures))("recovers from %s on a later bounded read", async (kind) => {
    const read = authority({ "actions/runs/1": [failures[kind], failures[kind], { id: 1 }] });
    expect(await githubApi(authorityEnv, read.deps)("actions/runs/1")).toEqual({ id: 1 });
    expect(read.fetch).toHaveBeenCalledTimes(3);
    expect(read.sleep.mock.calls).toEqual([[1_000], [2_000]]);
    expect(read.log.mock.calls).toEqual([
      [`GitHub authority read retry 2/3 after actions/runs/1 ${failureClass[kind]}`],
      [`GitHub authority read retry 3/3 after actions/runs/1 ${failureClass[kind]}`],
    ]);
    for (const [url, init] of read.fetch.mock.calls) {
      expect(url).toBe(`${base}actions/runs/1`);
      expect(init.headers.Authorization).toBe(`Bearer ${token}`);
      expect(init.signal).toBeInstanceOf(AbortSignal);
    }
  });

  it("stops reading at the first successful read", async () => {
    const read = authority({ "actions/runs/1": [failures["HTTP 503"], { id: 1 }, { id: 2 }] });
    expect(await githubApi(authorityEnv, read.deps)("actions/runs/1")).toEqual({ id: 1 });
    expect(read.fetch).toHaveBeenCalledTimes(2);
    expect(read.sleep.mock.calls).toEqual([[1_000]]);
  });

  it.each(Object.keys(failures))("refuses exhausted %s after three reads with a bounded class", async (kind) => {
    const read = authority({ "actions/runs/1": [failures[kind], failures[kind], failures[kind], { id: 1 }] });
    const refusal = await githubApi(authorityEnv, read.deps)("actions/runs/1").catch((error) => error);
    expect(refusal.message).toBe(`GitHub authority read failed after 3 reads: actions/runs/1 ${failureClass[kind]}`);
    expect(read.fetch).toHaveBeenCalledTimes(3);
    expect(read.sleep.mock.calls).toEqual([[1_000], [2_000]]);
    expectNoLeak([refusal.message, ...read.log.mock.calls.flat()].join("\n"));
  });

  it.each([400, 401, 403, 404, 422])("refuses non-transient HTTP %s on the first read", async (status) => {
    const read = authority({ "actions/runs/1": [() => new Response(secretBody, { status }), { id: 1 }] });
    const refusal = await githubApi(authorityEnv, read.deps)("actions/runs/1").catch((error) => error);
    expect(refusal.message).toBe(`GitHub authority read failed: actions/runs/1 HTTP ${status}`);
    expect(read.fetch).toHaveBeenCalledOnce();
    expect(read.sleep).not.toHaveBeenCalled();
    expect(read.log).not.toHaveBeenCalled();
    expectNoLeak(refusal.message);
  });

  describe("when GitHub's API limit is used up", () => {
    afterEach(() => vi.restoreAllMocks());

    const limited =
      (minutes, status = 403) =>
      () =>
        new Response(secretBody, {
          status,
          headers: {
            "x-ratelimit-remaining": "0",
            "x-ratelimit-reset": String(Math.ceil(Date.now() / 1000) + minutes * 60),
          },
        });
    /** The marker's limit on a clock that only moves while it waits. */
    const waiter = () => {
      let clock = Date.now();
      const waits = [];
      const sleep = async (ms) => {
        waits.push(ms);
        clock += ms;
      };
      const log = vi.fn();
      const now = () => clock;
      return { waits, now, log, limit: apiLimit({ sleep, now, log }) };
    };
    const minutes = (waits) => waits.reduce((sum, ms) => sum + ms, 0) / 60_000;

    it.each([403, 429])("waits after HTTP %s and reads again, without using up a retry", async (status) => {
      const read = authority({
        "actions/runs/1": [
          limited(30, status),
          failures["HTTP 503"],
          limited(1, status),
          failures["HTTP 503"],
          { id: 1 },
        ],
      });
      const { limit, waits, log } = waiter();
      expect(await githubApi(authorityEnv, { ...read.deps, limit })("actions/runs/1")).toEqual({ id: 1 });
      expect(waits).toEqual([30_000, 30_000]);
      expect(read.sleep.mock.calls).toEqual([[1_000], [2_000]]);
      expectNoLeak([...log.mock.calls, ...read.log.mock.calls].flat().join("\n"));
    });

    it("gives up after 30 minutes", async () => {
      const read = authority({ "actions/runs/1": Array(61).fill(limited(200)) });
      const { limit, waits } = waiter();
      await expect(githubApi(authorityEnv, { ...read.deps, limit })("actions/runs/1")).rejects.toThrow(
        "GitHub authority read failed: actions/runs/1 HTTP 403",
      );
      expect(minutes(waits)).toBe(30);
    });

    it("waits only when the command asks for it, as the publish step alone does", async () => {
      const env = {
        ...authorityEnv,
        GITHUB_RUN_ID: "1",
        GITHUB_RUN_ATTEMPT: "1",
        RELEASE_COMMIT: commit,
        RELEASE_IMAGE: "synthetic",
        RELEASE_IMAGE_DIGEST: digest,
      };
      for (const [waitForApiLimit, waits, refusal] of [
        [undefined, [], "GitHub authority read failed: actions/runs/1 HTTP 403"],
        [true, [[30_000]], "GitHub authority read failed: actions/runs/1 HTTP 404"],
      ]) {
        const read = authority({ "actions/runs/1": [limited(30), () => new Response("{}", { status: 404 })] });
        await expect(main("publish", env, { ...read.deps, waitForApiLimit })).rejects.toThrow(refusal);
        expect(read.sleep.mock.calls).toEqual(waits);
      }
      const workflow = readFileSync(new URL("../.github/workflows/platform-production.yml", import.meta.url), "utf8");
      expect(workflow.match(/production-release-marker\.mjs .*--wait-for-api-limit/g)).toEqual([
        "production-release-marker.mjs publish --wait-for-api-limit",
      ]);
    });

    /** Reads the writer census while the limit refuses `refusals` requests in a row, from the tenth on. */
    const census = async (refusals) => {
      const requests = [];
      const own = {
        id: 1,
        name: "Platform Deploy",
        path: ".github/workflows/platform-production.yml",
        status: "in_progress",
      };
      const late = {
        id: 2,
        name: "Platform Production Stale Helm Recovery",
        path: ".github/workflows/platform-production-stale-helm-recovery.yml",
        status: "requested",
      };
      const fetch = async (url) => {
        const { pathname, searchParams } = new URL(url);
        const scope = `${pathname.split("/").at(-2)} ${searchParams.get("status")}`;
        requests.push(scope);
        if (requests.length >= 10 && requests.length < 10 + refusals) return limited(200)();
        const runs = scope === "platform-production.yml in_progress" ? [own] : [];
        // Starts after the first look at its workflow.
        if (requests.length > 10 && scope === "platform-production-stale-helm-recovery.yml requested") runs.push(late);
        return Response.json({ total_count: runs.length, workflow_runs: runs });
      };
      vi.spyOn(process.stderr, "write").mockReturnValue(true);
      const { limit, waits, now } = waiter();
      const env = { ...authorityEnv, GITHUB_RUN_ID: "1", GITHUB_WORKFLOW: "Platform Deploy" };
      const found = await readMarkerWriters(env, limit, { fetch, now }).catch((error) => error);
      return { requests, waits, found };
    };

    it("goes on with the writer census after a short wait", async () => {
      const { requests, waits, found } = await census(2);
      expect(found.writerRuns.map(({ id }) => id)).toEqual([1]);
      expect(minutes(waits)).toBe(1);
      expect(requests).toHaveLength(12);
    });

    it("reads the writer census from the start after a long wait, and sees a writer that came meanwhile", async () => {
      const { requests, waits, found } = await census(11);
      expect(found.writerRuns.map(({ id }) => id)).toEqual([1, 2]);
      expect(minutes(waits)).toBe(5.5);
      expect(requests).toHaveLength(30);
      expect(requests.slice(20)).toEqual(requests.slice(0, 10));
    });

    it("refuses the writer census when the limit outlasts the wait", async () => {
      const { waits, found } = await census(1000);
      expect(found.message).toContain("failed with HTTP 403");
      expect(minutes(waits)).toBe(30);
    });
  });

  it.each([
    ["malformed JSON", () => new Response("SYNTHETIC-SECRET-BODY is not JSON", { status: 200 }), "malformed JSON"],
    [
      "request error",
      () => {
        throw new TypeError(`Headers.append: "Bearer ${token}\n" is an invalid header value.`);
      },
      "request error",
    ],
  ])("refuses a %s on the first read without quoting upstream text", async (_, outcome, failure) => {
    const read = authority({ "actions/runs/1": [outcome, { id: 1 }] });
    const refusal = await githubApi(authorityEnv, read.deps)("actions/runs/1").catch((error) => error);
    expect(refusal.message).toBe(`GitHub authority read failed: actions/runs/1 ${failure}`);
    expect(read.fetch).toHaveBeenCalledOnce();
    expect(read.sleep).not.toHaveBeenCalled();
    expectNoLeak(refusal.message);
  });

  it("refuses missing credentials before any read", () => {
    const read = authority({});
    expect(() => githubApi({ GITHUB_REPOSITORY: "synthetic/marker" }, read.deps)).toThrow(
      "missing GitHub authority credentials",
    );
    expect(read.fetch).not.toHaveBeenCalled();
  });

  it("recovers reconcile's prior-authority job reads through the same reader", async () => {
    const job = syntheticJob();
    const read = authority({
      [`actions/runs/${run.id}/attempts/1/jobs?per_page=100&page=1`]: [
        failures["HTTP 500"],
        { total_count: 1, jobs: [job] },
      ],
    });
    expect(await readPriorAuthority(githubApi(authorityEnv, read.deps), { ...identity, attempt: 2 })).toEqual(job);
    expect(read.fetch).toHaveBeenCalledTimes(2);
  });

  describe("through every marker command mode", () => {
    const executorRunId = 900000010;
    const executorPath = `actions/runs/${executorRunId}`;
    const executor = {
      id: executorRunId,
      path: ".github/workflows/platform-production.yml",
      event: "workflow_dispatch",
      head_branch: "main",
      run_attempt: 1,
      status: "in_progress",
      head_sha: commit,
      created_at: run.created_at,
    };
    const modeEnv = {
      ...authorityEnv,
      GITHUB_RUN_ID: String(executorRunId),
      GITHUB_RUN_ATTEMPT: "1",
      RELEASE_COMMIT: commit,
      RELEASE_IMAGE: `registry.digitalocean.com/synthetic/chase-sets-platform:${commit}`,
      RELEASE_IMAGE_DIGEST: digest,
    };
    const sourceRunPath = `actions/runs/${run.id}`;
    const sourceRun = {
      id: run.id,
      path: ".github/workflows/platform-production.yml",
      event: "workflow_dispatch",
      run_attempt: 1,
      head_branch: "main",
      status: "completed",
      conclusion: "failure",
      head_sha: commit,
      created_at: run.created_at,
    };
    // Every mode ends at an unchanged admission refusal reached only with recovered authority, before any
    // git, registry or Helm effect: publish and reconcile stop at the next identity check after executor admission.
    const modes = {
      publish: {
        env: { RELEASE_IMAGE_DIGEST: "sha256:synthetic-invalid" },
        outcomes: () => ({ [executorPath]: [failures.transport, failures["HTTP 503"], executor] }),
        reads: [executorPath, executorPath, executorPath],
        refusal: "invalid release image identity",
        tag: releaseMarkerIdentity(executor, commit),
      },
      reconcile: {
        env: { RELEASE_IMAGE_DIGEST: "sha256:synthetic-invalid" },
        outcomes: () => ({ [executorPath]: [failures.timeout, executor] }),
        reads: [executorPath, executorPath],
        refusal: "invalid release image identity",
        tag: releaseMarkerIdentity(executor, commit),
      },
      "retain-identity": {
        env: {},
        outcomes: () => ({
          [executorPath]: [failures["HTTP 429"], executor],
          [`${executorPath}/attempts/1/jobs?per_page=100&page=1`]: [
            failures.abort,
            failures["HTTP 500"],
            { total_count: 1, jobs: [syntheticJob()] },
          ],
        }),
        reads: [executorPath, executorPath, ...Array(3).fill(`${executorPath}/attempts/1/jobs?per_page=100&page=1`)],
        refusal: "current production job identity unavailable",
        tag: releaseMarkerIdentity(executor, commit),
      },
      "marker-only": {
        env: {
          GITHUB_EVENT_NAME: "workflow_dispatch",
          GITHUB_REF_NAME: "main",
          RECONCILE_MARKER_ONLY: "true",
          MARKER_SOURCE_RUN_ID: String(run.id),
          MARKER_SOURCE_ATTEMPT: "1",
          MARKER_RECOVERY_REASON: "synthetic recovery",
        },
        outcomes: () => ({
          [executorPath]: [executor],
          [`${sourceRunPath}/attempts/1`]: [failures.transport, sourceRun],
          [sourceRunPath]: [
            failures["HTTP 503"],
            { id: run.id, status: "completed", head_sha: commit, run_attempt: 1 },
          ],
          [`${sourceRunPath}/attempts/1/jobs?per_page=100&page=1`]: [
            failures.timeout,
            { total_count: 1, jobs: [syntheticJob()] },
          ],
          [`${sourceRunPath}/artifacts?per_page=100&page=1`]: [failures["HTTP 500"], { total_count: 0, artifacts: [] }],
        }),
        reads: [
          executorPath,
          `${sourceRunPath}/attempts/1`,
          `${sourceRunPath}/attempts/1`,
          sourceRunPath,
          sourceRunPath,
          `${sourceRunPath}/attempts/1/jobs?per_page=100&page=1`,
          `${sourceRunPath}/attempts/1/jobs?per_page=100&page=1`,
          `${sourceRunPath}/artifacts?per_page=100&page=1`,
          `${sourceRunPath}/artifacts?per_page=100&page=1`,
        ],
        refusal: "missing or duplicate transition artifact in source upload interval",
        tag: "unknown",
      },
    };

    it.each(Object.keys(modes))("%s recovers transient reads and keeps its admission refusal", async (mode) => {
      const outcomes = modes[mode].outcomes();
      const read = authority(outcomes);
      const refusal = await main(mode, { ...modeEnv, ...modes[mode].env }, read.deps).catch((error) => error);
      expect(refusal.message).toBe(modes[mode].refusal);
      expect(read.paths()).toEqual(modes[mode].reads);
      expect(Object.values(outcomes).flat()).toEqual([]);
      expect(refusal.marker).toMatchObject({
        marker_phase: mode,
        marker_operation: "admission",
        production_marker_commit: "unknown",
        release_tag: modes[mode].tag,
      });
    });

    it.each(Object.keys(modes))(
      "%s removes publisher authority before its first read and keeps it out of refusal and summary",
      async (mode) => {
        const root = await mkdtemp(join(tmpdir(), "marker-mode-summary-"));
        try {
          const summary = join(root, "summary.md");
          await writeFile(summary, "");
          const env = {
            ...modeEnv,
            ...modes[mode].env,
            GITHUB_STEP_SUMMARY: summary,
            [publisherTokenVariable]: publisherToken,
          };
          const read = authority(modes[mode].outcomes());
          const fetch = vi.fn(async (url, init) => {
            expect(env).not.toHaveProperty(publisherTokenVariable);
            expect(carriesPublisherAuthority(init.headers)).toBe(false);
            return read.fetch(url, init);
          });
          const refusal = await main(mode, env, { ...read.deps, fetch }).catch((error) => error);
          expect(refusal.message).toBe(modes[mode].refusal);
          expect(fetch).toHaveBeenCalled();
          expect(env).not.toHaveProperty(publisherTokenVariable);
          const written = await readFile(summary, "utf8");
          if (mode === "marker-only") expect(written).toContain("- phase: refused");
          expect(carriesPublisherAuthority([refusal.message, refusal.marker, written, read.log.mock.calls])).toBe(
            false,
          );
        } finally {
          await rm(root, { recursive: true, force: true });
        }
      },
    );

    describe("marker-only with a cancelled source", () => {
      const artifactsPath = `${sourceRunPath}/artifacts?per_page=100&page=1`;
      const cancelledSource = (job) => ({
        [executorPath]: [executor],
        [`${sourceRunPath}/attempts/1`]: [{ ...sourceRun, conclusion: "cancelled" }],
        [sourceRunPath]: [{ id: run.id, status: "completed", head_sha: commit, run_attempt: 1 }],
        [`${sourceRunPath}/attempts/1/jobs?per_page=100&page=1`]: [{ total_count: 1, jobs: [job] }],
        [artifactsPath]: [{ total_count: 0, artifacts: [] }],
      });
      const recover = async (job) => {
        const root = await mkdtemp(join(tmpdir(), "marker-cancelled-source-"));
        try {
          const summary = join(root, "summary.md");
          await writeFile(summary, "");
          const read = authority(cancelledSource(job));
          const env = { ...modeEnv, ...modes["marker-only"].env, GITHUB_STEP_SUMMARY: summary };
          const refusal = await main("marker-only", env, read.deps).catch((error) => error);
          return { refusal, paths: read.paths(), summary: await readFile(summary, "utf8") };
        } finally {
          await rm(root, { recursive: true, force: true });
        }
      };

      it("refuses an unverified cutover from step evidence before it reads any artifact", async () => {
        const { refusal, paths, summary } = await recover(interruptAt(cancelledJob(), "Smoke check"));
        expect(refusal.message).toBe("post-cutover verification did not finish: Smoke check");
        expect(paths).not.toContain(artifactsPath);
        expect(refusal.marker).toMatchObject({ marker_phase: "marker-only", marker_operation: "admission" });
        expect(summary).toContain("- source_job_conclusion: cancelled");
        expect(summary).toContain("- phase: refused");
        expect(summary).toContain("- marker_error: post-cutover verification did not finish: Smoke check");
      });

      it.each([
        ["an interrupted publication", {}],
        ["a publication that never started", { marker: "skipped" }],
      ])("carries %s past step admission to the retained transition authority", async (_name, shape) => {
        const { refusal, paths, summary } = await recover(cancelledJob(shape));
        // The synthetic source retained no artifact, so the next authority, not the cancellation, is what refuses.
        expect(refusal.message).toBe("missing or duplicate transition artifact in source upload interval");
        expect(paths.at(-1)).toBe(artifactsPath);
        expect(summary).toContain("- source_job_conclusion: cancelled");
      });
    });

    it.each(Object.keys(modes))("%s refuses an exhausted executor read before any effect", async (mode) => {
      const read = authority({ [executorPath]: Array(4).fill(failures["HTTP 503"]) });
      const refusal = await main(mode, { ...modeEnv, ...modes[mode].env }, read.deps).catch((error) => error);
      expect(refusal.message).toBe(`GitHub authority read failed after 3 reads: ${executorPath} HTTP 503`);
      expect(read.paths()).toEqual([executorPath, executorPath, executorPath]);
      expect(read.sleep.mock.calls).toEqual([[1_000], [2_000]]);
      expect(refusal.marker).toMatchObject({
        marker_phase: mode,
        marker_operation: "admission",
        production_marker_commit: "unknown",
      });
      expectNoLeak([JSON.stringify(refusal.marker), ...read.log.mock.calls.flat()].join("\n"));
    });
  });
});

describe("registry reads through the real command adapter", () => {
  const release = { ...identity, image: "registry.digitalocean.com/synthetic/chase-sets-platform" };
  const ref = `${release.image}:${release.tag}`;
  const failure = (stderr, code = 1) => Object.assign(new Error("synthetic command failure"), { code, stderr });
  const creates = (runCommand) =>
    runCommand.mock.calls.filter(([program, args]) => program === "docker" && args.includes("create"));

  it("readRegistry accepts exact-ref buildx missing tag", async () => {
    const runCommand = vi.fn(async () => {
      throw failure(`ERROR: ${ref}: not found\n`);
    });
    const adapter = markerIo(release, {}, async () => {}, runCommand);
    await expect(adapter.readRegistry()).resolves.toBeNull();
    expect(runCommand).toHaveBeenCalledExactlyOnceWith("docker", [
      "buildx",
      "imagetools",
      "inspect",
      ref,
      "--format",
      "{{.Manifest.Digest}}",
    ]);
    const { io } = publication();
    io.readRegistry.mockImplementationOnce(adapter.readRegistry);
    expect(await publishReleaseMarker(release, io)).toMatchObject({ marker_updated: "true" });
    expect(io.publishRegistry).toHaveBeenCalledOnce();
  });

  it("fails closed when the scoped registry credential is withheld", async () => {
    const runCommand = vi.fn(async () => {
      throw failure(`ERROR: ${ref}: not found\n`);
    });
    const adapter = markerIo(release, {}, async () => {}, runCommand);
    await expect(adapter.assertRegistryWritable()).rejects.toMatchObject({
      code: "unknown",
      registryGcGate: { reason: "missing-registry-credential", result: "refused" },
    });
    const { io } = publication();
    io.readRegistry = adapter.readRegistry;
    io.assertRegistryWritable = adapter.assertRegistryWritable;
    await expect(publishReleaseMarker(release, io)).rejects.toThrow("unknown");
    expect(io.publishRegistry).not.toHaveBeenCalled();
    expect(io.publishGit).not.toHaveBeenCalled();
    expect(runCommand).toHaveBeenCalled();
  });

  it("surfaces provider-error refusal with the unknown code before publication", async () => {
    const providerError = failure("500 provider unavailable\n");
    const runCommand = vi.fn(async (program) => {
      if (program === "docker") throw failure(`ERROR: ${ref}: not found\n`);
      throw providerError;
    });
    const adapter = markerIo(release, { DIGITALOCEAN_ACCESS_TOKEN: "synthetic-token" }, async () => {}, runCommand);
    const { io } = publication();
    io.readRegistry = adapter.readRegistry;
    io.assertRegistryWritable = adapter.assertRegistryWritable;
    await expect(publishReleaseMarker(release, io)).rejects.toMatchObject({ code: "unknown" });
    expect(io.publishRegistry).not.toHaveBeenCalled();
    expect(io.publishGit).not.toHaveBeenCalled();
  });

  it("names registry-gc-read-only in the marker refusal message; F3 message mutant turns red", async () => {
    const runCommand = vi.fn(async (program, args) => {
      if (program === "git" && args[0] === "ls-remote") {
        return { stdout: `${previousCommit} refs/heads/production\n` };
      }
      if (program === "docker") throw failure(`ERROR: ${ref}: not found\n`);
      if (program === "doctl") {
        return {
          stdout: JSON.stringify([
            {
              uuid: "c5cf2bde-b606-4663-b6ec-7320b0f8b262",
              registry_name: "synthetic",
              status: "scanning for unreferenced blobs",
            },
          ]),
        };
      }
      return { stdout: "" };
    });
    const adapter = markerIo(release, { DIGITALOCEAN_ACCESS_TOKEN: "synthetic-token" }, async () => {}, runCommand);
    const publishRegistry = vi.spyOn(adapter, "publishRegistry");
    const publishGit = vi.spyOn(adapter, "publishGit");

    await expect(publishReleaseMarker(release, adapter)).rejects.toSatisfy((error) => {
      expect(error).toMatchObject({ code: "registry-gc-read-only" });
      expect(error.message).toContain("registry-gc-read-only");
      return true;
    });
    expect(publishRegistry).not.toHaveBeenCalled();
    expect(publishGit).not.toHaveBeenCalled();
  });

  it.each([`error: ${ref}: not found\r\n`, "manifest unknown", "ERROR: manifest unknown: manifest unknown\n"])(
    "retains supported tag-absence wording %s",
    async (stderr) => {
      const runCommand = vi.fn(async () => {
        throw failure(stderr);
      });
      await expect(markerIo(release, {}, async () => {}, runCommand).readRegistry()).resolves.toBeNull();
      expect(runCommand).toHaveBeenCalledOnce();
    },
  );

  it("readRegistry refuses digest-pinned raw-read failure", async () => {
    const runCommand = vi.fn(async (_program, args) => {
      if (args.includes("--raw")) throw failure("manifest unknown");
      return { stdout: `${digest}\n` };
    });
    const adapter = markerIo(release, {}, async () => {}, runCommand);
    await expect(adapter.readRegistry()).rejects.toThrow("registry identity unavailable");
    expect(runCommand.mock.calls[1]).toEqual([
      "docker",
      ["buildx", "imagetools", "inspect", `${release.image}@${digest}`, "--raw"],
      { encoding: "buffer" },
    ]);
    const { io } = publication();
    io.readRegistry = adapter.readRegistry;
    await expect(publishReleaseMarker(release, io)).rejects.toThrow("registry identity unavailable");
    expect(io.publishRegistry).not.toHaveBeenCalled();
    expect(io.publishGit).not.toHaveBeenCalled();
    expect(creates(runCommand)).toHaveLength(0);
  });

  it.each([
    ["401/unauthorized", failure("ERROR: failed to authorize: 401 Unauthorized\n")],
    ["denied", failure("ERROR: denied: requested access to the resource is denied\n")],
    ["rate limit", failure("ERROR: toomanyrequests: rate limit exceeded\n")],
    ["timeout/kill", Object.assign(failure("", null), { killed: true, signal: "SIGTERM" })],
    ["spawn ENOENT", failure(undefined, "ENOENT")],
    ["missing stderr", failure(undefined)],
    ["other ref", failure(`ERROR: ${release.image}:other: not found\n`)],
    ["non-1 missing tag", failure(`ERROR: ${ref}: not found\n`, 2)],
    ["non-1 manifest unknown", failure("manifest unknown", 2)],
    ["different ref case", failure(`ERROR: ${ref.toUpperCase()}: not found\n`)],
    ["extra line", failure(`ERROR: unrelated failure\nERROR: ${ref}: not found\n`)],
    ["extra suffix", failure(`ERROR: ${ref}: not found: unauthorized\n`)],
  ])("refuses %s without creation", async (_label, error) => {
    const runCommand = vi.fn(async () => {
      throw error;
    });
    const adapter = markerIo(release, {}, async () => {}, runCommand);
    await expect(adapter.readRegistry()).rejects.toThrow("registry identity unavailable");
    const { io } = publication();
    io.readRegistry = adapter.readRegistry;
    await expect(publishReleaseMarker(release, io)).rejects.toThrow("registry identity unavailable");
    expect(io.publishRegistry).not.toHaveBeenCalled();
    expect(io.publishGit).not.toHaveBeenCalled();
    expect(creates(runCommand)).toHaveLength(0);
  });

  it.each(["tag", "raw"])(
    "bounds the first stderr line in marker_error for a %s failure without credential reads",
    async (stage) => {
      const envReads = vi.fn(() => {
        throw new Error("environment must not be read");
      });
      const env = new Proxy({}, { get: envReads, ownKeys: envReads });
      const firstLine = `ERROR: denied: ${"x".repeat(320)}`;
      const stderr = `${firstLine}\r\nsynthetic-credential-on-second-line`;
      const error = failure(stage === "raw" ? Buffer.from(stderr) : stderr);
      error.message = "synthetic-credential-in-command-error";
      const runCommand = vi.fn(async (_program, args) => {
        if (stage === "raw" && !args.includes("--raw")) return { stdout: `${digest}\n` };
        throw error;
      });
      const { io } = publication();
      io.readRegistry = markerIo(release, env, async () => {}, runCommand).readRegistry;
      await expect(publishReleaseMarker(release, io)).rejects.toMatchObject({
        marker: { marker_error: `registry identity unavailable: ${firstLine.slice(0, 300)}` },
      });
      expect(envReads).not.toHaveBeenCalled();
      expect(io.publishRegistry).not.toHaveBeenCalled();
      expect(creates(runCommand)).toHaveLength(0);
    },
  );
});

describe("publication interruption through the real command adapter", () => {
  it.each(["registry", "tag", "both", "no-effect"])(
    "reconciles authoritative reads after %s interruption",
    async (fault) => {
      const state = { production: previousCommit, tag: null, registry: null, localTag: null, fetched: previousCommit };
      let interrupted = false;
      const object = "c".repeat(40);
      const runCommand = vi.fn(async (program, args, options) => {
        if (program === "docker") {
          if (args.includes("create")) {
            state.registry = manifest;
            if (fault === "registry" && !interrupted) {
              interrupted = true;
              throw new Error("synthetic lost registry response");
            }
            return { stdout: "" };
          }
          if (!state.registry)
            throw Object.assign(new Error("synthetic missing"), { code: 1, stderr: `ERROR: ${args[3]}: not found\n` });
          return {
            stdout: args.includes("--raw") ? Buffer.concat([state.registry, Buffer.from("\n")]) : `${digest}\n`,
          };
        }
        if (program === "doctl") {
          const error = new Error("synthetic no active GC");
          error.stderr = `404 ${ACTIVE_GC_NOT_FOUND_PHRASE}`;
          throw error;
        }
        expect(program).toBe("git");
        if (args[0] === "fetch") {
          state.fetched = args.at(-1).startsWith("refs/tags/") ? state.tag : state.production;
          return { stdout: "" };
        }
        if (args[0] === "ls-remote")
          return {
            stdout: `${state.production}\trefs/heads/production\n${state.tag ? `${state.tag}\trefs/tags/${identity.tag}\n${commit}\trefs/tags/${identity.tag}^{}\n` : ""}`,
          };
        if (args[0] === "merge-base") return { stdout: "" };
        if (args[0] === "cat-file") return { stdout: "tag\n" };
        if (args[0] === "rev-parse") {
          if (args.at(-1) === "FETCH_HEAD") return { stdout: state.fetched };
          if (args.at(-1).endsWith("^{commit}")) return { stdout: commit };
          if (!state.localTag) throw Object.assign(new Error("synthetic missing local tag"), { code: 128 });
          return { stdout: state.localTag };
        }
        if (args[0] === "-c" && args.includes("tag")) {
          state.localTag = object;
          return { stdout: "" };
        }
        if (args[0] === "push") {
          expect(args).toContain("--atomic");
          expect(args).toContain(`--force-with-lease=refs/heads/production:${state.production}`);
          expect(args).toContain(`--force-with-lease=refs/tags/${identity.tag}:${state.tag ?? ""}`);
          expect(args).not.toContain("--force");
          expect(args.some((arg) => arg.startsWith("+"))).toBe(false);
          expect(options.env.GIT_CONFIG_VALUE_1).toBe(publisherHeader);
          if (fault !== "registry" && !interrupted) {
            interrupted = true;
            if (fault !== "no-effect") state.tag = object;
            if (fault === "both") state.production = commit;
            throw new Error("synthetic lost Git response");
          }
          state.tag = object;
          state.production = commit;
          return { stdout: "" };
        }
        throw new Error(`unhandled synthetic command ${program} ${args.join(" ")}`);
      });
      const release = {
        ...identity,
        image: "registry.digitalocean.com/synthetic/chase-sets-platform",
        createdAt: run.created_at,
      };
      const io = markerIo(
        release,
        { DIGITALOCEAN_ACCESS_TOKEN: "synthetic-token" },
        async () => {},
        runCommand,
        publisherToken,
      );
      expect(await publishReleaseMarker(release, io)).toMatchObject({
        marker_updated: "true",
        production_marker_commit: commit,
      });
      expect(state.tag).toBe(object);
      expect(interrupted).toBe(true);
      expect(runCommand.mock.calls[0]).toEqual(["git", ["fetch", "--no-tags", "origin", "refs/heads/production"]]);
      expect(
        runCommand.mock.calls.filter(([program, args]) => program === "docker" && args.includes("create")),
      ).toHaveLength(1);
    },
  );
  it("refuses non-fast-forward publication before the lease-protected push", async () => {
    const runCommand = vi.fn(async () => {
      throw Object.assign(new Error("synthetic non-ancestor"), { code: 1 });
    });
    const io = markerIo(identity, {}, async () => {}, runCommand, publisherToken);
    await expect(io.publishGit({ production: previousCommit, tag: { object: "c".repeat(40) } })).rejects.toThrow(
      "non-ancestor",
    );
    expect(runCommand).toHaveBeenCalledOnce();
    expect(runCommand.mock.calls[0][1][0]).toBe("merge-base");
  });
});

describe("publisher authority for the atomic push", () => {
  const extraHeaderKey = "http.https://github.com/.extraheader";
  const checkoutHeader = `AUTHORIZATION: basic ${Buffer.from("x-access-token:SYNTHETIC-CHECKOUT-TOKEN").toString("base64")}`;
  const refusal = "production marker publisher authority unavailable";
  const registryEnv = { DIGITALOCEAN_ACCESS_TOKEN: "synthetic-registry-token" };
  const release = {
    ...identity,
    image: "registry.digitalocean.com/synthetic/chase-sets-platform",
    createdAt: run.created_at,
  };
  const localTag = "c".repeat(40);
  const retainedTag = { object: "e".repeat(40), commit, annotated: true };
  const minimalEnv = () => ({
    PATH: process.env.PATH,
    ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
  });

  // Stateful remote refs, registry and local tag; every command is recorded with its options.
  function remote(initial = {}, { refusePush = false, losePushResponse = false } = {}) {
    const state = {
      production: previousCommit,
      tag: null,
      registry: null,
      localTag: null,
      fetched: null,
      ancestor: true,
      ...initial,
    };
    let lost = false;
    const runCommand = vi.fn(async (program, args) => {
      if (program === "docker") {
        if (args.includes("create")) {
          state.registry = manifest;
          return { stdout: "" };
        }
        if (!state.registry)
          throw Object.assign(new Error("synthetic missing"), { code: 1, stderr: `ERROR: ${args[3]}: not found\n` });
        return { stdout: args.includes("--raw") ? state.registry : `${digest}\n` };
      }
      if (program === "doctl") {
        throw Object.assign(new Error("synthetic no active GC"), { stderr: `404 ${ACTIVE_GC_NOT_FOUND_PHRASE}` });
      }
      expect(program).toBe("git");
      if (args[0] === "fetch") {
        state.fetched = args.at(-1).startsWith("refs/tags/") ? state.tag?.object : state.production;
        return { stdout: "" };
      }
      if (args[0] === "ls-remote") {
        const tag = state.tag
          ? `${state.tag.object}\trefs/tags/${release.tag}\n${state.tag.annotated ? `${state.tag.commit}\trefs/tags/${release.tag}^{}\n` : ""}`
          : "";
        return { stdout: `${state.production}\trefs/heads/production\n${tag}` };
      }
      if (args[0] === "merge-base") {
        if (state.ancestor) return { stdout: "" };
        throw Object.assign(new Error("synthetic non-ancestor"), { code: 1 });
      }
      if (args[0] === "cat-file") return { stdout: "tag\n" };
      if (args[0] === "rev-parse") {
        if (args.at(-1) === "FETCH_HEAD") return { stdout: state.fetched };
        if (args.at(-1).endsWith("^{commit}")) return { stdout: commit };
        if (!state.localTag) throw Object.assign(new Error("synthetic missing local tag"), { code: 128 });
        return { stdout: state.localTag };
      }
      if (args[0] === "-c" && args.includes("tag")) {
        state.localTag = localTag;
        return { stdout: "" };
      }
      if (args[0] === "push") {
        // A hostile refusal quotes the credential; only the authoritative read-back may decide.
        if (refusePush)
          throw Object.assign(new Error(`synthetic 403 for ${publisherToken}`), { code: 1, stderr: publisherHeader });
        state.tag = { object: args.at(-2).split(":")[0], commit, annotated: true };
        state.production = commit;
        if (losePushResponse && !lost) {
          lost = true;
          throw new Error("synthetic lost Git response");
        }
        return { stdout: "" };
      }
      throw new Error(`unhandled synthetic command ${program} ${args.join(" ")}`);
    });
    return {
      state,
      runCommand,
      pushes: () => runCommand.mock.calls.filter(([, args]) => args[0] === "push"),
      creates: () => runCommand.mock.calls.filter(([program, args]) => program === "docker" && args.includes("create")),
    };
  }
  function pushArgs([production, tag, source]) {
    return [
      "push",
      "--atomic",
      `--force-with-lease=refs/heads/production:${production}`,
      `--force-with-lease=refs/tags/${release.tag}:${tag}`,
      "origin",
      `${source}:refs/tags/${release.tag}`,
      `${commit}:refs/heads/production`,
    ];
  }
  function expectPublisherPush([, args, options]) {
    expect(carriesPublisherAuthority(args)).toBe(false);
    expect(options.env).toMatchObject({
      GIT_TERMINAL_PROMPT: "0",
      GIT_CONFIG_COUNT: "2",
      GIT_CONFIG_KEY_0: extraHeaderKey,
      GIT_CONFIG_VALUE_0: "",
      GIT_CONFIG_KEY_1: extraHeaderKey,
      GIT_CONFIG_VALUE_1: publisherHeader,
    });
    expect(options.env).not.toHaveProperty("GIT_CONFIG_PARAMETERS");
    expect(Object.values(options.env).filter((value) => carriesPublisherAuthority(value))).toEqual([publisherHeader]);
  }
  function expectOnlyPushCarriesAuthority(runCommand) {
    for (const call of runCommand.mock.calls.filter(([, args]) => args[0] !== "push")) {
      expect(carriesPublisherAuthority(call), call.slice(0, 2).flat().join(" ")).toBe(false);
      expect(call[2]?.env?.GIT_CONFIG_COUNT).toBeUndefined();
    }
  }

  const complete = { registry: manifest, production: commit, tag: retainedTag };
  const pushed = [previousCommit, "", localTag];
  it.each([
    { state: "absent", initial: {}, outcome: "complete", creates: 1, pushes: [pushed] },
    { state: "registry-only", initial: { registry: manifest }, outcome: "complete", creates: 0, pushes: [pushed] },
    {
      state: "partial Git: tag only",
      initial: { registry: manifest, tag: retainedTag },
      outcome: "complete",
      creates: 0,
      pushes: [[previousCommit, retainedTag.object, retainedTag.object]],
    },
    {
      state: "partial Git: production only",
      initial: { registry: manifest, production: commit },
      outcome: "complete",
      creates: 0,
      pushes: [[commit, "", localTag]],
    },
    { state: "complete", initial: complete, outcome: "complete", creates: 0, pushes: [] },
    {
      state: "conflict: lightweight tag",
      initial: { registry: manifest, tag: { object: commit, annotated: false } },
      outcome: "conflicting release tag",
      creates: 0,
      pushes: [],
    },
    {
      state: "conflict: tag on another commit",
      initial: { tag: { ...retainedTag, commit: previousCommit } },
      outcome: "conflicting release tag",
      creates: 0,
      pushes: [],
    },
    {
      state: "moved",
      initial: { production: "d".repeat(40) },
      outcome: "production ref moved",
      creates: 0,
      pushes: [],
    },
    {
      state: "non-ancestor",
      initial: { ancestor: false },
      outcome: "production-marker-non-fast-forward",
      creates: 0,
      pushes: [],
    },
    {
      state: "lost response with valid read-back",
      initial: {},
      fault: { losePushResponse: true },
      outcome: "complete",
      creates: 1,
      pushes: [pushed],
    },
    {
      state: "unauthorized push",
      initial: {},
      fault: { refusePush: true },
      outcome: "publication result remains unknown after three attempts",
      creates: 1,
      pushes: [pushed, pushed, pushed],
    },
  ])("publication state/effect counts: $state", async ({ initial, fault, outcome, creates, pushes }) => {
    const double = remote({ ...initial }, fault);
    const io = markerIo(release, registryEnv, async () => {}, double.runCommand, publisherToken);
    const result = await publishReleaseMarker(release, io).catch((error) => error);
    if (outcome === "complete") {
      expect(result).toEqual({
        marker_updated: "true",
        marker_mismatch: "false",
        production_marker_commit: commit,
        marker_error: "",
        marker_phase: "complete",
        release_tag: release.tag,
      });
      expect(double.state).toMatchObject({ production: commit, tag: { commit, annotated: true }, registry: manifest });
    } else {
      expect(result.message).toBe(outcome);
      expect(result.marker).toMatchObject({ marker_updated: "false", marker_mismatch: "true", marker_error: outcome });
      expect(carriesPublisherAuthority([result.message, result.marker])).toBe(false);
    }
    expect(double.creates()).toHaveLength(creates);
    expect(double.pushes().map(([, args]) => args)).toEqual(pushes.map(pushArgs));
    for (const push of double.pushes()) expectPublisherPush(push);
    expectOnlyPushCarriesAuthority(double.runCommand);
  });

  it("leaves a retained complete marker inert on every later run without publisher authority", async () => {
    const double = remote({ ...complete });
    const io = markerIo(release, registryEnv, async () => {}, double.runCommand, undefined);
    for (let day = 0; day < 2; day += 1) {
      expect(await publishReleaseMarker(release, io)).toMatchObject({
        marker_updated: "true",
        marker_phase: "complete",
      });
    }
    expect(double.pushes()).toHaveLength(0);
    expect(double.creates()).toHaveLength(0);
    expect(double.state).toMatchObject({ ...complete, localTag: null });
  });

  it("push selects App rather than checkout credentials", async () => {
    const double = remote();
    // Pre-existing command-line config would otherwise append the checkout header after the reset.
    const callerEnv = {
      ...registryEnv,
      GIT_CONFIG_PARAMETERS: `'${extraHeaderKey}'='${checkoutHeader}'`,
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: extraHeaderKey,
      GIT_CONFIG_VALUE_0: checkoutHeader,
    };
    const before = structuredClone(callerEnv);
    await markerIo(release, callerEnv, async () => {}, double.runCommand, publisherToken).publishGit({
      production: previousCommit,
      tag: null,
    });
    const [push] = double.pushes();
    expect(double.pushes()).toHaveLength(1);
    expectPublisherPush(push);
    expect(push[2].env.DIGITALOCEAN_ACCESS_TOKEN).toBe("synthetic-registry-token");
    expect(JSON.stringify(push[2].env)).not.toContain(checkoutHeader);
    expect(callerEnv).toEqual(before);
    for (const call of double.runCommand.mock.calls.filter(([, args]) => args[0] !== "push"))
      expect(carriesPublisherAuthority(call)).toBe(false);
    expect(publisherPushEnv({ GITHUB_SERVER_URL: "https://github.com/" }, publisherToken).GIT_CONFIG_KEY_1).toBe(
      extraHeaderKey,
    );
  });

  it("git sends only the App header over checkout's persisted credential", async () => {
    const authorizations = [];
    const server = createServer((request, response) => {
      for (let index = 0; index < request.rawHeaders.length; index += 2)
        if (request.rawHeaders[index].toLowerCase() === "authorization")
          authorizations.push(`${request.rawHeaders[index]}: ${request.rawHeaders[index + 1]}`);
      response.writeHead(404).end();
    });
    await new Promise((listening) => server.listen(0, "127.0.0.1", listening));
    const origin = `http://127.0.0.1:${server.address().port}`;
    const root = await mkdtemp(join(tmpdir(), "marker-push-credential-"));
    try {
      const globalConfig = join(root, "global.config");
      const checkoutCredentials = join(root, "checkout-credentials.config");
      const repository = join(root, "repository");
      await writeFile(globalConfig, "");
      // Built from nothing: no inherited credential, helper, proxy or user config reaches these git children.
      const base = { ...minimalEnv(), HOME: root, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: globalConfig };
      const git = (args, env = base) =>
        execFileAsync("git", args, { cwd: root, env: { ...env, GIT_TERMINAL_PROMPT: "0" }, timeout: 30_000 });
      await git(["init", "--quiet", "repository"]);
      // actions/checkout persists its token under the URL-scoped key in an included file.
      await writeFile(checkoutCredentials, `[http "${origin}/"]\n\textraheader = ${checkoutHeader}\n`);
      await git(["-C", repository, "config", "remote.origin.url", `${origin}/synthetic.git`]);
      await git(["-C", repository, "config", "include.path", checkoutCredentials]);
      const sent = async (env) => {
        authorizations.length = 0;
        const result = await git(["-C", repository, "ls-remote", "origin"], env).catch((error) => error);
        expect(result.code).toBe(128);
        return [...authorizations];
      };
      expect(await sent(base)).toEqual([checkoutHeader]);
      const pushEnv = publisherPushEnv({ ...base, GITHUB_SERVER_URL: origin }, publisherToken);
      expect(await sent(pushEnv)).toEqual([publisherHeader]);
      // Appending without the reset, or resetting the URL-less key that ranks below checkout's, sends both headers.
      const key = `http.${origin}/.extraheader`;
      expect(
        await sent({ ...base, GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: key, GIT_CONFIG_VALUE_0: publisherHeader }),
      ).toEqual([checkoutHeader, publisherHeader]);
      expect(await sent({ ...pushEnv, GIT_CONFIG_KEY_0: "http.extraheader" })).toEqual([
        checkoutHeader,
        publisherHeader,
      ]);
    } finally {
      await new Promise((closed) => server.close(closed));
      await rm(root, { recursive: true, force: true });
    }
  });

  it.each([undefined, "", "  ", "two words"])("missing publisher authority refuses before push (%j)", async (token) => {
    const double = remote();
    const io = markerIo(release, registryEnv, async () => {}, double.runCommand, token);
    await expect(io.publishGit({ production: previousCommit, tag: null })).rejects.toMatchObject({
      code: "production-marker-publisher-authority-missing",
      message: refusal,
    });
    expect(double.runCommand).not.toHaveBeenCalled();

    const publishGit = vi.spyOn(io, "publishGit");
    const result = await publishReleaseMarker(release, io).catch((error) => error);
    expect(result.message).toBe(refusal);
    expect(result.marker).toMatchObject({
      marker_updated: "false",
      marker_mismatch: "true",
      marker_phase: "publication",
      marker_operation: "atomic-git-publication",
      marker_error: refusal,
    });
    // A swallowed refusal would retry twice more and end as the generic unknown result.
    expect(publishGit).toHaveBeenCalledOnce();
    expect(double.pushes()).toHaveLength(0);
    expect(double.creates()).toHaveLength(1);
    expect(double.state).toMatchObject({ production: previousCommit, tag: null, localTag: null });
  });

  it("reconcile and marker-only recovery publish through the same App-only push", async () => {
    const history = syntheticTransition().observedHistory;
    const recoveryIo = (double, token) => ({
      ...markerIo(release, registryEnv, async () => {}, double.runCommand, token),
      readHistory: vi.fn(async () => structuredClone(history)),
      readValues: vi.fn(async () => ({ global: { image: { tag: commit } } })),
      readAuthority: vi.fn(async () => syntheticTransition()),
      assertWriters: vi.fn(async () => {}),
      capture: vi.fn(async () => ({ preDeployHistory: structuredClone(history) })),
    });
    const callers = {
      reconcile: (io) => reconcileReleaseMarker({ ...release, attempt: 2 }, io),
      "marker-only": (io) => reconcileMarkerOnly({ ...release, resultingHeadRevision: 21 }, io),
    };
    for (const [caller, reconcile] of Object.entries(callers)) {
      const authorized = remote({ registry: manifest });
      await reconcile(recoveryIo(authorized, publisherToken));
      expect(authorized.state, caller).toMatchObject({ production: commit, tag: { commit, annotated: true } });
      expect(
        authorized.pushes().map(([, args]) => args),
        caller,
      ).toEqual([pushArgs(pushed)]);
      expectPublisherPush(authorized.pushes()[0]);
      expectOnlyPushCarriesAuthority(authorized.runCommand);

      const withheld = remote({ registry: manifest });
      await expect(reconcile(recoveryIo(withheld, undefined)), caller).rejects.toThrow(refusal);
      expect(withheld.pushes(), caller).toHaveLength(0);
      expect(withheld.state.production, caller).toBe(previousCommit);
    }
  });

  it("main hands publisher authority to every publishing caller and to no other path", () => {
    const source = readFileSync(new URL("./production-release-marker.mjs", import.meta.url), "utf8");
    const body = source.slice(
      source.indexOf("export async function main("),
      source.indexOf("\nexport async function output("),
    );
    expect(body.split("\n")[1].trim()).toBe("const publisherToken = takePublisherToken(env);");
    expect(body.match(/markerIo\([^)]*\)/g)).toEqual([
      "markerIo(sourceIdentity, env, assertFresh, command, publisherToken)",
      "markerIo(identity, env, assertFresh, command, publisherToken)",
      "markerIo(identity, env, assertFresh, command, publisherToken)",
    ]);
    expect(body.match(/publisherToken/g)).toHaveLength(4);
    const retain = body.slice(
      body.indexOf('if (action === "retain-identity")'),
      body.indexOf("await gitRefs(identity)"),
    );
    expect(retain).toContain("transition.markerIdentity = {");
    expect(retain).not.toMatch(/markerIo|publisherToken|publishGit/);
  });

  it("keeps publisher authority out of the CLI's output, summary and stderr", async () => {
    const root = await mkdtemp(join(tmpdir(), "marker-cli-output-"));
    try {
      const output = join(root, "output.txt");
      const summary = join(root, "summary.md");
      await writeFile(output, "");
      await writeFile(summary, "");
      // Without a GitHub credential the CLI refuses before any read or child process, then writes its fields.
      const result = spawnSync(
        process.execPath,
        [fileURLToPath(new URL("./production-release-marker.mjs", import.meta.url)), "publish"],
        {
          encoding: "utf8",
          env: {
            ...minimalEnv(),
            GITHUB_OUTPUT: output,
            GITHUB_STEP_SUMMARY: summary,
            RELEASE_COMMIT: commit,
            [publisherTokenVariable]: publisherToken,
          },
          timeout: 60_000,
        },
      );
      expect(result.status).toBe(1);
      const written = [await readFile(output, "utf8"), await readFile(summary, "utf8"), result.stdout, result.stderr];
      expect(written[0]).toContain("marker_error=missing GitHub authority credentials");
      expect(carriesPublisherAuthority(written)).toBe(false);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("old transition artifacts stay admissible and a mint support step never widens retry admission", () => {
    const historical = syntheticTransition();
    expect(Object.keys(historical.markerIdentity).sort()).toEqual([
      "attempt",
      "commit",
      "digest",
      "jobId",
      "productionCommit",
      "runId",
      "tag",
    ]);
    expect(validateTransitionAuthority(historical, syntheticArtifact(), syntheticJob(), identity)).toBe(historical);
    const withMint = (conclusion) => {
      const job = syntheticJob();
      job.steps.push({
        name: "Mint production marker push token",
        number: job.steps.length + 1,
        status: "completed",
        conclusion,
        started_at: timestamp(19),
        completed_at: timestamp(19),
      });
      return job;
    };
    const source = { runId: run.id, attempt: 1, workflowHead: commit };
    // continue-on-error reports a failed mint as success, so the marker step stays the only failure.
    for (const conclusion of ["success", "skipped"])
      expect(admitPriorProductionJob(withMint(conclusion), source)).toBeTruthy();
    expect(() => admitPriorProductionJob(withMint("failure"), source)).toThrow(
      "failure is not confined to marker publication",
    );
  });
});

describe("failure-only marker_attempts diagnostics", () => {
  const release = {
    ...identity,
    image: "registry.digitalocean.com/synthetic/chase-sets-platform",
    createdAt: run.created_at,
  };
  const registryEnv = { DIGITALOCEAN_ACCESS_TOKEN: "synthetic-registry-token" };
  const ref = `${release.image}:${release.tag}`;
  const localTag = "c".repeat(40);
  const retainedTag = { object: "e".repeat(40), commit, annotated: true };
  const exhausted = "publication result remains unknown after three attempts";
  const refusal = "production marker publisher authority unavailable";
  const success = {
    marker_updated: "true",
    marker_mismatch: "false",
    production_marker_commit: commit,
    marker_error: "",
    marker_phase: "complete",
    release_tag: release.tag,
  };
  const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
  // Child failures in the shapes execFile reports; every message is synthetic.
  const exit = (code, stderr = "") => Object.assign(new Error("synthetic command failure"), { code, stderr });
  const timedOut = () =>
    Object.assign(new Error("synthetic timeout"), { code: null, killed: true, signal: "SIGTERM", stderr: "" });
  const lostResponse = () => new Error("synthetic lost response");
  const absent = () => exit(1, `ERROR: ${ref}: not found\n`);
  // GitHub's recorded server detail for the 2026-11-02 refusal (rule suite 4860169851). The push stderr that carried
  // it was not captured, so fixtures hold the detail alone and never claim any surrounding framing as observed.
  const workflowDetail =
    "refusing to allow a GitHub App to create or update workflow `.github/workflows/platform-pr.yml` without `workflows` permission";
  // git and GitHub refusal formats with synthetic refs and URLs.
  const pushStderr = {
    "workflow-update-permission": `${workflowDetail}\n`,
    "ruleset-refusal": "remote: error: GH013: Repository rule violations found for refs/heads/production.\n",
    "authentication-refusal": "fatal: Authentication failed for 'https://github.com/synthetic/synthetic/'\n",
    "lease-conflict": " ! [rejected]        production -> production (stale info)\n",
    "transport-timeout":
      "fatal: unable to access 'https://github.com/synthetic/synthetic/': Operation timed out after 300000 milliseconds with 0 bytes received\n",
  };
  const noGit = "not-run/none/not-run/not-run";
  const records = (...entries) =>
    entries.map(([registry, git], index) => `${index + 1}:registry=${registry},git=${git}`);
  const thrice = (registry, git) => records([registry, git], [registry, git], [registry, git]).join(";");
  const outcome = "(?:not-run|returned|exit-nonzero|timeout|signal|spawn-error|unknown)";
  const attemptGrammar = new RegExp(
    `^[1-3]:registry=(?:present|written-present|written-absent|unknown)/${outcome},` +
      `git=(?:not-run|local-tag-read|local-tag-create|local-tag-verify|ancestry|atomic-push|authoritative-readback)/` +
      `(?:none|workflow-update-permission|ruleset-refusal|authentication-refusal|lease-conflict|transport-timeout|unknown)/` +
      `${outcome}/(?:not-run|not-converged|complete|unknown)$`,
  );
  function expectGrammar(attempts) {
    if (attempts === "") return;
    const entries = attempts.split(";");
    expect(entries.length).toBeLessThanOrEqual(3);
    entries.forEach((entry, index) => {
      expect(entry).toMatch(attemptGrammar);
      expect(entry.startsWith(`${index + 1}:`)).toBe(true);
    });
  }

  // Stateful remote refs, registry and local tag behind the real command adapter. A fault may change state; it
  // returns an error to throw, "no-effect" to return without an effect, or nothing to run the ordinary effect.
  function remote(initial = {}, faults = {}) {
    const state = {
      production: previousCommit,
      tag: null,
      registry: null,
      localTag: null,
      localTagType: "tag",
      fetched: null,
      ancestor: true,
      ...initial,
    };
    const calls = [];
    const operationOf = (program, args) => {
      if (program === "docker")
        return args.includes("create") ? "registry-create" : args.includes("--raw") ? "registry-raw" : "registry-read";
      if (program === "doctl") return "gc-read";
      expect(program).toBe("git");
      if (args[0] === "rev-parse") {
        if (args.at(-1) === "FETCH_HEAD") return "fetch-head";
        if (args[1] === "--verify") return "local-tag-read";
        return args.at(-1).endsWith("^{commit}") ? "local-tag-commit" : "local-tag-object";
      }
      if (args[0] === "cat-file") return "local-tag-type";
      if (args[0] === "-c" && args.includes("tag")) return "local-tag-create";
      return { fetch: "fetch", "ls-remote": "ls-remote", "merge-base": "ancestry", push: "push" }[args[0]];
    };
    const runCommand = vi.fn(async (program, args) => {
      const operation = operationOf(program, args);
      calls.push(operation);
      const fault = faults[operation]?.(calls.filter((call) => call === operation).length, state);
      if (fault === "no-effect") return { stdout: "" };
      if (fault) throw fault;
      switch (operation) {
        case "registry-read":
          if (!state.registry) throw absent();
          return { stdout: `sha256:${sha256(state.registry)}\n` };
        case "registry-raw":
          return { stdout: state.registry };
        case "registry-create":
          state.registry = manifest;
          return { stdout: "" };
        case "gc-read":
          throw Object.assign(new Error("synthetic no active GC"), { stderr: `404 ${ACTIVE_GC_NOT_FOUND_PHRASE}` });
        case "fetch":
          state.fetched = args.at(-1).startsWith("refs/tags/") ? state.tag?.object : state.production;
          return { stdout: "" };
        case "ls-remote": {
          const tag = state.tag
            ? `${state.tag.object}\trefs/tags/${release.tag}\n${state.tag.annotated ? `${state.tag.commit}\trefs/tags/${release.tag}^{}\n` : ""}`
            : "";
          return { stdout: `${state.production}\trefs/heads/production\n${tag}` };
        }
        case "fetch-head":
          return { stdout: state.fetched };
        case "local-tag-read":
          if (!state.localTag) throw exit(128);
          return { stdout: state.localTag };
        case "local-tag-type":
          return { stdout: `${state.localTagType}\n` };
        case "local-tag-commit":
          return { stdout: commit };
        case "local-tag-create":
          state.localTag = localTag;
          return { stdout: "" };
        case "local-tag-object":
          return { stdout: state.localTag };
        case "ancestry":
          return { stdout: "" };
        case "push":
          state.tag = { object: args.at(-2).split(":")[0], commit, annotated: true };
          state.production = commit;
          return { stdout: "" };
      }
      throw new Error(`unhandled synthetic command ${program} ${args.join(" ")}`);
    });
    return { state, runCommand, count: (operation) => calls.filter((call) => call === operation).length };
  }
  const applyPush = (state) => {
    state.tag = { object: localTag, commit, annotated: true };
    state.production = commit;
  };
  // Admission ancestry stays in memory, so the double's only merge-base child is publication's own ancestry check.
  const adapter = (double, { withholdToken = false, assertFresh = async () => {} } = {}) => ({
    ...markerIo(release, registryEnv, assertFresh, double.runCommand, withholdToken ? undefined : publisherToken),
    isAncestor: async () => double.state.ancestor,
  });
  const effects = ({ production, tag, registry, localTag }) => ({ production, tag, registry, localTag });
  const publish = (double, options) => publishReleaseMarker(release, adapter(double, options)).catch((error) => error);

  it("marker_attempts records every exhausted iteration", async () => {
    const cases = [
      {
        name: "three pure registry failures",
        initial: {},
        // The create never becomes visible; each response fails in a different shape.
        faults: { "registry-create": (n) => [exit(1), timedOut(), lostResponse()][n - 1] },
        operation: "registry-publication",
        attempts: records(
          ["written-absent/exit-nonzero", noGit],
          ["written-absent/timeout", noGit],
          ["written-absent/unknown", noGit],
        ),
        pushes: 0,
      },
      {
        name: "three pure Git failures",
        initial: { registry: manifest },
        faults: { push: (n) => [exit(1, pushStderr["workflow-update-permission"]), timedOut(), lostResponse()][n - 1] },
        operation: "atomic-git-publication",
        attempts: records(
          ["present/not-run", "atomic-push/workflow-update-permission/exit-nonzero/not-converged"],
          ["present/not-run", "atomic-push/unknown/timeout/not-converged"],
          ["present/not-run", "atomic-push/unknown/unknown/not-converged"],
        ),
        pushes: 3,
      },
      {
        name: "registry absent, then Git nonconvergence",
        initial: {},
        faults: {
          // The first create is not yet visible to its own read-back; the next iteration sees it.
          "registry-read": (n) => (n === 3 ? absent() : undefined),
          push: (n) => (n === 1 ? "no-effect" : exit(1, pushStderr["ruleset-refusal"])),
        },
        operation: "atomic-git-publication",
        attempts: records(
          ["written-absent/returned", noGit],
          ["present/not-run", "atomic-push/none/returned/not-converged"],
          ["present/not-run", "atomic-push/ruleset-refusal/exit-nonzero/not-converged"],
        ),
        pushes: 2,
      },
    ];
    for (const { name, initial, faults, operation, attempts, pushes } of cases) {
      const double = remote(initial, faults);
      const result = await publish(double);
      expect(result.message, name).toBe(exhausted);
      expect(result.marker, name).toMatchObject({ marker_operation: operation, marker_error: exhausted });
      // Exactly one record per iteration: a dropped earlier record or per-operation records change the string.
      expect(result.marker.marker_attempts, name).toBe(attempts.join(";"));
      expectGrammar(result.marker.marker_attempts);
      expect(double.count("push"), name).toBe(pushes);
      expect(double.state.production, name).toBe(previousCommit);
    }
  });

  it.each([
    {
      name: "local tag read failure",
      faults: { "local-tag-read": () => exit(129) },
      attempts: thrice("present/not-run", "local-tag-read/unknown/exit-nonzero/not-converged"),
      message: exhausted,
    },
    {
      name: "local tag read spawn failure",
      faults: { "local-tag-read": () => Object.assign(lostResponse(), { code: "ENOENT", syscall: "spawn git" }) },
      attempts: thrice("present/not-run", "local-tag-read/unknown/spawn-error/not-converged"),
      message: exhausted,
    },
    {
      name: "conflicting local tag",
      initial: { localTag, localTagType: "commit" },
      attempts: thrice("present/not-run", "local-tag-verify/unknown/returned/not-converged"),
      message: exhausted,
    },
    {
      name: "local tag create failure",
      faults: { "local-tag-create": () => exit(128, pushStderr["ruleset-refusal"]) },
      attempts: thrice("present/not-run", "local-tag-create/unknown/exit-nonzero/not-converged"),
      message: exhausted,
    },
    {
      name: "local tag object read killed by signal",
      faults: { "local-tag-object": () => Object.assign(lostResponse(), { code: null, signal: "SIGKILL" }) },
      attempts: thrice("present/not-run", "local-tag-read/unknown/signal/not-converged"),
      message: exhausted,
    },
    {
      name: "publication ancestry failure",
      faults: { ancestry: () => exit(1, pushStderr["lease-conflict"]) },
      attempts: thrice("present/not-run", "ancestry/unknown/exit-nonzero/not-converged"),
      message: exhausted,
    },
    ...Object.entries(pushStderr).map(([cause, stderr]) => ({
      name: `push refusal: ${cause}`,
      faults: { push: () => exit(1, stderr) },
      attempts: thrice("present/not-run", `atomic-push/${cause}/exit-nonzero/not-converged`),
      message: exhausted,
    })),
    {
      name: "push refusal as buffered stderr",
      faults: { push: () => exit(1, Buffer.from(pushStderr["workflow-update-permission"])) },
      attempts: thrice("present/not-run", "atomic-push/workflow-update-permission/exit-nonzero/not-converged"),
      message: exhausted,
    },
    {
      name: "workflow detail inside adversarial surrounding text",
      faults: {
        push: () => exit(1, `remote: Bearer ghs_SYNTHETIC0HOSTILE prefix ${workflowDetail} suffix https://x.invalid\n`),
      },
      attempts: thrice("present/not-run", "atomic-push/workflow-update-permission/exit-nonzero/not-converged"),
      message: exhausted,
    },
    {
      name: "anchored signature behind adversarial prefix",
      faults: { push: () => exit(1, `hostile ${pushStderr["ruleset-refusal"]}`) },
      attempts: thrice("present/not-run", "atomic-push/unknown/exit-nonzero/not-converged"),
      message: exhausted,
    },
    {
      name: "unmatched refusal",
      faults: { push: () => exit(1, "error: failed to push some refs to 'https://github.com/synthetic/synthetic'\n") },
      attempts: thrice("present/not-run", "atomic-push/unknown/exit-nonzero/not-converged"),
      message: exhausted,
    },
    {
      name: "merely secret-bearing refusal",
      faults: { push: () => exit(1, `remote: Authorization: Bearer ${publisherToken}\n`) },
      attempts: thrice("present/not-run", "atomic-push/unknown/exit-nonzero/not-converged"),
      message: exhausted,
    },
    {
      name: "ambiguous workflow and ruleset signatures",
      faults: { push: () => exit(1, `${pushStderr["ruleset-refusal"]}${pushStderr["workflow-update-permission"]}`) },
      attempts: thrice("present/not-run", "atomic-push/unknown/exit-nonzero/not-converged"),
      message: exhausted,
    },
    {
      name: "ambiguous lease and authentication signatures",
      faults: { push: () => exit(1, `${pushStderr["lease-conflict"]}${pushStderr["authentication-refusal"]}`) },
      attempts: thrice("present/not-run", "atomic-push/unknown/exit-nonzero/not-converged"),
      message: exhausted,
    },
    {
      name: "signatures only in message and stdout",
      faults: {
        push: () => Object.assign(exit(1), { message: workflowDetail, stdout: pushStderr["ruleset-refusal"] }),
      },
      attempts: thrice("present/not-run", "atomic-push/unknown/exit-nonzero/not-converged"),
      message: exhausted,
    },
    {
      name: "unrecognized exit and error codes",
      faults: { push: (n) => (n === 1 ? exit(300) : Object.assign(lostResponse(), { code: "ESYNTHETIC" })) },
      attempts: thrice("present/not-run", "atomic-push/unknown/unknown/not-converged"),
      message: exhausted,
    },
    {
      name: "read-back failure after a returned push",
      faults: { push: () => "no-effect", fetch: (n) => (n === 4 ? exit(128) : undefined) },
      attempts: records(["present/not-run", "authoritative-readback/unknown/exit-nonzero/unknown"]).join(";"),
      operation: "read-after-publication",
      message: "synthetic command failure",
    },
    {
      name: "read-back timeout after a classified push refusal",
      faults: {
        push: () => exit(1, pushStderr["workflow-update-permission"]),
        fetch: (n) => (n === 4 ? timedOut() : undefined),
      },
      attempts: records(["present/not-run", "authoritative-readback/unknown/timeout/unknown"]).join(";"),
      operation: "read-after-publication",
      message: "synthetic timeout",
    },
    {
      name: "read-back refusal of a moved production ref",
      faults: {
        push: (_n, state) => {
          state.production = "d".repeat(40);
          return "no-effect";
        },
      },
      attempts: records(["present/not-run", "authoritative-readback/unknown/unknown/unknown"]).join(";"),
      operation: "read-after-publication",
      message: "production ref moved",
    },
    {
      name: "final registry identity refusal after converged refs",
      faults: {
        push: (_n, state) => {
          state.registry = Buffer.from("{}");
        },
      },
      attempts: records(["unknown/not-run", "atomic-push/none/returned/complete"]).join(";"),
      operation: "registry-identity",
      message: "Captured OCI index manifest schemaVersion must be 2.",
      converged: true,
    },
    {
      name: "fixed pre-push publisher authority refusal",
      withholdToken: true,
      attempts: records(["present/not-run", "atomic-push/authentication-refusal/not-run/not-run"]).join(";"),
      message: refusal,
    },
  ])(
    "marker_attempts preserves suboperation and conservative push cause: $name",
    async ({ initial = {}, faults = {}, attempts, operation = "atomic-git-publication", message, ...rest }) => {
      const double = remote({ registry: manifest, ...initial }, faults);
      const result = await publish(double, { withholdToken: rest.withholdToken });
      // No cause grants success: every row refuses, and only an authoritative read-back ever moved the refs.
      expect(result).toBeInstanceOf(Error);
      expect(result.message).toBe(message);
      expect(result.marker).toMatchObject({ marker_updated: "false", marker_operation: operation });
      expect(result.marker.marker_attempts).toBe(attempts);
      expectGrammar(result.marker.marker_attempts);
      if (!rest.converged) expect(double.state.tag).toBeNull();
      expect(double.count("registry-create")).toBe(0);
    },
  );

  it.each([
    { state: "absent", initial: {}, creates: 1, pushes: 1, localTags: 1 },
    { state: "registry-only", initial: { registry: manifest }, creates: 0, pushes: 1, localTags: 1 },
    {
      state: "pre-existing correct index",
      initial: {
        registry: Buffer.from(
          JSON.stringify({
            schemaVersion: 2,
            mediaType: "application/vnd.oci.image.index.v1+json",
            manifests: [
              {
                mediaType: "application/vnd.oci.image.manifest.v1+json",
                digest,
                platform: { os: "linux", architecture: "amd64" },
              },
            ],
          }),
        ),
      },
      creates: 0,
      pushes: 1,
      localTags: 1,
    },
    {
      state: "partial Git: tag only",
      initial: { registry: manifest, tag: retainedTag },
      creates: 0,
      pushes: 1,
      localTags: 0,
    },
    {
      state: "partial Git: production only",
      initial: { registry: manifest, production: commit },
      creates: 0,
      pushes: 1,
      localTags: 1,
    },
    {
      state: "complete retained steady state, two later runs",
      initial: { registry: manifest, production: commit, tag: retainedTag },
      runs: 2,
      creates: 0,
      pushes: 0,
      localTags: 0,
    },
    {
      state: "lost registry response with successful read-back",
      initial: {},
      faults: {
        "registry-create": (_n, state) => {
          state.registry = manifest;
          return lostResponse();
        },
      },
      creates: 1,
      pushes: 1,
      localTags: 1,
    },
    {
      state: "lost push response with successful read-back",
      initial: { registry: manifest },
      faults: {
        push: (_n, state) => {
          applyPush(state);
          return lostResponse();
        },
      },
      creates: 0,
      pushes: 1,
      localTags: 1,
    },
    {
      state: "classified push refusal whose refs converged",
      initial: { registry: manifest },
      faults: {
        push: (_n, state) => {
          applyPush(state);
          return exit(1, pushStderr["workflow-update-permission"]);
        },
      },
      creates: 0,
      pushes: 1,
      localTags: 1,
    },
    {
      state: "convergence on iteration 2",
      initial: {},
      faults: { push: (n) => (n === 1 ? exit(1, pushStderr["lease-conflict"]) : undefined) },
      creates: 1,
      pushes: 2,
      localTags: 1,
    },
    {
      state: "convergence on iteration 3",
      initial: { registry: manifest },
      faults: { push: (n) => (n < 3 ? timedOut() : undefined) },
      creates: 0,
      pushes: 3,
      localTags: 1,
    },
    {
      state: "convergence after a registry write not yet visible",
      initial: {},
      faults: { "registry-read": (n) => (n === 3 ? absent() : undefined) },
      creates: 1,
      pushes: 1,
      localTags: 1,
    },
    {
      state: "wrong digest",
      initial: { registry: Buffer.from(JSON.stringify({ schemaVersion: 2, mediaType: "synthetic" })) },
      refusal: "is not an image index",
    },
    {
      state: "wrong platform",
      initial: {
        registry: Buffer.from(
          JSON.stringify({
            schemaVersion: 2,
            mediaType: "application/vnd.oci.image.index.v1+json",
            manifests: [
              {
                mediaType: "application/vnd.oci.image.manifest.v1+json",
                digest,
                platform: { os: "linux", architecture: "arm64" },
              },
            ],
          }),
        ),
      },
      refusal: "exactly one linux/amd64 manifest; observed 0",
    },
    {
      state: "duplicate platform member",
      initial: {
        registry: Buffer.from(
          JSON.stringify({
            schemaVersion: 2,
            mediaType: "application/vnd.oci.image.index.v1+json",
            manifests: [digest, `sha256:${"f".repeat(64)}`].map((member) => ({
              mediaType: "application/vnd.oci.image.manifest.v1+json",
              digest: member,
              platform: { os: "linux", architecture: "amd64" },
            })),
          }),
        ),
      },
      refusal: "exactly one linux/amd64 manifest; observed 2",
    },
    {
      state: "conflict: lightweight tag",
      initial: { registry: manifest, tag: { object: commit, annotated: false } },
      refusal: "conflicting release tag",
    },
    {
      state: "conflict: tag on another commit",
      initial: { tag: { ...retainedTag, commit: previousCommit } },
      refusal: "conflicting release tag",
    },
    { state: "moved", initial: { production: "d".repeat(40) }, refusal: "production ref moved" },
    { state: "failed ancestry", initial: { ancestor: false }, refusal: "production-marker-non-fast-forward" },
    {
      state: "writer conflict",
      initial: {},
      assertFresh: async () => {
        throw new Error("synthetic writer conflict");
      },
      refusal: "synthetic writer conflict",
    },
    {
      state: "unknown ref read",
      initial: {},
      faults: { fetch: () => exit(128) },
      refusal: "synthetic command failure",
    },
    {
      state: "unknown registry read",
      initial: {},
      faults: { "registry-read": () => exit(1, "ERROR: failed to authorize: 401 Unauthorized\n") },
      refusal: "registry identity unavailable",
    },
  ])(
    "publication results and effect counts are unchanged by diagnostics: $state",
    async ({ initial, faults, runs = 1, creates = 0, pushes = 0, localTags = 0, refusal: refused, assertFresh }) => {
      const double = remote(initial, faults);
      // The double replaces these fields and never mutates them, so a shallow snapshot is exact.
      const before = effects(double.state);
      for (let day = 0; day < runs; day += 1) {
        const result = await publish(double, { assertFresh });
        if (refused) {
          expect(result).toBeInstanceOf(Error);
          expect(result.message).toContain(refused);
          expectGrammar(result.marker.marker_attempts);
          expect(effects(double.state)).toEqual(before);
        } else {
          // Today's exact success object: no marker_attempts or other diagnostic on any success.
          expect(result).toEqual(success);
          expect(double.state).toMatchObject({ production: commit, tag: { commit, annotated: true } });
        }
      }
      expect(double.count("registry-create")).toBe(creates);
      expect(double.count("push")).toBe(pushes);
      expect(double.count("local-tag-create")).toBe(localTags);
    },
  );

  it("marker_attempts carries no error text", async () => {
    // Synthetic secrets in every error field a child can carry, with bearer, URL, command and signature context.
    const sentinel = "Zq7Xv3Kp9Wm2Jt5R";
    const hostile = `Authorization: Bearer ghs_${sentinel} https://x-access-token:${sentinel}@github.com/synthetic.git git push --force-with-lease origin ${sentinel}`;
    const hostileError = (code, signature = "") =>
      Object.assign(new Error(`Command failed: ${hostile}`), {
        code,
        stdout: hostile,
        stderr: `${hostile}\n${hostile} ${signature}\n`,
        body: hostile,
      });
    const scenarios = [
      {
        name: "exhausted mixed history",
        faults: {
          "registry-create": (_n, state) => {
            state.registry = manifest;
            return hostileError(1, workflowDetail);
          },
          "registry-read": (n) => (n === 3 ? absent() : undefined),
          "local-tag-create": (n) => (n === 1 ? hostileError(128, workflowDetail) : undefined),
          push: () => hostileError(1, workflowDetail),
        },
        attempts: records(
          ["written-absent/exit-nonzero", noGit],
          ["present/not-run", "local-tag-create/unknown/exit-nonzero/not-converged"],
          ["present/not-run", "atomic-push/workflow-update-permission/exit-nonzero/not-converged"],
        ).join(";"),
      },
      {
        name: "exhausted ambiguous refusals",
        initial: { registry: manifest },
        faults: { push: () => hostileError(1, `${workflowDetail}\n${pushStderr["ruleset-refusal"]}`) },
        attempts: thrice("present/not-run", "atomic-push/unknown/exit-nonzero/not-converged"),
      },
      {
        name: "read-back failure",
        initial: { registry: manifest },
        faults: {
          push: () => hostileError(1, workflowDetail),
          fetch: (n) =>
            n === 4 ? Object.assign(hostileError(128), { message: "synthetic command failure" }) : undefined,
        },
        attempts: records(["present/not-run", "authoritative-readback/unknown/exit-nonzero/unknown"]).join(";"),
      },
    ];
    const root = await mkdtemp(join(tmpdir(), "marker-attempts-output-"));
    try {
      for (const { name, initial = {}, faults, attempts } of scenarios) {
        const result = await publish(remote(initial, faults));
        expect(result.marker.marker_attempts, name).toBe(attempts);
        const outputPath = join(root, "output.txt");
        const summaryPath = join(root, "summary.md");
        await writeFile(outputPath, "");
        await writeFile(summaryPath, "");
        await writeMarkerOutput(result.marker, { GITHUB_OUTPUT: outputPath, GITHUB_STEP_SUMMARY: summaryPath });
        const serialized = [await readFile(outputPath, "utf8"), await readFile(summaryPath, "utf8")];
        expect(serialized[0].split("\n"), name).toContain(`marker_attempts=${attempts}`);
        const surfaces = [result.message, ...Object.values(result.marker), ...serialized];
        for (const surface of surfaces) {
          for (const forbidden of [
            "Bearer",
            "ghs_",
            "x-access-token",
            "https://",
            "--force-with-lease",
            sha256(sentinel),
          ])
            expect(surface, name).not.toContain(forbidden);
          for (let start = 0; start + 4 <= sentinel.length; start += 1)
            expect(surface, name).not.toContain(sentinel.slice(start, start + 4));
        }
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it.each([
    { caller: "publish", publishThrough: (io) => publishReleaseMarker(release, io) },
    { caller: "reconcile", publishThrough: (io) => reconcileReleaseMarker({ ...release, attempt: 2 }, io) },
    {
      caller: "marker-only",
      publishThrough: (io) => reconcileMarkerOnly({ ...release, resultingHeadRevision: 21 }, io),
    },
  ])("every publisher caller surfaces marker_attempts on exhaustion: $caller", async ({ caller, publishThrough }) => {
    const history = syntheticTransition().observedHistory;
    const double = remote({ registry: manifest }, { push: () => exit(1, pushStderr["workflow-update-permission"]) });
    const io = {
      ...adapter(double),
      readHistory: vi.fn(async () => structuredClone(history)),
      readValues: vi.fn(async () => ({ global: { image: { tag: commit } } })),
      readAuthority: vi.fn(async () => syntheticTransition()),
      assertWriters: vi.fn(async () => {}),
      capture: vi.fn(async () => ({ preDeployHistory: structuredClone(history) })),
    };
    const result = await publishThrough(io).catch((error) => error);
    expect(result.message).toBe(exhausted);
    expect(result.marker).toMatchObject({
      marker_updated: "false",
      marker_phase: "publication",
      marker_operation: "atomic-git-publication",
      marker_attempts: thrice("present/not-run", "atomic-push/workflow-update-permission/exit-nonzero/not-converged"),
    });
    expect(double.count("push")).toBe(3);
    // The recovery callers reach the shared publisher only through their own freshness and capture checks.
    if (caller !== "publish") expect(io.capture).toHaveBeenCalled();
  });
});

describe("production workflow marker recovery wiring", () => {
  const workflow = readFileSync(new URL("../.github/workflows/platform-production.yml", import.meta.url), "utf8");
  const production = workflow.slice(workflow.indexOf("  deploy-production:"));
  it("uses the shared marker implementation before capture and for normal publication", () => {
    expect(production).toContain("node ./scripts/production-release-marker.mjs reconcile");
    expect(production.indexOf("production-release-marker.mjs reconcile")).toBeLessThan(
      production.indexOf("production-rollback-target.mjs capture"),
    );
    expect(production).toContain("node ./scripts/production-release-marker.mjs publish");
    expect(production).not.toContain("release-$(date -u +%Y%m%d%H%M%S)");
  });
  it("retains missing durable identity before artifact upload and writes the real successful-attempt handoff", () => {
    expect(production.indexOf("production-release-marker.mjs retain-identity")).toBeGreaterThan(
      production.indexOf("verify-deployment-transition"),
    );
    expect(production.indexOf("production-release-marker.mjs retain-identity")).toBeLessThan(
      production.indexOf("- name: Upload production Kubernetes deployment transition"),
    );
    expect(production).toContain("if: steps.production_marker.outputs.marker_updated == 'true'");
    expect(production).toContain('--producer-run-attempt "${{ github.run_attempt }}"');
  });
  it("keeps the runbook's unlock order in agreement with the marker-only lock refusal", () => {
    const runbook = readFileSync(new URL("../docs/runbooks/doks-platform-operations.md", import.meta.url), "utf8");
    const section = (heading) => {
      const start = runbook.indexOf(`\n${heading}\n`);
      expect(start).toBeGreaterThan(-1);
      const next = runbook.slice(start + heading.length + 2).search(/\n#{2,3} /);
      return next === -1 ? runbook.slice(start) : runbook.slice(start, start + heading.length + 2 + next);
    };
    // The workflow gives marker-only recovery no emergency input, so nothing can lift the refusal but an unlock.
    const admission = workflow.slice(
      workflow.indexOf("- name: Validate marker-only admission"),
      workflow.indexOf("node ./scripts/production-release-marker.mjs marker-only"),
    );
    expect(admission).toContain('[ "$EMERGENCY_RELEASE" = false ] && [ -z "$EMERGENCY_REFERENCE" ]');
    expect(admission).not.toContain("EMERGENCY_RELEASE_BYPASS");

    const underLock = section("### Under A Production Release Lock");
    expect(underLock).toContain("`production release lock refused source`");
    expect(underLock).toContain("no reference bypasses the refusal");
    expect(underLock).toContain("make Helm match the marker");
    expect(underLock).toContain("marker-only recovery is the first production write after it");

    const unlock = section("### 5. Verify, Reconcile, And Unlock");
    expect(unlock).toContain("The marker cannot be published while the lock is active");
    expect(unlock).toContain("the unlock comes first and [marker-only recovery]");
    expect(unlock).toContain("Do not unlock in any other state.");
    // The old order asked for a marker that the lock itself kept from moving.
    expect(unlock).not.toContain("and the production marker accurately names the served commit.");
    // A running release makes the recovery wait in the shared concurrency group; it does not make it refuse.
    expect(unlock).not.toContain("marker-only recovery refuses while that run is still a production writer");
    expect(unlock).toContain("check that its `Reconcile Production Marker Only` job started");
    expect(workflow).toContain("name: Reconcile Production Marker Only");
    const waiting = section("### Verified Release, Marker Not Published");
    expect(waiting).toContain("the recovery waits and starts when that release ends");
    expect(waiting).toContain("check that its `Reconcile Production Marker Only` job started");

    const rollbackNotRecorded = section("### Rollback Not Recorded As Skipped");
    expect(rollbackNotRecorded).toContain("`unverified authority step: Roll back production Kubernetes release`");
    expect(rollbackNotRecorded).toContain("File it by hand");
  });
});
