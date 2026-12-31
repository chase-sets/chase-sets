// Names the DB Profile Tests jobs that have tests to run, so a pull request starts no job that would find nothing.
// Given one of those names, prints the run-workspaces.mjs arguments that job passes.
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { listWorkspacePackages } from "./lib/repo.mjs";
import { hasDbTests } from "./run-workspaces.mjs";

export const DB_TEST_GROUPS = new Map([
  ["api-1", ["--db-workspace-group=api", "--shard=1/2", "--command-timeout-ms=600000"]],
  ["api-2", ["--db-workspace-group=api", "--shard=2/2", "--command-timeout-ms=600000"]],
  ["other-1", ["--db-workspace-group=other", "--shard=1/4", "--command-timeout-ms=900000"]],
  ["other-2", ["--db-workspace-group=other", "--shard=2/4", "--command-timeout-ms=900000"]],
  ["other-3", ["--db-workspace-group=other", "--shard=3/4", "--command-timeout-ms=900000"]],
  ["other-4", ["--db-workspace-group=other", "--shard=4/4", "--command-timeout-ms=900000"]],
]);

export function selectDbTestGroups({ affectedWorkspaces, discoveryParity, workspaces = listWorkspacePackages() }) {
  const groups = [...DB_TEST_GROUPS]
    .filter(([, selection]) =>
      hasDbTests(["test:db*", `--workspace-list=${affectedWorkspaces}`, ...selection], workspaces),
    )
    .map(([name]) => name);
  // Only an explicit negative selection omits the independent proof.
  if (discoveryParity !== "false") groups.push("discovery-parity");
  // A job matrix cannot be empty. A selection that names no DB test is unexpected, so it runs every group.
  return groups.length > 0 ? groups : [...DB_TEST_GROUPS.keys()];
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { AFFECTED_WORKSPACES: affectedWorkspaces, DISCOVERY_PARITY: discoveryParity } = process.env;
  const group = process.argv[2];
  if (group !== undefined) {
    if (!DB_TEST_GROUPS.has(group)) throw new Error(`Unknown DB test group: ${group}`);
    console.log(DB_TEST_GROUPS.get(group).join(" "));
  } else {
    if (affectedWorkspaces === undefined) throw new Error("AFFECTED_WORKSPACES is required.");
    console.log(JSON.stringify(selectDbTestGroups({ affectedWorkspaces, discoveryParity })));
  }
}
