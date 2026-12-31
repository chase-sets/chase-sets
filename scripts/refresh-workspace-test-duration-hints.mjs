#!/usr/bin/env node
// Rewrites the test duration hints of every script (test, test:unit, test:db) that one finished merge-group run
// ran in all its workspaces:
//   node scripts/refresh-workspace-test-duration-hints.mjs <Platform PR run id>
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { listWorkspacePackages } from "./lib/repo.mjs";
import {
  dbWorkspacePartitions,
  joinDbPartitions,
  validateDurationHintRegistry,
  validateRunWorkspacesSummary,
} from "./run-workspaces.mjs";

const registryUrl = new URL("./workspace-test-duration-hints-v1.json", import.meta.url);

export function readRunWorkspacesSummaries(log) {
  return [...log.matchAll(/^\S+Z RUN_WORKSPACES_SUMMARY (\{.*\})\r?$/gm)].map(([, json]) =>
    validateRunWorkspacesSummary(JSON.parse(json)),
  );
}

export function refreshDurationHints(registry, summaries, partitions = new Map()) {
  const durations = new Map();
  const tasks = summaries.flatMap((summary) => summary.tasks);
  const isDbTask = (task) => task.script.startsWith("test:db");
  for (const task of [
    ...tasks.filter((task) => !isDbTask(task)),
    ...joinDbPartitions(tasks.filter(isDbTask), partitions),
  ]) {
    const key = `${task.workspace} ${task.script}`;
    if (task.outcome !== "passed" || durations.has(key)) {
      throw new Error(`Expected one passed result for ${key}.`);
    }
    durations.set(key, task.actualDurationMs);
  }
  // Each script is scheduled on its own, so refresh every script whose suites all ran and leave the others alone.
  const missing = registry.entries.filter((entry) => !durations.has(`${entry.workspace} ${entry.script}`));
  const kept = new Set(missing.map((entry) => entry.script));
  const scripts = [...new Set(registry.entries.map((entry) => entry.script))];
  if (scripts.every((script) => kept.has(script))) {
    const [{ workspace, script }] = missing;
    throw new Error(`The run has no result for ${workspace} ${script}. Use a run that tested every workspace.`);
  }
  const measured = [...durations].map(([key, durationMs]) => {
    const [workspace, script] = key.split(" ");
    return { workspace, script, estimatedDurationSeconds: Math.max(1, Math.ceil(durationMs / 1000)) };
  });
  return {
    ...registry,
    // Taking the entries from the run also gives a suite added since the last refresh its first hint.
    entries: scripts.flatMap((script) =>
      kept.has(script)
        ? registry.entries.filter((entry) => entry.script === script)
        : measured
            .filter((entry) => entry.script === script)
            .sort((left, right) => (left.workspace < right.workspace ? -1 : 1)),
    ),
  };
}

// One entry per line, as Prettier leaves it, so a refresh shows one changed line per changed hint.
function formatRegistry({ schemaVersion, entries }) {
  const lines = entries.map(
    ({ workspace, script, estimatedDurationSeconds }) =>
      `    { "workspace": "${workspace}", "script": "${script}", "estimatedDurationSeconds": ${estimatedDurationSeconds} }`,
  );
  return `{\n  "schemaVersion": "${schemaVersion}",\n  "entries": [\n${lines.join(",\n")}\n  ]\n}\n`;
}

function main([runId]) {
  if (!/^\d+$/.test(runId ?? "")) {
    throw new Error("Usage: node scripts/refresh-workspace-test-duration-hints.mjs <Platform PR run id>");
  }
  const api = (path) =>
    execFileSync("gh", ["api", `repos/{owner}/{repo}/actions/${path}`], { encoding: "utf8", maxBuffer: 1 << 30 });
  const summaries = JSON.parse(api(`runs/${runId}/jobs?per_page=100`))
    .jobs.filter((job) => /^(?:Unit|DB Profile) Tests \(/.test(job.name) && job.conclusion === "success")
    .flatMap((job) => readRunWorkspacesSummaries(api(`jobs/${job.id}/logs`)));
  const current = JSON.parse(readFileSync(registryUrl, "utf8"));
  const workspaces = listWorkspacePackages();
  const registry = refreshDurationHints(current, summaries, dbWorkspacePartitions(workspaces));
  validateDurationHintRegistry(registry, workspaces);
  writeFileSync(registryUrl, formatRegistry(registry));
  // refreshDurationHints passes the entries of a script it left alone through as they are.
  const kept = new Set(
    registry.entries.filter((entry) => current.entries.includes(entry)).map((entry) => entry.script),
  );
  for (const script of new Set(registry.entries.map((entry) => entry.script))) {
    console.log(
      `${script}: ${kept.has(script) ? "kept, because the run has no result for every hinted suite" : "refreshed"}`,
    );
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2));
}
