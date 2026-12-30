import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { parse } from "yaml";
import { resolveCiMetadata, resolveReleaseMetadata } from "./release-health-metadata.mjs";

const script = fileURLToPath(new URL("./release-health-metadata.mjs", import.meta.url));
const bash =
  process.platform === "win32"
    ? resolve(execFileSync("git", ["--exec-path"], { encoding: "utf8" }).trim(), "../../../bin/bash.exe")
    : "bash";
const queuedAt = "2026-12-01T10:00:00Z";
const releasedAt = "2026-12-01T10:20:00+00:00";
const roots = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function git(cwd, args, date) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, ...(date && { GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date }) },
  }).trim();
}

// A real origin whose production marker is one release behind the released commit.
function repository({ marker = "behind" } = {}) {
  const root = mkdtempSync(join(tmpdir(), "release-metadata-"));
  roots.push(root);
  const origin = join(root, "origin.git");
  const cwd = join(root, "checkout");
  git(root, ["init", "--quiet", "--bare", origin]);
  git(root, ["init", "--quiet", "--initial-branch=main", cwd]);
  git(cwd, ["config", "user.name", "Synthetic"]);
  git(cwd, ["config", "user.email", "synthetic@example.invalid"]);
  git(cwd, ["remote", "add", "origin", origin]);
  const commit = (message, date) => {
    git(cwd, ["commit", "--quiet", "--allow-empty", "-m", message], date);
    return git(cwd, ["rev-parse", "HEAD"]);
  };
  const deployed = commit("deployed", "2026-12-01T10:00:00+00:00");
  commit("skipped", "2026-12-01T10:10:00+00:00");
  const releaseCommit = commit("released", releasedAt);
  const ahead = commit("newer", "2026-12-01T10:30:00+00:00");
  if (marker !== "missing")
    git(cwd, ["push", "--quiet", "origin", `${marker === "ahead" ? ahead : deployed}:refs/heads/production`]);
  return { cwd, origin, releaseCommit };
}

function outputs(text) {
  expect(text.endsWith("\n")).toBe(true);
  return Object.fromEntries(
    text
      .trimEnd()
      .split("\n")
      .map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]),
  );
}

async function release(repo, collect) {
  const warnings = [];
  const text = await resolveReleaseMetadata(
    { releaseCommit: repo.releaseCommit, sourceWorkflowCreatedAt: queuedAt },
    {
      collect,
      git: (args) => git(repo.cwd, args),
      now: () => new Date("2026-12-01T11:00:00.789Z"),
      warn: (message) => warnings.push(message),
    },
  );
  return { values: outputs(text), warnings };
}

const refused = async () => {
  throw new Error("refused");
};

describe("release metadata", () => {
  it("records the resolved pull request beside the drift from the freshly fetched production marker", async () => {
    const { values, warnings } = await release(repository(), async () => ({
      pullRequestNumber: 42,
      queueQueuedAt: queuedAt,
      queueBatchSize: 2,
      mergeSha: "b".repeat(40),
    }));
    expect(warnings).toEqual([]);
    expect(values).toMatchObject({
      pr_number: "42",
      queue_batch_size: "2",
      merge_sha: "b".repeat(40),
      completed_at: "2026-12-01T11:00:00Z",
      drift_commits: "2",
      drift_seconds: "1200",
    });
    expect(Date.parse(values.committed_at)).toBe(Date.parse(releasedAt));
  });

  it("records deterministic fallbacks for every output when GitHub cannot answer", async () => {
    const repo = repository();
    const { values, warnings } = await release(repo, refused);
    expect(warnings).toEqual([
      "refused",
      "GitHub release-health metadata was unavailable; writing deterministic fallbacks.",
    ]);
    expect(values).toEqual({
      pr_number: "",
      pr_opened_at: "",
      pr_ready_for_review_at: "",
      pr_approved_at: "",
      queue_queued_at: queuedAt,
      queue_merge_group_started_at: "",
      queue_merged_at: values.committed_at,
      queue_dequeued_at: "",
      queue_failure_reason: "",
      queue_batch_size: "1",
      merge_sha: repo.releaseCommit,
      completed_at: "2026-12-01T11:00:00Z",
      committed_at: values.committed_at,
      drift_commits: "2",
      drift_seconds: "1200",
    });
  });

  it("keeps each value on its own output line", async () => {
    const { values } = await release(repository(), async () => ({
      queueFailureReason: "removed\r\nmerge_sha=forged",
      mergeSha: "b".repeat(40),
    }));
    expect(values).toMatchObject({ queue_failure_reason: "removed merge_sha=forged", merge_sha: "b".repeat(40) });
  });

  it.each(["missing", "ahead"])("reports no drift when the production marker is %s", async (marker) => {
    const { values } = await release(repository({ marker }), refused);
    expect(values).toMatchObject({ drift_commits: "0", drift_seconds: "0" });
  });

  it("keeps the last fetched marker when origin is unreachable", async () => {
    const repo = repository();
    git(repo.cwd, ["fetch", "--quiet", "origin", "production"]);
    rmSync(repo.origin, { recursive: true, force: true });
    const { values } = await release(repo, refused);
    expect(values).toMatchObject({ drift_commits: "2", drift_seconds: "1200" });
  });

  it("reads the production branch when tags share its name", async () => {
    const repo = repository();
    git(repo.cwd, ["push", "--quiet", "origin", `${repo.releaseCommit}:refs/tags/production`]);
    git(repo.cwd, ["tag", "origin/production", repo.releaseCommit]);
    const { values } = await release(repo, refused);
    expect(values).toMatchObject({ drift_commits: "2", drift_seconds: "1200" });
  });

  it("fails instead of recording a release commit it cannot read", async () => {
    await expect(release({ ...repository(), releaseCommit: "a".repeat(40) }, refused)).rejects.toThrow();
  });

  it("resolves the pull request when it runs as the release job's command", () => {
    const repo = repository();
    // Only the network is replaced, so the command's own module graph has to load.
    const network = `globalThis.fetch = async (input) => {
      const path = new URL(input).pathname;
      const pull = { id: 1, number: 42, draft: false, created_at: "${queuedAt}", merged_at: "${queuedAt}" };
      if (path.endsWith("/commits/${repo.releaseCommit}/pulls")) return Response.json([pull]);
      if (path.endsWith("/pulls/42")) return Response.json(pull);
      if (path.endsWith("/actions/runs")) return Response.json({ total_count: 0, workflow_runs: [] });
      return Response.json([]);
    };`;
    const result = spawnSync(
      process.execPath,
      [
        "--import",
        `data:text/javascript,${encodeURIComponent(network)}`,
        script,
        "release",
        "--release-commit",
        repo.releaseCommit,
      ],
      {
        cwd: repo.cwd,
        encoding: "utf8",
        env: { ...process.env, GITHUB_REPOSITORY: "synthetic/repository", SOURCE_WORKFLOW_CREATED_AT: queuedAt },
      },
    );
    expect(result.status, result.stderr).toBe(0);
    expect(outputs(result.stdout)).toMatchObject({
      pr_number: "42",
      pr_opened_at: queuedAt,
      queue_merged_at: queuedAt,
      merge_sha: repo.releaseCommit,
      drift_commits: "2",
    });
  });
});

