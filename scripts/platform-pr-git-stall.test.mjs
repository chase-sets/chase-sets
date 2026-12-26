import { execFile } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parse } from "yaml";

const workflow = parse(readFileSync(".github/workflows/platform-pr.yml", "utf8"));
const cleanups = [];

afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

/** A git server that accepts the request and then sends nothing, as the hosted runners saw. */
async function stalledServer() {
  const server = createServer(() => {});
  cleanups.push(() => {
    server.closeAllConnections();
    server.close();
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${server.address().port}/repository.git`;
}

function git(args, options) {
  return new Promise((resolve) => {
    execFile("git", args, options, (error, _stdout, stderr) => resolve({ error, stderr }));
  });
}

describe("Platform PR git stall limit", () => {
  it("makes a fetch that receives nothing fail, so that checkout can retry it", async () => {
    const url = await stalledServer();
    const cwd = mkdtempSync(path.join(tmpdir(), "platform-pr-git-stall-"));
    cleanups.push(() => rmSync(cwd, { recursive: true, force: true }));
    await git(["init", "--quiet"], { cwd });

    // The workflow's own variables; only the wait is shortened for the test.
    const env = {
      ...process.env,
      ...workflow.env,
      GIT_HTTP_LOW_SPEED_TIME: "2",
      GIT_TERMINAL_PROMPT: "0",
      LC_ALL: "C",
    };
    const result = await git(["fetch", "--no-tags", url, "main"], { cwd, env });

    expect(result.error?.code).toBe(128);
    expect(result.stderr).toContain("Operation too slow");
  }, 30_000);

  it("leaves room for all three checkout attempts inside the shortest job that checks out", () => {
    const checkoutJobs = Object.values(workflow.jobs).filter((job) =>
      job.steps?.some((step) => step.uses?.startsWith("actions/checkout@")),
    );
    // A matrix job writes its timeout as an expression, such as `group == 'api' && 30 || 45`.
    const timeouts = checkoutJobs.map((job) =>
      String(job["timeout-minutes"])
        .match(/\b\d+\b/g)
        .map(Number),
    );
    const shortestJobSeconds = Math.min(...timeouts.flat()) * 60;
    // actions/checkout tries a fetch three times and waits up to 20 seconds before each retry.
    const worstCaseSeconds = 3 * Number(workflow.env.GIT_HTTP_LOW_SPEED_TIME) + 2 * 20;

    expect(checkoutJobs.length).toBeGreaterThan(10);
    expect(worstCaseSeconds).toBeLessThanOrEqual(shortestJobSeconds / 2);
  });

  it("is not overridden by a job or a step", () => {
    for (const job of Object.values(workflow.jobs)) {
      for (const env of [job.env, ...(job.steps ?? []).map((step) => step.env)]) {
        expect(Object.keys(env ?? {}).filter((name) => name.startsWith("GIT_HTTP_LOW_SPEED_"))).toEqual([]);
      }
    }
  });
});
