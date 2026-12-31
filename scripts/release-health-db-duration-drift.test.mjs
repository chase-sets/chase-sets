import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parse } from "yaml";
import { DB_TEST_GROUPS } from "./db-test-groups.mjs";
import { SUBCOMMANDS } from "./ops.mjs";
import {
  MAX_LOG_BYTES,
  buildDbDurationDigest,
  classifyDbJob,
  classifyDbJobGroup,
  collectDbDurationJobs,
  dbWorkspaceCensus,
  dbDurationExitCode,
  parseDbDurationArgs,
  readBoundedBody,
  recomputeDbDurationBaseline,
  reconcileDbDurationIssues,
  runDbDurationDrift,
  upperMedian,
} from "./release-health-db-duration-drift.mjs";

const workspaceName = "@chase-sets/synthetic-db";
const workspaceNames = [workspaceName];
const checkedAt = "2026-10-06T00:00:00Z";
const headSha = "a".repeat(40);
const empty = () => ({ schemaVersion: "db-duration-baseline/v1", recomputes: [] });
const observed = (count, ms = 240000) =>
  Array.from({ length: count }, (_, i) => ({
    jobId: i + 1,
    runId: i + 101,
    completedAt: "2026-10-05T12:00:00Z",
    workspaces: { [workspaceName]: ms },
    jobWallMs: ms,
  }));
const collection = (count, ms) => ({ status: "complete", reasons: [], excluded: [], jobs: observed(count, ms) });
const baseline = () => ({
  ...empty(),
  recomputes: [
    {
      recomputedAt: "2026-10-05T00:00:00Z",
      sampleJobIds: Array.from({ length: 20 }, (_, i) => i + 101),
      workspaces: { [workspaceName]: 240000 },
      jobWallMs: 240000,
      cause: "initial (#6660 split)",
    },
  ],
});
const options = {
  topology: "monolithic/v1",
  checkedAt,
  headSha,
  repository: "synthetic/repository",
  token: "synthetic-test-token",
  workspaceNames,
};
const workflowEnv = {
  GITHUB_ACTIONS: "true",
  GITHUB_EVENT_NAME: "schedule",
  GITHUB_WORKFLOW_REF: "synthetic/repository/.github/workflows/platform-db-duration-drift.yml@refs/heads/main",
};
const workspaces = [{ name: workspaceName, packageJson: { scripts: { "test:db:one": "vitest" } } }];
const roots = [];

async function scratch(record = empty()) {
  const root = await mkdtemp(path.join(tmpdir(), "db-duration-drift-test-"));
  roots.push(root);
  const baselinePath = path.join(root, "baseline.json");
  await writeFile(baselinePath, `${JSON.stringify(record)}\n`);
  return { root, baselinePath, outPath: path.join(root, "digest.json") };
}

afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

function summary(names = workspaceNames, ms = 240000) {
  return {
    schemaVersion: "run-workspaces-summary/v1",
    scriptName: "test:db",
    concurrency: 2,
    eligibleCount: names.length,
    completedCount: names.length,
    passedCount: names.length,
    failedCount: 0,
    elapsedMs: ms,
    unhintedTasks: [],
    tasks: names.map((workspace) => ({
      workspace,
      script: "test:db",
      estimatedDurationSeconds: 240,
      usedFallback: false,
      actualDurationMs: ms,
      outcome: "passed",
    })),
  };
}

function source(count = 1) {
  const runs = Array.from({ length: count }, (_, index) => ({
    id: index + 101,
    event: "merge_group",
    path: ".github/workflows/platform-pr.yml",
    head_sha: headSha,
    run_attempt: 1,
    created_at: "2026-10-05T11:55:00Z",
  }));
  const jobs = runs.map((run, index) => ({
    id: index + 1,
    run_id: run.id,
    head_sha: headSha,
    run_attempt: 1,
    name: "DB Profile Tests",
    status: "completed",
    conclusion: "success",
    started_at: "2026-10-05T11:56:00Z",
    completed_at: "2026-10-05T12:00:00Z",
    steps: [
      {
        name: "Run DB-profile tests",
        status: "completed",
        conclusion: "success",
        started_at: "2026-10-05T11:56:01Z",
        completed_at: "2026-10-05T11:59:59Z",
      },
    ],
  }));
  const logs = jobs.map(() => `2026-10-05T12:00:00.000Z RUN_WORKSPACES_SUMMARY ${JSON.stringify(summary())}\n`);
  return { runs, jobs, logs };
}

function github(data, alter = () => undefined) {
  return vi.fn(async (url, request) => {
    const parsed = new URL(url);
    const suffix = parsed.pathname.replace("/repos/synthetic/repository/", "");
    const override = alter(suffix, parsed, request);
    if (override) return override;
    if (/^actions\/jobs\/\d+$/.test(suffix))
      return Response.json(data.jobs.find((job) => job.id === Number(suffix.split("/")[2])));
    if (/^actions\/runs\/\d+$/.test(suffix))
      return Response.json(data.runs.find((run) => run.id === Number(suffix.split("/")[2])));
    if (suffix.endsWith("/runs")) {
      const [from, to] = parsed.searchParams.get("created").split("..").map(Date.parse);
      const runs = data.runs.filter((run) => Date.parse(run.created_at) >= from && Date.parse(run.created_at) <= to);
      const page = Number(parsed.searchParams.get("page"));
      const size = Number(parsed.searchParams.get("per_page"));
      return Response.json(
        { total_count: runs.length, workflow_runs: runs.slice((page - 1) * size, page * size) },
        { headers: page * size < runs.length ? { link: `<${url}>; rel="next"` } : {} },
      );
    }
    if (suffix.endsWith("/jobs")) {
      const runId = Number(suffix.split("/")[2]);
      const jobs = data.jobs.filter((job) => job.run_id === runId);
      return Response.json({ total_count: jobs.length, jobs });
    }
    if (suffix.endsWith("/logs")) return new Response(data.logs[Number(suffix.split("/")[2]) - 1]);
    throw new Error(`Unexpected synthetic API request: ${suffix}`);
  });
}

function graphReady(run) {
  Object.assign(run, { status: "completed", node_id: `WFR_${run.id}`, check_suite_id: run.id + 10_000 });
}

function graphBounds(data, mutate = () => {}) {
  return (suffix, _url, request) => {
    if (suffix !== "/graphql") return undefined;
    const { query, variables } = JSON.parse(request.body);
    expect(request.method).toBe("POST");
    expect(query).toContain("checkType: ALL");
    expect(variables.ids.length).toBeLessThanOrEqual(20);
    const nodes = variables.ids.map((id) => {
      const run = data.runs.find((item) => item.node_id === id);
      expect(run.run_attempt).toBe(1);
      const checks = data.jobs
        .filter((job) => job.run_id === run.id)
        .map((job) => ({
          databaseId: job.id,
          name: job.name,
          status: job.status.toUpperCase(),
          conclusion: job.conclusion.toUpperCase(),
          completedAt: job.completed_at,
          detailsUrl: `https://github.com/${options.repository}/actions/runs/${run.id}/job/${job.id}`,
        }));
      const node = {
        id,
        databaseId: run.id,
        runAttempt: run.run_attempt,
        event: run.event,
        createdAt: run.created_at,
        file: { path: run.path },
        checkSuite: {
          databaseId: run.check_suite_id,
          status: "COMPLETED",
          commit: { oid: run.head_sha },
          repository: { nameWithOwner: options.repository },
          checkRuns: { totalCount: checks.length, pageInfo: { hasNextPage: false }, nodes: checks },
        },
      };
      mutate(node);
      return node;
    });
    return Response.json({ data: { nodes } });
  };
}

function splitSource(count = 1) {
  const data = source(count);
  data.jobs = data.runs.flatMap((run, index) =>
    ["api", "other"].map((group, cell) => ({
      ...structuredClone(data.jobs[index]),
      id: index * 2 + cell + 1,
      name: `DB Profile Tests (${group})`,
      started_at: cell === 0 ? "2026-10-05T11:55:30Z" : "2026-10-05T11:56:00Z",
    })),
  );
  data.logs = data.jobs.map(
    (job) =>
      `RUN_WORKSPACES_SUMMARY ${JSON.stringify(
        summary(job.name.endsWith("(api)") ? ["@chase-sets/app-platform-api"] : workspaceNames),
      )}`,
  );
  return data;
}

describe("unexpanded DB matrix", () => {
  // GitHub can cancel the workflow before the DB matrix expands or acquires a runner.
  function placeholder(job, name = "DB Profile Tests (${{ matrix.db-workspace-group }})", conclusion = "skipped") {
    return { ...job, name, conclusion, steps: [], runner_id: null, runner_group_id: null };
  }

  it.each([
    ["DB Profile Tests (${{ matrix.db-workspace-group }})", "skipped"],
    ["DB Profile Tests (${{ matrix.cell }})", "skipped"],
    ["DB Profile Tests (${{ matrix.db-workspace-group }})", "cancelled"],
    ["DB Profile Tests (${{ matrix.cell }})", "cancelled"],
  ])("excludes only the %s attempt marked %s without reading its logs", async (name, conclusion) => {
    const data = source();
    data.runs[0].run_attempt = 2;
    data.jobs.push({ ...placeholder(data.jobs[0], name, conclusion), id: 2, run_attempt: 2 });
    const fetchImpl = github(data);
    const result = await collectDbDurationJobs({ ...options, fetchImpl });
    expect(result.status).toBe("complete");
    expect(result.jobs.map((job) => job.jobId)).toEqual([1]);
    expect(result.excluded).toEqual([{ runId: 101, jobId: 2, reason: `job-${conclusion}` }]);
    expect(fetchImpl.mock.calls.filter(([url]) => url.endsWith("/logs"))).toHaveLength(1);
  });

  it.each([
    ["unrecognised name", (job) => [{ ...job, name: "DB Profile Tests (${{ matrix.unknown }})" }]],
    ["missing steps", (job) => [{ ...job, steps: undefined }]],
    ["failed", (job) => [{ ...job, conclusion: "failure" }]],
    ["cancelled with a runner", (job) => [{ ...job, conclusion: "cancelled", runner_id: 9 }]],
    ["cancelled with steps", (job) => [{ ...job, conclusion: "cancelled", steps: [{ name: "Set up job" }] }]],
    ["cancelled with a real job", (job) => [{ ...job, conclusion: "cancelled", id: 3 }, splitSource().jobs[0]]],
    ["mixed with a complete pair", (job) => [...splitSource().jobs, { ...job, id: 3 }]],
  ])("refuses an ambiguous or malformed placeholder: %s", async (_name, change) => {
    const data = source();
    data.jobs = change(placeholder(data.jobs[0]));
    const result = await collectDbDurationJobs({ ...options, fetchImpl: github(data) });
    expect(result.status).toBe("unknown");
  });
});

