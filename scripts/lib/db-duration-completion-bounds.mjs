import { parseBaselineInstant } from "../check-structure/db-duration-baseline.mjs";

export const DB_DURATION_BOUND_BATCH_SIZE = 20;

const query = `query DbDurationCompletionBounds($ids: [ID!]!) {
  nodes(ids: $ids) {
    ... on WorkflowRun {
      id databaseId runAttempt event createdAt file { path }
      checkSuite {
        databaseId status commit { oid } repository { nameWithOwner }
        checkRuns(first: 100, filterBy: { checkType: ALL }) {
          totalCount pageInfo { hasNextPage }
          nodes { databaseId name status conclusion completedAt detailsUrl }
        }
      }
    }
  }
}`;

const dbJobNames = new Set([
  "DB Profile Tests",
  "DB Profile Tests (api)",
  "DB Profile Tests (api-1)",
  "DB Profile Tests (api-2)",
  "DB Profile Tests (other)",
  "DB Profile Tests (other-1)",
  "DB Profile Tests (other-2)",
  "DB Profile Tests (other-3)",
  "DB Profile Tests (other-4)",
  "DB Profile Tests (${{ matrix.db-workspace-group }})",
  "DB Profile Tests (${{ matrix.cell }})",
]);

function instant(value) {
  try {
    return parseBaselineInstant(value);
  } catch {
    return NaN;
  }
}

function positiveId(value) {
  return Number.isSafeInteger(value) && value > 0;
}

function eligibleRun(run, cutoff) {
  const created = instant(run?.created_at);
  return (
    run?.run_attempt === 1 &&
    run.status === "completed" &&
    run.event === "merge_group" &&
    run.path === ".github/workflows/platform-pr.yml" &&
    positiveId(run.id) &&
    positiveId(run.check_suite_id) &&
    /^[a-f0-9]{40}$/.test(run.head_sha) &&
    typeof run.node_id === "string" &&
    /^[\w=-]{1,128}$/.test(run.node_id) &&
    Number.isFinite(created) &&
    created <= cutoff
  );
}

function completionBound(node, run, repository, cutoff) {
  const suite = node?.checkSuite;
  const connection = suite?.checkRuns;
  const created = instant(run.created_at);
  if (
    node?.id !== run.node_id ||
    node.databaseId !== run.id ||
    node.runAttempt !== 1 ||
    node.event !== run.event ||
    instant(node.createdAt) !== created ||
    node.file?.path !== run.path ||
    suite?.status !== "COMPLETED" ||
    suite.databaseId !== run.check_suite_id ||
    suite.repository?.nameWithOwner !== repository ||
    suite.commit?.oid !== run.head_sha ||
    connection?.pageInfo?.hasNextPage !== false ||
    !Array.isArray(connection.nodes) ||
    connection.nodes.length !== connection.totalCount ||
    connection.nodes.length === 0 ||
    connection.nodes.length > 100
  ) {
    return null;
  }

  const ids = new Set();
  let latest = created;
  let dbJobs = 0;
  for (const job of connection.nodes) {
    const end = instant(job?.completedAt);
    if (
      !positiveId(job?.databaseId) ||
      ids.has(job.databaseId) ||
      typeof job.name !== "string" ||
      job.status !== "COMPLETED" ||
      typeof job.conclusion !== "string" ||
      job.detailsUrl !== `https://github.com/${repository}/actions/runs/${run.id}/job/${job.databaseId}` ||
      !Number.isFinite(end) ||
      end < created ||
      end > cutoff
    ) {
      return null;
    }
    ids.add(job.databaseId);
    if (dbJobNames.has(job.name)) dbJobs++;
    latest = Math.max(latest, end);
  }
  return dbJobs > 0 ? latest : null;
}

// A bound can order deferred inventory reads, never establish an eligible DB observation.
// A run missing from the result still needs the original all-attempt REST path.
export async function readDbDurationCompletionBounds({ runs, repository, checkedAt, requestGraphql }) {
  if (runs.length > DB_DURATION_BOUND_BATCH_SIZE) throw new Error("DB duration completion batch exceeds its cap.");
  const cutoff = parseBaselineInstant(checkedAt);
  const candidates = runs.filter((run) => eligibleRun(run, cutoff));
  const ids = candidates.map((run) => run.node_id);
  const bounds = new Map();
  if (!ids.length || new Set(ids).size !== ids.length || new Set(candidates.map((run) => run.id)).size !== ids.length)
    return bounds;
  const response = await requestGraphql(query, { ids });
  if (response?.errors !== undefined && (!Array.isArray(response.errors) || response.errors.length > 0)) return bounds;
  const nodes = response?.data?.nodes;
  if (!Array.isArray(nodes) || nodes.length !== candidates.length) return bounds;
  for (const [index, run] of candidates.entries()) {
    const completion = completionBound(nodes[index], run, repository, cutoff);
    if (completion !== null) bounds.set(run.id, completion);
  }
  return bounds;
}
