import process from "node:process";
import { setTimeout as delay } from "node:timers/promises";
import { classified, isEpic, isTrackingOnly } from "./backlog-classify.mjs";
import { compareOutcomeOrder, isExecutableOutcome } from "./milestone-policy.mjs";

// Recomputes the delivery board's Status and Target date fields from facts that
// already exist on each issue. Collection is deliberately completed and
// reconciled before the first write: partial board state must never drive a
// partial synchronization.
//
// Status is a projection, never a second source of truth. The native issue type
// and `status:tracking-only` are the inputs; `Epic` and `Tracking` are two of
// the outputs. Every open issue therefore derives exactly one status, which is
// what makes an unassigned Epic or continuity record impossible rather than
// merely swept once by hand.

export const DERIVED_STATUSES = Object.freeze(["Backlog", "Refined", "Blocked", "Epic", "Tracking"]);
export const TERMINAL_STATUSES = Object.freeze(["Landed", "Canceled"]);
export const NON_EXECUTABLE_MILESTONES = Object.freeze(["Deferred / Incubation", "Operations"]);
export const REQUIRED_STATUS_OPTIONS = Object.freeze([...DERIVED_STATUSES, ...TERMINAL_STATUSES]);
// The board also carries controller-repository issues. Outcome order ranks only
// this repository's committed outcomes.
export const PRODUCT_REPOSITORY = "chase-sets/chase-sets";

export class ProjectStatusSyncConfigurationError extends Error {
  constructor(variable, detail) {
    super(`[configuration:${variable}] ${detail}`);
    this.name = "ProjectStatusSyncConfigurationError";
    this.variable = variable;
  }
}

export class ProjectStatusSyncCollectionError extends Error {
  constructor(scope, detail, { collected, totalCount } = {}) {
    const countDetail =
      Number.isInteger(collected) && Number.isInteger(totalCount)
        ? `aborted: collected ${collected} of totalCount ${totalCount} for ${scope}`
        : `aborted: completeness could not be established for ${scope}`;
    super(`[collection:${scope}] ${countDetail}: ${detail}`);
    this.name = "ProjectStatusSyncCollectionError";
    this.scope = scope;
    this.collected = collected;
    this.totalCount = totalCount;
  }
}

export class ProjectStatusSyncIssueError extends Error {
  constructor(number, detail) {
    super(`[issue:#${number}] ${detail}`);
    this.name = "ProjectStatusSyncIssueError";
    this.number = number;
  }
}

function requiredValue(env, variable) {
  const value = env[variable];
  if (typeof value !== "string" || value.trim() === "") {
    throw new ProjectStatusSyncConfigurationError(variable, "a non-empty value is required");
  }
  return value.trim();
}

export function readConfiguration(env = process.env) {
  const token = requiredValue(env, "GITHUB_TOKEN");
  const project = requiredValue(env, "PROJECT_ID");
  const statusFieldId = requiredValue(env, "STATUS_FIELD_ID");
  const optionsRaw = requiredValue(env, "STATUS_OPTION_IDS");
  const dateFieldId = requiredValue(env, "TARGET_DATE_FIELD_ID");

  let optionIds;
  try {
    optionIds = JSON.parse(optionsRaw);
  } catch (error) {
    throw new ProjectStatusSyncConfigurationError(
      "STATUS_OPTION_IDS",
      `must be valid JSON (${error instanceof Error ? error.message : String(error)})`,
    );
  }

  if (optionIds === null || typeof optionIds !== "object" || Array.isArray(optionIds)) {
    throw new ProjectStatusSyncConfigurationError("STATUS_OPTION_IDS", "must be a JSON object");
  }
  for (const status of REQUIRED_STATUS_OPTIONS) {
    if (typeof optionIds[status] !== "string" || optionIds[status].trim() === "") {
      throw new ProjectStatusSyncConfigurationError(
        "STATUS_OPTION_IDS",
        `must contain a non-empty option id for ${status}`,
      );
    }
    optionIds[status] = optionIds[status].trim();
  }

  const outcomeOrderFieldId = env.OUTCOME_ORDER_FIELD_ID?.trim() || null;
  return { token, project, statusFieldId, optionIds, dateFieldId, outcomeOrderFieldId };
}