describe("sharded DB observation", () => {
  const api = "@chase-sets/app-platform-api";
  const extra = "@chase-sets/another-db";
  const third = "@chase-sets/third-db";
  const sharded = {
    ...options,
    topology: "api-other-three-shards/v1",
    createdAfter: "2026-10-05T00:00:00Z",
    workspaceNames: [api, workspaceName, extra, third],
  };
  const fourth = "@chase-sets/fourth-db";
  const log = (...names) => `RUN_WORKSPACES_SUMMARY ${JSON.stringify(summary(names))}`;

  function shardedSource() {
    const data = splitSource();
    data.jobs[1].name = "DB Profile Tests (other-1)";
    data.jobs.push({
      ...data.jobs[1],
      id: 3,
      name: "DB Profile Tests (other-2)",
      completed_at: "2026-10-05T12:01:00Z",
    });
    data.jobs.push({ ...data.jobs[1], id: 4, name: "DB Profile Tests (other-3)" });
    data.logs.push(log(extra), log(third));
    return data;
  }

  it("still needs every log when a check suite bounds a sharded run", async () => {
    const data = shardedSource();
    graphReady(data.runs[0]);
    const fetchImpl = github(data, graphBounds(data));
    const result = await collectDbDurationJobs({ ...sharded, fetchImpl });
    expect(result.status).toBe("complete");
    expect(result.jobs[0].sources.map(({ jobId }) => jobId)).toEqual([1, 2, 3, 4]);
    expect(fetchImpl.mock.calls.filter(([url]) => url.endsWith("/graphql"))).toHaveLength(1);
    expect(fetchImpl.mock.calls.filter(([url]) => url.endsWith("/logs"))).toHaveLength(4);
  });

  it("joins every shard and API once, including baseline lookup, without pooling previous job spans", async () => {
    const data = shardedSource();
    data.jobs.reverse();
    const result = await collectDbDurationJobs({ ...sharded, baselineJobIds: [1], fetchImpl: github(data) });
    expect(result.status).toBe("complete");
    expect(result.baselineTopology).toBe(sharded.topology);
    expect(result.jobs).toHaveLength(1);
    expect(result.jobs).toEqual(result.baselineSources);
    expect(result.jobs[0]).toMatchObject({
      jobId: 1,
      jobWallMs: 330000,
      topology: sharded.topology,
      sources: [{ jobId: 1 }, { jobId: 2 }, { jobId: 3 }, { jobId: 4 }],
      workspaces: { [api]: 240000, [workspaceName]: 240000, [extra]: 240000, [third]: 240000 },
    });
    const twoShards = shardedSource();
    twoShards.jobs.pop();
    for (const previous of [splitSource(), twoShards]) {
      const old = await collectDbDurationJobs({ ...sharded, fetchImpl: github(previous) });
      expect(old).toMatchObject({ status: "complete", jobs: [] });
      expect(old.excluded[0].reason).toBe("different-topology");
    }
  });

  // The platform API partitions run apart, and so do those of any other split workspace.
  const partitioned = {
    ...sharded,
    topology: "two-api-four-other/v1",
    workspaceNames: [...sharded.workspaceNames, fourth],
    workspacePartitions: new Map([
      [api, ["test:db:1", "test:db:2"]],
      [extra, ["test:db:1", "test:db:2"]],
    ]),
  };
  const partLog = (...parts) => {
    const entry = summary(parts.map(([name]) => name));
    entry.tasks.forEach((task, index) => (task.script = parts[index][1] ?? "test:db"));
    return `RUN_WORKSPACES_SUMMARY ${JSON.stringify(entry)}`;
  };

  function partitionedSource() {
    const data = splitSource();
    const names = ["api-1", "api-2", "other-1", "other-2", "other-3", "other-4"];
    data.jobs = names.map((name, index) => ({ ...data.jobs[0], id: index + 1, name: `DB Profile Tests (${name})` }));
    data.logs = [
      partLog([api, "test:db:1"]),
      partLog([api, "test:db:2"]),
      partLog([extra, "test:db:1"], [workspaceName]),
      partLog([extra, "test:db:2"]),
      partLog([third]),
      partLog([fourth]),
    ];
    return data;
  }

  it("adds each workspace's partitions from separate jobs into one duration", async () => {
    const result = await collectDbDurationJobs({ ...partitioned, fetchImpl: github(partitionedSource()) });
    expect(result.status).toBe("complete");
    expect(result.jobs).toHaveLength(1);
    expect(result.jobs[0].tasks).toBeUndefined();
    expect(result.jobs[0]).toMatchObject({
      topology: partitioned.topology,
      sources: [{ jobId: 1 }, { jobId: 2 }, { jobId: 3 }, { jobId: 4 }, { jobId: 5 }, { jobId: 6 }],
      workspaces: { [api]: 480000, [workspaceName]: 240000, [extra]: 480000, [third]: 240000, [fourth]: 240000 },
    });
  });

  it.each([
    ["a missing partition", 3, partLog([workspaceName])],
    ["a repeated partition", 3, partLog([extra, "test:db:1"])],
    ["an unknown partition", 3, partLog([extra, "test:db:3"])],
    ["a repeated API partition", 1, partLog([api, "test:db:1"])],
  ])("excludes an observation with %s", async (_label, index, replacement) => {
    const data = partitionedSource();
    data.logs[index] = replacement;
    const result = await collectDbDurationJobs({ ...partitioned, fetchImpl: github(data) });
    expect(result).toMatchObject({ status: "complete", jobs: [] });
    expect(result.excluded).toMatchObject([{ reason: "incomplete-or-overlapping-db-group" }]);
  });

  it.each([
    ["only some DB jobs", (jobs) => jobs.slice(2, 4)],
    ["every DB job there was before the fourth shard", (jobs) => jobs.slice(0, 5)],
    ["only the Discovery proof", (jobs) => [{ ...jobs[0], name: "DB Profile Tests (discovery-parity)" }]],
  ])("excludes a run that started %s without reading a log", async (_label, select) => {
    const data = partitionedSource();
    data.jobs = select(data.jobs);
    const fetchImpl = github(data);
    const result = await collectDbDurationJobs({ ...partitioned, fetchImpl });
    expect(result).toMatchObject({
      status: "complete",
      jobs: [],
      excluded: [{ runId: 101, reason: "scoped-db-jobs" }],
    });
    expect(fetchImpl.mock.calls.filter(([url]) => url.endsWith("/logs"))).toEqual([]);
  });

  it("reads the job names the Platform PR matrix produces by default, from the day it was split", async () => {
    const job = parse(await readFile(".github/workflows/platform-pr.yml", "utf8")).jobs["db-tests"];
    const data = partitionedSource();
    expect(
      [...DB_TEST_GROUPS.keys()].map((group) => job.name.replace("${{ matrix.db-workspace-group }}", group)),
    ).toEqual(data.jobs.map(({ name }) => name));
    const byDefault = { ...partitioned, topology: undefined };
    const observed = await collectDbDurationJobs({ ...byDefault, fetchImpl: github(data) });
    expect(observed.topology).toBe(partitioned.topology);
    expect(observed.jobs).toHaveLength(1);

    const fetchImpl = github(data);
    const result = await collectDbDurationJobs({
      ...byDefault,
      createdAfter: undefined,
      checkedAt: "2027-01-01T00:00:00Z",
      fetchImpl,
    });
    expect(result).toMatchObject({ status: "complete", jobs: [], excluded: [] });
    const created = fetchImpl.mock.calls.map(([url]) => new URL(url).searchParams.get("created")).filter(Boolean);
    expect(created).toEqual(["2026-12-31T00:00:00.000Z..2027-01-01T00:00:00.000Z"]);
  });

  it("excludes a scoped run from its shards without reading the API log", async () => {
    const data = shardedSource();
    data.logs[2] = log();
    const fetchImpl = github(data);
    const result = await collectDbDurationJobs({ ...sharded, fetchImpl });
    expect(result).toMatchObject({ status: "complete", jobs: [] });
    expect(result.excluded).toEqual([{ eligible: false, runId: 101, jobId: 2, reason: "scoped-summary" }]);
    const logs = fetchImpl.mock.calls.filter(([url]) => url.endsWith("/logs")).map(([url]) => url.split("/").at(-2));
    expect(logs).toEqual(["2", "3", "4"]);
  });

  it("resolves historical pair anchors but does not compare their wall times to sharded runs", async () => {
    const data = splitSource();
    data.logs[1] = log(workspaceName, extra, third);
    const collection = await collectDbDurationJobs({ ...sharded, baselineJobIds: [1], fetchImpl: github(data) });
    expect(collection.status).toBe("complete");
    expect(collection.baselineTopology).toBe("api-other/v1");
    expect(collection.baselineSources[0].sources).toHaveLength(2);
    const digest = buildDbDurationDigest({ ...sharded, baseline: baseline(), collection });
    expect(digest).toMatchObject({ state: "baseline-pending", topologyChanged: true, eligibleCount: 0 });
    expect(digest.verdicts).toBeUndefined();
  });

  it.each([
    ["missing shard", (d) => d.jobs.splice(2, 1)],
    [
      "duplicate shard",
      (d) => {
        d.jobs[2].name = d.jobs[1].name;
      },
    ],
    [
      "different attempt",
      (d) => {
        d.runs[0].run_attempt = d.jobs[2].run_attempt = 2;
      },
    ],
    [
      "different head",
      (d) => {
        d.jobs[2].head_sha = "b".repeat(40);
      },
    ],
    [
      "missing execution",
      (d) => {
        d.jobs[2].steps = [];
      },
    ],
  ])("rejects %s", async (_label, mutate) => {
    const data = shardedSource();
    mutate(data);
    const result = await collectDbDurationJobs({ ...sharded, fetchImpl: github(data) });
    expect(result.status).toBe("unknown");
    expect(result.jobs).toEqual([]);
  });

  it.each([
    [
      "overlap",
      (d) => {
        d.logs[2] = log(workspaceName, extra);
      },
    ],
    [
      "API overlap",
      (d) => {
        d.logs[2] = log(api, extra);
      },
    ],
    [
      "unexpected",
      (d) => {
        d.logs[2] = log("@chase-sets/unexpected");
      },
    ],
    [
      "empty",
      (d) => {
        d.logs[1] = log(workspaceName, extra);
        d.logs[2] = log();
      },
    ],
    [
      "failure",
      (d) => {
        d.jobs[2].conclusion = "failure";
      },
    ],
    [
      "missing summary",
      (d) => {
        d.logs[2] = "";
      },
    ],
  ])("excludes the entire observation on %s", async (_label, mutate) => {
    const data = shardedSource();
    mutate(data);
    const result = await collectDbDurationJobs({ ...sharded, fetchImpl: github(data) });
    expect(result.status).toBe("complete");
    expect(result.jobs).toEqual([]);
    expect(result.excluded).toHaveLength(1);
  });
});

