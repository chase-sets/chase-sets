// Names the DB Profile Tests jobs that have tests to run, so a pull request starts no job that would find nothing.
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { listWorkspacePackages } from "./lib/repo.mjs";
import { hasDbTests } from "./run-workspaces.mjs";

// The "Run DB-profile tests" step in platform-pr.yml passes the same selection for each name.
export const DB_TEST_GROUPS = new Map([
  ["api-1", ["--db-workspace-group=api", "--shard=1/2"]],
  ["api-2", ["--db-workspace-group=api", "--shard=2/2"]],
  ["other-1", ["--db-workspace-group=other", "--shard=1/3"]],
  ["other-2", ["--db-workspace-group=other", "--shard=2/3"]],
  ["other-3", ["--db-workspace-group=other", "--shard=3/3"]],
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
  if (affectedWorkspaces === undefined) throw new Error("AFFECTED_WORKSPACES is required.");
  console.log(JSON.stringify(selectDbTestGroups({ affectedWorkspaces, discoveryParity })));
}
