#!/usr/bin/env node
// Rewrites the test duration hints from one finished merge-group run that tested every workspace:
//   node scripts/refresh-workspace-test-duration-hints.mjs <Platform PR run id>
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { listWorkspacePackages } from "./lib/repo.mjs";
import { validateDurationHintRegistry, validateRunWorkspacesSummary } from "./run-workspaces.mjs";

const registryUrl = new URL("./workspace-test-duration-hints-v1.json", import.meta.url);

export function readRunWorkspacesSummaries(log) {
  return [...log.matchAll(/^\S+Z RUN_WORKSPACES_SUMMARY (\{.*\})\r?$/gm)].map(([, json]) =>
    validateRunWorkspacesSummary(JSON.parse(json)),
  );
}

export function refreshDurationHints(registry, summaries) {
  const durations = new Map();
  for (const task of summaries.flatMap((summary) => summary.tasks)) {
    const key = `${task.workspace} ${task.script}`;
    if (task.outcome !== "passed" || durations.has(key)) {
      throw new Error(`Expected one passed result for ${key}.`);
    }
    durations.set(key, task.actualDurationMs);
  }
  return {
    ...registry,
    entries: registry.entries.map((entry) => {
      const key = `${entry.workspace} ${entry.script}`;
      if (!durations.has(key)) {
        throw new Error(`The run has no result for ${key}. Use a run that tested every workspace.`);
      }
      return { ...entry, estimatedDurationSeconds: Math.max(1, Math.ceil(durations.get(key) / 1000)) };
    }),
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
  const registry = refreshDurationHints(JSON.parse(readFileSync(registryUrl, "utf8")), summaries);
  validateDurationHintRegistry(registry, listWorkspacePackages());
  writeFileSync(registryUrl, formatRegistry(registry));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2));
}
