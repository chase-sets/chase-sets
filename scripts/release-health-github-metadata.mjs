import { normalizeString } from "./lib/cli-options.mjs";

const ISO_EVENT_NAMES = new Set(["added_to_merge_queue", "ready_for_review", "merged", "removed_from_merge_queue"]);

export function buildReleaseHealthGithubMetadata(input) {
  const pull = input.pull ?? null;
  const timeline = Array.isArray(input.timeline) ? input.timeline : [];
  const reviews = Array.isArray(input.reviews) ? input.reviews : [];
  const mergeGroupRuns = Array.isArray(input.mergeGroupRuns) ? input.mergeGroupRuns : [];
  const branchRules = Array.isArray(input.branchRules) ? input.branchRules : [];
  const releaseCommit = normalizeString(input.releaseCommit);
  const queueQueuedAt =
    firstTimelineTimestamp(timeline, "added_to_merge_queue") ?? input.sourceWorkflowCreatedAt ?? null;
  const mergedEvent = firstTimelineEvent(timeline, "merged");
  const removedEvent = firstTimelineEvent(timeline, "removed_from_merge_queue");
  const queueMergedAt = normalizeIso(pull?.merged_at) ?? normalizeIso(mergedEvent?.created_at) ?? null;
  const queueDequeuedAt = removedEvent && !queueMergedAt ? normalizeIso(removedEvent.created_at) : null;

  return {
    pullRequestNumber: pull?.number ?? null,
    prOpenedAt: normalizeIso(pull?.created_at) ?? null,
    prReadyForReviewAt: readyForReviewAt(pull, timeline),
    prApprovedAt: latestApprovedAt(reviews),
    queueQueuedAt,
    queueMergeGroupStartedAt: firstMergeGroupStartedAt(mergeGroupRuns),
    queueMergedAt,
    queueDequeuedAt,
    queueFailureReason: queueDequeuedAt ? queueFailureReason(timeline) : null,
    queueBatchSize: mergeQueueBatchSize(branchRules),
    mergeSha: normalizeCommitSha(mergedEvent?.commit_id) ?? normalizeCommitSha(pull?.merge_commit_sha) ?? releaseCommit,
  };
}

export async function collectReleaseHealthGithubMetadata(options, dependencies = {}) {
  if (!options.repository) {
    throw new Error("GITHUB_REPOSITORY or --repository is required.");
  }
  if (!options.releaseCommit) {
    throw new Error("RELEASE_COMMIT or --release-commit is required.");
  }

  // The collector imports the pure joins; load its client only for metadata collection.
  // This module cannot be the entry point: awaiting that import from its own top level never settles.
  const { createGitHubClient } = await import("./release-health-delivery-health.mjs");
  const client = createGitHubClient(
    {
      repository: options.repository,
      token: options.token,
      fetchImpl: dependencies.fetchImpl ?? globalThis.fetch,
      sleep: (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds)),
    },
    { maxPages: 20 },
  );
  const request = client.json;

  const pulls = await client.paginate(`/commits/${options.releaseCommit}/pulls?per_page=100`, (payload) => payload, {
    identity: (entry) => entry?.id ?? entry?.node_id ?? entry?.number,
  });
  const pull = Array.isArray(pulls) ? pulls[0] : null;
  const [pullDetails, reviews, timeline, runs, branchRules] = await Promise.all([
    pull?.number ? request(`/pulls/${pull.number}`) : null,
    pull?.number
      ? client.paginate(`/pulls/${pull.number}/reviews?per_page=100`, (payload) => payload, {
          identity: (entry) =>
            entry?.id ?? entry?.node_id ?? [entry?.user?.id, entry?.submitted_at, entry?.state].join(":"),
        })
      : [],
    pull?.number
      ? client.paginate(`/issues/${pull.number}/timeline?per_page=100`, (payload) => payload, {
          identity: timelineIdentity,
        })
      : [],
    client.paginate(
      `/actions/runs?head_sha=${encodeURIComponent(options.releaseCommit)}&event=merge_group&per_page=100`,
      (payload) => payload?.workflow_runs,
      { requireTotal: true, providerCap: 1000 },
    ),
    client
      .paginate(`/rules/branches/main?per_page=100`, (payload) => payload, {
        identity: (rule) => [rule?.id ?? rule?.node_id ?? "none", rule?.type ?? "none"].join(":"),
      })
      .catch((error) => {
        if (error.message === "github-not-found") return [];
        throw error;
      }),
  ]);

  return buildReleaseHealthGithubMetadata({
    releaseCommit: options.releaseCommit,
    sourceWorkflowCreatedAt: normalizeIso(options.sourceWorkflowCreatedAt),
    pull: pullDetails ?? pull,
    reviews,
    timeline,
    mergeGroupRuns: runs,
    branchRules,
  });
}

