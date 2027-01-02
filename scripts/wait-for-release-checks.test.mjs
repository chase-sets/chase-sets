import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { parse } from "yaml";
import { afterEach, describe, expect, it } from "vitest";
import { apiLimit } from "./github-api-limit.mjs";
import { waitForReleaseChecks } from "./wait-for-release-checks.mjs";

const commit = "a".repeat(40);
const release = { repository: "chase-sets/chase-sets", commit };
const run = (overrides) => ({
  name: "PR Required",
  status: "completed",
  conclusion: "success",
  html_url: "https://example.test/required",
  ...overrides,
});

function harness(...reads) {
  let clock = 0;
  const lines = [];
  const waits = [];
  const requests = [];
  return {
    lines,
    waits,
    requests,
    readCheckRuns: (repository, sha) => {
      requests.push([repository, sha]);
      const result = reads[Math.min(requests.length, reads.length) - 1];
      if (result instanceof Error) throw result;
      return result;
    },
    sleep: async (milliseconds) => {
      waits.push(milliseconds);
      clock += milliseconds;
    },
    now: () => clock,
    log: (line) => lines.push(line),
  };
}

describe("wait for release checks", () => {
  it("passes at once when the required check succeeded", async () => {
    const seams = harness([run()]);
    await waitForReleaseChecks(release, seams);
    expect(seams.requests).toEqual([["chase-sets/chase-sets", commit]]);
    expect(seams.waits).toEqual([]);
    expect(seams.lines).toEqual(["Validated PR Required: https://example.test/required"]);
  });

  it("accepts one success beside a failed or cancelled run of the same check", async () => {
    for (const conclusion of ["failure", "cancelled"]) {
      await waitForReleaseChecks(release, harness([run({ conclusion }), run()]));
    }
  });

  it("refuses at once when the check finished without success", async () => {
    for (const conclusion of ["failure", "cancelled", "skipped", "neutral", "timed_out"]) {
      const seams = harness([run({ conclusion, html_url: "https://example.test/bad" })]);
      await expect(waitForReleaseChecks(release, seams)).rejects.toThrow(
        `Release commit ${commit} has a completed non-success 'PR Required' check: https://example.test/bad`,
      );
      expect(seams.waits).toEqual([]);
    }
  });

  it("waits 30 seconds at a time while the check is missing or running, and ignores other checks", async () => {
    const seams = harness(
      [run({ name: "Unit Tests" }), run({ name: "PR Required (old)", conclusion: "failure" })],
      [run({ status: "in_progress", conclusion: null })],
      [run()],
    );
    await waitForReleaseChecks(release, seams);
    expect(seams.waits).toEqual([30_000, 30_000]);
  });

  it("refuses after 30 minutes without a finished check", async () => {
    const seams = harness([]);
    await expect(waitForReleaseChecks(release, seams)).rejects.toThrow(
      `Timed out waiting for 'PR Required' on ${commit}.`,
    );
    expect(seams.waits).toHaveLength(60);
  });

  it("waits for GitHub's API limit, and still gives the check its 30 minutes", async () => {
    const seams = harness(new Error("HTTP 403"), []);
    let limited = true;
    const limit = apiLimit({
      ...seams,
      limitMs: 91 * 60_000,
      env: { GH_TOKEN: "synthetic" },
      fetch: async () => {
        const answer = Response.json({ resources: { core: { remaining: limited ? 0 : 5000, reset: 3_000 } } });
        limited = false;
        return answer;
      },
    });
    await expect(waitForReleaseChecks(release, { ...seams, limit })).rejects.toThrow("Timed out waiting");
    expect(seams.waits).toEqual([3_005_000, ...Array(60).fill(30_000)]);
  });

  it("refuses when the checks cannot be read", async () => {
    const seams = harness(new Error("HTTP 502"));
    await expect(waitForReleaseChecks(release, seams)).rejects.toThrow("HTTP 502");
    expect(seams.requests).toHaveLength(1);
  });

  it("refuses a missing or shortened commit and a malformed repository before reading", async () => {
    for (const input of [
      { ...release, commit: null },
      { ...release, commit: "abc1234" },
      { ...release, commit: "main" },
      { ...release, repository: null },
      { ...release, repository: "chase-sets" },
    ]) {
      const seams = harness([run()]);
      await expect(waitForReleaseChecks(input, seams)).rejects.toThrow(/is required\.$/);
      expect(seams.requests).toEqual([]);
    }
  });
});