export function toBacklogInput(issue) {
  const issueTypeName = Object.hasOwn(issue, "issueTypeName")
    ? issue.issueTypeName
    : (issue.type?.name ?? issue.issueType?.name ?? null);
  const blockedByCount = Object.hasOwn(issue, "blockedByCount") ? issue.blockedByCount : issue.blockedBy;
  const hasParent = Object.hasOwn(issue, "hasParent")
    ? issue.hasParent
    : Object.hasOwn(issue, "parent")
      ? issue.parent !== null
      : undefined;

  return {
    number: issue.number,
    state: typeof issue.state === "string" ? issue.state.toLowerCase() : issue.state,
    labels: Array.isArray(issue.labels) ? issue.labels.map((label) => label.name ?? label) : issue.labels,
    issueTypeName,
    milestoneTitle: issue.milestone?.title ?? null,
    ...(issue.milestone && Object.hasOwn(issue.milestone, "description")
      ? {
          milestoneDescription: issue.milestone.description,
          milestoneNumber: issue.milestone.number,
          milestoneState: issue.milestone.state,
        }
      : {}),
    blockedByCount,
    hasParent,
  };
}

function normalizedStateReason(issue) {
  return typeof issue.stateReason === "string" ? issue.stateReason.trim().toLowerCase().replaceAll("-", "_") : null;
}

// Total over every open issue: closed terminal -> Epic -> Tracking -> Blocked ->
// Refined/Backlog. The native issue type is the sole authority for Epic; the
// form of the work outranks its continuity marker.
export function deriveStatus(issue) {
  const input = toBacklogInput(issue);
  if (input.state === "closed") {
    const reason = normalizedStateReason(issue);
    if (reason === "completed") return "Landed";
    if (reason === "not_planned" || reason === "duplicate") return "Canceled";
    throw new ProjectStatusSyncIssueError(
      input.number,
      `closed issue has unsupported state reason ${reason === null || reason === "" ? "(none)" : reason}`,
    );
  }
  if (isEpic(input)) return "Epic";
  if (isTrackingOnly(input)) return "Tracking";
  if (input.blockedByCount > 0) return "Blocked";
  return classified(input) ? "Refined" : "Backlog";
}

// GitHub's Roadmap layout cannot plot the built-in Milestone field, so the
// board carries a Date field derived only from the milestone's due date.
export function deriveTargetDate(issue) {
  const dueOn = issue.milestone?.dueOn ?? issue.milestone?.due_on ?? null;
  return dueOn ? String(dueOn).slice(0, 10) : null;
}

export function planDateUpdates(items) {
  const updates = [];
  for (const item of items) {
    const next = deriveTargetDate(item.issue);
    if (next === item.targetDate || (next === null && item.targetDate === null)) continue;
    if (next === null) {
      updates.push({
        type: "clear",
        itemId: item.itemId,
        number: item.issue.number,
        from: item.targetDate,
        to: null,
      });
      continue;
    }
    updates.push({
      type: "set",
      itemId: item.itemId,
      number: item.issue.number,
      from: item.targetDate,
      to: next,
    });
  }
  return updates;
}

// A missing identity is a collection defect, never a foreign row: defaulting it
// to foreign would silently clear a product rank.
function issueRepository(issue) {
  if (typeof issue.repository !== "string" || issue.repository.trim() === "") {
    throw new ProjectStatusSyncIssueError(issue.number, "repository identity is absent or invalid");
  }
  return issue.repository;
}

function issueReference({ number, repository }) {
  return repository === PRODUCT_REPOSITORY ? `#${number}` : `${repository}#${number}`;
}

