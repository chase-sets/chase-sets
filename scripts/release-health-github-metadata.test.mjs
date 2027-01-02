import { describe, expect, it } from "vitest";
import {
  buildReleaseHealthGithubMetadata,
  collectReleaseHealthGithubMetadata,
  formatGithubOutput,
  isCalendarInstant,
  validateStagingAdvisorySummary,
} from "./release-health-github-metadata.mjs";

const releaseCommit = "225e00cb6e3772770b3ae764c30b5d9e6d03aa42";

function stagingSummary({ seeded = false } = {}) {
  const image = {
    releaseCommit,
    platformImage: `registry.example.invalid/synthetic-platform:${releaseCommit}`,
    platformImageDigest: `sha256:${"d".repeat(64)}`,
  };
  const checkedAt = "2026-07-21T11:00:00.000Z";
  return {
    schemaVersion: `staging-advisory-evidence/${seeded ? "v2" : "v3"}`,
    checkedAt,
    ...image,
    admission: { outcome: "admitted", error: "" },
    freshness: {
      status: "fresh",
      reason: "synthetic complete window",
      requested: { ...image },
      observed: { ...image, supersedingIdentity: false },
      publicationAt: checkedAt,
      windowCensus: { admissionAt: "2026-07-21T10:30:00.000Z", publicationAt: checkedAt, overlaps: [] },
    },
    postWindow: { outcome: "success", error: "" },
    ...(seeded ? { scenarioSeed: { outcome: "success" } } : {}),
    marketplaceE2e: { outcome: "success" },
    failedPhases: [],
  };
}

