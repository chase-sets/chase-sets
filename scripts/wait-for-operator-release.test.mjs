import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { parse } from "yaml";
import { OPERATOR_RELEASE_WORKFLOWS, waitForOperatorRelease } from "./wait-for-operator-release.mjs";

const automatic = { html_url: "https://example.test/runs/1", triggering_actor: { login: "github-actions[bot]" } };
const operator = { html_url: "https://example.test/runs/2", triggering_actor: { login: "operator" } };
const workflow = (name) => parse(readFileSync(new URL(`../.github/workflows/${name}`, import.meta.url), "utf8"));

// Each round answers one complete set of lookups: runs keyed by "<workflow> <status>", or an error.
async function wait(rounds, options = {}) {
  const sleeps = [];
  const logs = [];
  let clock = 0;
  const read = async (path) => {
    const round = rounds[Math.min(sleeps.length, rounds.length - 1)];
    if (round instanceof Error) throw round;
    const [, name, status] = path.match(
      /^repos\/example\/project\/actions\/workflows\/([^/]+)\/runs\?status=(\w+)&per_page=100$/,
    );
    const runs = round[`${name} ${status}`] ?? [];
    if (runs instanceof Error) throw runs;
    return { workflow_runs: runs };
  };
  const outcome = await waitForOperatorRelease({
    repository: "example/project",
    read,
    now: () => clock,
    sleep: async (ms) => {
      sleeps.push(ms);
      clock += ms;
    },
    log: (line) => logs.push(line),
    ...options,
  }).catch((error) => error.message);
  return { outcome, sleeps, logs };
}

it("does not delay a release when nothing waits, or only an older automatic release does", async () => {
  expect(await wait([{}])).toEqual({ outcome: "clear", sleeps: [], logs: [] });
  expect(await wait([{ "platform-production.yml pending": [automatic] }])).toMatchObject({
    outcome: "clear",
    sleeps: [],
  });
});

it.each(
  OPERATOR_RELEASE_WORKFLOWS.flatMap((name) => ["pending", "queued", "requested"].map((status) => [name, status])),
)("holds the release until an operator's %s run is no longer %s", async (name, status) => {
  const waiting = { [`${name} ${status}`]: [automatic, operator] };
  const { outcome, sleeps, logs } = await wait([waiting, waiting, {}]);
  expect(outcome).toBe("clear");
  expect(sleeps).toEqual([30_000, 30_000]);
  expect(logs).toEqual([`Waiting for an operator run to start: ${operator.html_url}`]);
});

it("treats a waiting run without a readable actor as an operator's", async () => {
  const { sleeps } = await wait([{ "platform-production.yml pending": [{ html_url: "unknown" }] }, {}]);
  expect(sleeps).toHaveLength(1);
});

it("retries a failed lookup, then reports unknown instead of stopping releases", async () => {
  const failed = new Error("lookup failed");
  expect(await wait([failed, {}])).toMatchObject({ outcome: "clear", sleeps: [5_000] });
  expect(await wait([failed])).toMatchObject({ outcome: "unknown", sleeps: [5_000, 5_000] });
  expect(await wait([{ "platform-staging-reset.yml queued": failed }])).toMatchObject({ outcome: "unknown" });
});

it("keeps waiting through failed lookups once an operator run was seen", async () => {
  const failed = new Error("lookup failed");
  const partly = { "platform-production.yml pending": [operator], "platform-staging-reset.yml queued": failed };
  const { outcome, sleeps } = await wait([partly, failed, failed, failed, failed, {}]);
  expect(outcome).toBe("clear");
  expect(sleeps).toHaveLength(5);
});

it("fails at the limit instead of displacing the operator run", async () => {
  const { outcome } = await wait([{ "platform-production.yml pending": [operator] }], { limitMs: 60_000 });
  expect(outcome).toBe("An operator run is still waiting to start");
});

it("runs between the guard and the dispatch, and only the wait may take long", () => {
  const release = workflow("platform-release-candidate.yml").jobs["dispatch-release-candidate"];
  const names = release.steps.map((step) => step.name);
  const index = names.indexOf("Let a waiting operator run start first");
  expect(names.slice(index - 1)).toEqual([
    "Known Failure Guard",
    "Let a waiting operator run start first",
    "Dispatch automatic release",
  ]);
  const step = release.steps[index];
  expect(step).toMatchObject({
    if: "steps.guard.outcome == 'success'",
    env: { GH_TOKEN: "${{ github.token }}" },
    run: "node ./scripts/wait-for-operator-release.mjs",
  });
  expect(step["continue-on-error"]).toBeUndefined();
  // The script's own 300-minute limit must report before GitHub stops the step or the job.
  expect(step["timeout-minutes"]).toBeGreaterThan(300);
  expect(release["timeout-minutes"]).toBeGreaterThan(step["timeout-minutes"]);
  for (const other of release.steps.filter((candidate) => candidate !== step)) {
    expect(other["timeout-minutes"]).toBe(5);
  }
});

it("watches workflows that still share the one-at-a-time release group", () => {
  for (const name of OPERATOR_RELEASE_WORKFLOWS) {
    const { group, queue, "cancel-in-progress": cancel } = workflow(name).concurrency;
    expect(group).toContain("platform-registry-mutation");
    expect(queue).toBeUndefined();
    expect(cancel).toBe(false);
  }
});