// Project order reflects cross-track outcome order, not a second editable
// priority. Milestone numbers are per repository, so exclude foreign rows
// before ranking and clear their stale ranks.
export function planOutcomeOrderUpdates(items) {
  const isProduct = (issue) => issueRepository(issue) === PRODUCT_REPOSITORY;
  const milestones = new Map();
  for (const { issue } of items) {
    const milestone = issue.milestone;
    if (!isProduct(issue) || !milestone) continue;
    const prior = milestones.get(milestone.number);
    if (prior && JSON.stringify(prior) !== JSON.stringify(milestone)) {
      throw new ProjectStatusSyncIssueError(issue.number, "milestone description changed during collection");
    }
    milestones.set(milestone.number, milestone);
  }
  const ordered = [...milestones.values()].filter(isExecutableOutcome).sort(compareOutcomeOrder);
  const ranks = new Map(ordered.map((milestone, index) => [milestone.number, index + 1]));
  return items.flatMap((item) => {
    const input = toBacklogInput(item.issue);
    const next =
      isProduct(item.issue) && input.state === "open" && !isEpic(input) && !isTrackingOnly(input)
        ? (ranks.get(item.issue.milestone?.number) ?? null)
        : null;
    const previous = item.outcomeOrder ?? null;
    return previous === next
      ? []
      : [
          {
            type: next === null ? "clear" : "set",
            itemId: item.itemId,
            number: item.issue.number,
            repository: item.issue.repository,
            from: previous,
            to: next,
          },
        ];
  });
}

const SET_OUTCOME_ORDER_MUTATION = `mutation SetOutcomeOrder($p:ID!, $i:ID!, $f:ID!, $n:Float!) {
  updateProjectV2ItemFieldValue(input:{projectId:$p, itemId:$i, fieldId:$f, value:{number:$n}}) { projectV2Item { id } }
}`;

export function planStatusUpdates(items) {
  const updates = [];
  for (const item of items) {
    const input = toBacklogInput(item.issue);
    // Total: every issue derives a status or deriveStatus throws. There is no
    // "leave it alone" arm, which is what previously stranded Epics and
    // tracking-only records with no Status at all.
    const next = deriveStatus(item.issue);
    const reopenedTerminal =
      input.state === "open" &&
      normalizedStateReason(item.issue) === "reopened" &&
      TERMINAL_STATUSES.includes(item.status);
    // Only executable work can own a lane state. Open Epics and continuity
    // records stay in their derived columns until closed, even after lane writes.
    const nonExecutable = next === "Epic" || next === "Tracking";
    if (
      input.state === "open" &&
      !nonExecutable &&
      item.status &&
      !DERIVED_STATUSES.includes(item.status) &&
      !reopenedTerminal
    ) {
      continue;
    }
    if (item.status === next) continue;
    updates.push({ itemId: item.itemId, number: item.issue.number, from: item.status, to: next });
  }
  return updates;
}

export async function graphql(query, variables, token, fetchImplementation = globalThis.fetch) {
  const read = query === ITEMS_QUERY ? "project items" : query === LABELS_QUERY ? "issue labels" : null;
  const request = {
    method: "POST",
    headers: {
      accept: "application/vnd.github+json",
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({ query, variables }),
  };
  for (let attempt = 0; ; attempt += 1) {
    const retryRead = read !== null && attempt === 0;
    const operation = read ?? "single-attempt request";
    const response = await fetchImplementation("https://api.github.com/graphql", request);
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      if (retryRead && [502, 503, 504].includes(response.status)) {
        await delay(250);
        continue;
      }
      throw new Error(`Project GraphQL ${operation}: HTTP ${response.status}`);
    }
    let payload;
    try {
      payload = await response.json();
    } catch {
      if (retryRead) {
        await delay(250);
        continue;
      }
      throw new Error(`Project GraphQL ${operation}: invalid JSON (HTTP ${response.status})`);
    }
    if (!payload?.data || typeof payload.data !== "object" || Array.isArray(payload.data) || payload.errors) {
      // GitHub answers a missing token scope with HTTP 200 and a typed error.
      // Report the fixed type code; messages can quote board content.
      const types = [payload?.errors ?? []]
        .flat()
        .map((error) => error?.type)
        .filter((type) => /^[A-Z_]{1,64}$/.test(type));
      const detail = types.length > 0 ? ` ${[...new Set(types)].join(", ")}` : "";
      throw new Error(
        `Project GraphQL ${operation}: missing data or GraphQL errors${detail} (HTTP ${response.status})`,
      );
    }
    return payload.data;
  }
}