describe("isolated DB pair observation", () => {
  const splitOptions = {
    ...options,
    topology: "api-other/v1",
    workspaceNames: ["@chase-sets/app-platform-api", workspaceName],
  };

  it("refuses a fractional cohort size before opening a read window", async () => {
    const fetchImpl = github(splitSource());
    const result = await collectDbDurationJobs({ ...splitOptions, required: 1.5, fetchImpl });
    expect(result).toMatchObject({ status: "unknown", reasons: ["Invalid DB duration sample size."] });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("starts both log reads but drains the sibling before returning an unavailable pair", async () => {
    const data = splitSource(2);
    const started = [];
    const sibling = Promise.withResolvers();
    const completed = vi.fn();
    const fetchImpl = github(data, (suffix) => {
      if (!suffix.endsWith("/logs")) return undefined;
      const id = Number(suffix.split("/")[2]);
      started.push(id);
      return id === 3 ? new Response(null, { status: 404 }) : sibling.promise;
    });
    const collection = collectDbDurationJobs({ ...splitOptions, baselineJobIds: [3], required: 1, fetchImpl }).then(
      (result) => {
        completed();
        return result;
      },
    );
    try {
      await vi.waitFor(() => expect(started).toEqual([3, 4]));
      expect(completed).not.toHaveBeenCalled();
    } finally {
      sibling.resolve(new Response(data.logs[3]));
    }
    expect(await collection).toMatchObject({
      status: "unknown",
      reasons: ["GitHub 404: actions/jobs/3/logs"],
      jobs: [],
    });
    expect(started).toEqual([3, 4]);
  });

  it("does not treat a missing API workspace as a scoped pair", async () => {
    const data = splitSource();
    data.logs[1] = `RUN_WORKSPACES_SUMMARY ${JSON.stringify(summary([]))}`;
    const result = await collectDbDurationJobs({
      ...splitOptions,
      workspaceNames: [workspaceName],
      fetchImpl: github(data),
    });
    expect(result).toMatchObject({ status: "unknown", reasons: ["Invalid split workspace census."] });
  });

  it("omits the API read only when the owning other shard proves the pair scoped", async () => {
    const data = splitSource(2);
    data.logs[3] = `RUN_WORKSPACES_SUMMARY ${JSON.stringify(summary([]))}`;
    const fetchImpl = github(data, (suffix) =>
      suffix === "actions/jobs/3/logs" ? new Response(null, { status: 404 }) : undefined,
    );
    const result = await collectDbDurationJobs({ ...splitOptions, required: 1, fetchImpl });
    expect(result.status).toBe("complete");
    expect(result.jobs.map(({ jobId }) => jobId)).toEqual([1]);
    expect(result.excluded).toEqual([{ eligible: false, runId: 102, jobId: 4, reason: "scoped-summary" }]);
    expect(
      fetchImpl.mock.calls.filter(([url]) => url.endsWith("/logs")).map(([url]) => Number(url.split("/").at(-2))),
    ).toEqual([4, 2, 1]);
  });

  it("still requires the API log when the other shard might belong to a complete pair", async () => {
    const data = splitSource();
    const fetchImpl = github(data, (suffix) =>
      suffix === "actions/jobs/1/logs" ? new Response(null, { status: 404 }) : undefined,
    );
    expect(await collectDbDurationJobs({ ...splitOptions, required: 1, fetchImpl })).toMatchObject({
      status: "unknown",
      reasons: ["GitHub 404: actions/jobs/1/logs"],
      jobs: [],
    });
  });

  it.each([false, true])("overlaps three ranked log pairs and commits in rank order (failure: %s)", async (failure) => {
    const data = splitSource(5);
    const started = [];
    const reads = data.jobs.map(() => Promise.withResolvers());
    const finished = vi.fn();
    const fetchImpl = github(data, (suffix) => {
      if (!suffix.endsWith("/logs")) return undefined;
      const id = Number(suffix.split("/")[2]);
      started.push(id);
      return reads[id - 1].promise;
    });
    const collection = collectDbDurationJobs({ ...splitOptions, required: 4, fetchImpl }).then((result) => {
      finished();
      return result;
    });
    const reply = (id) =>
      reads[id - 1].resolve(
        failure && id === 7 ? new Response(null, { status: 404 }) : new Response(data.logs[id - 1]),
      );
    try {
      await vi.waitFor(() => expect(started).toEqual([10, 8, 6]));
      [6, 8].forEach(reply);
      await vi.waitFor(() => expect(started).toEqual([10, 8, 6, 5, 7]));
      [5, 7, 9].forEach(reply);
      expect(finished).not.toHaveBeenCalled();
    } finally {
      [10, 8, 7, 6, 5, 9, 4, 3, 2, 1].forEach(reply);
    }
    const result = await collection;
    if (failure) {
      expect(result).toMatchObject({ status: "unknown", reasons: ["GitHub 404: actions/jobs/7/logs"] });
      expect(result.jobs.map(({ jobId }) => jobId)).toEqual([9]);
      expect(started).toEqual([10, 8, 6, 5, 7, 9]);
    } else {
      expect(result.status).toBe("complete");
      expect(result.jobs.map(({ jobId }) => jobId)).toEqual([9, 7, 5, 3]);
      expect(started).toEqual([10, 8, 6, 5, 7, 9, 4, 3]);
    }
  });

  it("overlaps inventory and log I/O without accepting a lower pair or reading an unneeded inventory", async () => {
    const data = splitSource(4);
    data.runs.forEach(graphReady);
    data.jobs[0].completed_at = "2026-10-05T12:02:00Z";
    data.jobs[4].completed_at = "2026-10-05T12:01:00Z";
    const graph = graphBounds(data, (node) => {
      if (node.databaseId < 103) node.checkSuite = null;
    });
    const blocked = new Map(
      [
        "actions/jobs/1/logs",
        "actions/jobs/2/logs",
        "actions/jobs/3/logs",
        "actions/jobs/4/logs",
        "actions/runs/103/jobs",
      ].map((path) => [path, Promise.withResolvers()]),
    );
    const active = new Set();
    let peak = 0;
    const finished = vi.fn();
    const fetchImpl = github(data, (suffix, parsed, request) => {
      if (!blocked.has(suffix)) return graph(suffix, parsed, request);
      active.add(suffix);
      peak = Math.max(peak, active.size);
      return blocked.get(suffix).promise.finally(() => active.delete(suffix));
    });
    const collection = collectDbDurationJobs({ ...splitOptions, required: 2, fetchImpl }).then((result) => {
      finished();
      return result;
    });
    try {
      await vi.waitFor(() =>
        expect(active).toEqual(new Set(["actions/jobs/2/logs", "actions/jobs/4/logs", "actions/runs/103/jobs"])),
      );
      blocked.get("actions/jobs/4/logs").resolve(new Response(data.logs[3]));
      await vi.waitFor(() =>
        expect(active).toEqual(new Set(["actions/jobs/2/logs", "actions/jobs/3/logs", "actions/runs/103/jobs"])),
      );
      blocked.get("actions/jobs/3/logs").resolve(new Response(null, { status: 404 }));
      blocked.get("actions/runs/103/jobs").resolve(Response.json({ total_count: 2, jobs: data.jobs.slice(4, 6) }));
      expect(finished).not.toHaveBeenCalled();
    } finally {
      for (let id = 1; id <= 4; id++) {
        blocked.get(`actions/jobs/${id}/logs`).resolve(new Response(data.logs[id - 1]));
      }
      blocked.get("actions/runs/103/jobs").resolve(Response.json({ total_count: 2, jobs: data.jobs.slice(4, 6) }));
    }
    const result = await collection;
    expect(result.status).toBe("complete");
    expect(result.jobs.map(({ jobId }) => jobId)).toEqual([1, 5]);
    expect(result.excluded).toEqual([]);
    expect(active.size).toBe(0);
    expect(peak).toBe(3);
    expect(fetchImpl.mock.calls.some(([url]) => url.includes("/runs/104/jobs"))).toBe(false);
  });

  it("excludes a reversed-wall attempt without inventing a start or losing its valid retry", async () => {
    const data = splitSource(2);
    data.runs[1].run_attempt = 2;
    const [api, other] = data.jobs.slice(2);
    data.jobs.push({ ...api, id: 5, run_attempt: 2 }, { ...other, id: 6, run_attempt: 2 });
    data.logs.push(...data.logs.slice(2));
    other.started_at = "2026-10-05T12:56:00Z";
    const fetchImpl = github(data);
    const result = await collectDbDurationJobs({ ...splitOptions, fetchImpl });
    expect(result.status).toBe("complete");
    expect(result.jobs.map(({ jobId, runAttempt }) => [jobId, runAttempt])).toEqual([
      [5, 2],
      [1, 1],
    ]);
    expect(result.excluded).toEqual([
      { runId: api.run_id, runAttempt: 1, jobId: other.id, reason: "reversed-job-wall-time" },
    ]);
    expect(fetchImpl.mock.calls.some(([url]) => /\/jobs\/[34]\/logs$/.test(url))).toBe(false);
    const anchored = await collectDbDurationJobs({
      ...splitOptions,
      baselineJobIds: [api.id],
      fetchImpl: github(data),
    });
    expect(anchored.status).toBe("unknown");
    expect(anchored.reasons).toEqual(["Invalid job wall time: 4"]);
    api.steps = [];
    const missing = await collectDbDurationJobs({ ...splitOptions, fetchImpl: github(data) });
    expect(missing.status).toBe("unknown");
    expect(missing.reasons).toEqual(["DB execution step authority missing: 3"]);
  });

  it("joins two real jobs into one API-anchored span and keeps 20 observations, not 20 shards", async () => {
    const data = splitSource(20);
    const result = await collectDbDurationJobs({ ...splitOptions, fetchImpl: github(data) });
    expect(result.status).toBe("complete");
    expect(result.jobs).toHaveLength(20);
    expect(result.jobs[0]).toMatchObject({
      jobId: 39,
      runId: 120,
      runAttempt: 1,
      headSha,
      jobWallMs: 270000,
      topology: "api-other/v1",
      sources: [{ jobId: 39 }, { jobId: 40 }],
    });
    expect(Object.keys(result.jobs[0].workspaces).sort()).toEqual(splitOptions.workspaceNames.sort());
    expect(buildDbDurationDigest({ ...splitOptions, baseline: empty(), collection: result }).cohortReady).toBe(true);
    const ten = await collectDbDurationJobs({ ...splitOptions, fetchImpl: github(splitSource(10)) });
    expect(buildDbDurationDigest({ ...splitOptions, baseline: empty(), collection: ten }).cohortReady).toBe(false);
  });

  function skippedMatrix(job) {
    return {
      ...job,
      name: "DB Profile Tests (${{ matrix.db-workspace-group }})",
      status: "completed",
      conclusion: "skipped",
      steps: [],
      runner_id: null,
      runner_group_id: null,
    };
  }

  it.each([
    ["null IDs", {}],
    ["zero IDs and empty names", { runner_id: 0, runner_group_id: 0, runner_name: "", runner_group_name: "" }],
  ])(
    "excludes the unexpanded skipped DB matrix with %s without discarding an eligible pair",
    async (_label, runner) => {
      const data = splitSource(2);
      const skipped = { ...skippedMatrix(data.jobs[2]), ...runner };
      data.jobs.splice(2, 2, skipped);
      const result = await collectDbDurationJobs({ ...splitOptions, fetchImpl: github(data) });
      expect(result).toMatchObject({
        status: "complete",
        jobs: [{ jobId: 1 }],
        excluded: [{ runId: skipped.run_id, jobId: skipped.id, reason: "job-skipped" }],
      });
    },
  );

  it.each([
    ["missing", () => []],
    ["running", (job) => [{ ...job, status: "in_progress" }]],
    ["not skipped", (job) => [{ ...job, conclusion: "success" }]],
    ["runner assigned", (job) => [{ ...job, runner_id: 9 }]],
    ["mixed runner IDs", (job) => [{ ...job, runner_id: 0, runner_name: "", runner_group_name: "" }]],
    [
      "zero IDs with a runner name",
      (job) => [{ ...job, runner_id: 0, runner_group_id: 0, runner_name: "runner", runner_group_name: "" }],
    ],
    ["step present", (job) => [{ ...job, steps: [{ name: "Run DB-profile tests" }] }]],
    ["wrong head", (job) => [{ ...job, head_sha: "b".repeat(40) }]],
    ["duplicate", (job) => [job, { ...job, id: 3 }]],
    ["coexisting with real member", (job, member) => [job, member]],
  ])("refuses a skipped-matrix record with %s evidence", async (_label, mutate) => {
    const data = splitSource();
    data.jobs = mutate(skippedMatrix(data.jobs[0]), data.jobs[1]);
    const result = await collectDbDurationJobs({ ...splitOptions, fetchImpl: github(data) });
    expect(result.status).toBe("unknown");
    expect(result.jobs).toEqual([]);
  });

  it.each([
    ["missing", (d) => d.jobs.pop()],
    ["duplicate", (d) => d.jobs.push({ ...d.jobs[1], id: 3 })],
    [
      "cross-head",
      (d) => {
        d.jobs[1].head_sha = "b".repeat(40);
      },
    ],
    [
      "cross-run",
      (d) => {
        d.jobs[1].run_id = 999;
      },
    ],
    [
      "cross-attempt",
      (d) => {
        d.runs[0].run_attempt = 2;
        d.jobs[1].run_attempt = 2;
      },
    ],
    [
      "missing step",
      (d) => {
        d.jobs[1].steps = [];
      },
    ],
    [
      "skipped step",
      (d) => {
        d.jobs[1].steps[0].conclusion = "skipped";
      },
    ],
    [
      "before creation",
      (d) => {
        d.jobs[0].started_at = "2026-10-05T11:54:00Z";
      },
    ],
    [
      "future",
      (d) => {
        d.jobs[1].completed_at = "2026-10-06T00:01:00Z";
      },
    ],
  ])("refuses %s pair authority", async (_name, mutate) => {
    const data = splitSource();
    mutate(data);
    const result = await collectDbDurationJobs({ ...splitOptions, fetchImpl: github(data) });
    expect(result.status).toBe("unknown");
    expect(buildDbDurationDigest({ ...splitOptions, baseline: empty(), collection: result }).cohortReady).toBe(false);
  });

  it.each([0, 1])("excludes every red, skipped or incomplete summary in cell %s", async (cell) => {
    for (const state of [
      "failure",
      "cancelled",
      "skipped",
      "missing-summary",
      "duplicate-summary",
      "overlap",
      "empty",
    ]) {
      const data = splitSource();
      if (["failure", "cancelled", "skipped"].includes(state)) data.jobs[cell].conclusion = state;
      if (state === "missing-summary") data.logs[cell] = "";
      if (state === "duplicate-summary") data.logs[cell] += `\n${data.logs[cell]}`;
      if (state === "overlap")
        data.logs[cell] = `RUN_WORKSPACES_SUMMARY ${JSON.stringify(summary(splitOptions.workspaceNames))}`;
      if (state === "empty") data.logs[cell] = `RUN_WORKSPACES_SUMMARY ${JSON.stringify(summary([]))}`;
      const result = await collectDbDurationJobs({ ...splitOptions, fetchImpl: github(data) });
      expect(result.jobs).toEqual([]);
      expect(result.excluded).toHaveLength(1);
    }
  });

  it("never joins attempts by timing proximity or inherits a monolithic cohort", async () => {
    const data = splitSource();
    const pair = data.jobs.map((job, index) => ({ job, log: data.logs[index] }));
    pair[1].job.run_attempt = 2;
    data.runs[0].run_attempt = 2;
    expect(() =>
      classifyDbJobGroup({ run: data.runs[0], members: pair, workspaceNames: splitOptions.workspaceNames }),
    ).toThrow("Cross-attempt");
    const historical = await collectDbDurationJobs({ ...splitOptions, fetchImpl: github(source(20)) });
    expect(historical.jobs).toEqual([]);
    expect(historical.excluded.every((item) => item.reason === "different-topology")).toBe(true);
  });

  it("resolves each schema-v1 baseline anchor to the complete same-attempt pair", async () => {
    const data = splitSource(20);
    const baselineJobIds = data.jobs.filter((job) => job.name.endsWith("(api)")).map((job) => job.id);
    const result = await collectDbDurationJobs({ ...splitOptions, baselineJobIds, fetchImpl: github(data) });
    expect(result.status).toBe("complete");
    expect(result.baselineTopology).toBe("api-other/v1");
    expect(result.baselineSources.map((entry) => entry.jobId)).toEqual(baselineJobIds);
    expect(result.baselineSources.every((entry) => entry.sources.length === 2)).toBe(true);
    data.jobs[1].conclusion = "cancelled";
    expect((await collectDbDurationJobs({ ...splitOptions, baselineJobIds, fetchImpl: github(data) })).status).toBe(
      "unknown",
    );
  });

  it("leaves an old wall definition pending instead of comparing split spans to monolithic walls", () => {
    const result = { ...collection(20), topology: "api-other/v1", baselineTopology: "monolithic/v1" };
    const digest = buildDbDurationDigest({ ...splitOptions, baseline: baseline(), collection: result });
    expect(digest.state).toBe("baseline-pending");
    expect(digest.topologyChanged).toBe(true);
    expect(digest.verdicts).toBeUndefined();
  });
});

// Synthetic history: recent candidates followed by runs beyond the re-run horizon.
function wideSource(recent = 20) {
  const data = source(2500);
  data.runs.forEach((run, i) => {
    run.created_at = i < recent ? "2026-12-07T11:55:00Z" : "2026-11-01T11:55:00Z";
    const date = i < recent ? "2026-12-07" : "2026-11-01";
    const job = data.jobs[i];
    job.started_at = `${date}T11:56:00Z`;
    job.completed_at = `${date}T12:00:00Z`;
    job.steps[0].started_at = `${date}T11:56:01Z`;
    job.steps[0].completed_at = `${date}T11:59:59Z`;
  });
  return data;
}

describe("bounded collection proof", () => {
  const later = "2026-12-08T00:00:00Z";
  it("waits for one authority response before overlapping the rest of its discovery page", async () => {
    const data = source(105);
    data.runs.forEach(graphReady);
    const graph = graphBounds(data);
    const first = Promise.withResolvers();
    const rest = Promise.withResolvers();
    const batchSizes = [];
    const fetchImpl = github(data, (suffix, parsed, request) => {
      if (suffix !== "/graphql") return undefined;
      const reply = graph(suffix, parsed, request);
      batchSizes.push(JSON.parse(request.body).variables.ids.length);
      return (batchSizes.length === 1 ? first : rest).promise.then(() => reply);
    });
    const collection = collectDbDurationJobs({ ...options, fetchImpl });
    try {
      await vi.waitFor(() => expect(batchSizes).toEqual([20]));
      first.resolve();
      await vi.waitFor(() => expect(batchSizes).toEqual([20, 20, 20, 20, 20]));
    } finally {
      first.resolve();
      rest.resolve();
    }
    expect((await collection).jobs.map(({ jobId }) => jobId)).toEqual(
      Array.from({ length: 20 }, (_, index) => 105 - index),
    );
    expect(batchSizes).toEqual([20, 20, 20, 20, 20, 5]);
  });

  it("overlaps at most three tied inventories and ranks the cohort independently of reply order", async () => {
    const data = source(5);
    data.runs.forEach(graphReady);
    const graph = graphBounds(data);
    const first = data.runs.slice(0, 3).map(() => Promise.withResolvers());
    const started = [];
    const reply = (index) => Response.json({ total_count: 1, jobs: [data.jobs[index]] });
    const fetchImpl = github(data, (suffix, parsed, request) => {
      const match = /^actions\/runs\/(\d+)\/jobs$/.exec(suffix);
      if (!match) return graph(suffix, parsed, request);
      const index = data.runs.findIndex(({ id }) => id === Number(match[1]));
      started.push(index);
      return first[index]?.promise ?? reply(index);
    });
    const collect = collectDbDurationJobs({ ...options, required: 4, fetchImpl });
    try {
      await vi.waitFor(() => expect(started).toEqual([0, 1, 2]));
      first[2].resolve(reply(2));
      first[1].resolve(reply(1));
      expect(fetchImpl.mock.calls.some(([url]) => url.endsWith("/logs"))).toBe(false);
    } finally {
      first.forEach(({ resolve }, index) => resolve(reply(index)));
    }
    const result = await collect;
    expect(result).toMatchObject({ status: "complete" });
    expect(result.jobs.map(({ jobId }) => jobId)).toEqual([5, 4, 3, 2]);
    expect(started).toEqual([0, 1, 2, 3, 4]);
  });

  it.each([false, true])("fetches a failed inventory only when its bound can affect the cohort (%s)", async (tied) => {
    const data = source(3);
    data.runs.forEach(graphReady);
    data.jobs[1].completed_at = "2026-10-05T12:01:00Z";
    if (!tied) {
      data.jobs[2].completed_at = "2026-10-05T11:59:58Z";
      data.jobs[2].steps[0].completed_at = "2026-10-05T11:59:57Z";
    }
    const graph = graphBounds(data, (node) => {
      if (node.databaseId === 101) node.checkSuite = null;
    });
    const fetchImpl = github(data, (suffix, parsed, request) =>
      suffix === "actions/runs/103/jobs" ? new Response(null, { status: 404 }) : graph(suffix, parsed, request),
    );
    const result = await collectDbDurationJobs({ ...options, required: 2, fetchImpl });
    expect(fetchImpl.mock.calls.filter(([url]) => url.includes("/runs/103/jobs"))).toHaveLength(tied ? 1 : 0);
    if (tied) {
      expect(result).toMatchObject({
        status: "unknown",
        reasons: ["GitHub 404: actions/runs/103/jobs?filter=all&per_page=100&page=1"],
      });
    } else {
      expect(result.status).toBe("complete");
      expect(result.jobs.map(({ jobId }) => jobId)).toEqual([2, 1]);
    }
  });

  it("keeps the exact cohort and late rerun while avoiding over 1,000 inventory reads", async () => {
    const data = source(1002);
    const now = Date.parse(later);
    data.runs.forEach((run, index) => {
      const end = now - 3600_000 - index * 2400_000;
      const time = (before) => new Date(end - before).toISOString();
      run.created_at = time(300_000);
      graphReady(run);
      const job = data.jobs[index];
      job.started_at = time(240_000);
      job.completed_at = time(0);
      job.steps[0].started_at = time(239_000);
      job.steps[0].completed_at = time(1000);
    });
    const rerun = data.runs.at(-1);
    rerun.run_attempt = 2;
    const fast = data.jobs[0];
    const late = data.jobs.at(-1);
    Object.assign(late, {
      run_attempt: 2,
      started_at: fast.started_at,
      completed_at: fast.completed_at,
      steps: fast.steps,
    });
    const graphGitHub = github(data, graphBounds(data));
    let inFlight = 0;
    let peak = 0;
    const accelerated = vi.fn(async (url, request) => {
      if (!url.endsWith("/graphql")) return graphGitHub(url, request);
      peak = Math.max(peak, ++inFlight);
      try {
        return await graphGitHub(url, request);
      } finally {
        inFlight--;
      }
    });
    const incumbent = github(data, (suffix) =>
      suffix === "/graphql" ? new Response(null, { status: 403 }) : undefined,
    );
    const result = await collectDbDurationJobs({ ...options, checkedAt: later, fetchImpl: accelerated });
    expect(result).toEqual(await collectDbDurationJobs({ ...options, checkedAt: later, fetchImpl: incumbent }));
    expect(result.status).toBe("complete");
    expect(result.jobs[0].jobId).toBe(late.id);
    expect(accelerated.mock.calls.filter(([url]) => new URL(url).pathname.endsWith("/jobs"))).toHaveLength(20);
    expect(accelerated.mock.calls.filter(([url]) => url.endsWith("/graphql"))).toHaveLength(51);
    expect(peak).toBe(5);
    expect(incumbent.mock.calls.filter(([url]) => url.endsWith("/graphql"))).toHaveLength(1);
    expect(incumbent.mock.calls.filter(([url]) => new URL(url).pathname.endsWith("/jobs"))).toHaveLength(1002);
  });

  it("materializes ties, falls back on a missing suite, and rejects contradictory REST completion", async () => {
    const data = source(3);
    data.runs.forEach(graphReady);
    const fallback = github(
      data,
      graphBounds(data, (node) => {
        if (node.databaseId === data.runs[0].id) node.checkSuite = null;
      }),
    );
    const result = await collectDbDurationJobs({ ...options, required: 1, fetchImpl: fallback });
    expect(result.status).toBe("complete");
    expect(result.jobs.map((job) => job.jobId)).toEqual([3]);
    expect(fallback.mock.calls.filter(([url]) => new URL(url).pathname.endsWith("/jobs"))).toHaveLength(3);
    const contradicted = github(
      data,
      graphBounds(data, (node) => {
        if (node.databaseId === data.runs[2].id)
          node.checkSuite.checkRuns.nodes[0].completedAt = "2026-10-05T11:59:59Z";
      }),
    );
    const failure = await collectDbDurationJobs({ ...options, required: 3, fetchImpl: contradicted });
    expect(failure.status).toBe("unknown");
    expect(failure.reasons).toEqual(["DB completion exceeds its bound: 103/1"]);
  });

  it("reads past the API's 1,000-result ceiling to rank a late rerun", async () => {
    const data = wideSource(1_001);
    for (const [index, run] of data.runs.entries()) {
      if (index > 1_001) break;
      run.created_at = new Date(Date.parse("2026-12-07T11:55:00Z") - index * 2_500_000).toISOString();
    }
    const late = 1_001;
    data.runs[late].run_attempt = data.jobs[late].run_attempt = 2;
    Object.assign(data.jobs[late], {
      started_at: "2026-12-07T12:56:00Z",
      completed_at: "2026-12-07T13:00:00Z",
      steps: [
        {
          ...data.jobs[late].steps[0],
          started_at: "2026-12-07T12:56:01Z",
          completed_at: "2026-12-07T12:59:59Z",
        },
      ],
    });
    const fetchImpl = github(data, (suffix, url) => {
      if (suffix.endsWith("/runs") && Number(url.searchParams.get("page")) > 10)
        return Response.json({ total_count: 0, workflow_runs: [] });
      return undefined;
    });
    const result = await collectDbDurationJobs({ ...options, checkedAt: later, fetchImpl });
    expect(result.status).toBe("complete");
    expect(result.jobs).toHaveLength(20);
    expect(result.jobs[0].jobId).toBe(late + 1);
    expect(fetchImpl.mock.calls.some(([url]) => new URL(url).searchParams.get("page") === "11")).toBe(false);
  });
  it("ratified detection reads only its bounded window", async () => {
    const paths = await scratch(baseline());
    const data = wideSource();
    const fetchImpl = github(data);
    const digest = await runDbDurationDrift({ ...options, ...paths, workspaces, checkedAt: later, fetchImpl });
    expect(digest.state).toBe("ratified");
    expect(digest.verdicts).toHaveLength(2);
    expect(digest.includedJobIds).toEqual(Array.from({ length: 10 }, (_, i) => 20 - i));
    expect(new URL(fetchImpl.mock.calls[0][0]).searchParams.get("created")).toBe(
      "2026-10-24T00:00:00.000Z..2026-12-08T00:00:00.000Z",
    );
    expect(fetchImpl.mock.calls.filter(([url]) => url.endsWith("/logs"))).toHaveLength(10);
    expect(fetchImpl.mock.calls.filter(([url]) => new URL(url).pathname.endsWith("/jobs"))).toHaveLength(20);
  });

  it("recompute proves the latest 20 without exhausting the window total", async () => {
    const paths = await scratch();
    const fetchImpl = github(wideSource());
    const digest = await runDbDurationDrift({
      ...options,
      ...paths,
      workspaces,
      checkedAt: later,
      fetchImpl,
      recompute: true,
      cause: "initial (#6660 split)",
      env: {},
    });
    const ids = Array.from({ length: 20 }, (_, i) => 20 - i);
    expect(digest.recompute?.sampleJobIds).toEqual(ids);
    expect(JSON.parse(await readFile(paths.baselinePath, "utf8")).recomputes).toEqual([digest.recompute]);
    expect(new URL(fetchImpl.mock.calls[0][0]).searchParams.get("created")).toBe(
      "2026-10-05T04:44:41.000Z..2026-12-08T00:00:00.000Z",
    );
    expect(fetchImpl.mock.calls.filter(([url]) => url.endsWith("/logs"))).toHaveLength(20);
  });

  it("late re-run inside the proof horizon is still selected", async () => {
    const paths = await scratch(baseline());
    const data = wideSource(100);
    data.runs[100].created_at = "2026-11-08T13:00:00Z";
    data.jobs[100].started_at = "2026-12-07T12:56:00Z";
    data.jobs[100].completed_at = "2026-12-07T13:00:00Z";
    data.jobs[100].steps[0].started_at = "2026-12-07T12:56:01Z";
    data.jobs[100].steps[0].completed_at = "2026-12-07T12:59:59Z";
    data.runs[100].run_attempt = data.jobs[100].run_attempt = 2;
    const fetchImpl = github(data);
    const digest = await runDbDurationDrift({ ...options, ...paths, workspaces, checkedAt: later, fetchImpl });
    expect(digest.state).toBe("ratified");
    expect(digest.includedJobIds).toEqual([101, ...Array.from({ length: 9 }, (_, i) => 100 - i)]);
    expect(fetchImpl.mock.calls.filter(([url]) => url.endsWith("/logs"))).toHaveLength(10);
    expect(fetchImpl.mock.calls.filter(([url]) => new URL(url).pathname.endsWith("/runs"))).toHaveLength(4);
  });

  it("stops at the overall scan cap without ratifying a partial cohort", async () => {
    const data = wideSource(2500);
    data.jobs.forEach((job, index) => {
      job.conclusion = "skipped";
      data.runs[index].created_at = new Date(Date.parse("2026-12-07T11:55:00Z") - index * 1000).toISOString();
    });
    const fetchImpl = github(data);
    const result = await collectDbDurationJobs({ ...options, checkedAt: later, fetchImpl });
    expect(result.status).toBe("unknown");
    expect(result.reasons).toEqual(["Collection cap exhausted."]);
    expect(fetchImpl.mock.calls.filter(([url]) => new URL(url).pathname.endsWith("/jobs"))).toHaveLength(2000);
    expect(
      buildDbDurationDigest({ ...options, checkedAt: later, baseline: empty(), collection: result }).cohortReady,
    ).toBe(false);
  });

  it("refuses an unsplittable second rather than dropping tied runs", async () => {
    const data = wideSource(0);
    const fetchImpl = github(data);
    const result = await collectDbDurationJobs({ ...options, checkedAt: later, fetchImpl });
    expect(result.status).toBe("unknown");
    expect(result.reasons).toEqual(["Workflow runs exceed the API cap within one second."]);
    expect(fetchImpl.mock.calls.filter(([url]) => new URL(url).pathname.endsWith("/jobs"))).toHaveLength(0);
  });
});

describe("DB duration command", () => {
  it("recompute command reports insufficient-cohort without writes", async () => {
    const paths = await scratch();
    const before = await readFile(paths.baselinePath, "utf8");
    const digest = await runDbDurationDrift({
      ...options,
      ...paths,
      workspaces,
      fetchImpl: github(source(19)),
      recompute: true,
      cause: "initial (#6660 split)",
      env: {},
    });
    expect(digest.state).toBe("insufficient-cohort");
    expect(await readFile(paths.baselinePath, "utf8")).toBe(before);
  });

  it("recompute is refused in CI and with publish", async () => {
    for (const mode of [{ env: { GITHUB_ACTIONS: "true" } }, { env: {}, publishIssues: true }]) {
      const paths = await scratch();
      const before = await readFile(paths.baselinePath, "utf8");
      const fetchImpl = github(source(20));
      const digest = await runDbDurationDrift({
        ...options,
        ...paths,
        workspaces,
        fetchImpl,
        recompute: true,
        cause: "initial (#6660 split)",
        ...mode,
      });
      expect(digest.state).toBe("unknown");
      expect(digest.error).toBe("Recompute is local-only and cannot publish issues.");
      expect(await readFile(paths.baselinePath, "utf8")).toBe(before);
      expect(fetchImpl.mock.calls.every(([, request]) => request.method === "GET")).toBe(true);
    }
  });

  it("parses CLI flags and cause without enabling absent or false modes", () => {
    expect(parseDbDurationArgs([])).toEqual({ recompute: false, publishIssues: false, cause: null });
    expect(parseDbDurationArgs(["--recompute", "--cause", "initial (#6660 split)"])).toEqual({
      recompute: true,
      publishIssues: false,
      cause: "initial (#6660 split)",
    });
    expect(parseDbDurationArgs(["--recompute", "false", "--publish-issues", "true"])).toEqual({
      recompute: false,
      publishIssues: true,
      cause: null,
    });
    expect(parseDbDurationArgs(["--recompute", "true", "--publish-issues", "false"])).toEqual({
      recompute: true,
      publishIssues: false,
      cause: null,
    });
  });

  it.each([
    ["unknown", 1],
    ["insufficient-cohort", 0],
    ["baseline-pending", 0],
    ["ratified", 0],
    ["insufficient-sample", 0],
  ])("maps CLI state %s to exit %s", (state, code) => {
    expect(dbDurationExitCode(state)).toBe(code);
  });

  it("keeps recompute insufficiency failing closed", () => {
    expect(dbDurationExitCode("insufficient-cohort", { recompute: true })).toBe(1);
  });
});

describe("DB duration recompute", () => {
  it("uses the observed upper middle integer", () => {
    expect(upperMedian([4, 1, 3, 2])).toBe(3);
    expect(upperMedian([9, 1, 4])).toBe(4);
  });

  it.each([0, 1, 19])("refuses %s eligible jobs without changing bytes", async (count) => {
    const paths = await scratch();
    const before = await readFile(paths.baselinePath, "utf8");
    await expect(
      recomputeDbDurationBaseline({
        ...options,
        ...paths,
        collection: collection(count),
        cause: "initial (#6660 split)",
      }),
    ).rejects.toThrow("insufficient-cohort");
    expect(await readFile(paths.baselinePath, "utf8")).toBe(before);
  });

  it.each([20, 21])("selects exactly the latest 20 of %s with completion and ID ordering", async (count) => {
    const paths = await scratch();
    const cohort = collection(count);
    cohort.jobs[0].completedAt = "2026-10-05T13:00:00Z";
    cohort.jobs.forEach((job, i) => {
      job.workspaces[workspaceName] = i + 1;
      job.jobWallMs = i + 1;
    });
    const entry = await recomputeDbDurationBaseline({
      ...options,
      ...paths,
      collection: cohort,
      cause: "initial (#6660 split)",
    });
    expect(entry.sampleJobIds).toEqual([1, ...Array.from({ length: 19 }, (_, i) => count - i)]);
    expect(entry.workspaces[workspaceName]).toBe(count === 20 ? 11 : 12);
    expect(JSON.parse(await readFile(paths.baselinePath, "utf8")).recomputes).toEqual([entry]);
  });

  it("recompute refuses an uncaused step-up", async () => {
    const paths = await scratch(baseline());
    const before = await readFile(paths.baselinePath, "utf8");
    await expect(
      recomputeDbDurationBaseline({ ...options, ...paths, collection: collection(20, 300001) }),
    ).rejects.toThrow("Uncaused step-up");
    expect(await readFile(paths.baselinePath, "utf8")).toBe(before);
    await recomputeDbDurationBaseline({
      ...options,
      ...paths,
      collection: collection(20, 300001),
      cause: "Changed workload (#123)",
    });
    expect(JSON.parse(await readFile(paths.baselinePath, "utf8")).recomputes).toHaveLength(2);
  });

  it("refuses duplicates, unknown authority and unnamed initial cause without writes", async () => {
    const paths = await scratch();
    const before = await readFile(paths.baselinePath, "utf8");
    const duplicates = collection(20);
    duplicates.jobs[1].jobId = 1;
    for (const cohort of [duplicates, { ...collection(20), status: "unknown" }]) {
      await expect(recomputeDbDurationBaseline({ ...options, ...paths, collection: cohort })).rejects.toThrow();
    }
    await expect(recomputeDbDurationBaseline({ ...options, ...paths, collection: collection(20) })).rejects.toThrow(
      "First recompute",
    );
    expect(await readFile(paths.baselinePath, "utf8")).toBe(before);
  });
});

describe("DB duration collection", () => {
  it("uses the runner census including partition-only workspaces", () => {
    expect(
      dbWorkspaceCensus([...workspaces, { name: "@chase-sets/no-db", packageJson: { scripts: { test: "vitest" } } }]),
    ).toEqual(workspaceNames);
  });

  it.each([
    [
      "scoped-green",
      (d) => {
        d.logs[0] = `RUN_WORKSPACES_SUMMARY ${JSON.stringify(summary(["@chase-sets/other"]))}`;
      },
      "scoped-summary",
    ],
    [
      "failed",
      (d) => {
        d.jobs[0].conclusion = "failure";
      },
      "job-failure",
    ],
    [
      "skipped",
      (d) => {
        d.jobs[0].conclusion = "skipped";
      },
      "job-skipped",
    ],
    [
      "cancelled",
      (d) => {
        d.jobs[0].conclusion = "cancelled";
      },
      "job-cancelled",
    ],
    [
      "malformed",
      (d) => {
        d.logs[0] = "RUN_WORKSPACES_SUMMARY {}";
      },
      "malformed-summary",
    ],
    [
      "summary-less",
      (d) => {
        d.logs[0] = "executed without summary";
      },
      "summary-less",
    ],
    [
      "duplicate summary",
      (d) => {
        d.logs[0] += d.logs[0];
      },
      "duplicate-summary",
    ],
    [
      "duplicate workspace",
      (d) => {
        d.logs[0] = `RUN_WORKSPACES_SUMMARY ${JSON.stringify(summary([workspaceName, workspaceName]))}`;
      },
      "duplicate-workspace",
    ],
  ])("excludes %s by reason", async (_name, mutate, reason) => {
    const data = source();
    mutate(data);
    const fetchImpl = github(data);
    const result = await collectDbDurationJobs({ ...options, fetchImpl });
    expect(result.status).toBe("complete");
    expect(result.jobs).toEqual([]);
    expect(result.excluded[0].reason).toBe(reason);
    if (["job-skipped", "job-failure", "job-cancelled"].includes(reason))
      expect(fetchImpl.mock.calls.some(([url]) => url.endsWith("/logs"))).toBe(false);
  });

  it("rejects a DB job starting before its run was created (F2)", async () => {
    const data = source();
    data.jobs[0].started_at = "2026-10-05T11:54:00Z";
    const result = await collectDbDurationJobs({ ...options, fetchImpl: github(data) });
    expect(result.status).toBe("unknown");
    expect(result.jobs).toEqual([]);
    expect(result.reasons).toContain(`DB execution timestamps contradict job: ${data.jobs[0].id}`);
  });

  it("skips an incomplete merge-group run while its DB matrix is still materializing", async () => {
    const data = source();
    data.runs[0].status = "in_progress";
    data.jobs = [];
    const result = await collectDbDurationJobs({ ...options, fetchImpl: github(data) });
    expect(result.status).toBe("complete");
    expect(result.jobs).toEqual([]);
    expect(result.excluded).toEqual([{ runId: data.runs[0].id, reason: "run-incomplete-db-job-inventory" }]);
  });

  it("ignores removed workspaces but never uses summary eligibleCount as census", () => {
    const data = source();
    const result = classifyDbJob({
      run: data.runs[0],
      job: data.jobs[0],
      log: `RUN_WORKSPACES_SUMMARY ${JSON.stringify(summary([workspaceName, "@chase-sets/removed"]))}`,
      workspaceNames,
    });
    expect(result.eligible).toBe(true);
    expect(Object.keys(result.workspaces)).toEqual(workspaceNames);
    expect(
      classifyDbJob({
        run: { ...data.runs[0], event: "pull_request" },
        job: data.jobs[0],
        log: data.logs[0],
        workspaceNames,
      }).reason,
    ).toBe("not-merge-group");
  });

  it.each([
    ["run source omission", "actions/workflows/platform-pr.yml/runs", { total_count: 1, workflow_runs: [] }],
    ["run cap", "actions/workflows/platform-pr.yml/runs", { total_count: 1001, workflow_runs: [] }],
    [
      "incomplete run pagination",
      "actions/workflows/platform-pr.yml/runs",
      { total_count: 2, workflow_runs: source().runs },
    ],
    [
      "duplicate runs",
      "actions/workflows/platform-pr.yml/runs",
      { total_count: 2, workflow_runs: [...source().runs, ...source().runs] },
    ],
    ["omitted job source", "actions/runs/101/jobs", { total_count: 0, jobs: [] }],
    ["incomplete job pagination", "actions/runs/101/jobs", { total_count: 2, jobs: source().jobs }],
  ])("%s is unknown and cannot be ready or publish", async (_name, suffix, payload) => {
    const fetchImpl = github(source(), (actual) => (actual === suffix ? Response.json(payload) : undefined));
    const result = await collectDbDurationJobs({ ...options, fetchImpl });
    expect(result.status).toBe("unknown");
    const digest = buildDbDurationDigest({ ...options, baseline: empty(), collection: result });
    expect(digest.state).toBe("unknown");
    expect(digest.cohortReady).toBe(false);
    const publish = vi.fn();
    expect(await reconcileDbDurationIssues(digest, { ...options, fetchImpl: publish })).toEqual([]);
    expect(publish).not.toHaveBeenCalled();
  });

  it.each(["step", "identity", "timestamps", "log unavailable"])(
    "refuses %s authority instead of inheriting workflow success",
    async (mode) => {
      const data = source();
      if (mode === "step") data.jobs[0].steps = [];
      if (mode === "identity") data.jobs[0].head_sha = "b".repeat(40);
      if (mode === "timestamps") data.jobs[0].completed_at = null;
      const fetchImpl = github(data, (suffix) =>
        mode === "log unavailable" && suffix.endsWith("/logs") ? new Response("", { status: 404 }) : undefined,
      );
      expect((await collectDbDurationJobs({ ...options, fetchImpl })).status).toBe("unknown");
    },
  );

  it("accepts the largest allowed response; rejects cap+1 and endless input", async () => {
    expect(
      (await readBoundedBody(new Response("x".repeat(MAX_LOG_BYTES)), MAX_LOG_BYTES, AbortSignal.timeout(5000))).length,
    ).toBe(MAX_LOG_BYTES);
    await expect(
      readBoundedBody(new Response("x".repeat(MAX_LOG_BYTES + 1)), MAX_LOG_BYTES, AbortSignal.timeout(5000)),
    ).rejects.toThrow("exceeds");
    const endless = new Response(
      new ReadableStream({
        pull(controller) {
          controller.enqueue(new Uint8Array(1024));
        },
      }),
    );
    await expect(readBoundedBody(endless, 2048, AbortSignal.timeout(5000))).rejects.toThrow("exceeds");
  });

  it("aborts a stalled body and records oversized log authority as unknown", async () => {
    const controller = new AbortController();
    const stalled = readBoundedBody(new Response(new ReadableStream({})), MAX_LOG_BYTES, controller.signal);
    controller.abort(new Error("synthetic read deadline"));
    await expect(stalled).rejects.toThrow("synthetic read deadline");
    const fetchImpl = github(source(), (suffix) =>
      suffix.endsWith("/logs") ? new Response("x".repeat(MAX_LOG_BYTES + 1)) : undefined,
    );
    const result = await collectDbDurationJobs({ ...options, fetchImpl });
    expect(result.status).toBe("unknown");
    expect(result.reasons[0]).toContain("exceeds");
  });

  it.each(["connection", "body"])("recovers one interrupted %s read within the original deadline", async (phase) => {
    const data = source();
    const reads = [];
    const failure = new TypeError("fetch failed", {
      cause: Object.assign(new Error("private transport detail"), { code: "ECONNRESET" }),
    });
    const fetchImpl = github(data, (suffix, url, request) => {
      if (!suffix.endsWith("/logs")) return undefined;
      reads.push({ url: url.href, signal: request.signal });
      if (reads.length !== 1) return undefined;
      if (phase === "connection") throw failure;
      let first = true;
      return new Response(
        new ReadableStream({
          pull(controller) {
            if (first) {
              first = false;
              controller.enqueue(new TextEncoder().encode("RUN_WORKSPACES_SUMMARY partial\n"));
            } else controller.error(failure);
          },
        }),
      );
    });
    const result = await collectDbDurationJobs({ ...options, fetchImpl });
    expect(result.status).toBe("complete");
    expect(result.jobs.map(({ jobId }) => jobId)).toEqual([1]);
    expect(reads).toHaveLength(2);
    expect(reads[1].url).toBe(reads[0].url);
    expect(reads[1].signal).toBe(reads[0].signal);
  });

  it.each([
    ["repeated reset", "ECONNRESET", 2, "GitHub GET transport failed (ECONNRESET): actions/jobs/1/logs"],
    ["unclassified fetch", undefined, 1, "GitHub GET transport failed: actions/jobs/1/logs"],
    ["HTTP refusal", 403, 1, "GitHub 403: actions/jobs/1/logs"],
  ])("reports a %s safely and does not admit partial evidence", async (_case, condition, expected, reason) => {
    const fetchImpl = github(source(), (suffix) => {
      if (!suffix.endsWith("/logs")) return undefined;
      if (condition === 403) return new Response("private transport detail", { status: condition });
      throw new TypeError("fetch failed", {
        cause: Object.assign(new Error("private transport detail"), { code: condition }),
      });
    });
    const result = await collectDbDurationJobs({ ...options, fetchImpl });
    expect(result).toMatchObject({ status: "unknown", reasons: [reason], jobs: [] });
    expect(fetchImpl.mock.calls.filter(([url]) => url.endsWith("/logs"))).toHaveLength(expected);
  });

  it("reports a deadline after valid observations as insufficient-cohort", async () => {
    const data = source(2);
    let logReads = 0;
    const fetchImpl = github(data, (suffix) => {
      if (suffix.endsWith("/logs") && ++logReads > 1)
        throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
      return undefined;
    });
    const result = await collectDbDurationJobs({ ...options, fetchImpl });
    expect(result.status).toBe("insufficient-cohort");
    expect(result.jobs.length).toBeGreaterThan(0);
    expect(dbDurationExitCode("insufficient-cohort")).toBe(0);
  });

  it("collects all bounded pages and rejects changed totals", async () => {
    const data = source(2);
    for (const changedTotal of [false, true]) {
      const fetchImpl = github(data, (suffix, url) => {
        if (!suffix.endsWith("/runs")) return undefined;
        const page = Number(url.searchParams.get("page"));
        return Response.json(
          { total_count: changedTotal && page === 2 ? 3 : 2, workflow_runs: [data.runs[page - 1]] },
          {
            headers: page === 1 ? { link: '<https://api.github.com/synthetic?page=2>; rel="next"' } : {},
          },
        );
      });
      const result = await collectDbDurationJobs({ ...options, fetchImpl });
      expect(result.status).toBe(changedTotal ? "unknown" : "complete");
      if (!changedTotal) expect(result.jobs).toHaveLength(2);
    }
  });

  it("retains unique eligible jobs from all run attempts, not only the latest attempt", async () => {
    const data = source(2);
    data.runs = [{ ...data.runs[0], run_attempt: 2 }];
    data.jobs[1] = { ...data.jobs[1], run_id: data.runs[0].id, run_attempt: 2 };
    const fetchImpl = github(data);
    const result = await collectDbDurationJobs({ ...options, fetchImpl });
    expect(result.status).toBe("complete");
    expect(result.jobs.map((job) => job.jobId)).toEqual([2, 1]);
    expect(fetchImpl.mock.calls.some(([url]) => new URL(url).searchParams.get("filter") === "all")).toBe(true);
    data.jobs[1].run_attempt = 1;
    expect((await collectDbDurationJobs({ ...options, fetchImpl: github(data) })).status).toBe("unknown");
  });

  it.each([0, -1, 1.5, "1", undefined, 3])("rejects invalid all-attempt job identity %s", async (attempt) => {
    const data = source(2);
    data.runs = [{ ...data.runs[0], run_attempt: 2 }];
    data.jobs[0].run_attempt = attempt;
    data.jobs[1] = { ...data.jobs[1], run_id: data.runs[0].id, run_attempt: 2 };
    const result = await collectDbDurationJobs({ ...options, fetchImpl: github(data) });
    expect(result.status).toBe("unknown");
    expect(result.reasons).toEqual(["Job identity mismatch: 1"]);
  });

  it("does not let the latest successful attempt hide missing earlier execution authority", async () => {
    const data = source(2);
    data.runs = [{ ...data.runs[0], run_attempt: 2 }];
    data.jobs[0].steps = [];
    data.jobs[1] = { ...data.jobs[1], run_id: data.runs[0].id, run_attempt: 2 };
    const result = await collectDbDurationJobs({ ...options, fetchImpl: github(data) });
    expect(result.status).toBe("unknown");
    expect(result.reasons).toEqual(["DB execution step authority missing: 1"]);
  });

  it("wires the ops command and daily registered workflow to the exact state/cohort artifact", async () => {
    expect(SUBCOMMANDS["release-health:db-duration-drift"].script).toBe("release-health-db-duration-drift.mjs");
    const workflow = parse(
      await readFile(new URL("../.github/workflows/platform-db-duration-drift.yml", import.meta.url), "utf8"),
    );
    expect(workflow.on.schedule).toEqual([{ cron: "0 16 * * *" }]);
    expect(workflow.on).toHaveProperty("workflow_dispatch");
    expect(workflow.permissions).toEqual({ actions: "read", contents: "read", issues: "write" });
    expect(workflow.jobs.digest["timeout-minutes"]).toBe(10);
    expect(workflow.jobs.digest.steps.find((step) => step.run)?.run).toContain(
      "release-health:db-duration-drift --publish-issues",
    );
    const upload = workflow.jobs.digest.steps.find((step) => step.uses?.startsWith("actions/upload-artifact@"));
    expect(upload.if).toBe("always()");
    expect(upload.with.path).toBe("artifacts/release-health/db-duration-drift.json");
    expect(upload.with["if-no-files-found"]).toBe("error");
    expect(workflow.jobs.reporter).toMatchObject({
      needs: "digest",
      if: "${{ always() && needs.digest.result == 'failure' }}",
      "runs-on": "ubuntu-latest",
      "timeout-minutes": 5,
      permissions: { contents: "read", issues: "write" },
      steps: [
        { uses: "actions/checkout@df4cb1c069e1874edd31b4311f1884172cec0e10" },
        {
          uses: "./.github/actions/report-scheduled-workflow-alert",
          with: {
            "github-token": "${{ github.token }}",
            "workflow-name": "Platform DB Duration Drift",
            "alert-status": "failure",
          },
        },
      ],
    });
  });
});

describe("bootstrap and ratified lifecycle", () => {
  it.each([0, 19, 20])(
    "bootstrap with %s jobs is pending in default and publish modes, never healthy",
    async (count) => {
      const paths = await scratch();
      for (const publishIssues of [false, true]) {
        const fetchImpl = github(source(count));
        const digest = await runDbDurationDrift({ ...options, ...paths, workspaces, fetchImpl, publishIssues });
        expect(digest.state).toBe("baseline-pending");
        expect(digest.cohortReady).toBe(count === 20);
        expect(digest.eligibleCount).toBe(count);
        expect(digest.verdicts).toBeUndefined();
        expect(fetchImpl.mock.calls.every(([, request]) => request.method === "GET")).toBe(true);
        expect(JSON.parse(await readFile(paths.outPath, "utf8"))).toEqual(digest);
        expect(JSON.parse(await readFile(paths.baselinePath, "utf8"))).toEqual(empty());
      }
    },
  );

  it("ratified ten-job medians open, update and recovery-close one canonical issue per key", async () => {
    const requests = [];
    let issues = [];
    const fetchImpl = async (url, request) => {
      requests.push([url, request]);
      const body = request.body ? JSON.parse(request.body) : undefined;
      if (request.method === "GET")
        return Response.json({ total_count: issues.length, incomplete_results: false, items: issues });
      if (request.method === "POST" && url.endsWith("/issues")) {
        issues.push({ ...body, id: issues.length + 1, number: issues.length + 1 });
        return Response.json({ ...issues.at(-1), type: { name: "Bug", is_enabled: true } });
      }
      return Response.json({});
    };
    const digest = buildDbDurationDigest({ ...options, baseline: baseline(), collection: collection(10, 300001) });
    expect(await reconcileDbDurationIssues(digest, { ...options, fetchImpl, env: workflowEnv })).toEqual([
      { key: workspaceName, action: "opened" },
      { key: "jobWall", action: "opened" },
    ]);
    expect(
      (await reconcileDbDurationIssues(digest, { ...options, fetchImpl, env: workflowEnv })).map((a) => a.action),
    ).toEqual(["updated", "updated"]);
    const recovered = buildDbDurationDigest({ ...options, baseline: baseline(), collection: collection(10, 300000) });
    expect(
      (await reconcileDbDurationIssues(recovered, { ...options, fetchImpl, env: workflowEnv })).map((a) => a.action),
    ).toEqual(["closed", "closed"]);
    expect(requests.filter(([url]) => url.endsWith("/comments"))).toHaveLength(2);
    expect(issues).toHaveLength(2);
  });

  it("insufficient, single slow and slow-only-scoped samples never file issues", async () => {
    const cohorts = [collection(9), collection(10)];
    cohorts[1].jobs[0].workspaces[workspaceName] = 900000;
    const data = source(11);
    data.logs[10] = `RUN_WORKSPACES_SUMMARY ${JSON.stringify(summary(["@chase-sets/other"], 900000))}`;
    cohorts.push(await collectDbDurationJobs({ ...options, fetchImpl: github(data) }));
    for (const cohort of cohorts) {
      const digest = buildDbDurationDigest({ ...options, baseline: baseline(), collection: cohort });
      const fetchImpl = vi.fn(async () => Response.json({ total_count: 0, incomplete_results: false, items: [] }));
      expect(await reconcileDbDurationIssues(digest, { ...options, fetchImpl, env: workflowEnv })).toEqual([]);
      expect(fetchImpl.mock.calls.every(([, request]) => request.method === "GET")).toBe(true);
    }
  });

  it("populated-to-empty input never closes issues; malformed and missing input are unknown", async () => {
    const paths = await scratch(baseline());
    const fetchImpl = github(source(20));
    await writeFile(paths.baselinePath, JSON.stringify(empty()));
    expect((await runDbDurationDrift({ ...options, ...paths, workspaces, fetchImpl, publishIssues: true })).state).toBe(
      "baseline-pending",
    );
    await writeFile(paths.baselinePath, "{}");
    expect((await runDbDurationDrift({ ...options, ...paths, workspaces, fetchImpl })).state).toBe("unknown");
    await rm(paths.baselinePath);
    expect((await runDbDurationDrift({ ...options, ...paths, workspaces, fetchImpl })).state).toBe("unknown");
    expect(fetchImpl.mock.calls.every(([, request]) => request.method === "GET")).toBe(true);
  });

  it("enforces the 14-day detection window and does not close absent baseline keys", () => {
    const cohort = collection(10);
    cohort.jobs[0].completedAt = "2026-09-01T00:00:00Z";
    expect(buildDbDurationDigest({ ...options, baseline: baseline(), collection: cohort }).state).toBe(
      "insufficient-sample",
    );
    const record = baseline();
    record.recomputes[0].workspaces = { "@chase-sets/removed": 240000 };
    expect(buildDbDurationDigest({ ...options, baseline: record, collection: collection(10) }).verdicts[0].state).toBe(
      "unbaselined",
    );
  });

  it("restricts publication to the registered workflow and rejects ambiguous issues before mutation", async () => {
    const digest = buildDbDurationDigest({ ...options, baseline: baseline(), collection: collection(10, 300001) });
    await expect(reconcileDbDurationIssues(digest, { ...options, env: {} })).rejects.toThrow("registered");
    const fetchImpl = vi.fn(async () =>
      Response.json({
        total_count: 1,
        incomplete_results: false,
        items: [{ id: 1, number: 1, title: `DB duration drift: ${workspaceName}`, body: "unowned", state: "open" }],
      }),
    );
    await expect(reconcileDbDurationIssues(digest, { ...options, fetchImpl, env: workflowEnv })).rejects.toThrow(
      "Ambiguous",
    );
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("does not repeat an issue write after a transport failure", async () => {
    const digest = buildDbDurationDigest({ ...options, baseline: baseline(), collection: collection(10, 300001) });
    const fetchImpl = vi.fn(async (_url, { method }) => {
      if (method === "GET") return Response.json({ total_count: 0, incomplete_results: false, items: [] });
      throw new TypeError("fetch failed", { cause: { code: "ECONNRESET" } });
    });
    await expect(reconcileDbDurationIssues(digest, { ...options, fetchImpl, env: workflowEnv })).rejects.toThrow(
      "GitHub POST transport failed (ECONNRESET): issues",
    );
    expect(fetchImpl.mock.calls.map(([, { method }]) => method)).toEqual(["GET", "POST"]);
  });

  it.each([undefined, null, { name: "Slice", is_enabled: true }, { name: "Bug", is_enabled: false }])(
    "fails the real publication command for invalid create type %j",
    async (type) => {
      const paths = await scratch(baseline());
      const data = source(10);
      data.logs = data.logs.map(() => `RUN_WORKSPACES_SUMMARY ${JSON.stringify(summary(workspaceNames, 300001))}`);
      data.jobs.forEach((job) => {
        job.started_at = "2026-10-05T11:54:00Z";
      });
      data.runs.forEach((run) => {
        run.created_at = "2026-10-05T11:53:00Z";
      });
      const fetchImpl = github(data, (suffix, _url, request) => {
        if (suffix.endsWith("search/issues"))
          return Response.json({ total_count: 0, incomplete_results: false, items: [] });
        if (request.method === "POST") return Response.json({ id: 1, type });
        return undefined;
      });
      const digest = await runDbDurationDrift({
        ...options,
        ...paths,
        workspaces,
        fetchImpl,
        publishIssues: true,
        env: workflowEnv,
      });
      expect(digest.state).toBe("unknown");
      expect(digest.error).toContain("ISSUE_CREATION_TYPE_MISMATCH");
      const { dbDurationExitCode } = await import("./release-health-db-duration-drift.mjs");
      expect(dbDurationExitCode(digest.state)).toBe(1);
    },
  );

  it("retains successful issue actions when later publication fails", async () => {
    const paths = await scratch(baseline());
    const data = source(10);
    data.logs = data.logs.map(() => `RUN_WORKSPACES_SUMMARY ${JSON.stringify(summary(workspaceNames, 300001))}`);
    data.jobs.forEach((job) => {
      job.started_at = "2026-10-05T11:54:00Z";
    });
    data.runs.forEach((run) => {
      run.created_at = "2026-10-05T11:53:00Z";
    });
    let writes = 0;
    const fetchImpl = github(data, (suffix, _url, request) => {
      if (suffix.endsWith("search/issues"))
        return Response.json({ total_count: 0, incomplete_results: false, items: [] });
      if (request.method === "POST")
        return ++writes === 1
          ? Response.json({ id: 1, type: { name: "Bug", is_enabled: true } })
          : new Response("", { status: 503 });
      return undefined;
    });
    const digest = await runDbDurationDrift({
      ...options,
      ...paths,
      workspaces,
      fetchImpl,
      publishIssues: true,
      env: workflowEnv,
    });
    expect(digest.state).toBe("unknown");
    expect(digest.error).toBe("GitHub 503: issues");
    expect(writes).toBe(2);
    expect(digest.issueActions).toEqual([{ key: workspaceName, action: "opened" }]);
    expect(JSON.parse(await readFile(paths.outPath, "utf8")).issueActions).toEqual(digest.issueActions);
  });
});
