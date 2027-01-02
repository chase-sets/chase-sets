import { deflateRawSync } from "node:zlib";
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
  renderSliIssue,
  renderSliMarker,
  unzipJsonEntries,
  validateEphemeralVerificationRecord,
  runDeliveryHealthCommand,
} from "./release-health-delivery-health.mjs";
import { SUBCOMMANDS } from "./ops.mjs";
import { renderCircuitMarker } from "./release-health-merge-group-failure-signatures.mjs";
import { parse } from "yaml";

let policy;

const testRepository = "chase-sets/chase-sets";
const testCheckedAt = "2026-07-21T12:00:00.000Z";
async function fixtureJsonPage(path) {
  return { payload: await this.json(path), link: "" };
}

// GitHub's answers for a repository without any pull request, run or issue.
function emptyRepositoryTransport() {
  const ledger = [];
  const fetchImpl = async (url, request = {}) => {
    const parsed = new URL(url);
    const path = parsed.pathname.replace(`/repos/${testRepository}`, "");
    ledger.push({ path, method: request.method ?? "GET" });
    let body;
    if (path === "/graphql")
      body = { data: { search: { issueCount: 0, nodes: [], pageInfo: { hasNextPage: false, endCursor: null } } } };
    else if (path.includes("/workflows/")) body = { total_count: 0, workflow_runs: [] };
    else if (path === "/search/issues") body = { total_count: 0, items: [] };
    else throw new Error(`Unexpected synthetic request ${path}${parsed.search}`);
    return new Response(JSON.stringify(body), { status: 200 });
  };
  return { fetchImpl, ledger };
}