export const ITEMS_QUERY = `
query($project:ID!, $after:String) {
  node(id:$project) {
    ... on ProjectV2 {
      items(first:100, after:$after) {
        totalCount
        pageInfo { hasNextPage endCursor }
        nodes {
          id
          status: fieldValueByName(name:"Status") { ... on ProjectV2ItemFieldSingleSelectValue { name } }
          targetDate: fieldValueByName(name:"Target date") { ... on ProjectV2ItemFieldDateValue { date } }
          outcomeOrder: fieldValueByName(name:"Outcome order") { ... on ProjectV2ItemFieldNumberValue { number } }
          content {
            ... on Issue {
              id
              number
              repository { nameWithOwner }
              state
              stateReason
              issueType { name }
              parent { number }
              milestone { number title description state dueOn }
              labels(first:30) {
                totalCount
                pageInfo { hasNextPage endCursor }
                nodes { id name }
              }
              issueDependenciesSummary { blockedBy }
            }
          }
        }
      }
    }
  }
}`;

export const LABELS_QUERY = `
query($issue:ID!, $after:String!) {
  node(id:$issue) {
    ... on Issue {
      labels(first:30, after:$after) {
        totalCount
        pageInfo { hasNextPage endCursor }
        nodes { id name }
      }
    }
  }
}`;

const UPDATE_STATUS_MUTATION = `
mutation ($p: ID!, $i: ID!, $f: ID!, $o: String!) {
  updateProjectV2ItemFieldValue(
    input: { projectId: $p, itemId: $i, fieldId: $f, value: { singleSelectOptionId: $o } }
  ) {
    projectV2Item { id }
  }
}`;

const SET_TARGET_DATE_MUTATION = `
mutation ($p: ID!, $i: ID!, $f: ID!, $d: Date!) {
  updateProjectV2ItemFieldValue(
    input: { projectId: $p, itemId: $i, fieldId: $f, value: { date: $d } }
  ) {
    projectV2Item { id }
  }
}`;

const CLEAR_TARGET_DATE_MUTATION = `
mutation ($p: ID!, $i: ID!, $f: ID!) {
  clearProjectV2ItemFieldValue(input: { projectId: $p, itemId: $i, fieldId: $f }) {
    projectV2Item { id }
  }
}`;

function connectionPage(connection, scope, priorTotalCount) {
  if (connection === null || typeof connection !== "object") {
    throw new ProjectStatusSyncCollectionError(scope, "connection is absent");
  }
  if (!Number.isInteger(connection.totalCount) || connection.totalCount < 0) {
    throw new ProjectStatusSyncCollectionError(scope, "totalCount is absent or invalid");
  }
  if (priorTotalCount !== null && connection.totalCount !== priorTotalCount) {
    throw new ProjectStatusSyncCollectionError(scope, "totalCount changed while paginating", {
      collected: 0,
      totalCount: priorTotalCount,
    });
  }
  if (!Array.isArray(connection.nodes)) {
    throw new ProjectStatusSyncCollectionError(scope, "nodes is absent or invalid", {
      collected: 0,
      totalCount: connection.totalCount,
    });
  }
  if (
    connection.pageInfo === null ||
    typeof connection.pageInfo !== "object" ||
    typeof connection.pageInfo.hasNextPage !== "boolean"
  ) {
    throw new ProjectStatusSyncCollectionError(scope, "pageInfo is absent or invalid", {
      collected: connection.nodes.length,
      totalCount: connection.totalCount,
    });
  }
  return connection;
}