function timelineIdentity(event) {
  return (
    event?.id ??
    event?.node_id ??
    [
      event?.event,
      event?.created_at,
      event?.source?.issue?.number ?? event?.commit_id ?? event?.sha ?? event?.comments?.[0]?.id ?? "none",
    ].join(":")
  );
}

export function formatGithubOutput(metadata) {
  const entries = {
    pr_number: metadata.pullRequestNumber,
    pr_opened_at: metadata.prOpenedAt,
    pr_ready_for_review_at: metadata.prReadyForReviewAt,
    pr_approved_at: metadata.prApprovedAt,
    queue_queued_at: metadata.queueQueuedAt,
    queue_merge_group_started_at: metadata.queueMergeGroupStartedAt,
    queue_merged_at: metadata.queueMergedAt,
    queue_dequeued_at: metadata.queueDequeuedAt,
    queue_failure_reason: metadata.queueFailureReason,
    queue_batch_size: metadata.queueBatchSize,
    merge_sha: metadata.mergeSha,
  };

  return `${Object.entries(entries)
    .map(([key, value]) => `${key}=${String(value ?? "").replaceAll(/[\r\n]+/g, " ")}`)
    .join("\n")}\n`;
}

const closed = (value, keys) =>
  value !== null &&
  typeof value === "object" &&
  !Array.isArray(value) &&
  Object.keys(value).length === keys.length &&
  keys.every((key) => Object.hasOwn(value, key));
const sha = (value) => typeof value === "string" && /^[a-f0-9]{40}$/.test(value);
const digest = (value) => typeof value === "string" && /^sha256:[a-f0-9]{64}$/.test(value);
const identity = (value) =>
  typeof value === "string" && /^[1-9][0-9]{0,15}$/.test(value) && Number.isSafeInteger(Number(value));
const text = (value) => typeof value === "string" && value.length <= 4096;

export function isCalendarInstant(value) {
  if (typeof value !== "string" || value.length > 40) return false;
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,9})?(Z|([+-])(\d{2}):(\d{2}))$/.exec(value);
  if (!match) return false;
  const [, year, month, day, hour, minute, second, , , offsetHour = "0", offsetMinute = "0"] = match;
  const days = new Date(Date.UTC(Number(year), Number(month), 0)).getUTCDate();
  return (
    Number(year) >= 2020 &&
    Number(year) < 2100 &&
    Number(month) >= 1 &&
    Number(month) <= 12 &&
    Number(day) >= 1 &&
    Number(day) <= days &&
    Number(hour) < 24 &&
    Number(minute) < 60 &&
    Number(second) < 60 &&
    Number(offsetHour) < 24 &&
    Number(offsetMinute) < 60 &&
    Number.isFinite(Date.parse(value))
  );
}

