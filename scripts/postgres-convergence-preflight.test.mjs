import { execFileSync, spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { postgresConvergenceReceipt } from "./postgres-convergence-preflight.mjs";

const script = fileURLToPath(new URL("./postgres-convergence-preflight.mjs", import.meta.url));
const workflow = readFileSync(
  new URL("../.github/workflows/platform-postgres-convergence-preflight.yml", import.meta.url),
  "utf8",
);
const address = "digitalocean_database_cluster.postgres[0]";
const syntheticId = "10000000-0000-4000-8000-000000000001";
const inputs = { environment: "staging", major: "18", clusterId: syntheticId };

function planFor({ name = "chase-sets-staging-postgres", version = "18" } = {}) {
  const values = { id: syntheticId, name, version, engine: "pg", password: "synthetic-sensitive-value" };
  return {
    format_version: "1.2",
    complete: false,
    errored: false,
    resource_changes: [
      {
        address,
        type: "digitalocean_database_cluster",
        name: "postgres",
        mode: "managed",
        change: { actions: ["no-op"], before: { ...values }, after: { ...values }, after_unknown: {} },
      },
    ],
  };
}

describe("PostgreSQL convergence preflight", () => {
  it("emits only the allowlisted same-major no-op receipt", () => {
    const plan = planFor();
    // A stale remote-state version reported as drift is fine; the action uses refreshed before/after values.
    plan.resource_drift = [{ address, change: { before: { version: "16" } } }];
    expect(postgresConvergenceReceipt(plan, inputs)).toContain(`- \`${address}\`: \`no-op\``);
    expect(postgresConvergenceReceipt(plan, inputs)).not.toMatch(/synthetic-sensitive-value|10000000|16/);
  });

  it("supports another major and the production primary without a code change", () => {
    const plan = planFor({ name: "chase-sets-postgres", version: "19" });
    expect(postgresConvergenceReceipt(plan, { ...inputs, environment: "production", major: "19" })).toContain(
      "PostgreSQL major: `19`",
    );
    expect(() => postgresConvergenceReceipt(plan, { ...inputs, major: "19" })).toThrow("expected PostgreSQL primary");
  });

  it.each([
    ["missing resource", (plan) => (plan.resource_changes = [])],
    ["duplicate resource", (plan) => plan.resource_changes.push(plan.resource_changes[0])],
    ["incomplete identity", (plan, cluster) => delete cluster.change.after_unknown],
    ["different ID", (plan, cluster) => (cluster.change.after.id = "10000000-0000-4000-8000-000000000002")],
    ["unknown version", (plan, cluster) => (cluster.change.after_unknown.version = true)],
    ["old live major", (plan, cluster) => (cluster.change.before.version = "16")],
    ["old desired major", (plan, cluster) => (cluster.change.after.version = "16")],
    ["unexpected update", (plan, cluster) => (cluster.change.actions = ["update"])],
    ["replacement", (plan, cluster) => (cluster.change.actions = ["delete", "create"])],
    ["create", (plan, cluster) => (cluster.change.actions = ["create"])],
    ["empty action", (plan, cluster) => (cluster.change.actions = [])],
    ["errored plan", (plan) => (plan.errored = true)],
    ["deferred evidence", (plan) => (plan.deferred_changes = [{}])],
    [
      "another resource write",
      (plan) => plan.resource_changes.push({ mode: "managed", change: { actions: ["update"] } }),
    ],
  ])("rejects %s", (_label, mutate) => {
    const plan = planFor();
    mutate(plan, plan.resource_changes[0]);
    expect(() => postgresConvergenceReceipt(plan, inputs)).toThrow();
  });

  it("does not expose JSON parse input on failure", () => {
    const result = spawnSync(process.execPath, [script], {
      input: "synthetic-sensitive-value",
      encoding: "utf8",
    });
    expect(result.status).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toBe("Could not read Terraform plan JSON.\n");
  });

  it("accepts a valid plan through the actual stdin CLI", () => {
    const stdout = execFileSync(process.execPath, [script], {
      input: JSON.stringify(planFor()),
      env: {
        ...process.env,
        TARGET_ENVIRONMENT: inputs.environment,
        TARGET_MAJOR: inputs.major,
        EXPECTED_CLUSTER_ID: inputs.clusterId,
      },
      encoding: "utf8",
    });
    expect(stdout).toBe(postgresConvergenceReceipt(planFor(), inputs));
  });

  it("keeps the live path manual, main-only, scoped, nonlocking and without raw output", () => {
    expect(workflow.match(/^on:\n {2}[\w_]+:/m)?.[0]).toBe("on:\n  workflow_dispatch:");
    expect(workflow).toContain("if: github.ref == format('refs/heads/{0}', github.event.repository.default_branch)");
    expect(workflow).toContain("options: [staging, production]");
    expect(workflow).toContain("environment: ${{ inputs.environment }}");
    expect(workflow).toContain("key=landing/${TARGET_ENVIRONMENT}.tfstate");
    expect(workflow).toContain("TF_WORKSPACE: default");
    expect(workflow).toContain("terraform plan -input=false -refresh=true -lock=false");
    expect(workflow).toContain("-target=digitalocean_database_cluster.postgres");
    expect(workflow).toContain('node ../../../scripts/postgres-convergence-preflight.mjs >"$scratch/receipt"');
    expect(workflow).toContain('cat "$scratch/receipt" >>"$GITHUB_STEP_SUMMARY"');
    expect(workflow).not.toMatch(/terraform\s+(apply|import|state)|aws s3|upload-artifact|checkout[\s\S]+?\n\s+ref:/);
  });
});
