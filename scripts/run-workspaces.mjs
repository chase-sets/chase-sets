import process from "node:process";
import { appendFileSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { readEnvFile } from "./lib/env.mjs";
import { acquireHeavySlot } from "./lib/heavy-slot.mjs";
import { buildPackageManagerInvocation, runCommand } from "./lib/process.mjs";
import { listWorkspacePackages } from "./lib/repo.mjs";
import { ensureWorktreeSandboxEnvironment } from "./lib/sandbox.mjs";
import { syncLocalEnvFiles } from "./local-env.mjs";
import { driftBound, validateDbDurationBaseline } from "./check-structure/db-duration-baseline.mjs";

const rootDir = fileURLToPath(new URL("../", import.meta.url));
const inheritedEnvKeys = new Set(Object.keys(process.env));
const testEnvFiles = [".env", ".env.local", ".env.test", ".env.test.local"];
const durationHintRegistryUrl = new URL("./workspace-test-duration-hints-v1.json", import.meta.url);
const workspacePattern = /^@chase-sets\/[a-z0-9-]+$/;
const durationHintScripts = new Set(["test", "test:unit", "test:db"]);
const summaryRootKeys = [
  "schemaVersion",
  "scriptName",
  "concurrency",
  "eligibleCount",
  "completedCount",
  "passedCount",
  "failedCount",
  "elapsedMs",
  "unhintedTasks",
  "tasks",
];
export const DEFAULT_TEST_COMMAND_TIMEOUT_MS = 10 * 60 * 1000;
export const DB_TEST_SCRIPT_SELECTOR = "test:db*";
const API_WORKSPACE = "@chase-sets/app-platform-api";
// Workspaces whose numbered test:db scripts each pass alone on an empty database, so a sharded run may put them on
// different machines. Other workspaces keep their scripts together and in order.
const independentDbPartitionWorkspaces = new Set([API_WORKSPACE, "@chase-sets/catalog", "@chase-sets/channels"]);
const dbPartitionScriptPattern = /^test:db:\d+$/;

function isPlainObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function assertExactKeys(value, expectedKeys, label, { ordered = false } = {}) {
  if (!isPlainObject(value)) {
    throw new Error(`${label} must be an object.`);
  }

  const actualKeys = Object.keys(value);
  const matches = ordered
    ? actualKeys.length === expectedKeys.length && actualKeys.every((key, index) => key === expectedKeys[index])
    : actualKeys.length === expectedKeys.length && expectedKeys.every((key) => actualKeys.includes(key));

  if (!matches) {
    throw new Error(`${label} must contain exactly: ${expectedKeys.join(", ")}.`);
  }
}

function assertBoundedInteger(value, minimum, maximum, label) {
  if (!Number.isSafeInteger(value) || value < minimum || value > maximum) {
    throw new Error(`${label} must be an integer from ${minimum} through ${maximum}.`);
  }
}

function assertWorkspaceIdentity(value, label) {
  if (typeof value !== "string" || value.length < 1 || value.length > 128 || !workspacePattern.test(value)) {
    throw new Error(`${label} must match ${workspacePattern.source} and contain 1 through 128 characters.`);
  }
}

function assertDurationHintScript(value, label) {
  if (typeof value !== "string" || !durationHintScripts.has(value)) {
    throw new Error(`${label} must be test, test:unit or test:db.`);
  }
}

function assertSummaryTaskScript(value, summaryScriptName, label) {
  if (summaryScriptName === "test:db" && dbPartitionScriptPattern.test(value)) return;
  assertDurationHintScript(value, label);
  if (value !== summaryScriptName) throw new Error(`${label} must match the summary scriptName.`);
}

function isWorkspaceEligibleForDurationHint(workspace, scriptName) {
  if (typeof workspace.packageJson.scripts?.[scriptName] !== "string") {
    return false;
  }
  // The DB sweep selects by script alone, so it also runs suites outside the db profile.
  if (scriptName === "test:db") return true;

  const testProfile = workspace.packageJson.chaseSets?.testProfile;
  return scriptName === "test" ? testProfile !== "db" : testProfile === "db";
}

export function validateDurationHintRegistry(registry, workspaces) {
  assertExactKeys(registry, ["schemaVersion", "entries"], "Duration-hint registry");
  if (registry.schemaVersion !== "workspace-test-duration-hints/v1") {
    throw new Error("Duration-hint registry schemaVersion must be workspace-test-duration-hints/v1.");
  }
  if (!Array.isArray(registry.entries) || registry.entries.length < 1 || registry.entries.length > 256) {
    throw new Error("Duration-hint registry entries must contain 1 through 256 items.");
  }

  const workspaceByName = new Map(workspaces.map((workspace) => [workspace.name, workspace]));
  const seenKeys = new Set();

  for (const [index, entry] of registry.entries.entries()) {
    const label = `Duration-hint registry entries[${index}]`;
    assertExactKeys(entry, ["workspace", "script", "estimatedDurationSeconds"], label);
    assertWorkspaceIdentity(entry.workspace, `${label}.workspace`);
    assertDurationHintScript(entry.script, `${label}.script`);
    assertBoundedInteger(entry.estimatedDurationSeconds, 1, 3600, `${label}.estimatedDurationSeconds`);

    const key = `${entry.workspace}\0${entry.script}`;
    if (seenKeys.has(key)) {
      throw new Error(`Duration-hint registry contains duplicate key ${entry.workspace} ${entry.script}.`);
    }
    seenKeys.add(key);

    const workspace = workspaceByName.get(entry.workspace);
    if (!workspace) {
      throw new Error(`Duration-hint registry references nonexistent workspace ${entry.workspace}.`);
    }
    if (typeof workspace.packageJson.scripts?.[entry.script] !== "string") {
      throw new Error(`Duration-hint registry references absent script ${entry.script} in ${entry.workspace}.`);
    }
    if (!isWorkspaceEligibleForDurationHint(workspace, entry.script)) {
      throw new Error(`Duration-hint registry entry ${entry.workspace} ${entry.script} is obsolete.`);
    }
  }

  return registry;
}

export function validateRunWorkspacesSummary(summary) {
  assertExactKeys(summary, summaryRootKeys, "Run-workspaces summary", { ordered: true });
  if (summary.schemaVersion !== "run-workspaces-summary/v1") {
    throw new Error("Run-workspaces summary schemaVersion must be run-workspaces-summary/v1.");
  }
  assertDurationHintScript(summary.scriptName, "Run-workspaces summary scriptName");
  assertBoundedInteger(summary.concurrency, 1, 64, "Run-workspaces summary concurrency");
  for (const field of ["eligibleCount", "completedCount", "passedCount", "failedCount"]) {
    assertBoundedInteger(summary[field], 0, 256, `Run-workspaces summary ${field}`);
  }
  assertBoundedInteger(summary.elapsedMs, 0, 86_400_000, "Run-workspaces summary elapsedMs");
  if (
    summary.completedCount !== summary.passedCount + summary.failedCount ||
    summary.completedCount !== summary.eligibleCount
  ) {
    throw new Error("Run-workspaces summary counts must describe all eligible settled tasks.");
  }
  if (!Array.isArray(summary.unhintedTasks) || summary.unhintedTasks.length > summary.eligibleCount) {
    throw new Error("Run-workspaces summary unhintedTasks is invalid.");
  }
  if (!Array.isArray(summary.tasks) || summary.tasks.length !== summary.completedCount) {
    throw new Error("Run-workspaces summary tasks must contain every completed task.");
  }

  for (const [index, task] of summary.unhintedTasks.entries()) {
    const label = `Run-workspaces summary unhintedTasks[${index}]`;
    assertExactKeys(task, ["workspace", "script"], label, { ordered: true });
    assertWorkspaceIdentity(task.workspace, `${label}.workspace`);
    assertSummaryTaskScript(task.script, summary.scriptName, `${label}.script`);
  }

  for (const [index, task] of summary.tasks.entries()) {
    const label = `Run-workspaces summary tasks[${index}]`;
    assertExactKeys(
      task,
      ["workspace", "script", "estimatedDurationSeconds", "usedFallback", "actualDurationMs", "outcome"],
      label,
      { ordered: true },
    );
    assertWorkspaceIdentity(task.workspace, `${label}.workspace`);
    assertSummaryTaskScript(task.script, summary.scriptName, `${label}.script`);
    assertBoundedInteger(task.estimatedDurationSeconds, 1, 3600, `${label}.estimatedDurationSeconds`);
    if (typeof task.usedFallback !== "boolean") {
      throw new Error(`${label}.usedFallback must be a boolean.`);
    }
    assertBoundedInteger(task.actualDurationMs, 0, 3_600_000, `${label}.actualDurationMs`);
    if (task.outcome !== "passed" && task.outcome !== "failed") {
      throw new Error(`${label}.outcome must be passed or failed.`);
    }
  }

  const fallbackTasks = summary.tasks
    .filter((task) => task.usedFallback)
    .map((task) => ({ workspace: task.workspace, script: task.script }));
  if (JSON.stringify(fallbackTasks) !== JSON.stringify(summary.unhintedTasks)) {
    throw new Error("Run-workspaces summary unhintedTasks must match fallback tasks in dispatch order.");
  }
  if (summary.passedCount !== summary.tasks.filter((task) => task.outcome === "passed").length) {
    throw new Error("Run-workspaces summary passedCount does not match task outcomes.");
  }
  if (summary.failedCount !== summary.tasks.filter((task) => task.outcome === "failed").length) {
    throw new Error("Run-workspaces summary failedCount does not match task outcomes.");
  }

  return summary;
}

export function loadTestEnvironment({
  env = process.env,
  envRootDir = rootDir,
  includeTestDatabaseUrl = true,
  inheritedKeys = inheritedEnvKeys,
  syncEnvFiles = syncLocalEnvFiles,
  ensureSandboxEnvironment = ensureWorktreeSandboxEnvironment,
} = {}) {
  syncEnvFiles({ command: "sync" });

  for (const fileName of testEnvFiles) {
    const values = readEnvFile(path.join(envRootDir, fileName));

    for (const [key, value] of Object.entries(values)) {
      if (key === "TEST_DATABASE_URL" && !includeTestDatabaseUrl && !inheritedKeys.has(key)) {
        continue;
      }

      if (!inheritedKeys.has(key)) {
        env[key] = value;
      }
    }
  }

  const { env: sandboxEnv } = ensureSandboxEnvironment({ rootDir: envRootDir, env });
  for (const [key, value] of Object.entries(sandboxEnv)) {
    if (key === "TEST_DATABASE_URL" && !includeTestDatabaseUrl && !inheritedKeys.has(key)) {
      continue;
    }

    if (!inheritedKeys.has(key)) {
      env[key] = value;
    }
  }
}

function parsePositiveInteger(value, label) {
  const parsed = Number.parseInt(value, 10);
  if (!Number.isInteger(parsed) || parsed < 1 || String(parsed) !== value) {
    throw new Error(`${label} must be a positive integer.`);
  }
  return parsed;
}

function parseShardSpec(value) {
  const match = /^(\d+)\/(\d+)$/.exec(value);
  if (!match) throw new Error("--shard must use the form k/n.");

  const index = parsePositiveInteger(match[1], "--shard index");
  const total = parsePositiveInteger(match[2], "--shard count");
  if (total > 8) throw new Error("--shard count must be at most 8.");
  if (index > total) throw new Error("--shard index must not exceed the shard count.");

  return { index, total };
}

export function parseRunWorkspacesArgs(argv) {
  const [scriptName, ...rawArgs] = argv;

  if (!scriptName) {
    throw new Error(
      "Usage: node ./scripts/run-workspaces.mjs <script-name> [--concurrency=N] [--command-timeout-ms=N] [-- ...args]",
    );
  }

  const passthroughSeparatorIndex = rawArgs.indexOf("--");
  const runnerArgs = passthroughSeparatorIndex === -1 ? rawArgs : rawArgs.slice(0, passthroughSeparatorIndex);
  const passthroughArgs = passthroughSeparatorIndex === -1 ? [] : rawArgs.slice(passthroughSeparatorIndex + 1);

  const concurrencyArg = runnerArgs.find((arg) => arg.startsWith("--concurrency="));
  const concurrency = concurrencyArg ? parsePositiveInteger(concurrencyArg.split("=")[1] ?? "", "--concurrency") : 1;
  const commandTimeoutArg = runnerArgs.find((arg) => arg.startsWith("--command-timeout-ms="));
  const commandTimeoutMs = commandTimeoutArg
    ? parsePositiveInteger(commandTimeoutArg.split("=")[1] ?? "", "--command-timeout-ms")
    : undefined;
  const shardArgs = runnerArgs.filter((arg) => arg === "--shard" || arg.startsWith("--shard="));
  if (shardArgs.length > 1) throw new Error("--shard may be provided only once.");
  const shard = shardArgs.length === 1 ? parseShardSpec(shardArgs[0].slice("--shard=".length)) : undefined;
  const includeTestProfile = runnerArgs.find((arg) => arg.startsWith("--test-profile="))?.split("=")[1];
  const excludeTestProfile = runnerArgs.find((arg) => arg.startsWith("--exclude-test-profile="))?.split("=")[1];
  const groupArgs = runnerArgs.filter(
    (arg) => arg === "--db-workspace-group" || arg.startsWith("--db-workspace-group="),
  );
  const dbWorkspaceGroup = groupArgs[0]?.slice("--db-workspace-group=".length);
  if (
    groupArgs.length > 1 ||
    (groupArgs.length === 1 && (scriptName !== DB_TEST_SCRIPT_SELECTOR || !["api", "other"].includes(dbWorkspaceGroup)))
  ) {
    throw new Error("--db-workspace-group requires exactly one api|other value with test:db*.");
  }
  const workspaceNames = new Set(
    runnerArgs
      .filter((arg) => arg.startsWith("--workspace="))
      .map((arg) => arg.slice("--workspace=".length))
      .concat(
        runnerArgs
          .find((arg) => arg.startsWith("--workspace-list="))
          ?.slice("--workspace-list=".length)
          .split(",") ?? [],
      )
      .map((value) => value.trim())
      .filter(Boolean),
  );
  const exclusiveWorkspaceArgs = runnerArgs.filter((arg) => arg.startsWith("--exclusive-workspace-list="));
  if (exclusiveWorkspaceArgs.length > 1) {
    throw new Error("--exclusive-workspace-list may be provided only once.");
  }
  const exclusiveWorkspaceNames = new Set(
    exclusiveWorkspaceArgs[0]
      ?.slice("--exclusive-workspace-list=".length)
      .split(",")
      .map((name) => name.trim()) ?? [],
  );
  for (const name of exclusiveWorkspaceNames) {
    assertWorkspaceIdentity(name, "--exclusive-workspace-list entry");
  }

  return {
    scriptName,
    passthroughArgs,
    includeTestProfile,
    excludeTestProfile,
    ...(dbWorkspaceGroup === undefined ? {} : { dbWorkspaceGroup }),
    workspaceNames,
    ...(exclusiveWorkspaceNames.size === 0 ? {} : { exclusiveWorkspaceNames }),
    concurrency,
    commandTimeoutMs,
    ...(shard === undefined ? {} : { shard }),
  };
}

function defaultCommandTimeoutMs(scriptName) {
  return scriptName.startsWith("test") ? DEFAULT_TEST_COMMAND_TIMEOUT_MS : undefined;
}

function isDurationScheduledInvocation(options) {
  return (
    (options.scriptName === "test" &&
      options.excludeTestProfile === "db" &&
      options.includeTestProfile === undefined) ||
    (options.scriptName === "test:unit" &&
      options.includeTestProfile === "db" &&
      options.excludeTestProfile === undefined) ||
    (options.scriptName === DB_TEST_SCRIPT_SELECTOR &&
      options.includeTestProfile === undefined &&
      options.excludeTestProfile === undefined)
  );
}

function isShardableDurationScheduledInvocation(options) {
  return (
    isDurationScheduledInvocation(options) &&
    (options.scriptName !== DB_TEST_SCRIPT_SELECTOR || options.dbWorkspaceGroup !== undefined)
  );
}

function filterWorkspaces(workspaces, options) {
  const { scriptName, includeTestProfile, excludeTestProfile, workspaceNames } = options;

  return workspaces.filter((workspace) => {
    if (workspaceNames?.size > 0 && !workspaceNames.has(workspace.name)) {
      return false;
    }

    if (workspaceScriptNames(workspace, scriptName).length === 0) {
      return false;
    }

    const testProfile = workspace.packageJson.chaseSets?.testProfile;
    if (includeTestProfile && testProfile !== includeTestProfile) {
      return false;
    }

    if (excludeTestProfile && testProfile === excludeTestProfile) {
      return false;
    }

    // Intersect the eligible set, never turn an empty group into all workspaces.
    return (
      options.dbWorkspaceGroup === undefined ||
      (workspace.name === API_WORKSPACE) === (options.dbWorkspaceGroup === "api")
    );
  });
}

export function workspaceScriptNames(workspace, scriptName) {
  const scripts = workspace.packageJson.scripts ?? {};
  if (scriptName !== DB_TEST_SCRIPT_SELECTOR) {
    return typeof scripts[scriptName] === "string" ? [scriptName] : [];
  }

  const partitionScripts = Object.keys(scripts)
    .filter((name) => name.startsWith("test:db:") && typeof scripts[name] === "string")
    .sort((left, right) => left.localeCompare(right, "en", { numeric: true }));
  if (partitionScripts.length > 0) {
    return partitionScripts;
  }
  return typeof scripts["test:db"] === "string" ? ["test:db"] : [];
}

// The scripts a sharded DB run may schedule apart, for each workspace that has more than one.
export function dbWorkspacePartitions(workspaces) {
  return new Map(
    workspaces
      .filter((workspace) => independentDbPartitionWorkspaces.has(workspace.name))
      .map((workspace) => [workspace.name, workspaceScriptNames(workspace, DB_TEST_SCRIPT_SELECTOR)])
      .filter(([, scripts]) => scripts.length > 1),
  );
}

// Adds a workspace's DB partitions back together into one test:db result. A workspace with a missing or unknown
// partition is left out, because its sum would pass for the whole suite.
export function joinDbPartitions(tasks, partitions) {
  const seen = new Set();
  const byWorkspace = new Map();
  for (const task of tasks) {
    const key = `${task.workspace} ${task.script}`;
    if (seen.has(key)) throw new Error(`Duplicate DB result for ${key}.`);
    seen.add(key);
    byWorkspace.set(task.workspace, [...(byWorkspace.get(task.workspace) ?? []), task]);
  }
  return [...byWorkspace].flatMap(([workspace, parts]) => {
    if (parts.length === 1 && parts[0].script === "test:db") return parts;
    const expected = partitions.get(workspace) ?? [];
    if (parts.length !== expected.length || !expected.every((script) => seen.has(`${workspace} ${script}`))) return [];
    return {
      ...parts[0],
      script: "test:db",
      actualDurationMs: parts.reduce((total, part) => total + part.actualDurationMs, 0),
      outcome: parts.every((part) => part.outcome === "passed") ? "passed" : "failed",
    };
  });
}

async function runWorkspace(workspace, options) {
  const { buildInvocation, commandTimeoutMs, passthroughArgs, run, scriptName, usePrefixedLogs } = options;

  console.log(`Running ${scriptName} in ${workspace.name}...`);
  const invocation = buildInvocation(["--filter", workspace.name, "run", scriptName, ...passthroughArgs]);
  const measured = options.dbWorkspaceGroup === "api";
  const startedAt = new Date().toISOString();
  const started = performance.now();
  let outcome = "failed";
  if (measured)
    console.log(
      `RUN_WORKSPACES_COMMAND_START ${JSON.stringify({ workspace: workspace.name, script: scriptName, startedAt })}`,
    );
  try {
    await run(invocation.command, invocation.args, {
      ...(usePrefixedLogs ? { prefix: workspace.name } : { stdio: "inherit" }),
      ...(commandTimeoutMs ? { timeoutMs: commandTimeoutMs } : {}),
    });
    outcome = "passed";
  } finally {
    if (measured)
      console.log(
        `RUN_WORKSPACES_COMMAND_END ${JSON.stringify({
          workspace: workspace.name,
          script: scriptName,
          startedAt,
          completedAt: new Date().toISOString(),
          elapsedMs: Math.ceil(performance.now() - started),
          outcome,
        })}`,
      );
  }
}

async function runConcurrent(tasks, options) {
  const failures = [];
  const pending = [];
  const waitingWorkers = new Set();
  let seedOrApiDbActive = false;

  function needsSeedApiExclusion(task) {
    return (
      (task.workspace.name === "@chase-sets/marketplace-seed-testing" || task.workspace.name === API_WORKSPACE) &&
      (task.scriptNames ?? [options.scriptName]).some((script) => script === "test:db" || script.startsWith("test:db:"))
    );
  }

  async function worker() {
    while (pending.length > 0) {
      // Preserve priority among runnable tasks without letting the contending
      // seed/API pair occupy both DB slots. Unrelated tasks can pass the waiter.
      const nextIndex = pending.findIndex((task) => !seedOrApiDbActive || !needsSeedApiExclusion(task));
      if (nextIndex === -1) {
        await new Promise((resolve) => waitingWorkers.add(resolve));
        continue;
      }
      const [task] = pending.splice(nextIndex, 1);
      const excludesSeedApi = needsSeedApiExclusion(task);
      if (excludesSeedApi) seedOrApiDbActive = true;
      const workspace = task.workspace;
      const startedAt = options.now();
      const taskResult = options.taskResults
        ? {
            workspace: workspace.name,
            script: task.partition ?? options.scriptName,
            estimatedDurationSeconds: task.estimatedDurationSeconds,
            usedFallback: task.usedFallback,
            actualDurationMs: 0,
            outcome: "passed",
          }
        : undefined;
      if (taskResult) {
        options.taskResults.push(taskResult);
      }

      try {
        for (const scriptName of task.scriptNames ?? [options.scriptName]) {
          await runWorkspace(workspace, { ...options, scriptName });
        }
      } catch (error) {
        if (taskResult) {
          taskResult.outcome = "failed";
        }
        failures.push({
          workspace,
          error,
        });
      } finally {
        if (taskResult) {
          taskResult.actualDurationMs = Math.min(3_600_000, Math.max(0, options.now() - startedAt));
        }
        // Hold admission across every partition, releasing it on failure too.
        if (excludesSeedApi) seedOrApiDbActive = false;
        for (const wake of waitingWorkers) wake();
        waitingWorkers.clear();
      }
    }
  }

  const workerCount = Math.min(options.concurrency, tasks.length);
  if (workerCount === 0) {
    console.log(`No workspaces matched ${options.scriptName}.`);
    return;
  }

  // Run exclusive packages alone before admitting the concurrent pool.
  const isExclusive = (task) => options.exclusiveWorkspaceNames?.has(task.workspace.name) ?? false;
  pending.push(...tasks.filter(isExclusive));
  await worker();
  pending.push(...tasks.filter((task) => !isExclusive(task)));
  await Promise.all(Array.from({ length: workerCount }, () => worker()));

  if (failures.length > 0) {
    const failedNames = failures.map((failure) => failure.workspace.name).join(", ");
    console.error(`Failed workspaces: ${failedNames}`);
    for (const failure of failures) {
      console.error(
        `[${failure.workspace.name}] ${failure.error instanceof Error ? failure.error.message : String(failure.error)}`,
      );
    }
    throw new Error(`${failures.length} workspace script run(s) failed.`);
  }
}

function scheduleEligibleWorkspaces(workspaces, registry, scriptName) {
  const hints = new Map(
    registry.entries.map((entry) => [`${entry.workspace}\0${entry.script}`, entry.estimatedDurationSeconds]),
  );
  const fallbackDuration = Math.max(...registry.entries.map((entry) => entry.estimatedDurationSeconds));

  return workspaces
    .map((workspace) => {
      const estimatedDurationSeconds = hints.get(`${workspace.name}\0${scriptName}`);
      return {
        workspace,
        estimatedDurationSeconds: estimatedDurationSeconds ?? fallbackDuration,
        usedFallback: estimatedDurationSeconds === undefined,
      };
    })
    .sort(byDispatchPriority);
}

function byDispatchPriority(left, right) {
  return (
    Number(right.usedFallback) - Number(left.usedFallback) ||
    right.estimatedDurationSeconds - left.estimatedDurationSeconds ||
    (left.workspace.name < right.workspace.name ? -1 : left.workspace.name > right.workspace.name ? 1 : 0)
  );
}

// Schedules independent DB partitions as tasks of their own. The hint covers the whole suite, so each gets an equal part.
function splitDbPartitions(tasks) {
  const partitions = dbWorkspacePartitions(tasks.map((task) => task.workspace));
  return tasks
    .flatMap((task) =>
      partitions.has(task.workspace.name)
        ? task.scriptNames.map((partition) => ({
            ...task,
            partition,
            scriptNames: [partition],
            estimatedDurationSeconds: Math.ceil(task.estimatedDurationSeconds / task.scriptNames.length),
          }))
        : [task],
    )
    .sort(byDispatchPriority);
}

function selectShardTasks(tasks, shard, dbExecution) {
  const loads = Array.from({ length: shard.total }, () => 0);
  const partitions = Array.from({ length: shard.total }, () => []);

  // The fallback is the largest hint in the registry, not a measurement of an
  // unhinted DB workspace. Place those last; each shard still starts them first.
  const placement = dbExecution
    ? tasks.toSorted((left, right) => Number(left.usedFallback) - Number(right.usedFallback))
    : tasks;
  for (const task of placement) {
    // Two partitions of one workspace have never run at the same time on one database, so keep them apart.
    const free = loads.map((_load, index) =>
      partitions[index].every((placed) => placed.workspace.name !== task.workspace.name),
    );
    let target = Math.max(0, free.indexOf(true));
    for (let index = target + 1; index < loads.length; index += 1) {
      if (free[index] === free[target] && loads[index] < loads[target]) target = index;
    }
    partitions[target].push(task);
    loads[target] += task.estimatedDurationSeconds;
  }

  const selected = new Set(partitions[shard.index - 1]);
  return tasks.filter((task) => selected.has(task));
}

function buildRunWorkspacesSummary({ concurrency, elapsedMs, scriptName, taskResults, unhintedTasks }) {
  const passedCount = taskResults.filter((task) => task.outcome === "passed").length;
  const failedCount = taskResults.length - passedCount;

  return {
    schemaVersion: "run-workspaces-summary/v1",
    scriptName,
    concurrency,
    eligibleCount: taskResults.length,
    completedCount: taskResults.length,
    passedCount,
    failedCount,
    elapsedMs: Math.min(86_400_000, Math.max(0, elapsedMs)),
    unhintedTasks,
    tasks: taskResults,
  };
}

function renderRunWorkspacesSummaryMarkdown(summary) {
  const lines = [
    `Run workspaces summary (${summary.schemaVersion}): script \`${summary.scriptName}\`, concurrency ${summary.concurrency}, elapsed ${summary.elapsedMs}ms, ${summary.passedCount} passed, ${summary.failedCount} failed.`,
    "",
    "| Workspace | Script | Estimated seconds | Fallback | Actual ms | Outcome |",
    "| --- | --- | ---: | :---: | ---: | --- |",
  ];

  if (summary.tasks.length === 0) {
    lines.push("| _No eligible workspaces_ | — | — | — | — | — |");
  } else {
    for (const task of summary.tasks) {
      lines.push(
        `| ${task.workspace} | ${task.script} | ${task.estimatedDurationSeconds} | ${task.usedFallback ? "yes" : "no"} | ${task.actualDurationMs} | ${task.outcome} |`,
      );
    }
  }

  return `${lines.join("\n")}\n`;
}

function readDurationHintRegistry() {
  return JSON.parse(readFileSync(durationHintRegistryUrl, "utf8"));
}

function planTasks({ parsed, allWorkspaces, registry }) {
  const workspaces = filterWorkspaces(allWorkspaces, parsed);
  const scriptName = parsed.scriptName === DB_TEST_SCRIPT_SELECTOR ? "test:db" : parsed.scriptName;
  const entries = registry
    ? scheduleEligibleWorkspaces(workspaces, registry, scriptName)
    : workspaces.map((workspace) => ({ workspace }));
  const scheduled = entries.map((task) => ({
    ...task,
    scriptNames: workspaceScriptNames(task.workspace, parsed.scriptName),
  }));
  if (parsed.shard === undefined) return scheduled;
  const dbExecution = scriptName === "test:db";
  return selectShardTasks(dbExecution ? splitDbPartitions(scheduled) : scheduled, parsed.shard, dbExecution);
}

// Whether a DB test group has anything to run for these workspaces, by the same selection the job itself uses.
export function hasDbTests(argv, allWorkspaces) {
  const parsed = parseRunWorkspacesArgs(argv);
  return planTasks({ parsed, allWorkspaces, registry: readDurationHintRegistry() }).length > 0;
}

export async function runWorkspaceScripts(options) {
  const {
    appendSummary = appendFileSync,
    argv,
    buildInvocation = buildPackageManagerInvocation,
    durationHintRegistry,
    env = process.env,
    listWorkspaces = listWorkspacePackages,
    loadEnvironment = loadTestEnvironment,
    now = Date.now,
    run = runCommand,
    readDbBaseline = () => JSON.parse(readFileSync(new URL("./db-duration-baseline-v1.json", import.meta.url), "utf8")),
  } = options;
  const parsed = parseRunWorkspacesArgs(argv);

  if (parsed.shard !== undefined && !isShardableDurationScheduledInvocation(parsed)) {
    throw new Error("--shard requires a scheduled unit suite or test:db* with --db-workspace-group.");
  }

  if (parsed.scriptName.startsWith("test")) {
    const includeTestDatabaseUrl =
      parsed.scriptName === "test:db" ||
      parsed.scriptName === DB_TEST_SCRIPT_SELECTOR ||
      (parsed.scriptName === "test" && parsed.excludeTestProfile !== "db");
    loadEnvironment({
      includeTestDatabaseUrl,
    });
  }

  const allWorkspaces = listWorkspaces();
  const durationScheduled = isDurationScheduledInvocation(parsed);
  const summaryScriptName = parsed.scriptName === DB_TEST_SCRIPT_SELECTOR ? "test:db" : parsed.scriptName;
  const dbExecution = summaryScriptName === "test:db" || summaryScriptName.startsWith("test:db:");
  const registry = durationScheduled
    ? validateDurationHintRegistry(durationHintRegistry ?? readDurationHintRegistry(), allWorkspaces)
    : undefined;
  const tasks = planTasks({ parsed, allWorkspaces, registry }).toSorted(
    (left, right) =>
      Number(parsed.exclusiveWorkspaceNames?.has(right.workspace.name) ?? false) -
      Number(parsed.exclusiveWorkspaceNames?.has(left.workspace.name) ?? false),
  );

  if (durationScheduled && (parsed.concurrency > 64 || tasks.length > 256)) {
    throw new Error("Duration-scheduled invocations require concurrency at most 64 and at most 256 eligible tasks.");
  }

  const unhintedTasks = durationScheduled
    ? tasks
        .filter((task) => task.usedFallback)
        .map((task) => ({ workspace: task.workspace.name, script: task.partition ?? summaryScriptName }))
    : [];
  if (unhintedTasks.length > 0) {
    console.error(
      `Warning: missing duration hints for ${unhintedTasks.map((task) => task.workspace).join(", ")}; using the largest registered duration as fallback.`,
    );
  }

  const taskResults = [];
  const startedAt = now();
  try {
    await runConcurrent(tasks, {
      ...parsed,
      scriptName: durationScheduled ? summaryScriptName : parsed.scriptName,
      buildInvocation,
      commandTimeoutMs: parsed.commandTimeoutMs ?? defaultCommandTimeoutMs(parsed.scriptName),
      now,
      run,
      taskResults: durationScheduled || dbExecution ? taskResults : undefined,
      usePrefixedLogs: parsed.concurrency > 1,
    });
  } finally {
    if (dbExecution) annotateDbDurationDrift({ tasks: taskResults }, readDbBaseline);
    if (durationScheduled) {
      const summary = buildRunWorkspacesSummary({
        concurrency: parsed.concurrency,
        elapsedMs: now() - startedAt,
        scriptName: summaryScriptName,
        taskResults,
        unhintedTasks,
      });
      validateRunWorkspacesSummary(summary);
      console.log(`RUN_WORKSPACES_SUMMARY ${JSON.stringify(summary)}`);
      if (typeof env.GITHUB_STEP_SUMMARY === "string" && env.GITHUB_STEP_SUMMARY.length > 0) {
        appendSummary(env.GITHUB_STEP_SUMMARY, renderRunWorkspacesSummaryMarkdown(summary), "utf8");
      }
    }
  }
}

function annotateDbDurationDrift(summary, readBaseline) {
  try {
    const baseline = validateDbDurationBaseline(readBaseline()).recomputes.at(-1);
    const unbaselined = [];
    for (const task of summary.tasks) {
      const ratified = baseline?.workspaces[task.workspace];
      if (ratified === undefined) unbaselined.push(task.workspace);
      else if (task.actualDurationMs > driftBound(ratified)) {
        // One partition of a split suite stays below this whole-suite bound. The scheduled report adds them up.
        console.log(
          `::warning title=DB duration drift::${task.workspace} test:db ${task.actualDurationMs} ms > drift bound ${driftBound(ratified)} ms (ratified ${ratified} ms)`,
        );
      }
    }
    if (unbaselined.length) console.log(`DB duration drift: unbaselined: ${unbaselined.join(", ")}`);
  } catch (error) {
    console.error(`DB duration drift: unknown baseline: ${error.message}`);
  }
}

async function main() {
  const scriptName = process.argv[2];
  if (scriptName === "build") acquireHeavySlot("build");
  else if (scriptName === "test" || scriptName === "test:unit" || scriptName?.startsWith("test:db")) {
    acquireHeavySlot("script-battery");
  }
  await runWorkspaceScripts({ argv: process.argv.slice(2) });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  void main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  });
}
