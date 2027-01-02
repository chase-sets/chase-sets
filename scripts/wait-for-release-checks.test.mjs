import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { parse } from "yaml";
import { afterEach, describe, expect, it } from "vitest";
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
    readCheckRuns: async (repository, sha) => {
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

  it("gives the check its 30 minutes on top of a wait for GitHub's API limit", async () => {
    const seams = harness([]);
    const { readCheckRuns } = seams;
    seams.readCheckRuns = async (repository, sha, limit) => {
      if (seams.requests.length === 0)
        await limit(new Response("{}", { status: 403, headers: { "retry-after": "1195" } }));
      return readCheckRuns(repository, sha);
    };
    await expect(waitForReleaseChecks({ ...release, waitForApiLimit: true }, seams)).rejects.toThrow("Timed out");
    expect(seams.waits).toEqual([1_200_000, ...Array(60).fill(30_000)]);
  });

  it("counts a slow read as part of the 30 minutes", async () => {
    const seams = harness([]);
    const { readCheckRuns } = seams;
    seams.readCheckRuns = async (...request) => {
      if (seams.requests.length === 0) await seams.sleep(1_200_000);
      return readCheckRuns(...request);
    };
    await expect(waitForReleaseChecks({ ...release, waitForApiLimit: true }, seams)).rejects.toThrow("Timed out");
    expect(seams.waits).toEqual([1_200_000, ...Array(20).fill(30_000)]);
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
    ["platform-production.yml", "resolve-release", " --wait-for-api-limit"],
    ["platform-staging-reset.yml", "reset-staging", ""],
  ].map(([file, job, limit]) => {
    const workflow = parse(readFileSync(path.resolve(".github/workflows", file), "utf8"));
    return { file, limit, steps: workflow.jobs[job].steps };
  });

  it.each(steps)("waits for the resolved release commit in $file", ({ limit, steps: jobSteps }) => {
    const index = jobSteps.findIndex((step) => step.name === "Validate release checks");
    const step = jobSteps[index];
    expect(step.if).toBeUndefined();
    expect(step["continue-on-error"]).toBeUndefined();
    expect(step.env.GH_TOKEN).toBe("${{ github.token }}");
    expect(step.run).toBe(
      `node ./scripts/wait-for-release-checks.mjs --release-commit "\${{ steps.release.outputs.release_commit }}"${limit}`,
    );
    expect(jobSteps.findIndex((candidate) => candidate.uses?.startsWith("actions/checkout@"))).toBeLessThan(index);
    expect(jobSteps.findIndex((candidate) => candidate.id === "release")).toBeLessThan(index);
  });
});

describe.skipIf(process.platform === "win32")("release check command", () => {
  const directories = [];
  afterEach(() => directories.splice(0).forEach((directory) => rmSync(directory, { recursive: true })));

  /** Runs the command against a server that gives these answers in turn, and then the last one again. */
  async function runCommand(answers, { throughSymlink = false, options = [] } = {}) {
    const requests = [];
    const server = createServer((request, response) => {
      requests.push([request.url, request.headers.authorization]);
      const [status, body, headers] = answers[Math.min(requests.length, answers.length) - 1];
      response.writeHead(status, headers).end(JSON.stringify(body));
    }).listen(0, "127.0.0.1");
    await once(server, "listening");
    let script = "scripts/wait-for-release-checks.mjs";
    if (throughSymlink) {
      const directory = mkdtempSync(path.join(tmpdir(), "release-checks-"));
      directories.push(directory);
      symlinkSync(process.cwd(), path.join(directory, "repository"));
      script = path.join(directory, "repository", script);
    }
    try {
      const child = spawn(process.execPath, [script, "--release-commit", commit, ...options], {
        env: {
          PATH: process.env.PATH,
          GH_TOKEN: "synthetic",
          GITHUB_API_URL: `http://127.0.0.1:${server.address().port}`,
          GITHUB_REPOSITORY: "chase-sets/chase-sets",
        },
      });
      let [stdout, stderr] = ["", ""];
      child.stdout.on("data", (chunk) => (stdout += chunk));
      child.stderr.on("data", (chunk) => (stderr += chunk));
      const [status] = await once(child, "close");
      return { status, stdout, stderr, requests };
    } finally {
      server.close();
    }
  }
  const page = (total, ...runs) => [200, { total_count: total, check_runs: runs }];
  const request = (number) => [
    `/repos/chase-sets/chase-sets/commits/${commit}/check-runs?per_page=100&page=${number}`,
    "Bearer synthetic",
  ];

  it("reads every page and exits 0 on success", async () => {
    expect(await runCommand([page(2, run({ name: "Unit Tests" })), page(2, run())])).toEqual({
      status: 0,
      stdout: "Validated PR Required: https://example.test/required\n",
      stderr: "",
      requests: [request(1), request(2)],
    });
  });

  it("asks again after a refusal by GitHub's API limit only when it is told to", async () => {
    const limited = [403, {}, { "x-ratelimit-remaining": "0", "x-ratelimit-reset": "1" }];
    const answers = [limited, page(1, run())];
    expect(await runCommand(answers)).toMatchObject({ status: 1, requests: [request(1)] });
    const waited = await runCommand(answers, { options: ["--wait-for-api-limit"] });
    expect(waited).toMatchObject({ status: 0, requests: [request(1), request(1)] });
  }, 30_000);

  it("exits 1 when the check failed or GitHub cannot be read", async () => {
    const failed = await runCommand([page(1, run({ conclusion: "failure" }))]);
    expect(failed.status).toBe(1);
    expect(failed.stderr).toContain("completed non-success 'PR Required' check");
    expect(await runCommand([[403, {}]])).toMatchObject({ status: 1, requests: [request(1)] });
  });

  it("still checks the commit when started through a symlink", async () => {
    expect((await runCommand([[500, {}]], { throughSymlink: true })).status).toBe(1);
  });
});
