import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { DB_TEST_GROUPS, selectDbTestGroups } from "./db-test-groups.mjs";
import { listWorkspacePackages } from "./lib/repo.mjs";
import { DB_TEST_SCRIPT_SELECTOR, hasDbTests, workspaceScriptNames } from "./run-workspaces.mjs";

const every = [...DB_TEST_GROUPS.keys()];
const workspaces = listWorkspacePackages();
const select = (affectedWorkspaces, discoveryParity) =>
  selectDbTestGroups({ affectedWorkspaces, discoveryParity, workspaces });

describe("DB test group selection", () => {
  it("runs every group for a full sweep, and the Discovery proof unless it is explicitly left out", () => {
    expect(select("", "false")).toEqual(every);
    for (const parity of ["true", "", undefined]) expect(select("", parity)).toEqual([...every, "discovery-parity"]);
  });

  it("starts only jobs that have tests, whichever workspace is affected", () => {
    for (const workspace of workspaces) {
      const scripts = workspaceScriptNames(workspace, DB_TEST_SCRIPT_SELECTOR);
      if (scripts.length === 0) {
        expect(select(workspace.name, "true"), workspace.name).toEqual(["discovery-parity"]);
        continue;
      }
      const groups = select(workspace.name, "false");
      const family = workspace.name === "@chase-sets/app-platform-api" ? "api-" : "other-";
      expect(groups.length, workspace.name).toBeGreaterThan(0);
      expect(groups.every((name) => name.startsWith(family))).toBe(true);
      for (const [name, selection] of DB_TEST_GROUPS) {
        const argv = ["test:db*", `--workspace-list=${workspace.name}`, ...selection];
        expect(hasDbTests(argv, workspaces), `${workspace.name} ${name}`).toBe(groups.includes(name));
      }
    }
    expect(select("@chase-sets/app-platform-api", "false")).toEqual(["api-1", "api-2"]);
    expect(select("@chase-sets/auth", "false")).toEqual(["other-1"]);
  });

  it("gives the job matrix the selection Change Scope wrote", () => {
    const { jobs } = parse(readFileSync(".github/workflows/platform-pr.yml", "utf8"));
    const step = jobs["change-scope"].steps.find(({ id }) => id === "db-test-groups");
    expect(step.env.AFFECTED_WORKSPACES).toBe("${{ steps.scope.outputs.affected_workspaces }}");
    expect(step.run).toContain('groups="$(node ./scripts/db-test-groups.mjs)"');
    expect(step.run).toContain('echo "groups_json=$groups" >> "$GITHUB_OUTPUT"');
    expect(jobs["change-scope"].outputs.db_test_groups_json).toBe("${{ steps.db-test-groups.outputs.groups_json }}");
    const run = (env) =>
      spawnSync(process.execPath, ["scripts/db-test-groups.mjs"], {
        encoding: "utf8",
        env: { ...process.env, AFFECTED_WORKSPACES: undefined, ...env },
      });
    const selected = run({ AFFECTED_WORKSPACES: "@chase-sets/auth", DISCOVERY_PARITY: "false" });
    expect(JSON.parse(selected.stdout)).toEqual(["other-1"]);
    expect(run({}).status).not.toBe(0);
  });
});