export function validateStagingAdvisorySummary(value) {
  // Runs before v3 also seeded scenario data and recorded how that went; their records are still read.
  const seeded = value?.schemaVersion === "staging-advisory-evidence/v2";
  const outcome = (record, withError = false) =>
    closed(record, withError ? ["outcome", "error"] : ["outcome"]) &&
    ["success", "failure", "cancelled", "skipped"].includes(record.outcome) &&
    (!withError || text(record.error));
  const image = (record) =>
    closed(record, ["releaseCommit", "platformImage", "platformImageDigest"]) &&
    sha(record.releaseCommit) &&
    text(record.platformImage) &&
    record.platformImage.length > 0 &&
    digest(record.platformImageDigest);
  if (
    !closed(value, [
      "schemaVersion",
      "checkedAt",
      "releaseCommit",
      "platformImage",
      "platformImageDigest",
      "admission",
      "freshness",
      "postWindow",
      ...(seeded ? ["scenarioSeed"] : []),
      "marketplaceE2e",
      "failedPhases",
    ]) ||
    !(seeded || value.schemaVersion === "staging-advisory-evidence/v3") ||
    !isCalendarInstant(value.checkedAt) ||
    !sha(value.releaseCommit) ||
    !text(value.platformImage) ||
    !value.platformImage ||
    !digest(value.platformImageDigest) ||
    !closed(value.admission, ["outcome", "error"]) ||
    !["admitted", "refused", "unknown"].includes(value.admission.outcome) ||
    !text(value.admission.error) ||
    !closed(value.freshness, ["status", "reason", "requested", "observed", "publicationAt", "windowCensus"]) ||
    !["fresh", "stale", "unknown"].includes(value.freshness.status) ||
    !text(value.freshness.reason) ||
    !image(value.freshness.requested) ||
    ["releaseCommit", "platformImage", "platformImageDigest"].some(
      (key) => value[key] !== value.freshness.requested[key],
    ) ||
    !closed(value.freshness.observed, [
      "releaseCommit",
      "platformImage",
      "platformImageDigest",
      "supersedingIdentity",
    ]) ||
    ![null, true, false].includes(value.freshness.observed.supersedingIdentity) ||
    !(value.freshness.publicationAt === "" || isCalendarInstant(value.freshness.publicationAt)) ||
    (value.freshness.publicationAt !== "" && Date.parse(value.freshness.publicationAt) > Date.parse(value.checkedAt)) ||
    !outcome(value.postWindow, true) ||
    (seeded && !outcome(value.scenarioSeed)) ||
    !outcome(value.marketplaceE2e) ||
    !Array.isArray(value.failedPhases) ||
    value.failedPhases.length > 3 ||
    new Set(value.failedPhases).size !== value.failedPhases.length ||
    value.failedPhases.some((phase) => !["advisory-preflight", "scenario-seed", "marketplace-e2e"].includes(phase)) ||
    (!seeded && value.failedPhases.includes("scenario-seed"))
  )
    return ["staging-summary-invalid"];
  const observed = value.freshness.observed;
  if (
    !["releaseCommit", "platformImage", "platformImageDigest"].every(
      (key) =>
        observed[key] === "" ||
        (key === "releaseCommit"
          ? sha(observed[key])
          : key === "platformImageDigest"
            ? digest(observed[key])
            : text(observed[key])),
    )
  )
    return ["staging-summary-invalid"];
  const census = value.freshness.windowCensus;
  const emptyCensus = closed(census, []);
  const entryKeys = ["workflow", "runId", "job", "conclusion", "status"];
  // The evaluator marks a job that proved it changed nothing on staging. It is the only kind fresh evidence can list.
  const unchanged = (entry) =>
    closed(entry, [...entryKeys, "unchanged"]) &&
    entry.unchanged === true &&
    entry.status === "completed" &&
    entry.conclusion === "success";
  if (
    !emptyCensus &&
    (!closed(census, ["admissionAt", "publicationAt", "overlaps"]) ||
      !isCalendarInstant(census.admissionAt) ||
      !isCalendarInstant(census.publicationAt) ||
      census.publicationAt !== value.freshness.publicationAt ||
      Date.parse(census.admissionAt) >= Date.parse(census.publicationAt) ||
      !Array.isArray(census.overlaps) ||
      census.overlaps.length > 1024 ||
      census.overlaps.some(
        (entry) =>
          !(closed(entry, entryKeys) || unchanged(entry)) ||
          typeof entry.workflow !== "string" ||
          !/^[\w.-]{1,128}\.ya?ml$/.test(entry.workflow) ||
          !Number.isSafeInteger(entry.runId) ||
          entry.runId < 1 ||
          !text(entry.job) ||
          ![
            null,
            "success",
            "failure",
            "cancelled",
            "skipped",
            "neutral",
            "timed_out",
            "action_required",
            "stale",
            "startup_failure",
          ].includes(entry.conclusion) ||
          !["queued", "waiting", "pending", "in_progress", "completed"].includes(entry.status),
      ))
  )
    return ["staging-summary-invalid"];
  if (
    value.freshness.status === "fresh" &&
    (emptyCensus ||
      !census.overlaps.every(unchanged) ||
      value.postWindow.outcome !== "success" ||
      value.admission.outcome !== "admitted" ||
      (seeded && value.scenarioSeed.outcome !== "success") ||
      observed.supersedingIdentity !== false ||
      ["releaseCommit", "platformImage", "platformImageDigest"].some((key) => observed[key] !== value[key]))
  )
    return ["staging-summary-invalid"];
  if (
    (seeded && value.failedPhases.includes("scenario-seed") !== (value.scenarioSeed.outcome !== "success")) ||
    value.failedPhases.includes("marketplace-e2e") !== (value.marketplaceE2e.outcome !== "success")
  )
    return ["staging-summary-invalid"];
  return [];
}

