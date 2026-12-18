import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { parse } from "yaml";
import { requestMergedPreviewCleanup, requestPushPreviewCleanup } from "./request-merged-preview-cleanup.mjs";

const repository = "example/project";
const sha = "a".repeat(40);
const head = "b".repeat(40);
const pr = {
  number: 41,
  state: "closed",
  merged_at: "2026-12-16T07:44:59Z",
  merge_commit_sha: sha,
  base: { ref: "main", repo: { full_name: repository } },
  head: { sha: head, repo: { full_name: repository } },
};
const run = { id: 123, head_sha: head, head_repository: pr.head.repo, event: "pull_request", conclusion: "success" };
const job = { name: "Deploy Preview and Smoke", conclusion: "success" };

function requests({ pulls = [pr], runs = [run], jobs = [job] } = {}) {
  const writes = [];
  const responses = new Map([
    [`repos/${repository}/commits/${sha}/pulls`, pulls],
    [
      `repos/${repository}/actions/workflows/platform-pr.yml/runs?event=pull_request&head_sha=${head}&per_page=1`,
      { workflow_runs: runs },
    ],
    [`repos/${repository}/actions/runs/123/jobs?per_page=100`, { jobs }],
  ]);
  requestMergedPreviewCleanup(repository, sha, (args) => {
    if (args[0] !== "api") return writes.push(args);
    expect(args.slice(0, 3)).toEqual(["api", "--method", "GET"]);
    return JSON.stringify(responses.get(args[3]));
  });
  return writes;
}

it("requests a single closed-only recheck bound to the deployed head, never a direct destroy", () => {
  expect(requests()).toEqual([
    [
      "workflow",
      "run",
      "platform-preview-cleanup.yml",
      "--repo",
      repository,
      "--ref",
      "main",
      "-f",
      "pr_number=41",
      "-f",
      "closed_pr_recheck=true",
      "-f",
      `expected_pr_head=${head}`,
    ],
  ]);
});

it.each([
  [[41], 41, "success", 0],
  [[41], 41, "skipped", 1],
  [[41], 41, "failure", 1],
  [[42], 41, "success", 1],
  [[41, 42], 41, "success", 1],
  [[41], 42, "success", 1],
  [[], 41, "success", 0],
  [[], 42, "success", 1],
  [[], 41, "skipped", 1],
])("requires release evidence specific to the merged PR (%j, pr-%i, %s)", (numbers, released, conclusion, count) => {
  const runs = [{ ...run, pull_requests: numbers.map((number) => ({ number })) }];
  const steps = [
    { name: "Release disposable preview namespace", conclusion: "success" },
    { name: `Confirm smoke-only preview released (pr-${released})`, conclusion },
  ];
  const jobs = [{ ...job, steps }];
  expect(requests({ runs, jobs })).toHaveLength(count);
});

it.each([
  { pulls: [] },
  { pulls: [pr, pr] },
  { pulls: [{ ...pr, state: "open" }] },
  { pulls: [{ ...pr, merged_at: null }] },
  { pulls: [{ ...pr, merge_commit_sha: head }] },
  { pulls: [{ ...pr, head: { sha: head, repo: { full_name: "fork/project" } } }] },
  { pulls: [{ ...pr, base: { ...pr.base, ref: "next" } }] },
  { pulls: [{ ...pr, number: 0 }] },
  { runs: [] },
  { runs: [{ ...run, head_sha: sha }] },
  { runs: [{ ...run, head_repository: { full_name: "fork/project" } }] },
  { runs: [{ ...run, event: "merge_group" }] },
  { runs: [{ ...run, conclusion: "cancelled" }] },
  { jobs: [] },
  { jobs: [{ ...job, name: "Compose Boot Smoke" }] },
  { jobs: [{ ...job, conclusion: "skipped" }] },
  { jobs: [{ ...job, conclusion: "failure" }] },
])("leaves missing or mismatched evidence to the scheduled sweep: %j", (fixture) => {
  expect(requests(fixture)).toEqual([]);
});