function nextCursor(connection, scope, seenCursors, collected) {
  if (!connection.pageInfo.hasNextPage) return null;
  const cursor = connection.pageInfo.endCursor;
  if (typeof cursor !== "string" || cursor.trim() === "" || seenCursors.has(cursor)) {
    throw new ProjectStatusSyncCollectionError(scope, "hasNextPage was true without a new safe cursor", {
      collected,
      totalCount: connection.totalCount,
    });
  }
  seenCursors.add(cursor);
  return cursor;
}

function appendUniqueNodes(target, nodes, seenNodeKeys, scope, totalCount, keyForNode) {
  for (const node of nodes) {
    const key = keyForNode(node);
    if (typeof key !== "string" || key === "" || seenNodeKeys.has(key)) {
      throw new ProjectStatusSyncCollectionError(scope, "a page contained an absent or duplicate node identity", {
        collected: target.length,
        totalCount,
      });
    }
    seenNodeKeys.add(key);
    target.push(node);
  }
  if (target.length > totalCount) {
    throw new ProjectStatusSyncCollectionError(scope, "collected count exceeded totalCount", {
      collected: target.length,
      totalCount,
    });
  }
}

async function collectLabels(node, { request, token }) {
  const scope = `labels for issue #${node.content.number}`;
  let connection = connectionPage(node.content.labels, scope, null);
  const totalCount = connection.totalCount;
  const labels = [];
  const seenLabels = new Set();
  const seenCursors = new Set();
  appendUniqueNodes(labels, connection.nodes, seenLabels, scope, totalCount, (label) => label?.id ?? label?.name);

  let after = nextCursor(connection, scope, seenCursors, labels.length);
  while (after !== null) {
    if (typeof node.content.id !== "string" || node.content.id === "") {
      throw new ProjectStatusSyncCollectionError(scope, "the issue node id required for pagination is absent", {
        collected: labels.length,
        totalCount,
      });
    }
    const data = await request(LABELS_QUERY, { issue: node.content.id, after }, token);
    connection = connectionPage(data?.node?.labels, scope, totalCount);
    appendUniqueNodes(labels, connection.nodes, seenLabels, scope, totalCount, (label) => label?.id ?? label?.name);
    after = nextCursor(connection, scope, seenCursors, labels.length);
  }

  if (labels.length !== totalCount) {
    throw new ProjectStatusSyncCollectionError(scope, "the exhausted connection count did not match totalCount", {
      collected: labels.length,
      totalCount,
    });
  }
  return labels.map((label) => label.name);
}

export function projectItemFromNode(node, completeLabels) {
  if (!node.content?.number) return null;
  const repository = issueRepository({
    number: node.content.number,
    repository: node.content.repository?.nameWithOwner,
  });
  const labels =
    completeLabels ??
    node.content.labels?.nodes?.map((label) => {
      return label.name;
    });
  return {
    itemId: node.id,
    status: node.status?.name ?? null,
    targetDate: node.targetDate?.date ? String(node.targetDate.date).slice(0, 10) : null,
    outcomeOrder: node.outcomeOrder?.number ?? null,
    issue: {
      number: node.content.number,
      repository,
      state: typeof node.content.state === "string" ? node.content.state.toLowerCase() : node.content.state,
      stateReason:
        typeof node.content.stateReason === "string"
          ? node.content.stateReason.toLowerCase()
          : node.content.stateReason,
      issueTypeName: Object.hasOwn(node.content, "issueType") ? (node.content.issueType?.name ?? null) : undefined,
      milestone: node.content.milestone,
      labels,
      blockedByCount: node.content.issueDependenciesSummary?.blockedBy,
      hasParent: node.content.parent === undefined ? undefined : node.content.parent !== null,
    },
  };
}

