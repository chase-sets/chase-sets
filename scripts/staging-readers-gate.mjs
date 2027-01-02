#!/usr/bin/env node
// Holds a release on staging until every projection has applied what staging held once the release was
// deployed there, and stops the release when one has not after the budget. A release's bootstrap can store
// events that make readers rebuild every item; production gets the same events a few minutes later.
// It imports only Node built-ins because Platform Deploy extracts this one file from the workflow's commit.
import { appendFileSync, mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const STAGING_READERS_GATE_VERSION = "staging-readers-gate/v1";
export const DEFAULT_BUDGET_MS = 300_000;
export const DEFAULT_POLL_INTERVAL_MS = 5_000;
export const DEFAULT_NAMES = "all";
export const EVIDENCE_PATH = "artifacts/release-health/staging-projection-convergence-gate.json";
const REQUEST_TIMEOUT_MS = 30_000;
const MAX_NAMED = 40;
const RUNBOOK = "docs/runbooks/projection-operations.md";

/** A status that cannot be read in full says nothing, so every doubt about it throws. */
class Unreadable extends Error {}

function wholeNumber(value) {
  return typeof value === "string" && /^\d+$/.test(value.trim()) ? Number(value.trim()) : Number.NaN;
}

function position(value, what) {
  if (typeof value !== "string" || !/^\d+$/.test(value)) throw new Unreadable(`a subscription has no ${what}`);
  return BigInt(value);
}

function text(value, what) {
  if (typeof value !== "string" || value === "") throw new Unreadable(`a ${what} has no name`);
  return value;
}

/** Every subscription of a live status, each with how far it is and where its source ended. */
export function readSubscriptions(status) {
  if (status?.projectionStatusSource !== "live-refresh") throw new Unreadable("the status was not read live");
  const groups = status.projectionGroups;
  if (!Array.isArray(groups) || groups.length === 0) throw new Unreadable("the status lists no projection group");
  const all = groups.flatMap((group) => {
    const projectionName = text(group?.projectionName, "projection group");
    const targetContextName = text(group.targetContextName, "projection group's context");
    if (!Array.isArray(group.subscriptions)) throw new Unreadable(`${projectionName} lists no subscriptions`);
    return group.subscriptions.map((subscription) => {
      const checkpointKey = text(subscription?.checkpointKey, "subscription");
      return {
        id: `${targetContextName}/${checkpointKey}`,
        projectionName,
        targetContextName,
        sourceContextName: text(subscription.sourceContextName, "subscription's source"),
        checkpointKey,
        at: position(subscription.lastGlobalPosition, "position"),
        head: position(subscription.sourceHeadGlobalPosition, "source head"),
        // A lost checkpoint, or a group that has to be emptied first, is applied again from the start,
        // wherever the status says it stands.
        needsRecovery: subscription.recoveryRequired === true || group.recoveryRequired === true,
        // The group still has to be rebuilt for the revision this release brought.
        needsRebuild: group.revisionStale === true,
        // A rebuild cannot complete while a stream of the group is blocked.
        blockedStreams: Number.isSafeInteger(group.blockedStreamCount) ? group.blockedStreamCount : 0,
        hasStarted: subscription.initialized !== false,
      };
    });
  });
  // Two with one name could not be told apart, and one of them would go unchecked.
  if (new Set(all.map((one) => one.id)).size !== all.length)
    throw new Unreadable("the status lists a subscription twice");
  return all;
}

function parseNames(value) {
  const given = (value ?? "").trim();
  if (given === "" || given.toLowerCase() === DEFAULT_NAMES) return null;
  const names = given
    .split(",")
    .map((name) => name.trim())
    .filter(Boolean);
  return names.length > 0 ? names : [];
}

function readSettings(env) {
  const problems = [];
  const number = (name, fallback, least) => {
    if (env[name] === undefined || env[name] === "") return fallback;
    const value = wholeNumber(env[name]);
    if (!(value >= least)) problems.push(`${name} is not a whole number of at least ${least}`);
    return value;
  };
  const budgetMs = number("PROJECTION_CONVERGENCE_BUDGET_MS", DEFAULT_BUDGET_MS, 0);
  const pollIntervalMs = number("PROJECTION_CONVERGENCE_POLL_INTERVAL_MS", DEFAULT_POLL_INTERVAL_MS, 1);
  const names = parseNames(env.PROJECTION_CONVERGENCE_PROJECTION_NAMES);
  if (names?.length === 0) problems.push("PROJECTION_CONVERGENCE_PROJECTION_NAMES names no projection group");
  for (const name of ["ADMIN_DOMAIN", "PLATFORM_ADMIN_EMAIL", "PLATFORM_ADMIN_PASSWORD"]) {
    if (!env[name]) problems.push(`${name} is missing`);
  }
  return { budgetMs, pollIntervalMs, names, problems };
}

/** Signs in once and keeps the session, so the wait stores one Auth event instead of one for each read. */
function statusReader(env, fetchImpl) {
  const base = `https://${env.ADMIN_DOMAIN}`;
  let sessionToken = null;
  const request = async (path, headers, body, what) => {
    let response;
    try {
      response = await fetchImpl(`${base}${path}`, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...headers },
        body,
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch (error) {
      throw new Unreadable(`${what} got no answer (${error?.name ?? "error"})`);
    }
    if (!response.ok) {
      if (response.status === 401 || response.status === 403) sessionToken = null;
      throw new Unreadable(`${what} answered HTTP ${response.status}`);
    }
    try {
      return await response.json();
    } catch {
      throw new Unreadable(`${what} answered something that is not JSON`);
    }
  };
  return async () => {
    if (!sessionToken) {
      const credentials = { email: env.PLATFORM_ADMIN_EMAIL, password: env.PLATFORM_ADMIN_PASSWORD };
      const signedIn = await request("/api/auth/password-sign-in", {}, JSON.stringify(credentials), "the sign-in");
      if (typeof signedIn?.sessionToken !== "string" || signedIn.sessionToken === "") {
        throw new Unreadable("the sign-in gave no session");
      }
      sessionToken = signedIn.sessionToken;
    }
    const authorization = { Authorization: `Bearer ${sessionToken}` };
    return request("/api/platform/projections/refresh", authorization, "{}", "the projection status");
  };
}

function describe(one) {
  const held = one.blockedStreams > 0 ? ` and cannot while ${one.blockedStreams} of its streams are blocked` : "";
  const moved = one.moved > 0n ? `moved ${one.moved} during the wait` : "did not move during the wait";
  const note = one.isMissing
    ? "missing from the last status"
    : one.needsRecovery
      ? "needs recovery"
      : one.needsRebuild
        ? `its rebuild for this release's revision has not finished${held}`
        : one.hasStarted
          ? moved
          : "never started";
  return (
    `${one.projectionName} (${one.targetContextName}) from ${one.sourceContextName}: ` +
    `${one.behind} events behind position ${one.head}, ${note}`
  );
}

/**
 * Exit code 0 only when every subscription that is waited for was seen at or past the source head that
 * was read first. Anything unknown (no status, a status that is not live or not complete, a subscription
 * that disappeared) keeps the wait going and fails it at the end.
 */
export async function runStagingReadersGate(
  env,
  {
    root,
    fetchImpl = fetch,
    now = () => Date.now(),
    sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    io = process,
  } = {},
) {
  const settings = readSettings(env);
  const { budgetMs, pollIntervalMs, names } = settings;
  const overrides = [
    ...(names
      ? [
          `it waits only for ${names.join(", ")} because STAGING_PROJECTION_CONVERGENCE_PROJECTION_NAMES is set, ` +
            "and no other projection group can stop this release",
        ]
      : []),
    ...(budgetMs !== DEFAULT_BUDGET_MS && Number.isFinite(budgetMs)
      ? [
          `it waits up to ${budgetMs} ms instead of ${DEFAULT_BUDGET_MS} ms ` +
            "because STAGING_PROJECTION_CONVERGENCE_BUDGET_MS is set",
        ]
      : []),
  ];
  for (const override of overrides) {
    io.stdout.write(
      `::warning title=Staging readers gate overridden::This release's wait for staging's projections is not the ` +
        `default: ${override}. Delete the variable once the release that needed it is through (${RUNBOOK}).\n`,
    );
  }

  const startedAt = now();
  const fixed = new Map();
  let last = null;
  let lastProblem = null;
  let statusReads = 0;
  let failedReads = 0;
  let checkedAt = null;
  let problem = settings.problems.length > 0 ? settings.problems.join("; ") : null;

  const readStatus = problem ? null : statusReader(env, fetchImpl);
  while (!problem) {
    statusReads += 1;
    try {
      const all = readSubscriptions(await readStatus());
      const unknown = (names ?? []).filter((name) => !all.some((one) => one.projectionName === name));
      if (unknown.length > 0) {
        problem = `staging has no projection group named ${unknown.join(", ")}`;
        break;
      }
      const waitedFor = names ? all.filter((one) => names.includes(one.projectionName)) : all;
      if (waitedFor.length === 0) throw new Unreadable("the status lists no subscription to wait for");
      checkedAt ??= new Date(now()).toISOString();
      for (const one of all) {
        if (!fixed.has(one.id)) fixed.set(one.id, { ...one, first: one.at, isWaitedFor: waitedFor.includes(one) });
      }
      const seen = new Map(all.map((one) => [one.id, one]));
      last = [...fixed.values()].map((first) => {
        const current = seen.get(first.id);
        const at = current?.at ?? first.at;
        const needsRecovery = current?.needsRecovery ?? first.needsRecovery;
        const needsRebuild = current?.needsRebuild ?? first.needsRebuild;
        const blockedStreams = current?.blockedStreams ?? first.blockedStreams;
        return {
          ...first,
          at,
          needsRecovery,
          needsRebuild,
          blockedStreams,
          hasStarted: current?.hasStarted ?? first.hasStarted,
          isMissing: !current,
          moved: at > first.first ? at - first.first : 0n,
          behind: first.head > at ? first.head - at : 0n,
          isLevel: Boolean(current) && !needsRecovery && !needsRebuild && at >= first.head,
        };
      });
      lastProblem = null;
      if (last.every((one) => one.isLevel || !one.isWaitedFor)) break;
    } catch (error) {
      if (!(error instanceof Unreadable)) throw error;
      failedReads += 1;
      lastProblem = error.message;
    }
    const remainingMs = startedAt + budgetMs - now();
    if (remainingMs <= 0) break;
    await sleep(Math.min(pollIntervalMs, remainingMs));
  }

  const waitedMs = Math.max(0, now() - startedAt);
  const waited = `${Math.round(waitedMs / 1000)} s`;
  const byLag = (left, right) => (left.behind === right.behind ? 0 : left.behind > right.behind ? -1 : 1);
  const behind = (last ?? []).filter((one) => one.isWaitedFor && !one.isLevel).sort(byLag);
  const notWaitedFor = (last ?? []).filter((one) => !one.isWaitedFor && !one.isLevel).sort(byLag);
  const waitedForCount = (last ?? []).filter((one) => one.isWaitedFor).length;
  const groupsBehind = new Set(behind.map((one) => `${one.targetContextName}/${one.projectionName}`)).size;
  const isLevel = !problem && last !== null && behind.length === 0;
  // Nothing is stuck when every projection that holds the release moved and none has to be recovered or rebuilt.
  // One that never started, or that is missing from the last status, did not move.
  const isWorking =
    !problem && behind.length > 0 && behind.every((one) => one.moved > 0n && !one.needsRecovery && !one.needsRebuild);
  const result = isLevel ? "level" : problem ? "refused" : last === null ? "unreadable" : "behind";
  const reason = isLevel
    ? null
    : problem
      ? `Staging projection convergence failed: ${problem}.`
      : last === null
        ? `Staging projection convergence failed: the projection status could not be read in ${waited} (${lastProblem}).`
        : `Staging projection convergence timed out after ${waited}: ${behind.length} subscriptions of ${groupsBehind} ` +
          "projection groups have not applied what staging held once this release was deployed.";

  const told = ({ projectionName, targetContextName, sourceContextName, checkpointKey, ...one }) => ({
    projectionName,
    targetContextName,
    sourceContextName,
    checkpointKey,
    headGlobalPosition: one.head.toString(),
    lastGlobalPosition: one.at.toString(),
    eventsBehind: one.behind.toString(),
    movedDuringWait: one.moved.toString(),
    needsRecovery: one.needsRecovery,
    needsRebuild: one.needsRebuild,
    blockedStreamCount: one.blockedStreams,
    hasStarted: one.hasStarted,
    missingFromLastStatus: one.isMissing,
  });
  const record = {
    schemaVersion: STAGING_READERS_GATE_VERSION,
    environment: "staging",
    headsReadAt: checkedAt,
    budgetMs,
    pollIntervalMs,
    projectionNames: names ?? DEFAULT_NAMES,
    overridden: overrides.length > 0,
    result,
    promotionDecision: isLevel ? "proceed" : "abort",
    reason,
    waitedMs,
    statusReads,
    failedStatusReads: failedReads,
    lastStatusProblem: lastProblem,
    subscriptionsWaitedFor: waitedForCount,
    behind: behind.map(told),
    behindButNotWaitedFor: notWaitedFor.map(told),
  };
  const path = join(root, EVIDENCE_PATH);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(record, null, 2)}\n`);

  const named = (list) => [
    ...list.slice(0, MAX_NAMED).map((one) => `- ${describe(one)}`),
    ...(list.length > MAX_NAMED ? [`- and ${list.length - MAX_NAMED} more, in the evidence file`] : []),
  ];
  const lines = isLevel
    ? [
        `Staging's projections are level: ${waitedForCount} subscriptions had applied what staging held at ` +
          `${checkedAt}, after ${waited} and ${statusReads} status reads.`,
      ]
    : [
        reason,
        ...named(behind),
        ...(lastProblem && last !== null ? [`The last status read failed: ${lastProblem}.`] : []),
        isWorking
          ? "Production is not deployed by this run. The projections are still working through events: each of " +
            "them moved during the wait. Do not rebuild or retry them. The next merge to main releases again, or " +
            `dispatch Platform Deploy once they are level. How to tell: ${RUNBOOK}.`
          : "Production is not deployed by this run. Find out what holds the projections before another release: " +
            `the same events reach production with it. How to go on: ${RUNBOOK}.`,
      ];
  if (notWaitedFor.length > 0) {
    lines.push(`Behind, but not waited for because of the override (${notWaitedFor.length}):`, ...named(notWaitedFor));
  }
  (isLevel ? io.stdout : io.stderr).write(`${lines.join("\n")}\n`);
  if (env.GITHUB_STEP_SUMMARY) {
    const title = "## Staging projection convergence gate";
    const overridden = overrides.map((override) => `**Overridden: ${override}.**`);
    appendFileSync(env.GITHUB_STEP_SUMMARY, `${[title, "", ...overridden, ...lines, ""].join("\n")}\n`);
  }
  return isLevel ? 0 : 1;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === realpathSync(process.argv[1])) {
  process.exitCode = await runStagingReadersGate(process.env, { root: process.argv[2] });
}