describe("release check step", () => {
  const steps = [
    ["platform-production.yml", "resolve-release"],
    ["platform-staging-reset.yml", "reset-staging"],
  ].map(([file, job]) => {
    const workflow = parse(readFileSync(path.resolve(".github/workflows", file), "utf8"));
    return { file, steps: workflow.jobs[job].steps };
  });

  it.each(steps)("waits for the resolved release commit in $file", ({ steps: jobSteps }) => {
    const index = jobSteps.findIndex((step) => step.name === "Validate release checks");
    const step = jobSteps[index];
    expect(step.if).toBeUndefined();
    expect(step["continue-on-error"]).toBeUndefined();
    expect(step.env.GH_TOKEN).toBe("${{ github.token }}");
    expect(step.run).toBe(
      'node ./scripts/wait-for-release-checks.mjs --release-commit "${{ steps.release.outputs.release_commit }}"',
    );
    expect(jobSteps.findIndex((candidate) => candidate.uses?.startsWith("actions/checkout@"))).toBeLessThan(index);
    expect(jobSteps.findIndex((candidate) => candidate.id === "release")).toBeLessThan(index);
  });
});

describe.skipIf(process.platform === "win32")("release check command", () => {
  const directories = [];
  afterEach(() => directories.splice(0).forEach((directory) => rmSync(directory, { recursive: true })));

  function runCommand(gh, { throughSymlink = false } = {}) {
    const directory = mkdtempSync(path.join(tmpdir(), "release-checks-"));
    directories.push(directory);
    writeFileSync(path.join(directory, "gh"), `#!/bin/sh\n${gh}\n`);
    chmodSync(path.join(directory, "gh"), 0o755);
    let script = "scripts/wait-for-release-checks.mjs";
    if (throughSymlink) {
      symlinkSync(process.cwd(), path.join(directory, "repository"));
      script = path.join(directory, "repository", script);
    }
    return spawnSync(process.execPath, [script, "--release-commit", commit], {
      encoding: "utf8",
      env: {
        PATH: `${directory}:${process.env.PATH}`,
        GITHUB_REPOSITORY: "chase-sets/chase-sets",
        GITHUB_API_URL: "http://127.0.0.1:1",
      },
    });
  }

  it("reads every page and exits 0 on success", () => {
    const result = runCommand(
      `[ "$1 $2 $3" = "api --paginate repos/chase-sets/chase-sets/commits/${commit}/check-runs?per_page=100" ] || exit 9
[ "$4 $5" = "--jq .check_runs[] | {name, status, conclusion, html_url} | tojson" ] || exit 9
echo '${JSON.stringify(run({ name: "Unit Tests" }))}'
echo '${JSON.stringify(run())}'`,
    );
    expect(result.stderr).toBe("");
    expect(result.stdout).toBe("Validated PR Required: https://example.test/required\n");
    expect(result.status).toBe(0);
  });

  it("exits 1 when the check failed or GitHub cannot be read", () => {
    const failed = runCommand(`echo '${JSON.stringify(run({ conclusion: "failure" }))}'`);
    expect(failed.status).toBe(1);
    expect(failed.stderr).toContain("completed non-success 'PR Required' check");
    expect(runCommand("exit 1").status).toBe(1);
  });

  it("still checks the commit when started through a symlink", () => {
    expect(runCommand("exit 1", { throughSymlink: true }).status).toBe(1);
  });
});