export async function collectProjectItems({ request = graphql, project, token }) {
  const scope = "project items";
  const nodes = [];
  const seenNodes = new Set();
  const seenCursors = new Set();
  let totalCount = null;
  let after = null;

  do {
    const data = await request(ITEMS_QUERY, { project, after }, token);
    const connection = connectionPage(data?.node?.items, scope, totalCount);
    totalCount ??= connection.totalCount;
    appendUniqueNodes(nodes, connection.nodes, seenNodes, scope, totalCount, (node) => node?.id);
    after = nextCursor(connection, scope, seenCursors, nodes.length);
  } while (after !== null);

  if (nodes.length !== totalCount) {
    throw new ProjectStatusSyncCollectionError(scope, "the exhausted connection count did not match totalCount", {
      collected: nodes.length,
      totalCount,
    });
  }

  const items = [];
  for (const node of nodes) {
    if (!node.content?.number) continue;
    const labels = await collectLabels(node, { request, token });
    const item = projectItemFromNode(node, labels);
    if (item) items.push(item);
  }
  return { items, totalCount };
}

function display(value) {
  return value ?? "(none)";
}

export async function main({ env = process.env, request = graphql, logger = console, dryRun = false } = {}) {
  const { token, project, statusFieldId, optionIds, dateFieldId, outcomeOrderFieldId } = readConfiguration(env);
  const { items, totalCount } = await collectProjectItems({ request, project, token });
  const statusUpdates = planStatusUpdates(items);
  const dateUpdates = planDateUpdates(items);
  const outcomeOrderUpdates = outcomeOrderFieldId ? planOutcomeOrderUpdates(items) : [];

  logger.log(
    `${dryRun ? "DRY RUN: " : ""}${totalCount} project items verified; ${items.length} issue items scanned; ` +
      `${statusUpdates.length} status changes; ${dateUpdates.length} target-date changes; ${outcomeOrderUpdates.length} outcome-order changes.`,
  );

  for (const update of statusUpdates) {
    if (!dryRun) {
      await request(
        UPDATE_STATUS_MUTATION,
        { p: project, i: update.itemId, f: statusFieldId, o: optionIds[update.to] },
        token,
      );
    }
    logger.log(`  status #${update.number}: ${display(update.from)} -> ${update.to}`);
  }

  for (const update of dateUpdates) {
    if (!dryRun) {
      if (update.type === "set") {
        await request(SET_TARGET_DATE_MUTATION, { p: project, i: update.itemId, f: dateFieldId, d: update.to }, token);
      } else {
        await request(CLEAR_TARGET_DATE_MUTATION, { p: project, i: update.itemId, f: dateFieldId }, token);
      }
    }
    logger.log(`  target-date:${update.type} #${update.number}: ${display(update.from)} -> ${display(update.to)}`);
  }

  for (const update of outcomeOrderUpdates) {
    if (!dryRun) {
      await request(
        update.type === "set" ? SET_OUTCOME_ORDER_MUTATION : CLEAR_TARGET_DATE_MUTATION,
        { p: project, i: update.itemId, f: outcomeOrderFieldId, ...(update.type === "set" ? { n: update.to } : {}) },
        token,
      );
    }
    logger.log(
      `  outcome-order:${update.type} ${issueReference(update)}: ${display(update.from)} -> ${display(update.to)}`,
    );
  }
  return { totalCount, issueCount: items.length, statusUpdates, dateUpdates, outcomeOrderUpdates, dryRun };
}

if (process.argv[1] && process.argv[1].endsWith("project-status-sync.mjs")) {
  try {
    await main({ dryRun: process.argv.slice(2).includes("--dry-run") });
  } catch (error) {
    console.error(
      `${error instanceof Error ? error.name : "Error"}: ${error instanceof Error ? error.message : error}`,
    );
    process.exitCode = 1;
  }
}
