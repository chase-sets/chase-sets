import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";
import { parseDocument } from "yaml";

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
    applyable: false,
    errored: false,
    resource_changes: [
      {
        address,
        type: "digitalocean_database_cluster",
        name: "postgres",
        mode: "managed",
        index: 0,
        change: { actions: ["no-op"], before: { ...values }, after: { ...values }, after_unknown: {} },
      },
    ],
  };
}

function runChecker(input) {
  return spawnSync(process.execPath, [script], {
    input,
    env: {
      ...process.env,
      TARGET_ENVIRONMENT: inputs.environment,
      TARGET_MAJOR: inputs.major,
      EXPECTED_CLUSTER_ID: inputs.clusterId,
    },
    encoding: "utf8",
  });
}

function noOpRow(address, overrides = {}) {
  return {
    address,
    mode: "managed",
    type: "synthetic",
    name: "resource",
    change: { actions: ["no-op"] },
    ...overrides,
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
    ["missing applyable marker", (plan) => delete plan.applyable],
    ["deferred evidence", (plan) => (plan.deferred_changes = [{}])],
    ["malformed deferred evidence", (plan) => (plan.deferred_changes = null)],
    ["deferred invocation", (plan) => (plan.deferred_action_invocations = [{}])],
    ["malformed deferred invocation", (plan) => (plan.deferred_action_invocations = {})],
    [
      "another resource write",
      (plan) =>
        plan.resource_changes.push({
          ...noOpRow("synthetic.resource"),
          change: { actions: ["update"] },
        }),
    ],
  ])("rejects %s", (_label, mutate) => {
    const plan = planFor();
    mutate(plan, plan.resource_changes[0]);
    expect(() => postgresConvergenceReceipt(plan, inputs)).toThrow();
  });

  it("allows explicit empty deferral collections", () => {
    const plan = planFor();
    plan.deferred_changes = [];
    plan.deferred_action_invocations = [];
    expect(postgresConvergenceReceipt(plan, inputs)).toContain("Expected primary: matched");
  });

  it.each([
    ["missing index", (cluster) => delete cluster.index],
    ["numeric index mismatch", (cluster) => (cluster.index = 1)],
    ["string index", (cluster) => (cluster.index = "0")],
    ["unknown index", (cluster) => (cluster.index_unknown = true)],
    ["non-root module metadata", (cluster) => (cluster.module_address = "module.outer[0].module.inner")],
    ["null module metadata", (cluster) => (cluster.module_address = null)],
    ["quoted selector in primary address", (cluster) => (cluster.address = address.replace("[0]", '["0"]'))],
    ["non-managed primary", (cluster) => (cluster.mode = "data")],
  ])("refuses primary metadata with %s at the actual CLI", (_label, mutate) => {
    const plan = planFor();
    mutate(plan.resource_changes[0]);
    const result = runChecker(JSON.stringify(plan));
    expect(result.status).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toBe("Expected exactly one managed PostgreSQL primary in the targeted plan.\n");
  });

  it.each([
    ["module-only row", noOpRow("module.synthetic", { type: "module", name: "synthetic" })],
    ["nested module-only row", noOpRow("module.outer.module.synthetic", { type: "module", name: "synthetic" })],
    ["null mode", noOpRow("synthetic.resource", { mode: null })],
    ["unrelated managed no-op", noOpRow("synthetic.resource")],
    ["unrelated data read", noOpRow("data.synthetic.resource", { mode: "data", change: { actions: ["read"] } })],
    [
      "contradictory nested module metadata",
      noOpRow("module.outer[0].module.inner.synthetic.resource", { module_address: "module.different" }),
    ],
    ["contradictory quoted index", noOpRow('synthetic.resource["expected"]', { index: "different" })],
    [
      "out-of-range module selector",
      noOpRow("module.outer[9223372036854775808].synthetic.resource", {
        module_address: "module.outer[9223372036854775808]",
      }),
    ],
    ["out-of-range resource selector", noOpRow("synthetic.resource[9223372036854775808]")],
  ])("refuses an extra %s at the actual CLI", (_label, row) => {
    const plan = planFor();
    plan.resource_changes.push(row);
    const result = runChecker(JSON.stringify(plan));
    expect(result.status).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toBe("Expected exactly one managed PostgreSQL primary in the targeted plan.\n");
  });

  it("does not expose JSON parse input on failure", () => {
    const result = runChecker("synthetic-sensitive-value");
    expect(result.status).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toBe("Could not read Terraform plan JSON.\n");
  });

  it("accepts a valid plan through the actual stdin CLI", () => {
    const result = runChecker(JSON.stringify(planFor()));
    expect(result.status).toBe(0);
    expect(result.stdout).toBe(postgresConvergenceReceipt(planFor(), inputs));
  });

  it.each([
    ["state move", (plan) => (plan.resource_changes[0].previous_address = "digitalocean_database_cluster.postgres")],
    ["import", (plan) => (plan.resource_changes[0].change.importing = { id: syntheticId })],
    ["action invocation", (plan) => (plan.action_invocations = [{}])],
    ["root output write", (plan) => (plan.output_changes = { synthetic_output: { actions: ["create"] } })],
  ])("refuses an applyable %s without writing a receipt", (_label, mutate) => {
    const plan = planFor();
    plan.applyable = true;
    mutate(plan);
    const result = runChecker(JSON.stringify(plan));
    expect(result.status).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toBe("Terraform did not establish that the targeted plan is non-applyable.\n");
  });

  it("keeps the live path manual, main-only, scoped, nonlocking and without raw output", () => {
    const yaml = parseDocument(workflow, { uniqueKeys: true });
    expect(yaml.errors).toEqual([]);
    expect(Object.keys(yaml.toJS().on)).toEqual(["workflow_dispatch"]);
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