describe("CI metadata", () => {
  it("records retries, and zeros when GitHub cannot answer", async () => {
    const topFlakyJobs = [{ name: "Platform PR", retryCount: 1, flakyFailureCount: 1 }];
    const resolved = await resolveCiMetadata(
      {},
      { warn: () => {}, collect: async () => ({ retryCount: 1, flakyFailureCount: 1, topFlakyJobs }) },
    );
    expect(outputs(resolved)).toEqual({
      ci_retry_count: "1",
      ci_flaky_failure_count: "1",
      ci_top_flaky_jobs: JSON.stringify(topFlakyJobs),
    });
    expect(outputs(await resolveCiMetadata({}, { warn: () => {}, collect: refused }))).toEqual({
      ci_retry_count: "0",
      ci_flaky_failure_count: "0",
      ci_top_flaky_jobs: "[]",
    });
  });
});

describe("release workflow", () => {
  const workflow = parse(
    readFileSync(new URL("../.github/workflows/platform-production.yml", import.meta.url), "utf8"),
  );

  const jobs = ["record-staging-release-health", "deploy-production"];
  const step = (job, id) => workflow.jobs[job].steps.find((entry) => entry.id === id);
  const sections = [
    ["release", "release_health_metadata"],
    ["ci", "ci_metadata"],
  ];
  const releaseCommit = "a".repeat(40);

  function runStep(job, id, { withScript }) {
    const cwd = mkdtempSync(join(tmpdir(), "release-metadata-step-"));
    roots.push(cwd);
    if (withScript) {
      mkdirSync(join(cwd, "scripts"));
      writeFileSync(
        join(cwd, "scripts/release-health-metadata.mjs"),
        "process.stdout.write(`arguments=${JSON.stringify(process.argv.slice(2))}\\n`);",
      );
    }
    writeFileSync(join(cwd, "output"), "");
    const source = step(job, id).run.replaceAll("${{ needs.resolve-release.outputs.release_commit }}", releaseCommit);
    const result = spawnSync(bash, ["--noprofile", "--norc", "-e", "-o", "pipefail", "-c", source], {
      cwd,
      encoding: "utf8",
      env: { ...process.env, GITHUB_OUTPUT: "output" },
    });
    return { ...result, output: readFileSync(join(cwd, "output"), "utf8") };
  }

  it.each(jobs)("resolves both sections in %s", (job) => {
    for (const [section, id] of sections) {
      const result = runStep(job, id, { withScript: true });
      expect(result.status, result.stderr).toBe(0);
      expect(result.output).toBe(`arguments=${JSON.stringify([section, "--release-commit", releaseCommit])}\n`);
    }
    expect(step(job, "release_health_metadata").env.SOURCE_WORKFLOW_CREATED_AT).toBe(
      "${{ needs.resolve-release.outputs.dispatch_created_at }}",
    );
  });

  // The workflow comes from the dispatched ref, the scripts from the release commit.
  it.each(jobs)("does not fail %s when it releases a commit older than the script", (job) => {
    for (const [, id] of sections) {
      const result = runStep(job, id, { withScript: false });
      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout).toContain("Release commit predates release-health-metadata.mjs");
      expect(result.output).toBe("");
    }
  });

  it.each([[["release"]], [["other", "--release-commit", "a".repeat(40)]], [["ci", "--release-commit", "main"]]])(
    "refuses unusable arguments without writing an output: %j",
    (args) => {
      const result = spawnSync(process.execPath, [script, ...args], { encoding: "utf8" });
      expect(result.status).toBe(2);
      expect(result.stdout).toBe("");
    },
  );
});