describe("release health GitHub metadata", () => {
  it("validates a closed staging summary and real calendar instants", () => {
    expect(validateStagingAdvisorySummary(stagingSummary())).toEqual([]);
    for (const instant of [
      "2026-02-30T12:00:00Z",
      "2026-07-21T24:00:00Z",
      "2026-07-21T12:00:00",
      "2026-07-21",
      "2026-07-21T12:00:00+24:00",
    ])
      expect(isCalendarInstant(instant), instant).toBe(false);
    for (const mutate of [
      (summary) => {
        summary.extra = true;
      },
      (summary) => {
        summary.schemaVersion = "staging-advisory-evidence/v999";
      },
      (summary) => {
        summary.freshness.requested.extra = true;
      },
      (summary) => {
        summary.freshness.observed.extra = true;
      },
      (summary) => {
        summary.freshness.windowCensus.overlaps = [
          {
            workflow: "synthetic.yml",
            runId: 1,
            job: "synthetic",
            conclusion: "success",
            status: "completed",
            extra: true,
          },
        ];
      },
      (summary) => {
        summary.freshness.windowCensus = {};
      },
      (summary) => {
        summary.checkedAt = "2026-02-30T12:00:00Z";
      },
    ]) {
      const summary = stagingSummary();
      mutate(summary);
      expect(validateStagingAdvisorySummary(summary)).toEqual(["staging-summary-invalid"]);
    }
  });

  it("still reads the summaries of runs that seeded, and keeps the two forms apart", () => {
    expect(validateStagingAdvisorySummary(stagingSummary({ seeded: true }))).toEqual([]);
    const failed = { ...stagingSummary({ seeded: true }), scenarioSeed: { outcome: "failure" } };
    failed.freshness = { ...failed.freshness, status: "stale" };
    expect(validateStagingAdvisorySummary({ ...failed, failedPhases: ["scenario-seed"] })).toEqual([]);
    for (const summary of [
      failed,
      { ...failed, failedPhases: ["scenario-seed"], freshness: { ...failed.freshness, status: "fresh" } },
      { ...stagingSummary(), scenarioSeed: { outcome: "success" } },
      { ...stagingSummary(), schemaVersion: "staging-advisory-evidence/v2" },
      {
        ...stagingSummary(),
        freshness: { ...stagingSummary().freshness, status: "stale" },
        failedPhases: ["scenario-seed"],
      },
    ])
      expect(validateStagingAdvisorySummary(summary)).toEqual(["staging-summary-invalid"]);
  });

  it("derives PR and merge queue timestamps from GitHub API records", () => {
    const metadata = buildReleaseHealthGithubMetadata({
      releaseCommit,
      pull: {
        number: 517,
        created_at: "2026-06-01T03:16:21Z",
        draft: false,
        merged_at: "2026-06-01T03:18:45Z",
        merge_commit_sha: releaseCommit,
      },
      reviews: [
        { state: "COMMENTED", submitted_at: "2026-06-01T03:17:10Z" },
        { state: "APPROVED", submitted_at: "2026-06-01T03:17:20Z" },
        { state: "APPROVED", submitted_at: "2026-06-01T03:17:30Z" },
      ],
      timeline: [
        { event: "added_to_merge_queue", created_at: "2026-06-01T03:17:55Z" },
        { event: "removed_from_merge_queue", created_at: "2026-06-01T03:18:44Z" },
        { event: "merged", created_at: "2026-06-01T03:18:45Z", commit_id: releaseCommit },
      ],
      mergeGroupRuns: [{ created_at: "2026-06-01T03:18:13Z" }],
      branchRules: [{ type: "merge_queue", parameters: { max_entries_to_merge: 2 } }],
    });

    expect(metadata).toEqual({
      pullRequestNumber: 517,
      prOpenedAt: "2026-06-01T03:16:21Z",
      prReadyForReviewAt: "2026-06-01T03:16:21Z",
      prApprovedAt: "2026-06-01T03:17:30Z",
      queueQueuedAt: "2026-06-01T03:17:55Z",
      queueMergeGroupStartedAt: "2026-06-01T03:18:13Z",
      queueMergedAt: "2026-06-01T03:18:45Z",
      queueDequeuedAt: null,
      queueFailureReason: null,
      queueBatchSize: 2,
      mergeSha: releaseCommit,
    });
  });

  it("refuses a repository-id Link that changes identity between pages", async () => {
    const responses = new Map([
      [`/repos/chase-sets/chase-sets/commits/${releaseCommit}/pulls`, [{ id: 1, number: 1 }]],
      ["/repos/chase-sets/chase-sets/pulls/1", { number: 1, created_at: "2026-06-01T03:16:21Z" }],
      ["/repos/chase-sets/chase-sets/pulls/1/reviews?per_page=100", []],
      ["/repos/chase-sets/chase-sets/issues/1/timeline?per_page=100", []],
      [
        `/repos/chase-sets/chase-sets/actions/runs?head_sha=${releaseCommit}&event=merge_group&per_page=100`,
        { workflow_runs: [] },
      ],
      ["/repos/chase-sets/chase-sets/rules/branches/main?per_page=100", []],
    ]);
    await expect(
      collectReleaseHealthGithubMetadata(
        { repository: "chase-sets/chase-sets", releaseCommit },
        {
          fetchImpl: async (url) => {
            const parsed = new URL(url);
            if (parsed.pathname.endsWith("/commits/" + releaseCommit + "/pulls")) {
              const page = Number(parsed.searchParams.get("page"));
              const headers = {};
              if (page === 1) {
                const next = new URL(parsed);
                next.pathname = "/repositories/2/commits/" + releaseCommit + "/pulls";
                next.searchParams.set("page", "2");
                headers.link = `<${next.href}>; rel="next"`;
              }
              return new Response(
                JSON.stringify({
                  total_count: 200,
                  items: Array.from({ length: 100 }, (_, id) => ({
                    id: (page - 1) * 100 + id,
                    number: (page - 1) * 100 + id + 1,
                  })),
                }),
                { headers },
              );
            }
            return metadataFixtureResponse(url, responses);
          },
        },
      ),
    ).rejects.toThrow("collection_incomplete");
  });

  it("uses ready-for-review timeline evidence for draft PRs", () => {
    const metadata = buildReleaseHealthGithubMetadata({
      releaseCommit,
      pull: {
        number: 12,
        created_at: "2026-06-01T02:00:00Z",
        draft: false,
        merged_at: null,
        merge_commit_sha: null,
      },
      reviews: [],
      timeline: [
        { event: "ready_for_review", created_at: "2026-06-01T02:30:00Z" },
        { event: "added_to_merge_queue", created_at: "2026-06-01T03:00:00Z" },
        { event: "removed_from_merge_queue", created_at: "2026-06-01T03:05:00Z", reason: "required-check-failed" },
      ],
      mergeGroupRuns: [],
    });

    expect(metadata).toMatchObject({
      prReadyForReviewAt: "2026-06-01T02:30:00Z",
      queueQueuedAt: "2026-06-01T03:00:00Z",
      queueDequeuedAt: "2026-06-01T03:05:00Z",
      queueFailureReason: "required-check-failed",
      mergeSha: releaseCommit,
    });
  });

  it("accepts identity-less provider timeline events with a deterministic composite identity", async () => {
    const responses = new Map([
      [`/repos/chase-sets/chase-sets/commits/${releaseCommit}/pulls`, [{ id: 517, number: 517 }]],
      [
        "/repos/chase-sets/chase-sets/pulls/517",
        {
          number: 517,
          created_at: "2026-06-01T03:16:21Z",
          draft: false,
          merged_at: "2026-06-01T03:18:45Z",
          merge_commit_sha: releaseCommit,
        },
      ],
      ["/repos/chase-sets/chase-sets/pulls/517/reviews?per_page=100", []],
      [
        "/repos/chase-sets/chase-sets/issues/517/timeline?per_page=100",
        [{ event: "cross-referenced", created_at: "2026-06-01T03:17:55Z", source: { issue: { number: 517 } } }],
      ],
      [
        `/repos/chase-sets/chase-sets/actions/runs?head_sha=${releaseCommit}&event=merge_group&per_page=100`,
        { workflow_runs: [] },
      ],
      ["/repos/chase-sets/chase-sets/rules/branches/main?per_page=100", []],
    ]);
    const metadata = await collectReleaseHealthGithubMetadata(
      { repository: "chase-sets/chase-sets", releaseCommit },
      { fetchImpl: async (url) => metadataFixtureResponse(url, responses) },
    );
    expect(metadata.pullRequestNumber).toBe(517);
  });

  it("collects metadata through the GitHub REST API", async () => {
    const calls = [];
    const responses = new Map([
      [`/repos/chase-sets/chase-sets/commits/${releaseCommit}/pulls`, [{ id: 517, number: 517 }]],
      [
        "/repos/chase-sets/chase-sets/pulls/517",
        {
          number: 517,
          created_at: "2026-06-01T03:16:21Z",
          draft: false,
          merged_at: "2026-06-01T03:18:45Z",
          merge_commit_sha: releaseCommit,
        },
      ],
      ["/repos/chase-sets/chase-sets/pulls/517/reviews?per_page=100", []],
      [
        "/repos/chase-sets/chase-sets/issues/517/timeline?per_page=100",
        [{ event: "added_to_merge_queue", created_at: "2026-06-01T03:17:55Z" }],
      ],
      [
        `/repos/chase-sets/chase-sets/actions/runs?head_sha=${releaseCommit}&event=merge_group&per_page=100`,
        { workflow_runs: [{ id: 518, created_at: "2026-06-01T03:18:13Z" }] },
      ],
      [
        "/repos/chase-sets/chase-sets/rules/branches/main?per_page=100",
        [{ type: "merge_queue", parameters: { max_entries_to_merge: 2 } }],
      ],
    ]);

    const metadata = await collectReleaseHealthGithubMetadata(
      { repository: "chase-sets/chase-sets", releaseCommit, token: "token" },
      {
        fetchImpl: async (url) => {
          calls.push(new URL(url).pathname + new URL(url).search);
          return metadataFixtureResponse(url, responses);
        },
      },
    );

    expect(calls).toContain(
      `/repos/chase-sets/chase-sets/actions/runs?head_sha=${releaseCommit}&event=merge_group&per_page=100&page=1`,
    );
    expect(metadata.queueMergeGroupStartedAt).toBe("2026-06-01T03:18:13Z");
    expect(metadata.queueBatchSize).toBe(2);
  });

  it("keeps release timing metadata when branch rules are unavailable", async () => {
    const responses = new Map([
      [`/repos/chase-sets/chase-sets/commits/${releaseCommit}/pulls`, [{ id: 517, number: 517 }]],
      [
        "/repos/chase-sets/chase-sets/pulls/517",
        {
          number: 517,
          created_at: "2026-06-01T03:16:21Z",
          draft: false,
          merged_at: "2026-06-01T03:18:45Z",
          merge_commit_sha: releaseCommit,
        },
      ],
      ["/repos/chase-sets/chase-sets/pulls/517/reviews?per_page=100", []],
      [
        "/repos/chase-sets/chase-sets/issues/517/timeline?per_page=100",
        [{ event: "added_to_merge_queue", created_at: "2026-06-01T03:17:55Z" }],
      ],
      [
        `/repos/chase-sets/chase-sets/actions/runs?head_sha=${releaseCommit}&event=merge_group&per_page=100`,
        { workflow_runs: [{ id: 518, created_at: "2026-06-01T03:18:13Z" }] },
      ],
    ]);

    const metadata = await collectReleaseHealthGithubMetadata(
      { repository: "chase-sets/chase-sets", releaseCommit, token: "token" },
      {
        fetchImpl: async (url) => {
          const path = new URL(url).pathname;
          if (path.endsWith("/rules/branches/main")) {
            return { ok: false, status: 404, json: async () => ({}) };
          }
          return metadataFixtureResponse(url, responses);
        },
      },
    );

    expect(metadata.queueMergeGroupStartedAt).toBe("2026-06-01T03:18:13Z");
    expect(metadata.queueBatchSize).toBeNull();
  });

  it("formats stable GitHub Actions outputs", () => {
    expect(
      formatGithubOutput({
        pullRequestNumber: 517,
        prOpenedAt: "2026-06-01T03:16:21Z",
        prReadyForReviewAt: "2026-06-01T03:16:21Z",
        prApprovedAt: null,
        queueQueuedAt: "2026-06-01T03:17:55Z",
        queueMergeGroupStartedAt: "2026-06-01T03:18:13Z",
        queueMergedAt: "2026-06-01T03:18:45Z",
        queueDequeuedAt: null,
        queueFailureReason: null,
        queueBatchSize: 2,
        mergeSha: releaseCommit,
      }),
    ).toContain("queue_merge_group_started_at=2026-06-01T03:18:13Z\n");
    expect(
      formatGithubOutput({
        pullRequestNumber: 517,
        prOpenedAt: "2026-06-01T03:16:21Z",
        prReadyForReviewAt: "2026-06-01T03:16:21Z",
        prApprovedAt: null,
        queueQueuedAt: "2026-06-01T03:17:55Z",
        queueMergeGroupStartedAt: "2026-06-01T03:18:13Z",
        queueMergedAt: "2026-06-01T03:18:45Z",
        queueDequeuedAt: null,
        queueFailureReason: null,
        queueBatchSize: 2,
        mergeSha: releaseCommit,
      }),
    ).toContain("queue_batch_size=2\n");
  });
});

function metadataFixtureResponse(url, responses) {
  const parsed = new URL(url);
  parsed.searchParams.delete("page");
  if (/\/commits\/[^/]+\/pulls$/.test(parsed.pathname)) parsed.searchParams.delete("per_page");
  let value = responses.get(parsed.pathname + parsed.search);
  if (value?.workflow_runs) value = { total_count: value.workflow_runs.length, workflow_runs: value.workflow_runs };
  return new Response(JSON.stringify(value), { status: value === undefined ? 404 : 200 });
}