it("does not dispatch on a failed GitHub read", () => {
  const calls = [];
  expect(() =>
    requestMergedPreviewCleanup(repository, sha, (args) => {
      calls.push(args[0]);
      throw new Error("lookup failed");
    }),
  ).toThrow("lookup failed");
  expect(calls).toEqual(["api"]);
});

const push = { ref: "refs/heads/main", repository: pr.base.repo, after: sha, commits: [{ id: head }, { id: sha }] };

it("checks the tip first, then earlier merges even if a dispatch is uncertain, without retrying it", () => {
  const writes = [];
  const gh = (args) => {
    if (args[0] === "workflow") {
      writes.push(args.find((arg) => arg.startsWith("pr_number=")));
      if (writes.length === 1) throw new Error("uncertain dispatch");
      return;
    }
    if (args[3].includes("/commits/")) {
      const prior = args[3].endsWith(`/commits/${head}/pulls`);
      return JSON.stringify([prior ? { ...pr, number: 40, merge_commit_sha: head } : pr]);
    }
    return JSON.stringify(args[3].includes("/jobs?") ? { jobs: [job] } : { workflow_runs: [run] });
  };
  expect(() => requestPushPreviewCleanup(repository, sha, push, gh)).toThrow("could not be confirmed");
  expect(writes).toEqual(["pr_number=41", "pr_number=40"]);
});

it.each([undefined, { ref: "refs/heads/next" }, { repository: {} }, { after: head }, { commits: [{ id: head }] }])(
  "uses only the tip without a matching main push: %j",
  (change) => {
    const reads = [];
    requestPushPreviewCleanup(repository, sha, change && { ...push, ...change }, (args) => {
      reads.push(args[3]);
      return "[]";
    });
    expect(reads).toEqual([`repos/${repository}/commits/${sha}/pulls`]);
  },
);

it("bounds push lookups to the last five entries and ignores duplicate or invalid ids", () => {
  const reads = [];
  const commits = ["c".repeat(40), head, "../invalid", "0".repeat(40), head, sha].map((id) => ({ id }));
  requestPushPreviewCleanup(repository, sha, { ...push, commits }, (args) => {
    reads.push(args[3]);
    return "[]";
  });
  expect(reads).toEqual([sha, head].map((id) => `repos/${repository}/commits/${id}/pulls`));
});

it("coalesces waiting releases independently of each merge's protected cleanup request", () => {
  const workflow = parse(
    readFileSync(new URL("../.github/workflows/platform-release-candidate.yml", import.meta.url), "utf8"),
  );
  expect(workflow.concurrency).toBeUndefined();
  const release = workflow.jobs["dispatch-release-candidate"];
  expect(release.concurrency).toEqual({ group: "platform-release-candidate", "cancel-in-progress": false });
  expect(release.steps.at(-1).name).toBe("Dispatch automatic release");
  expect(release.needs).toBeUndefined();

  const cleanup = workflow.jobs["request-merged-preview-cleanup"];
  expect(cleanup.needs).toBeUndefined();
  expect(cleanup.concurrency).toBeUndefined();
  expect(cleanup.environment).toBeUndefined();
  expect(cleanup.permissions).toEqual({ actions: "write", contents: "read", "pull-requests": "read" });
  expect(cleanup).toMatchObject({
    if: "github.ref_protected && github.ref == 'refs/heads/main' && github.event.repository.default_branch == 'main' && github.run_attempt == '1'",
    "continue-on-error": true,
    "timeout-minutes": 2,
  });
  expect(cleanup.steps).toMatchObject([
    {
      uses: release.steps[0].uses,
      with: {
        "persist-credentials": false,
        "sparse-checkout": "scripts/request-merged-preview-cleanup.mjs",
        "sparse-checkout-cone-mode": false,
      },
    },
    { run: "node scripts/request-merged-preview-cleanup.mjs", "timeout-minutes": 1 },
  ]);
  expect(cleanup.steps[0].with.ref).toBeUndefined();
});
