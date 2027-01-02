import { spawn } from "node:child_process";
import { once } from "node:events";
import { readdirSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { parse } from "yaml";
import { main, OPERATOR_RELEASE_WORKFLOWS, waitForOperatorRelease } from "./wait-for-operator-release.mjs";

const MINUTE = 60_000;
const automatic = {
  id: 1,
  html_url: "https://example.test/runs/1",
  triggering_actor: { login: "github-actions[bot]" },
};
const operator = { id: 2, html_url: "https://example.test/runs/2", triggering_actor: { login: "operator" } };
const workflowsUrl = new URL("../.github/workflows/", import.meta.url);
const workflow = (name) => parse(readFileSync(new URL(name, workflowsUrl), "utf8"));

// "at" answers a read from the simulated time: listings keyed by "<workflow> <status>", the seen run by "run".
function simulate(at, options = {}) {
  const reads = [];
  const sleeps = [];
  const logs = [];
  let clock = 0;
  const read = async (path) => {
    reads.push(path);
    const state = at(clock);
    if (state instanceof Error) throw state;
    const listing = path.match(
      /^repos\/example\/project\/actions\/workflows\/([^/]+)\/runs\?status=(\w+)&per_page=100$/,
    );
    if (!listing) {
      expect(path).toBe(`repos/example/project/actions/runs/${operator.id}`);
      if (state.run instanceof Error) throw state.run;
      return { status: state.run };
    }
    const runs = state[`${listing[1]} ${listing[2]}`] ?? [];
    if (runs instanceof Error) throw runs;
    return { workflow_runs: runs };
  };
  return {
    reads,
    sleeps,
    logs,
    elapsed: () => clock,
    options: {
      repository: "example/project",
      read,
      now: () => clock,
      sleep: async (ms) => {
        sleeps.push(ms);
        clock += ms;
      },
      log: (line) => logs.push(line),
      ...options,
    },
  };
}

const waitingUntil =
  (end, key = "platform-production.yml pending") =>
  (clock) =>
    clock < end ? { [key]: [automatic, operator], run: "pending" } : { run: "in_progress" };
const failure = (retryAfterMs) => Object.assign(new Error("lookup failed"), { retryAfterMs });

it("does not delay a release when nothing waits, or only automatic or scheduled runs do", async () => {
  for (const state of [
    {},
    { "platform-production.yml pending": [automatic] },
    { "platform-staging-reset.yml pending": [{ ...operator, event: "schedule" }] },
  ]) {
    const world = simulate(() => state);
    expect(await waitForOperatorRelease(world.options)).toEqual({ outcome: "clear" });
    expect(world.sleeps).toEqual([]);
    expect(world.reads).toHaveLength(OPERATOR_RELEASE_WORKFLOWS.length * 3);
  }
});

it.each(
  OPERATOR_RELEASE_WORKFLOWS.flatMap((name) => ["requested", "queued", "pending"].map((status) => [name, status])),
)("holds the release until an operator's %s run is no longer %s", async (name, status) => {
  const world = simulate(waitingUntil(2 * MINUTE, `${name} ${status}`));
  expect(await waitForOperatorRelease(world.options)).toEqual({ outcome: "clear" });
  expect(world.elapsed()).toBe(2 * MINUTE);
  expect(world.logs).toEqual([`Waiting for an operator run to start: ${operator.html_url}`]);
});

it("treats a waiting run without a readable actor as an operator's", async () => {
  const world = simulate((clock) =>
    clock === 0
      ? { "platform-production.yml pending": [{ ...operator, triggering_actor: null }] }
      : { run: "completed" },
  );
  expect(await waitForOperatorRelease(world.options)).toEqual({ outcome: "clear" });
  expect(world.sleeps).toHaveLength(1);
});

it("asks only about the run it waits for: a 60-minute wait stays under 90 requests", async () => {
  const world = simulate(waitingUntil(60 * MINUTE));
  expect(await waitForOperatorRelease(world.options)).toEqual({ outcome: "clear" });
  expect(world.elapsed()).toBe(60 * MINUTE);
  expect(world.reads.length).toBeLessThan(90);
  expect(world.reads.slice(-OPERATOR_RELEASE_WORKFLOWS.length * 3).every((path) => path.includes("?status="))).toBe(
    true,
  );
});

it("retries a failed lookup for five minutes, honouring Retry-After, before it gives up", async () => {
  const short = simulate((clock) => (clock < 5_000 ? failure() : {}));
  expect(await waitForOperatorRelease(short.options)).toEqual({ outcome: "clear" });

  const limited = simulate((clock) => (clock < 90_000 ? failure(90_000) : waitingUntil(3 * MINUTE)(clock)));
  expect(await waitForOperatorRelease(limited.options)).toEqual({ outcome: "clear" });
  expect(limited.sleeps[0]).toBe(90_000);
  expect(limited.elapsed()).toBeGreaterThanOrEqual(3 * MINUTE);

  for (const state of [failure(), failure(3_600_000), { "platform-staging-reset.yml queued": failure() }]) {
    const down = simulate(() => state);
    expect(await waitForOperatorRelease(down.options)).toEqual({ outcome: "unknown" });
    expect(down.elapsed()).toBe(5 * MINUTE);
    expect(down.reads.length).toBeLessThan(100);
  }
});

it("keeps waiting for a run it has seen through a short outage", async () => {
  const world = simulate((clock) => (clock > 0 && clock < 8 * MINUTE ? failure() : waitingUntil(20 * MINUTE)(clock)));
  expect(await waitForOperatorRelease(world.options)).toEqual({ outcome: "clear" });
  expect(world.elapsed()).toBeGreaterThanOrEqual(20 * MINUTE);
  expect(world.elapsed()).toBeLessThan(22 * MINUTE);
});

it("gives up ten minutes after GitHub stops answering about a run it has seen", async () => {
  for (const error of [failure(), failure(3_600_000)]) {
    const world = simulate((clock) => (clock > 0 ? error : waitingUntil(Infinity)(clock)));
    expect(await waitForOperatorRelease(world.options)).toEqual({ outcome: "unknown" });
    expect(world.elapsed()).toBe(10 * MINUTE);
  }
});

it("looks again when the run it has seen can no longer be read", async () => {
  const world = simulate((clock) => (clock === 0 ? waitingUntil(Infinity)(clock) : { run: failure() }));
  expect(await waitForOperatorRelease(world.options)).toEqual({ outcome: "clear" });
  expect(world.elapsed()).toBe(5 * MINUTE);
});

it("releases with a warning when a run has not started after 90 minutes", async () => {
  const world = simulate(waitingUntil(Infinity));
  process.env.GITHUB_REPOSITORY ??= "example/project";
  await main(world.options);
  expect(world.elapsed()).toBe(90 * MINUTE);
  expect(world.logs.at(-1)).toMatch(/^::warning title=Operator run did not start::.*https:\/\/example\.test\/runs\/2/);

  const down = simulate(() => failure());
  await main(down.options);
  expect(down.logs).toEqual([expect.stringMatching(/^::warning title=Operator run lookup failed::/)]);
});

it("exits 0 from the command line, with a warning when it could not look", async () => {
  const requests = [];
  const server = createServer((request, response) => {
    requests.push([request.url, request.headers.authorization]);
    response.end(JSON.stringify({ workflow_runs: [] }));
  }).listen(0, "127.0.0.1");
  await once(server, "listening");
  const run = async (repository) => {
    const child = spawn(process.execPath, [fileURLToPath(new URL("wait-for-operator-release.mjs", import.meta.url))], {
      env: {
        ...process.env,
        GITHUB_REPOSITORY: repository,
        GITHUB_API_URL: `http://127.0.0.1:${server.address().port}`,
        GH_TOKEN: "fixture",
      },
    });
    let output = "";
    child.stdout.on("data", (chunk) => (output += chunk));
    const [code] = await once(child, "close");
    return { code, output: output.trim() };
  };
  try {
    expect(await run("example/project")).toEqual({ code: 0, output: "No operator run is waiting to start." });
    expect(requests).toHaveLength(OPERATOR_RELEASE_WORKFLOWS.length * 3);
    expect(new Set(requests.map(([, token]) => token))).toEqual(new Set(["Bearer fixture"]));
    const broken = await run("");
    expect(broken.code).toBe(0);
    expect(broken.output).toContain("::warning title=Operator run lookup failed::");
  } finally {
    server.close();
  }
}, 30_000);

it("runs between the admission and the dispatch and can never stop the dispatch", () => {
  const release = workflow("platform-release-candidate.yml").jobs["dispatch-release-candidate"];
  const names = release.steps.map((step) => step.name);
  const index = names.indexOf("Let a waiting operator run start first");
  expect(names.slice(index - 1)).toEqual([
    "Admit current main push",
    "Let a waiting operator run start first",
    "Dispatch automatic release",
  ]);
  const step = release.steps[index];
  expect(step).toMatchObject({
    if: "steps.candidate.outputs.admitted == 'true'",
    "continue-on-error": true,
    env: { GH_TOKEN: "${{ github.token }}" },
    run: "node ./scripts/wait-for-operator-release.mjs",
  });
  // 90 minutes for a run that does not start, then 5 for the last lookup.
  expect(step["timeout-minutes"]).toBeGreaterThan(95);
  const others = release.steps.filter((candidate) => candidate !== step);
  const dispatch = others.pop();
  for (const other of others) expect(other["timeout-minutes"]).toBe(5);
  // When GitHub's API limit refuses the dispatch, it looks for an operator run again, for as long as the first time.
  expect(dispatch["timeout-minutes"]).toBeGreaterThanOrEqual(step["timeout-minutes"]);
  expect(release["timeout-minutes"]).toBeGreaterThanOrEqual(
    step["timeout-minutes"] + dispatch["timeout-minutes"] + others.length * 5,
  );
});

it("knows and documents every workflow that shares the release group", () => {
  const joins = (concurrency) => String(concurrency?.group ?? concurrency ?? "").includes("platform-registry-mutation");
  const whole = [];
  const jobOnly = [];
  for (const name of readdirSync(workflowsUrl).filter((file) => /\.ya?ml$/.test(file))) {
    const { concurrency, jobs = {} } = workflow(name);
    if (joins(concurrency)) whole.push(name);
    else if (Object.values(jobs).some((job) => joins(job.concurrency))) jobOnly.push(name);
  }
  expect(whole.sort()).toEqual([...OPERATOR_RELEASE_WORKFLOWS].sort());
  // Only one of its jobs joins the group, so a run's status does not say whether that job is waiting.
  expect(jobOnly).toEqual(["platform-production-cluster-addons.yml"]);
  const runbook = readFileSync(new URL("../docs/runbooks/release-process-evolution.md", import.meta.url), "utf8");
  const paragraph = runbook.slice(runbook.indexOf("**Queued recovery runs.**"));
  for (const name of [...whole, ...jobOnly]) expect(paragraph).toContain(`\`${name}\``);
});