function readyForReviewAt(pull, timeline) {
  const readyEvent = firstTimelineTimestamp(timeline, "ready_for_review");
  if (readyEvent) {
    return readyEvent;
  }
  if (pull && pull.draft === false) {
    return normalizeIso(pull.created_at) ?? null;
  }
  return null;
}

function latestApprovedAt(reviews) {
  return (
    reviews
      .filter((review) => review?.state === "APPROVED")
      .map((review) => normalizeIso(review.submitted_at))
      .filter(Boolean)
      .sort()
      .at(-1) ?? null
  );
}

function firstMergeGroupStartedAt(runs) {
  return (
    runs
      .map((run) => normalizeIso(run?.created_at))
      .filter(Boolean)
      .sort()
      .at(0) ?? null
  );
}

function queueFailureReason(timeline) {
  const removed = firstTimelineEvent(timeline, "removed_from_merge_queue");
  const reason = normalizeString(removed?.reason) ?? normalizeString(removed?.dismissed_reason);
  return reason ?? "removed-from-merge-queue";
}

function mergeQueueBatchSize(branchRules) {
  const mergeQueueRule = branchRules.find((rule) => rule?.type === "merge_queue");
  const value = Number.parseInt(String(mergeQueueRule?.parameters?.max_entries_to_merge ?? ""), 10);
  return Number.isInteger(value) && value > 0 ? value : null;
}

function firstTimelineTimestamp(timeline, eventName) {
  return normalizeIso(firstTimelineEvent(timeline, eventName)?.created_at);
}

function firstTimelineEvent(timeline, eventName) {
  return timeline
    .filter((event) => event?.event === eventName)
    .filter((event) => ISO_EVENT_NAMES.has(event.event))
    .filter((event) => normalizeIso(event.created_at))
    .sort((left, right) => Date.parse(left.created_at) - Date.parse(right.created_at))[0];
}

function normalizeIso(value) {
  const normalized = normalizeString(value);
  if (!normalized) {
    return null;
  }
  return Number.isNaN(Date.parse(normalized)) ? null : normalized;
}

function normalizeCommitSha(value) {
  const normalized = normalizeString(value);
  return normalized && /^[0-9a-f]{40}$/i.test(normalized) ? normalized : null;
}