describe("scheduled collection", () => {
  const collect = async (fixture, checkedAt = testCheckedAt) =>
    collectDeliveryHealth(
      {
        repository: fixture.candidate?.repository ?? testRepository,
        checkedAt,
        publicationMode: "hourly",
        updateIssues: false,
        fetchImpl: fixture.fetchImpl,
        sleep: async () => {},
      },
      { policy },
    );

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
      const fixture = emptyRepositoryTransport();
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
              testRepository,
              "--checked-at",
              testCheckedAt,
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

  it("scheduled collection reaches render without replacing source", async () => {
    const workflow = await readFile(
      new URL("../.github/workflows/platform-delivery-health.yml", import.meta.url),
      "utf8",
    );
    expect(workflow).toContain("pnpm run ops -- release-health:delivery-health");
    expect(workflow).toContain("--update-issues true");
    expect(SUBCOMMANDS["release-health:delivery-health"].script).toBe("release-health-delivery-health.mjs");
    const fixture = emptyRepositoryTransport();
    const directory = await mkdtemp(join(tmpdir(), "10968-impl-g1-command-"));
    const out = join(directory, "health.json");
    const markdownOut = join(directory, "health.md");
    const spy = vi.spyOn(globalThis, "fetch").mockImplementation(fixture.fetchImpl);
    try {
      expect(
        await runDeliveryHealthCommand(
          [
            "--repository",
            testRepository,
            "--checked-at",
            testCheckedAt,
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
      expect(await readFile(markdownOut, "utf8")).toContain("| rolling24h |");
      expect(fixture.ledger.every((entry) => entry.method === "GET" || entry.path === "/graphql")).toBe(true);
    } finally {
      spy.mockRestore();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("default-off real-scale command preserves legacy alerts, old retries and independent last-N cohorts", async () => {
    const fixture = emptyRepositoryTransport();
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
        repository: { full_name: testRepository },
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
      repository: { full_name: testRepository },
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
            testRepository,
            "--checked-at",
            testCheckedAt,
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
    const fixture = emptyRepositoryTransport();
    const created = "2026-07-21T10:00:00.000Z";
    const runs = Array.from({ length: 101 }, (_, index) =>
      run(index + 40000, "push", "success", { created_at: created, updated_at: created }),
    );
    for (const defect of [null, "next-link", "page-two-total"]) {
      const requestedPages = [];
      const result = await collectDeliveryHealth(
        {
          repository: testRepository,
          checkedAt: testCheckedAt,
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

  it.each([null, "wrong-attempt", "no-quota", "transient"])(
    "uses only exact attempt timing and leaves out an old run whose metadata changed today (%s)",
    async (defect) => {
      const fixture = emptyRepositoryTransport();
      const pull = {
        id: 26196733348,
        workflow_id: 274293632,
        event: "pull_request",
        repository: { full_name: testRepository },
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
          repository: testRepository,
          checkedAt: testCheckedAt,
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
            if (path.endsWith("/workflows/platform-pr.yml/runs"))
              // Lookups go on above the share left for other workflows; none fit at it.
              response.headers.set("x-ratelimit-remaining", defect === "no-quota" ? "1500" : "1502");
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
        defect === "no-quota"
          ? []
          : [
              `/repos/${testRepository}/actions/runs/${rerun.id}/attempts/2`,
              `/repos/${testRepository}/actions/runs/${merge.id}/attempts/1`,
            ],
      );
    },
  );

  it.each([
    [350, 350, true],
    [901, 900, false],
  ])("times a busy day up to the lookup limit (%i runs, %i lookups)", async (count, lookups, complete) => {
    const fixture = emptyRepositoryTransport();
    const runs = Array.from({ length: count }, (_, index) => ({
      id: index + 60000,
      workflow_id: 274293632,
      event: index % 2 ? "merge_group" : "pull_request",
      repository: { full_name: testRepository },
      head_sha: "a".repeat(40),
      status: "completed",
      conclusion: "success",
      run_attempt: 1,
      created_at: "2026-07-21T10:00:00Z",
      run_started_at: "2026-07-21T10:00:00Z",
      updated_at: "2026-07-21T10:10:00Z",
    }));
    // Finished between the cutoff and the history read, so it was still running at the cutoff.
    const afterCutoff = new Date(Date.parse(testCheckedAt) + 60_000).toISOString();
    Object.assign(runs[0], { run_started_at: "2026-07-21T10:30:00Z", updated_at: afterCutoff });
    let timed = 0;
    const { record } = await collectDeliveryHealth(
      {
        repository: testRepository,
        checkedAt: testCheckedAt,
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
    const client = createGitHubClient({ repository: testRepository, fetchImpl, sleep: async () => {} });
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
      const fixture = emptyRepositoryTransport();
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
          repository: testRepository,
          checkedAt: testCheckedAt,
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
    const end = Date.parse(testCheckedAt);
    const runs = Array.from({ length: 201 }, (_, index) => {
      const created = new Date(Math.floor((index * end) / 201_000) * 1000).toISOString();
      return run(index + 40000, "push", "success", { created_at: created, updated_at: created });
    });
    for (const changed of [false, true]) {
      const fixture = emptyRepositoryTransport();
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
          repository: testRepository,
          checkedAt: testCheckedAt,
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
      const fixture = emptyRepositoryTransport();
      const end = Date.parse(testCheckedAt);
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
          repository: testRepository,
          checkedAt: testCheckedAt,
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
      const fixture = emptyRepositoryTransport();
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
        if (start === 0 && end === Date.parse(testCheckedAt) + 999) {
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
          repository: testRepository,
          checkedAt: testCheckedAt,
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
      { ...policy.collection, requestLimit: 5_001 },
      { ...policy.collection, allowanceReserve: undefined },
    ]) {
      const fetchImpl = vi.fn();
      await expect(
        collectDeliveryHealth(
          {
            repository: testRepository,
            checkedAt: testCheckedAt,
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
    // Only the rerun could need its first attempt read; the other reads are the exact ends of single attempts.
    expect(client.calls.filter((call) => call.includes("/runs/1002/attempts/1"))).toEqual([]);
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
        repository: testRepository,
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
        repository: testRepository,
        checkedAt: testCheckedAt,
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
        repository: testRepository,
        checkedAt: testCheckedAt,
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
      ["ephemeral-verification/diagnostics.json", `{"padding":"${"x".repeat(11 * 1024 * 1024)}"}`, 0],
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
    ["holding", "staging", [], "breaching", "updated"],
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

describe("facts kept from the previous record", () => {
  const checkedAt = "2026-07-18T12:00:00.000Z";
  const factsWorkflow = ".github/workflows/platform-delivery-health.yml";
  const listed = (id, conclusion, overrides = {}) => {
    const {
      jobs: _jobs,
      releaseArtifacts: _records,
      ...run
    } = deployRun(id, conclusion, {
      status: "completed",
      repository: { full_name: testRepository },
      ...overrides,
    });
    return run;
  };
  const job = (runId, index, name, conclusion, steps = [], attempt = 1) => ({
    id: runId * 10 + index,
    run_id: runId,
    run_attempt: attempt,
    name,
    status: conclusion ? "completed" : "in_progress",
    conclusion,
    started_at: iso(45 - index),
    completed_at: conclusion ? iso(40 - index) : null,
    labels: ["ubuntu-latest"],
    html_url: "https://github.com/" + testRepository + "/actions/runs/" + runId + "/job/" + index,
    steps: steps.map(([stepName, stepConclusion], number) => ({
      name: stepName,
      conclusion: stepConclusion,
      status: "completed",
      number: number + 1,
      started_at: iso(44),
      completed_at: iso(43),
    })),
  });
  const history = () => ({
    runs: [
      listed(400, "success"),
      listed(401, "failure"),
      listed(402, "cancelled"),
      listed(403, null, { status: "in_progress" }),
      listed(404, "success", { display_title: "Platform Deploy (staging recovery only)" }),
    ],
    jobs: {
      400: [
        job(400, 1, "Resolve Release", "success", [["Validate staging-only recovery request", "skipped"]]),
        job(400, 2, "Deploy Staging", "success", [["Mark staging applied", "success"]]),
        job(400, 3, "Deploy Production", "success"),
      ],
      401: [
        job(401, 1, "Resolve Release", "success", [["Validate staging-only recovery request", "skipped"]]),
        job(401, 2, "Deploy Staging", "failure", [["Deploy staging Kubernetes release", "failure"]]),
        job(401, 3, "Deploy Production", "skipped"),
      ],
      403: [job(403, 1, "Resolve Release", "success"), job(403, 2, "Deploy Staging", null)],
      404: [
        job(404, 1, "Resolve Release", "success", [["Validate staging-only recovery request", "success"]]),
        job(404, 2, "Deploy Staging", "success", [["Mark staging applied", "success"]]),
        job(404, 3, "Deploy Production", "skipped"),
      ],
    },
    records: {
      400: [
        ["production-release.json", { ...releaseRecord("success"), releaseCommit: "a".repeat(40) }],
        ["production-deploy-root-cause.json", { schemaVersion: "platform-deploy-root-cause/v1", detail: "none" }],
      ],
      401: [
        [
          "staging-release.json",
          {
            ...releaseRecord("failure", {
              stagingResult: "failure",
              stagingApplied: false,
              productionResult: "skipped",
            }),
            attempt: { result: "failure", phase: "staging", reason: "staging-deploy" },
          },
        ],
      ],
    },
  });
  // GitHub's answers for a repository whose only history is these deploy runs.
  const transport = (
    {
      runs,
      jobs,
      records,
      prRuns = [],
      verifications = [],
      pulls = [],
      pullFiles = {},
      pullReviews = {},
      pullChanged = {},
    },
    { previous, failedJobs = [], remaining = "4000" } = {},
  ) => {
    const ledger = [];
    const json = (body) =>
      new Response(JSON.stringify(body), { status: 200, headers: { "x-ratelimit-remaining": remaining } });
    const fetchImpl = async (url) => {
      const parsed = new URL(url);
      const path = parsed.pathname.replace("/repos/" + testRepository, "");
      ledger.push(path);
      if (path === "/graphql")
        return json({
          data: {
            search: { issueCount: pulls.length, nodes: pulls, pageInfo: { hasNextPage: false, endCursor: null } },
          },
        });
      if (path === "/search/issues") return json({ total_count: 0, items: [] });
      const pull = /^\/pulls\/(\d+)(\/files|\/reviews)?$/.exec(path);
      if (pull?.[2] === "/files") return json(pullFiles[pull[1]]);
      if (pull?.[2] === "/reviews") return json(pullReviews[pull[1]]);
      if (pull)
        return json({ number: Number(pull[1]), changed_files: pullChanged[pull[1]] ?? pullFiles[pull[1]].length });
      if (path === "/actions/workflows/platform-delivery-health.yml/runs")
        return json({ total_count: previous ? 1 : 0, workflow_runs: previous ? [previous.run] : [] });
      if (path === "/actions/workflows/" + policy.collection.workflowSources.platformDeploy + "/runs")
        return json({ total_count: runs.length, workflow_runs: runs });
      if (path === "/actions/workflows/" + policy.collection.workflowSources.platformPr + "/runs")
        return json({ total_count: prRuns.length, workflow_runs: prRuns });
      if (path === "/actions/workflows/" + policy.collection.workflowSources.ephemeralVerification + "/runs")
        return json({ total_count: verifications.length, workflow_runs: verifications });
      if (path.includes("/workflows/")) return json({ total_count: 0, workflow_runs: [] });
      const attempt = /^\/actions\/runs\/(\d+)\/attempts\/(\d+)$/.exec(path);
      if (attempt) {
        const listedRun = prRuns.find((run) => run.id === Number(attempt[1]));
        return json({ ...listedRun, run_attempt: Number(attempt[2]), updated_at: iso(30) });
      }
      const [, kind, id, part] = /^\/actions\/(runs|artifacts)\/(\d+)\/(jobs|artifacts|zip)$/.exec(path) ?? [];
      if (part === "jobs") {
        if (failedJobs.includes(Number(id))) return new Response("{}", { status: 500 });
        return json({ total_count: (jobs[id] ?? []).length, jobs: jobs[id] ?? [] });
      }
      if (part === "artifacts") {
        const artifacts =
          previous && Number(id) === previous.run.id
            ? [previous.artifact]
            : records[id]
              ? [{ id: Number(id) + 5000, name: "production-release-health" }]
              : [];
        return json({ total_count: artifacts.length, artifacts });
      }
      if (kind === "artifacts" && previous && Number(id) === previous.artifact.id)
        return new Response(previous.archive);
      if (kind === "artifacts")
        return new Response(
          buildZip(records[Number(id) - 5000].map(([name, record]) => [name, JSON.stringify(record), 8])),
        );
      throw new Error("Unexpected synthetic request " + path);
    };
    return { fetchImpl, ledger };
  };
  const collect = (fixture, collectionPolicy = policy) =>
    collectDeliveryHealth(
      {
        repository: testRepository,
        checkedAt,
        publicationMode: "hourly",
        updateIssues: false,
        fetchImpl: fixture.fetchImpl,
        sleep: async () => {},
      },
      { policy: collectionPolicy },
    );
  const previousRecord = (facts, overrides = {}) => {
    const archive =
      overrides.archive ??
      buildZip([
        ["delivery-health.json", "{}", 8],
        ["delivery-health-facts.json", JSON.stringify(facts), 8],
      ]);
    return {
      run: {
        id: 9001,
        head_branch: "main",
        path: factsWorkflow,
        repository: { full_name: testRepository },
        head_repository: { full_name: testRepository },
        ...overrides.run,
      },
      artifact: {
        id: 77,
        name: "delivery-health-9001",
        expired: false,
        size_in_bytes: archive.length,
        ...overrides.artifact,
      },
      archive,
    };
  };
  const reads = (ledger, part) =>
    ledger
      .map((path) => new RegExp("^/actions/runs/(\\d+)/" + part + "$").exec(path)?.[1])
      .filter(Boolean)
      .map(Number)
      .sort();
  const releases = (record) =>
    Object.fromEntries(Object.entries(record.windows).map(([name, window]) => [name, window.releases]));

  it("gives the same release numbers from the kept fields as from GitHub's full answers", async () => {
    const source = history();
    const first = await collect(transport(source));
    const untrimmed = buildDeliveryHealth({
      checkedAt,
      publicationMode: "hourly",
      repository: testRepository,
      policy,
      source: {
        pulls: [],
        platformPrRuns: [],
        ephemeralRuns: [],
        circuits: [],
        artifactFailures: [],
        deployRuns: source.runs.map((run) => ({
          ...run,
          jobs: source.jobs[run.id] ?? [],
          releaseArtifacts: (source.records[run.id] ?? []).map(([, record]) => record),
        })),
      },
    });
    expect(releases(first.record)).toEqual(releases(untrimmed.record));
    expect(first.record.windows.rolling24h.releases.actual.runCount).toBe(3);
    // The staging recovery counts only through its job and step names.
    expect(first.record.windows.rolling24h.releases.staging).toMatchObject({ eligible: 3, numerator: 2 });
    expect(JSON.stringify(first.facts)).not.toContain("html_url");
    expect(first.facts.deployRuns[400].releaseArtifacts).toEqual([
      expect.objectContaining({ schemaVersion: "release-health/v1", releaseCommit: "a".repeat(40) }),
      { schemaVersion: "platform-deploy-root-cause/v1" },
    ]);
  });

  it("opens a finished deploy run once and a run without jobs never for artifacts", async () => {
    const firstFixture = transport(history());
    const first = await collect(firstFixture);
    expect(reads(firstFixture.ledger, "jobs")).toEqual([400, 401, 402, 403, 404]);
    expect(reads(firstFixture.ledger, "artifacts")).toEqual([400, 401, 403, 404]);
    expect(Object.keys(first.facts.deployRuns)).toEqual(["400", "401", "402", "404"]);

    // Only a finished run is taken from the file, whatever the file says about a running one.
    const running = { attempt: 1, conclusion: null, startedAt: iso(49), jobs: [], releaseArtifacts: [] };
    const written = { ...first.facts, deployRuns: { ...first.facts.deployRuns, 403: running } };
    const secondFixture = transport(history(), { previous: previousRecord(written) });
    const second = await collect(secondFixture);
    expect(reads(secondFixture.ledger, "jobs")).toEqual([403]);
    expect(reads(secondFixture.ledger, "artifacts")).toEqual([403, 9001]);
    expect(secondFixture.ledger.filter((path) => path.endsWith("/zip"))).toEqual(["/actions/artifacts/77/zip"]);
    expect(second.record.windows).toEqual(first.record.windows);
    expect(second.record.slis).toEqual(first.record.slis);
    expect(second.record.completeness).toMatchObject({ status: first.record.completeness.status });
    expect(second.facts).toEqual(first.facts);
  });

  it("reads a run again after a rerun, a changed outcome or a new start", async () => {
    const first = await collect(transport(history()));
    const changed = history();
    changed.runs[0] = { ...changed.runs[0], run_attempt: 2 };
    changed.jobs[400] = changed.jobs[400].map((entry) => ({ ...entry, run_attempt: 2 }));
    changed.runs[1] = { ...changed.runs[1], conclusion: "success" };
    changed.runs[2] = { ...changed.runs[2], run_started_at: iso(48) };
    const fixture = transport(changed, { previous: previousRecord(first.facts) });
    const second = await collect(fixture);
    expect(reads(fixture.ledger, "jobs")).toEqual([400, 401, 402, 403]);
    expect(second.facts.deployRuns[400]).toMatchObject({ attempt: 2 });
    expect(second.facts.deployRuns[401]).toMatchObject({ conclusion: "success" });
  });

  it("does not keep a run that just finished, has no job or an unfinished one, or could not be read", async () => {
    const source = history();
    source.runs[0] = { ...source.runs[0], updated_at: iso(5) };
    const fixture = transport(source, { failedJobs: [401] });
    const { facts } = await collect(fixture);
    expect(Object.keys(facts.deployRuns)).toEqual(["402", "404"]);
    // A failed job read says nothing about artifacts, so they are still read.
    expect(reads(fixture.ledger, "artifacts")).toEqual([400, 401, 403, 404]);

    // A run can be listed as finished while one of its jobs still runs and its record is not uploaded.
    const early = history();
    early.jobs[400][2] = job(400, 3, "Deploy Production", null);
    // A run without jobs is final only when it was cancelled while it waited.
    early.runs[2] = { ...early.runs[2], conclusion: "failure" };
    expect(Object.keys((await collect(transport(early))).facts.deployRuns)).toEqual(["401", "404"]);
  });

  it.each([
    ["another branch", { run: { head_branch: "codex/other" } }],
    ["another workflow", { run: { path: ".github/workflows/other.yml" } }],
    ["another repository", { run: { head_repository: { full_name: "fork/chase-sets" } } }],
    ["an expired artifact", { artifact: { expired: true } }],
    ["an oversized artifact", { artifact: { size_in_bytes: 65 * 1024 * 1024 } }],
    ["a broken archive", { archive: Buffer.from("not a zip") }],
    ["another facts version", { facts: { schemaVersion: "delivery-health-facts/v0" } }],
    ["facts of another repository", { facts: { repository: "fork/chase-sets" } }],
    ["facts without runs", { facts: { deployRuns: null } }],
    ["facts written after this collection's cutoff", { facts: { generatedAt: "2026-07-18T12:00:01.000Z" } }],
    ["facts without a time", { facts: { generatedAt: undefined } }],
    [
      "a run entry of the wrong shape",
      { facts: { deployRuns: { 400: { jobs: [5] }, 401: 7, 402: { jobs: "x" }, 404: { jobs: "x" } } } },
    ],
    [
      "a run entry without jobs, or with jobs for a run that had none",
      { facts: { deployRuns: { 400: { jobs: [] }, 401: { jobs: [] }, 402: { jobs: [5] }, 404: { jobs: [] } } } },
    ],
    [
      "a run entry with an unfinished job",
      {
        facts: {
          deployRuns: Object.fromEntries([400, 401, 402, 404].map((id) => [id, { jobs: [{ status: "in_progress" }] }])),
        },
      },
    ],
  ])("reads every run as before when the previous record is %s", async (_name, overrides) => {
    const first = await collect(transport(history()));
    const kept = overrides.facts
      ? {
          ...first.facts,
          ...overrides.facts,
          ...(overrides.facts.deployRuns && {
            deployRuns: Object.fromEntries(
              Object.entries(first.facts.deployRuns).map(([id, fact]) => [
                id,
                typeof overrides.facts.deployRuns[id] === "object"
                  ? { ...fact, ...overrides.facts.deployRuns[id] }
                  : overrides.facts.deployRuns[id],
              ]),
            ),
          }),
        }
      : first.facts;
    const fixture = transport(history(), { previous: previousRecord(kept, overrides) });
    const second = await collect(fixture);
    expect(reads(fixture.ledger, "jobs")).toEqual([400, 401, 402, 403, 404]);
    expect(second.record.windows).toEqual(first.record.windows);
    expect(second.record.completeness).toEqual(first.record.completeness);
    expect(second.facts).toEqual(first.facts);
  });

  const checked = (id, overrides = {}) => ({
    id,
    workflow_id: 274293632,
    event: "pull_request",
    repository: { full_name: testRepository },
    head_sha: "a".repeat(40),
    status: "completed",
    conclusion: "success",
    run_attempt: 1,
    created_at: iso(60),
    run_started_at: iso(50),
    updated_at: iso(5),
    ...overrides,
  });
  const endReads = (ledger, attempts) =>
    ledger.filter((path) => attempts.some((attempt) => path.endsWith("/runs/" + attempt))).sort();
  const timed = (record) => record.windows.rolling24h.prs.platformPr.combined.executionSeconds;

  it("asks for a finished check run's end once, and needs no allowance for an end it kept", async () => {
    const source = {
      ...history(),
      prRuns: [checked(500), checked(501, { run_attempt: 2, run_started_at: iso(45) }), checked(502)],
    };
    const ends = ["500/attempts/1", "500/attempts/2", "501/attempts/2", "502/attempts/1"];
    const firstFixture = transport(source);
    const first = await collect(firstFixture);
    expect(endReads(firstFixture.ledger, ends)).toHaveLength(3);
    expect(timed(first.record)).toEqual({ sampleCount: 3, p50: 1200, p90: 1200, collectionComplete: true });
    expect(first.facts.timing).toEqual({
      500: { attempt: 1, conclusion: "success", startedAt: iso(50), seconds: 1200 },
      501: { attempt: 2, conclusion: "success", startedAt: iso(45), seconds: 900 },
      502: { attempt: 1, conclusion: "success", startedAt: iso(50), seconds: 1200 },
    });

    // Nothing is left of the allowance this job may spend on lookups.
    const secondFixture = transport(source, { previous: previousRecord(first.facts), remaining: "1500" });
    const second = await collect(secondFixture);
    expect(endReads(secondFixture.ledger, ends)).toEqual([]);
    expect(timed(second.record)).toEqual(timed(first.record));
    expect(second.facts.timing).toEqual(first.facts.timing);

    const rerun = { ...source, prRuns: [checked(500, { run_attempt: 2 }), ...source.prRuns.slice(1)] };
    const thirdFixture = transport(rerun, { previous: previousRecord(first.facts) });
    const third = await collect(thirdFixture);
    // The first attempt of a rerun is a separate read, for first-attempt success.
    expect(endReads(thirdFixture.ledger, ends.slice(1))).toEqual(["/actions/runs/500/attempts/2"]);
    expect(third.facts.timing[500]).toMatchObject({ attempt: 2, seconds: 1200 });

    const { timing } = first.facts;
    const unusable = {
      500: { ...timing[500], startedAt: iso(51) },
      501: { ...timing[501], conclusion: "failure" },
      502: { ...timing[502], seconds: -1 },
    };
    const fourthFixture = transport(source, { previous: previousRecord({ ...first.facts, timing: unusable }) });
    const fourth = await collect(fourthFixture);
    expect(endReads(fourthFixture.ledger, ends)).toHaveLength(3);
    expect(fourth.facts.timing).toEqual(timing);

    // One request above the reserve, every end is still read.
    const amplefixture = transport(source, { remaining: "1501" });
    expect(timed((await collect(amplefixture)).record)).toMatchObject({ sampleCount: 3, collectionComplete: true });
    expect(endReads(amplefixture.ledger, ends)).toHaveLength(3);
  });

  it("starts no run or pull request once the allowance is short, finishes the one it began, reports the rest unread and reads it next time", async () => {
    const source = {
      ...history(),
      prRuns: [checked(500), checked(501, { run_attempt: 2, run_started_at: iso(45) })],
      verifications: [listed(600, "success")],
      // The older pull request is listed first.
      pulls: [
        [7, 200],
        [8, 100],
      ].map(([number, minutes]) => ({
        number,
        state: "MERGED",
        isDraft: false,
        createdAt: iso(300),
        updatedAt: iso(minutes),
        mergedAt: iso(minutes),
        timelineItems: { nodes: [] },
      })),
      pullFiles: { 7: [], 8: [] },
      pullReviews: { 7: [], 8: [] },
    };
    // Newest first: 403, 401, 404, 402, 400.
    [55, 52, 54, 51, 53].forEach((minutes, index) => {
      source.runs[index] = { ...source.runs[index], created_at: iso(minutes) };
    });
    const limited = (requestLimit) => ({
      ...policy,
      collection: { ...policy.collection, concurrency: 1, requestLimit },
    });
    const optional = (ledger) => ledger.filter((path) => /^\/pulls\/|\/(jobs|artifacts|zip|attempts\/\d+)$/.test(path));
    const breaching = ({ record }) => record.slis.filter((sli) => sli.status === "breaching").map((sli) => sli.id);
    const full = await collect(transport(source));

    // The lists alone already pass the limit: nothing is read per run or pull request.
    const noneFixture = transport(source);
    const none = await collect(noneFixture, limited(0));
    expect(optional(noneFixture.ledger)).toEqual([]);
    expect(none.record.completeness.reasons).toEqual(
      expect.arrayContaining([
        ...[400, 401, 402, 403, 404, 600].map((id) => "source:jobs:" + id),
        "truncated:pull-request-nested-data",
      ]),
    );
    expect(none.record.completeness.reasons).toContain("source:request-allowance");
    expect(none.record.completeness.actualReleases.status).toBe("partial");
    // An unread run is no release, an unread end no duration and an unread first attempt no outcome.
    expect(releases(full.record).rolling7d.actual.runCount).toBe(3);
    expect(releases(none.record).rolling7d).toMatchObject({ actual: { runCount: 0 }, staging: { eligible: 0 } });
    expect(timed(none.record)).toMatchObject({ sampleCount: 0, p90: null, collectionComplete: false });
    const firstAttempts = ({ record }) => record.windows.rolling24h.prs.platformPr.pullRequest.firstAttempt;
    expect(firstAttempts(full)).toMatchObject({ unknown: 0, coverage: "complete", collectionComplete: true });
    expect(firstAttempts(none)).toMatchObject({
      unknown: 1,
      coverage: "partial",
      collectionComplete: false,
      successRate: null,
    });
    expect(breaching(none)).toEqual(breaching(full));
    expect(none.facts).toMatchObject({ deployRuns: {}, timing: {}, pulls: {} });

    // The counter of the answers stops them the same way, whatever the number of requests.
    const shortFixture = transport(source, { remaining: "1500" });
    const short = await collect(shortFixture);
    expect(shortFixture.ledger).toEqual(noneFixture.ledger);
    expect(short.record.completeness.reasons).toEqual(none.record.completeness.reasons);

    // Four more requests read a first attempt and the newest run, and leave one for the next run.
    // It is read to its end, two requests past the limit: the check is made per run, not per request.
    const someFixture = transport(source);
    const some = await collect(someFixture, limited(noneFixture.ledger.length + 4));
    expect(someFixture.ledger).toHaveLength(noneFixture.ledger.length + 6);
    expect(reads(someFixture.ledger, "jobs")).toEqual([401, 403]);
    expect(reads(someFixture.ledger, "artifacts")).toEqual([401, 403]);
    expect(someFixture.ledger.filter((path) => path.endsWith("/zip"))).toHaveLength(1);
    expect(optional(someFixture.ledger)).toHaveLength(6);
    expect(some.record.completeness.reasons.filter((reason) => reason.startsWith("source:jobs:"))).toEqual([
      "source:jobs:404",
      "source:jobs:402",
      "source:jobs:400",
      "source:jobs:600",
    ]);
    expect(Object.keys(some.facts.deployRuns)).toEqual(["401"]);

    // One pull request short of everything, the older one is left.
    const everything = transport(source);
    await collect(everything, limited(5_000));
    const lastFixture = transport(source);
    const last = await collect(lastFixture, limited(everything.ledger.length - 4));
    expect(lastFixture.ledger.filter((path) => path.startsWith("/pulls/"))).toEqual([
      "/pulls/8",
      "/pulls/8/files",
      "/pulls/8/reviews",
    ]);
    expect(last.record.completeness.reasons).toEqual([
      "source:request-allowance",
      "truncated:pull-request-nested-data",
    ]);

    // With only exact ends withheld, the record still says that it is incomplete.
    const timedOnly = { ...history(), prRuns: [checked(500)] };
    const allTimed = transport(timedOnly);
    await collect(allTimed, limited(5_000));
    const untimed = await collect(transport(timedOnly), limited(allTimed.ledger.length - 1));
    expect(untimed.record.completeness).toMatchObject({ status: "partial", reasons: ["source:request-allowance"] });
    expect(timed(untimed.record)).toMatchObject({ sampleCount: 0, p90: null, collectionComplete: false });
    expect(Object.keys(last.facts.pulls)).toEqual(["8"]);

    // The next collection reads what was left and gives the numbers of one that read everything.
    const nextFixture = transport(source, { previous: previousRecord(some.facts) });
    const next = await collect(nextFixture);
    // A verification run is not kept, so its jobs are read again.
    expect(reads(nextFixture.ledger, "jobs")).toEqual([400, 402, 403, 404, 600]);
    expect(next.record.windows).toEqual(full.record.windows);
    expect(next.record.slis).toEqual(full.record.slis);
    expect(next.record.completeness).toEqual(full.record.completeness);
    expect(next.facts).toEqual(full.facts);
  });

  it("reads a pull request's files and reviews again only after it changed", async () => {
    const generated =
      "@@ -1 +1 @@\n // Generated by scripts/sync-workspace-metadata.mjs. Do not edit by hand.\n" +
      "+row\n".repeat(400);
    const pull = {
      number: 7,
      state: "MERGED",
      isDraft: false,
      createdAt: iso(300),
      updatedAt: iso(200),
      mergedAt: iso(200),
      timelineItems: { nodes: [] },
    };
    const changed = (filename, additions, deletions, rest = {}) => ({
      sha: "a".repeat(40),
      filename,
      status: "modified",
      additions,
      deletions,
      changes: additions + deletions,
      blob_url: "https://github.com/" + testRepository + "/blob/main/" + filename,
      ...rest,
    });
    const files = [
      changed("scripts/sync-workspace-metadata.mjs", 3, 1, { patch: "@@ -1 +1 @@\n+line" }),
      changed("deployables/platform-api/src/generated/context-registry.ts", 400, 0, { patch: generated }),
      // Counted for its earlier name, although its patch proves it generated.
      changed("deployables/platform-api/src/generated/moved.ts", 7, 0, {
        status: "renamed",
        previous_filename: "docs/moved.md",
        patch: generated,
      }),
      // Without lines or a patch, a rename counts as a file and anything else as binary.
      changed("assets/renamed.png", 0, 0, { status: "renamed", previous_filename: "assets/old.png" }),
      changed("assets/logo.png", 0, 0, { status: "added" }),
    ];
    const reviews = [
      { id: 1, state: "APPROVED" },
      { id: 2, state: "COMMENTED" },
    ];
    const source = { ...history(), pulls: [pull], pullFiles: { 7: files }, pullReviews: { 7: reviews } };
    const pullReads = (ledger) => ledger.filter((path) => path.startsWith("/pulls/")).sort();
    const measured = (record) => {
      const { changedFiles, nonGeneratedChurn, reviews: reviewCounts, prScope } = record.windows.rolling24h.prs;
      return { changedFiles, nonGeneratedChurn, reviewCounts, prScope };
    };

    const firstFixture = transport(source);
    const first = await collect(firstFixture);
    expect(pullReads(firstFixture.ledger)).toEqual(["/pulls/7", "/pulls/7/files", "/pulls/7/reviews"]);
    const untrimmed = buildDeliveryHealth({
      checkedAt,
      publicationMode: "hourly",
      repository: testRepository,
      policy,
      source: {
        pulls: [
          {
            number: 7,
            state: "MERGED",
            createdAt: pull.createdAt,
            updatedAt: pull.updatedAt,
            readyForReviewAt: pull.createdAt,
            mergedAt: pull.mergedAt,
            changedFiles: 5,
            reviewCount: 2,
            approvedReviewCount: 1,
            files,
          },
        ],
        platformPrRuns: [],
        deployRuns: [],
        ephemeralRuns: [],
        circuits: [],
        artifactFailures: [],
      },
    });
    expect(measured(first.record)).toEqual(measured(untrimmed.record));
    // The generated file is left out only through the header in its patch.
    expect(measured(first.record)).toMatchObject({
      changedFiles: { p50: 5 },
      reviewCounts: { submitted: 2, approved: 1 },
      prScope: { evaluated: 1, normalizedLines: { p50: 11 }, normalizedFiles: { p50: 3 } },
    });
    expect(first.facts.pulls[7].files[1].patch).toBe(
      "// Generated by scripts/sync-workspace-metadata.mjs. Do not edit by hand.",
    );
    expect(JSON.stringify(first.facts.pulls)).not.toMatch(/blob_url|\+row/);

    const secondFixture = transport(source, { previous: previousRecord(first.facts) });
    const second = await collect(secondFixture);
    expect(pullReads(secondFixture.ledger)).toEqual([]);
    expect(measured(second.record)).toEqual(measured(first.record));
    expect(second.facts.pulls).toEqual(first.facts.pulls);

    const moved = { ...source, pulls: [{ ...pull, updatedAt: iso(100) }] };
    const thirdFixture = transport(moved, { previous: previousRecord(first.facts) });
    const third = await collect(thirdFixture);
    expect(pullReads(thirdFixture.ledger)).toHaveLength(3);
    expect(third.facts.pulls[7].updatedAt).toBe(iso(100));

    // An entry that fails the checks a fresh answer gets is read again and never fails the report.
    const kept = first.facts.pulls[7];
    for (const entry of [
      7,
      { ...kept, files: [null] },
      { ...kept, files: [{ ...kept.files[0], status: "unheard-of" }] },
      { ...kept, files: [{ ...kept.files[0], additions: "3" }] },
      { ...kept, reviewCount: "2" },
      { ...kept, files: [] },
      { ...kept, changedFiles: 6 },
      { ...kept, approvedReviewCount: 3 },
      { ...kept, approvedReviewCount: -1 },
    ]) {
      const fixture = transport(source, { previous: previousRecord({ ...first.facts, pulls: { 7: entry } }) });
      const again = await collect(fixture);
      expect(pullReads(fixture.ledger)).toHaveLength(3);
      expect(again.record.completeness).toEqual(first.record.completeness);
      expect(again.facts.pulls).toEqual(first.facts.pulls);
    }

    // Only a merged pull request is final, and only once its details have had time to settle.
    const open = { ...source, pulls: [{ ...pull, state: "OPEN", mergedAt: null }] };
    const openFixture = transport(open, { previous: previousRecord(first.facts) });
    expect((await collect(openFixture)).facts.pulls).toEqual({});
    expect(pullReads(openFixture.ledger)).toHaveLength(3);
    const fresh = { ...source, pulls: [{ ...pull, updatedAt: iso(5), mergedAt: iso(5) }] };
    expect((await collect(transport(fresh))).facts.pulls).toEqual({});
    // One whose file list came back shorter than its own count is neither kept nor a sample.
    const short = await collect(transport({ ...source, pullChanged: { 7: 6 } }));
    expect(short.facts.pulls).toEqual({});
    expect(measured(short.record)).toMatchObject({ nonGeneratedChurn: { sampleCount: 0 }, prScope: { evaluated: 0 } });
    expect(short.record.windows.rolling24h.prs.detailsUnread).toBe(1);
    expect(short.record.completeness.reasons).toEqual(["truncated:pull-request-nested-data"]);

    // A pull request whose files and reviews were not read is no sample of size, churn, reviews or scope.
    const unread = await collect(transport(source, { remaining: "1500" }));
    expect(measured(unread.record)).toMatchObject({
      changedFiles: { sampleCount: 0, p50: null },
      nonGeneratedChurn: { sampleCount: 0, p50: null },
      reviewCounts: { submitted: 0, approved: 0 },
      prScope: { evaluated: 0 },
    });
    expect(unread.record.windows.rolling24h.prs).toMatchObject({ created: 1, detailsUnread: 1 });
    expect(first.record.windows.rolling24h.prs.detailsUnread).toBe(0);
    expect(unread.record.completeness.reasons).toEqual(
      expect.arrayContaining(["source:request-allowance", "truncated:pull-request-nested-data"]),
    );
  });

  it("spends single, bounded requests on the previous record, and one when it does not answer", async () => {
    const first = await collect(transport(history()));
    const fixture = transport(history(), { previous: previousRecord(first.facts) });
    const bounded = [];
    const watching = (unanswered) => async (url, request) => {
      const path = new URL(url).pathname.split("/actions/")[1];
      if (request?.signal) bounded.push(path);
      return path === unanswered ? new Response("{}", { status: 503 }) : fixture.fetchImpl(url, request);
    };
    await collect({ fetchImpl: watching() });
    expect(bounded).toEqual(["workflows/platform-delivery-health.yml/runs", "runs/9001/artifacts", "artifacts/77/zip"]);
    expect(reads(fixture.ledger, "jobs")).toEqual([403]);

    for (const unanswered of bounded.splice(0)) {
      fixture.ledger.length = 0;
      const second = await collect({ fetchImpl: watching(unanswered) });
      expect(bounded.splice(0).filter((path) => path === unanswered)).toHaveLength(1);
      expect(reads(fixture.ledger, "jobs")).toEqual([400, 401, 402, 403, 404]);
      expect(second.record.completeness).toEqual(first.record.completeness);
    }
  });

  it("passes the previous facts on when the lists they are compared with cannot be read", async () => {
    const first = await collect(transport(history()));
    const previous = {
      ...first.facts,
      timing: { 500: { attempt: 1, conclusion: "success", startedAt: iso(50), seconds: 1200 } },
      pulls: { 7: { updatedAt: iso(200), changedFiles: 0, files: [], reviewCount: 0, approvedReviewCount: 0 } },
    };
    const fixture = transport(history(), { previous: previousRecord(previous) });
    const { platformDeploy, platformPr } = policy.collection.workflowSources;
    const unreadable = ["/graphql", "/workflows/" + platformDeploy + "/runs", "/workflows/" + platformPr + "/runs"];
    const fetchImpl = async (url) =>
      unreadable.some((path) => new URL(url).pathname.endsWith(path))
        ? new Response("{}", { status: 500 })
        : fixture.fetchImpl(url);
    const second = await collect({ fetchImpl });
    expect(second.record.completeness.status).not.toBe("complete");
    expect(second.facts).toEqual(previous);
  });

  it("writes the facts beside the record, in the folder the workflow uploads under the name the next run looks for", async () => {
    const workflow = parse(
      await readFile(new URL("../.github/workflows/platform-delivery-health.yml", import.meta.url), "utf8"),
    );
    const steps = workflow.jobs.publish.steps;
    const folder = "artifacts/release-health/delivery-health/";
    expect(steps.find((step) => step.id === "collect").run).toContain("--out " + folder + "delivery-health.json");
    expect(steps.find((step) => step.name === "Upload delivery-health record").with).toMatchObject({
      name: "delivery-health-$" + "{{ github.run_id }}",
      path: folder,
    });
    expect(workflow.permissions.actions).toBe("read");

    const fixture = transport(history());
    const directory = await mkdtemp(join(tmpdir(), "delivery-health-facts-"));
    const spy = vi.spyOn(globalThis, "fetch").mockImplementation(fixture.fetchImpl);
    try {
      const status = await runDeliveryHealthCommand(
        [
          "--repository",
          testRepository,
          "--checked-at",
          checkedAt,
          "--out",
          join(directory, "delivery-health.json"),
          "--github-summary",
          join(directory, "summary.md"),
          "--update-issues",
          "false",
        ],
        {},
        { policy },
      );
      expect(status).toBe(0);
      const facts = JSON.parse(await readFile(join(directory, "delivery-health-facts.json"), "utf8"));
      expect(facts).toMatchObject({ schemaVersion: "delivery-health-facts/v1", repository: testRepository });
      expect(Object.keys(facts.deployRuns)).toEqual(["400", "401", "402", "404"]);
    } finally {
      spy.mockRestore();
      await rm(directory, { recursive: true, force: true });
    }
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
    workloads: ["platform-smoke", "stripe-money-smoke"],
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
