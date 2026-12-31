import { describe, expect, it, vi } from "vitest";
import { DB_DURATION_BOUND_BATCH_SIZE, readDbDurationCompletionBounds } from "./db-duration-completion-bounds.mjs";

const repository = "chase-sets/chase-sets";
const checkedAt = "2026-12-10T06:06:51Z";
const path = ".github/workflows/platform-pr.yml";
const created = "2026-12-07T16:47:40Z";
const end = "2026-12-07T17:27:08Z";

function run(id = 47870428633) {
  return {
    id,
    node_id: `WFR_${id}`,
    check_suite_id: id + 10,
    head_sha: "a".repeat(40),
    path,
    event: "merge_group",
    status: "completed",
    run_attempt: 1,
    created_at: created,
  };
}

function check(run, id, name, completedAt, conclusion = "SUCCESS") {
  return {
    databaseId: id,
    name,
    status: "COMPLETED",
    conclusion,
    startedAt: created,
    completedAt,
    detailsUrl: `https://github.com/${repository}/actions/runs/${run.id}/job/${id}`,
  };
}

function node(run, checks = [check(run, 1001, "DB Profile Tests (api)", end)]) {
  return {
    id: run.node_id,
    databaseId: run.id,
    runAttempt: 1,
    event: run.event,
    createdAt: created,
    file: { path },
    checkSuite: {
      status: "COMPLETED",
      databaseId: run.check_suite_id,
      repository: { nameWithOwner: repository },
      commit: { oid: run.head_sha },
      checkRuns: { totalCount: checks.length, pageInfo: { hasNextPage: false }, nodes: checks },
    },
  };
}

function collect(runs, requestGraphql) {
  return readDbDurationCompletionBounds({ runs, repository, checkedAt, requestGraphql });
}

describe("DB duration completion bounds", () => {
  it.each(["DB Profile Tests (${{ matrix.db-workspace-group }})", "DB Profile Tests (${{ matrix.cell }})"])(
    "uses one read-only batch for skipped %s and a split pair, bounded by the latest check",
    async (matrixName) => {
      const skip = run(48223505384);
      const split = run();
      const later = "2026-12-07T17:35:00Z";
      const request = vi.fn(async () => ({
        data: {
          nodes: [
            node(skip, [
              {
                ...check(skip, 148030139187, matrixName, end, "SKIPPED"),
                startedAt: "2026-12-07T17:27:09Z",
              },
            ]),
            node(split, [
              check(split, 146809474322, "DB Profile Tests (api)", "2026-12-07T17:05:11Z"),
              check(split, 146809474254, "DB Profile Tests (other)", end),
              check(split, 1000, "PR Required", later),
            ]),
          ],
        },
      }));
      const rerun = { ...run(100), run_attempt: 2 };
      expect(await collect([skip, rerun, split], request)).toEqual(
        new Map([
          [skip.id, Date.parse(end)],
          [split.id, Date.parse(later)],
        ]),
      );
      const [query] = request.mock.calls[0];
      expect(query).toMatch(/^query DbDurationCompletionBounds\(/);
      expect(query).not.toMatch(/\bmutation\b/);
      expect(request).toHaveBeenCalledExactlyOnceWith(
        expect.stringContaining("checkRuns(first: 100, filterBy: { checkType: ALL })"),
        { ids: [skip.node_id, split.node_id] },
      );
    },
  );

  it.each(["api", "api-1", "api-2", "other-1", "other-2", "other-3", "other-4"])(
    "bounds a run whose only DB job is %s",
    async (group) => {
      const only = run();
      const row = node(only, [check(only, 1001, `DB Profile Tests (${group})`, end)]);
      expect(await collect([only], async () => ({ data: { nodes: [row] } }))).toEqual(
        new Map([[only.id, Date.parse(end)]]),
      );
    },
  );

  it.each([
    ["node", (row) => (row.id = "different")],
    ["run", (row) => row.databaseId++],
    ["attempt", (row) => row.runAttempt++],
    ["workflow", (row) => (row.file.path = ".github/workflows/not-platform-pr.yml")],
    ["suite", (row) => row.checkSuite.databaseId++],
    ["repository", (row) => (row.checkSuite.repository.nameWithOwner = "other/repo")],
    ["head", (row) => (row.checkSuite.commit.oid = "b".repeat(40))],
    ["truncation", (row) => (row.checkSuite.checkRuns.pageInfo.hasNextPage = true)],
    ["missing check", (row) => row.checkSuite.checkRuns.totalCount++],
    [
      "ambiguous check",
      (row) => {
        row.checkSuite.checkRuns.nodes.push(row.checkSuite.checkRuns.nodes[0]);
        row.checkSuite.checkRuns.totalCount++;
      },
    ],
    ["nonterminal suite", (row) => (row.checkSuite.status = "IN_PROGRESS")],
    ["nonterminal check", (row) => (row.checkSuite.checkRuns.nodes[0].status = "IN_PROGRESS")],
    ["wrong owning run", (row) => (row.checkSuite.checkRuns.nodes[0].detailsUrl += "?other=1")],
    ["completion before creation", (row) => (row.checkSuite.checkRuns.nodes[0].completedAt = "2026-12-06T00:00:00Z")],
    ["future completion", (row) => (row.checkSuite.checkRuns.nodes[0].completedAt = "2026-12-11T00:00:00Z")],
    ["missing completion", (row) => (row.checkSuite.checkRuns.nodes[0].completedAt = null)],
    ["no known DB job", (row) => (row.checkSuite.checkRuns.nodes[0].name = "Static")],
  ])("falls back to REST for a changed %s", async (_name, change) => {
    const candidate = run();
    const other = run(200);
    const row = node(candidate);
    change(row);
    expect(await collect([candidate, other], async () => ({ data: { nodes: [row, node(other)] } }))).toEqual(
      new Map([[other.id, Date.parse(end)]]),
    );
  });

  it("withholds bounds on GraphQL errors, omitted batch rows, and reruns", async () => {
    const candidate = run();
    expect(
      await collect([candidate], async () => ({
        data: { nodes: [node(candidate)] },
        errors: [{ message: "partial batch" }],
      })),
    ).toEqual(new Map());
    expect(await collect([candidate], async () => ({ data: { nodes: [] } }))).toEqual(new Map());
    const request = vi.fn();
    expect(await collect([{ ...candidate, run_attempt: 2 }], request)).toEqual(new Map());
    expect(request).not.toHaveBeenCalled();
  });

  it("rejects an oversized batch before any provider request", async () => {
    const request = vi.fn();
    await expect(
      collect(
        Array.from({ length: DB_DURATION_BOUND_BATCH_SIZE + 1 }, (_, id) => run(id + 1)),
        request,
      ),
    ).rejects.toThrow("DB duration completion batch exceeds its cap.");
    expect(request).not.toHaveBeenCalled();
  });
});
