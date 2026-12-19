import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import {
  approvedDestructiveChangeAddressesFromText,
  assertNoDestructiveChanges,
  assertPostgresMajorUnchanged,
  assertStagingPreviewPoolOnly,
  destructiveChangeApprovalFromText,
  destructiveChangesApprovalFingerprint,
  destructiveResourceChanges,
  durableDatabaseDestructiveResourceChanges,
  postgresClusterIdFromPlan,
  renderTerraformPlanSummaryMarkdown,
  terraformPlanSummary,
} from "./terraform-plan-inspection.mjs";

function planFor(resourceChanges) {
  return {
    resource_changes: resourceChanges,
  };
}

function resourceChange(address, actions) {
  return {
    address,
    type: address.split(".")[0],
    name: address.split(".").at(-1),
    change: { actions },
  };
}

const postgresAddress = "digitalocean_database_cluster.postgres";
const existingPostgres = { id: "00000000-0000-4000-8000-00000000000a", version: "18" };

function postgresChange(change = {}) {
  return {
    address: `${postgresAddress}[0]`,
    mode: "managed",
    type: "digitalocean_database_cluster",
    name: "postgres",
    change: { actions: ["no-op"], before: existingPostgres, after: existingPostgres, after_unknown: {}, ...change },
  };
}

function savedPlan(...resourceChanges) {
  return { format_version: "1.2", complete: true, errored: false, ...planFor(resourceChanges) };
}

describe("DOKS staging preview-pool-only apply", () => {
  const settings = {
    cluster_id: "staging-cluster",
    name: "preview",
    auto_scale: true,
    min_nodes: 0,
    max_nodes: 3,
    labels: { "chase-sets.com/environment": "staging", "chase-sets.com/pool": "preview" },
    taint: [{ key: "chase-sets.com/preview-only", value: "true", effect: "NoSchedule" }],
    tags: ["staging", "platform", "doks", "managed-by-terraform", "preview"],
  };
  const before = {
    ...settings,
    id: "prior-pool",
    size: "s-4vcpu-16gb-320gb-intel",
    actual_node_count: 0,
    node_count: 0,
    nodes: [],
  };
  const after = { ...settings, size: "s-8vcpu-16gb", node_count: null, tags: [...settings.tags].reverse() };
  const unknown = {
    id: true,
    actual_node_count: true,
    nodes: true,
    labels: {},
    taint: [{}],
    tags: settings.tags.map(() => false),
  };
  const pool = (actions) => ({
    ...resourceChange("digitalocean_kubernetes_node_pool.preview[0]", actions),
    mode: "managed",
    change: { actions, before, after, after_unknown: unknown, replace_paths: [["size"]] },
  });
  const replacement = pool(["delete", "create"]);
  const stagingPlan = (...changes) => ({
    ...savedPlan(...changes),
    applyable: true,
    variables: { environment: { value: "staging" } },
    planned_values: {
      outputs: { cluster_id: { value: settings.cluster_id }, cluster_name: { value: "chase-sets-staging-doks" } },
    },
  });

  it("allows both replacement orderings alongside no-op resources and data reads", () => {
    for (const actions of [
      ["delete", "create"],
      ["create", "delete"],
    ]) {
      const read = { ...resourceChange("data.digitalocean_kubernetes_versions.available", ["read"]), mode: "data" };
      const unchanged = resourceChange("digitalocean_kubernetes_cluster.platform", ["no-op"]);
      expect(() => assertStagingPreviewPoolOnly(stagingPlan(pool(actions), unchanged, read))).not.toThrow();
    }
  });

  it.each(["update", "create", "delete", "forget"])(
    "refuses an unrelated %s even with an authorized replacement",
    (action) => {
      const plan = stagingPlan(replacement, resourceChange("digitalocean_kubernetes_cluster.platform", [action]));
      expect(() => assertStagingPreviewPoolOnly(plan)).toThrow("also change another resource");
    },
  );

  it("rejects a matching cluster ID with a non-staging name", () => {
    const plan = stagingPlan(replacement);
    plan.planned_values.outputs.cluster_name.value = "chase-sets-production-doks";
    expect(() => assertStagingPreviewPoolOnly(plan)).toThrow(/staging cluster/);
  });

  it.each([
    ["missing prior state", { before: null }],
    ["unknown occupancy", { before: { ...before, actual_node_count: null } }],
    ["active pool", { before: { ...before, actual_node_count: 1 } }],
    ["draining node", { before: { ...before, nodes: [{ status: "draining" }] } }],
    ["wrong prior pool", { before: { ...before, name: "runtime" } }],
    ["missing prior label", { before: { ...before, labels: { "chase-sets.com/pool": "preview" } } }],
    ["different prior taint", { before: { ...before, taint: [{ ...settings.taint[0], effect: "PreferNoSchedule" }] } }],
    ["missing cluster", { before: { ...before, cluster_id: "" }, after: { ...after, cluster_id: "" } }],
    ["different cluster", { after: { ...after, cluster_id: "private-cluster" } }],
    [
      "wrong cluster on both sides",
      { before: { ...before, cluster_id: "other" }, after: { ...after, cluster_id: "other" } },
    ],
    ["same size", { before: { ...before, size: after.size } }],
    ["wrong target", { after: { ...after, size: "larger" } }],
    ["fixed node count", { after: { ...after, node_count: 1 } }],
    ["scaling disabled", { after: { ...after, auto_scale: false } }],
    ["raised floor", { after: { ...after, min_nodes: 1 } }],
    ["raised ceiling", { after: { ...after, max_nodes: 4 } }],
    ["missing isolation", { after: { ...after, taint: [] } }],
    ["changed labels", { after: { ...after, labels: { ...settings.labels, extra: "other" } } }],
    ["changed tags", { after: { ...after, tags: ["production"] } }],
    ["unknown size", { after_unknown: { size: true } }],
    ["unknown taint", { after_unknown: { taint: [{ effect: true }] } }],
    ["unreadable unknowns", { after_unknown: true }],
    ["no replacement details", { after: null }],
  ])("refuses a replacement with %s at the expected resource address", (_reason, changes) => {
    const plan = stagingPlan({ ...replacement, change: { ...replacement.change, ...changes } });
    expect(() => assertStagingPreviewPoolOnly(plan)).toThrow(/preview pool/i);
  });

  it("refuses no replacement, a pool-only update, duplicate pool entries, and an incomplete plan", () => {
    for (const plan of [
      stagingPlan(),
      stagingPlan(pool(["update"])),
      stagingPlan(replacement, replacement),
      { ...stagingPlan(replacement), complete: false },
      { ...stagingPlan(replacement), planned_values: {} },
      { ...stagingPlan(replacement), variables: { environment: { value: "production" } } },
      { ...stagingPlan(replacement), action_invocations: [{}] },
    ]) {
      expect(() => assertStagingPreviewPoolOnly(plan)).toThrow();
    }
  });

  it("refuses Terraform moves, deposed entries, imports, and missing actions", () => {
    const unchanged = resourceChange("digitalocean_kubernetes_cluster.platform", ["no-op"]);
    for (const change of [
      { ...unchanged, previous_address: "digitalocean_kubernetes_cluster.old" },
      { ...unchanged, deposed: "a700b123" },
      { ...unchanged, change: { ...unchanged.change, importing: { id: "existing-resource" } } },
      { ...unchanged, change: {} },
    ]) {
      expect(() => assertStagingPreviewPoolOnly(stagingPlan(replacement, change))).toThrow("resource entry");
    }
  });

  it("permits the preview-pool output update and status drift for the same pool only", () => {
    const plan = stagingPlan(replacement);
    const outputs = { preview_node_pool: { actions: ["update"] }, cluster_endpoint: { actions: ["no-op"] } };
    const drift = pool(["update"]);
    expect(() =>
      assertStagingPreviewPoolOnly({ ...plan, output_changes: outputs, resource_drift: [drift] }),
    ).not.toThrow();
    expect(() =>
      assertStagingPreviewPoolOnly({ ...plan, output_changes: { ...outputs, unrelated: { actions: ["update"] } } }),
    ).toThrow("unrelated output");
    expect(() =>
      assertStagingPreviewPoolOnly({
        ...plan,
        resource_drift: [resourceChange("digitalocean_kubernetes_cluster.platform", ["update"])],
      }),
    ).toThrow("unrelated resource drift");
    expect(() => assertStagingPreviewPoolOnly({ ...plan, resource_drift: [pool(["delete"])] })).toThrow(
      "resource drift",
    );
    expect(() => assertStagingPreviewPoolOnly({ ...plan, output_changes: { unrelated: {} } })).toThrow("output");
    expect(() => assertStagingPreviewPoolOnly({ ...plan, output_changes: [] })).toThrow("unreadable output changes");
    expect(() => assertStagingPreviewPoolOnly({ ...plan, resource_drift: {} })).toThrow("unreadable resource drift");
  });

  function refreshedPlan() {
    const cluster = { id: settings.cluster_id, name: "chase-sets-staging-doks", version: "unchanged" };
    const prior = { ...cluster, kube_config: [{ raw_config: "prior" }] };
    const current = { ...cluster, kube_config: [{ raw_config: "current" }] };
    const identity = { address: "digitalocean_kubernetes_cluster.platform", mode: "managed" };
    const unchanged = { ...identity, change: { actions: ["no-op"], before: current, after: current } };
    return {
      ...stagingPlan(replacement, unchanged),
      resource_drift: [{ ...identity, change: { actions: ["update"], before: prior, after: current } }],
      output_changes: {
        preview_node_pool: { actions: ["update"] },
        kubeconfig: {
          actions: ["update"],
          before: "prior",
          after: "current",
          before_sensitive: true,
          after_sensitive: true,
          after_unknown: false,
        },
      },
    };
  }

  it("accepts the matching sensitive kubeconfig refresh on an unchanged staging cluster", () => {
    expect(() => assertStagingPreviewPoolOnly(refreshedPlan())).not.toThrow();
  });

  it("accepts provider refresh timestamps without accepting other cluster drift", () => {
    const plan = refreshedPlan();
    const { before, after } = plan.resource_drift[0].change;
    before.updated_at = "prior-provider-refresh";
    after.updated_at = "current-provider-refresh";
    expect(() => assertStagingPreviewPoolOnly(plan)).not.toThrow();
  });

  it.each([
    ["prior output", (p) => (p.output_changes.kubeconfig.before = "confidential")],
    ["current output", (p) => (p.output_changes.kubeconfig.after = "confidential")],
    ["other cluster fields (name)", (p) => (p.resource_drift[0].change.before.name = "confidential")],
    ["cluster identity", (p) => (p.resource_drift[0].change.after.id = "confidential")],
    ["output metadata", (p) => (p.output_changes.kubeconfig.before_sensitive = false)],
    ["configuration shape", (p) => (p.resource_drift[0].change.before.kube_config = [])],
    ["no-op snapshot", (p) => (p.resource_changes[1].change.before = {})],
  ])("identifies the refused %s check without provider data", (reason, mutate) => {
    const plan = refreshedPlan();
    mutate(plan);
    expect(() => assertStagingPreviewPoolOnly(plan)).toThrow(
      new Error(`Preview-pool-only plan refused cluster refresh: ${reason}.`),
    );
  });

  it("names changed fields without disclosing drift values, map keys or unknown provider fields", () => {
    const plan = refreshedPlan();
    const { before, after } = plan.resource_drift[0].change;
    before.status = "confidential";
    after.status = "also confidential";
    before.node_pool = [{ labels: { confidential: "secret" }, nodes: [{ id: "unchanged", updated_at: "old" }] }];
    after.node_pool = [{ labels: {}, nodes: [{ id: "unchanged", updated_at: "new" }] }];
    before["confidential\n::warning::"] = "secret";
    after.another_private_key = null;
    expect(() => assertStagingPreviewPoolOnly(plan)).toThrow(
      new Error(
        "Preview-pool-only plan refused cluster refresh: other cluster fields (node_pool.labels, node_pool.nodes.updated_at, status, unrecognized).",
      ),
    );
  });

  it.each([
    ["missing pool", [{ nodes: [] }], null, "node_pool"],
    ["extra node", [{ nodes: [] }], [{ nodes: [{ id: "secret" }] }], "node_pool.nodes"],
    ["unknown node field", [{ nodes: [{}] }], [{ nodes: [{ secret: 1 }] }], "node_pool.nodes.unrecognized"],
    ["missing versus null", [{}], [{ min_nodes: null }], "node_pool.min_nodes"],
  ])("reports %s without naming the node or accepting drift", (_case, oldPool, newPool, label) => {
    const plan = refreshedPlan();
    const { before, after } = plan.resource_drift[0].change;
    before.node_pool = oldPool;
    after.node_pool = newPool;
    expect(() => assertStagingPreviewPoolOnly(plan)).toThrow(
      new Error(`Preview-pool-only plan refused cluster refresh: other cluster fields (${label}).`),
    );
  });

  it.each([
    ["missing drift", (p) => (p.resource_drift = [])],
    ["duplicate drift", (p) => p.resource_drift.push(p.resource_drift[0])],
    ["another cluster", (p) => (p.resource_drift[0].change.after.id = "elsewhere")],
    ["another field", (p) => (p.resource_drift[0].change.before.version = "different")],
    ["missing no-op", (p) => p.resource_changes.pop()],
    ["planned cluster change", (p) => (p.resource_changes[1].change.actions = ["update"])],
    ["moved resource", (p) => (p.resource_drift[0].previous_address = "another")],
    ["unmatched prior output", (p) => (p.output_changes.kubeconfig.before = "different")],
    ["unmatched current output", (p) => (p.output_changes.kubeconfig.after = "different")],
    ["missing output", (p) => delete p.output_changes.kubeconfig],
    ["non-sensitive output", (p) => (p.output_changes.kubeconfig.after_sensitive = false)],
    ["unknown output", (p) => (p.output_changes.kubeconfig.after_unknown = true)],
    ["unrelated output", (p) => (p.output_changes.other = { actions: ["update"] })],
  ])("rejects a kubeconfig refresh with %s", (_reason, mutate) => {
    const plan = refreshedPlan();
    mutate(plan);
    expect(() => assertStagingPreviewPoolOnly(plan)).toThrow();
  });

  it("only an exact apply confirmation can select mutations, never a diagnostic plan", () => {
    const workflow = parse(readFileSync(resolve(".github/workflows/platform-doks-foundation.yml"), "utf8"));
    const confirm = workflow.jobs.apply.steps.find((step) => step.id === "confirm");
    const bash =
      process.platform === "win32"
        ? resolve(execFileSync("git", ["--exec-path"], { encoding: "utf8" }).trim(), "../../../bin/bash.exe")
        : "bash";
    const root = mkdtempSync(join(tmpdir(), "preview-confirm-"));
    try {
      for (const [index, [override, status, apply]] of [
        [{}, 0, false],
        [{ PREVIEW_POOL_ONLY: "false" }, 1, false],
        [{ TF_VAR_environment: "production" }, 1, false],
        [{ GITHUB_REF: "refs/heads/unreviewed" }, 1, false],
        [{ VERSION_CHANGE: "upgrade" }, 1, false],
        [{ CONFIRM: "apply doks foundation " }, 1, false],
        [{ CONFIRM: "apply doks foundation" }, 0, true],
        [{ CONFIRM: "apply doks foundation", PREVIEW_POOL_ONLY: "false" }, 0, true],
      ].entries()) {
        const output = `out-${index}`;
        writeFileSync(join(root, output), "");
        const result = spawnSync(bash, ["-c", confirm.run], {
          cwd: root,
          encoding: "utf8",
          env: {
            ...process.env,
            GITHUB_STEP_SUMMARY: "summary",
            GITHUB_OUTPUT: output,
            GITHUB_REF: "refs/heads/main",
            TF_VAR_environment: "staging",
            VERSION_CHANGE: "none",
            PREVIEW_POOL_ONLY: "true",
            CONFIRM: "plan staging preview",
            ...override,
          },
        });
        expect(result.status, result.stderr).toBe(status);
        expect(readFileSync(join(root, output), "utf8").trim()).toBe(apply ? "apply=true" : "");
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("requires the pool-only check on the saved plan before apply and leaves the normal mode as default", () => {
    const workflow = parse(readFileSync(resolve(".github/workflows/platform-doks-foundation.yml"), "utf8"));
    const input = workflow.on.workflow_dispatch.inputs.preview_pool_only;
    const steps = workflow.jobs.apply.steps;
    const confirm = steps.find((step) => step.name === "Confirm DOKS foundation apply");
    const inspect = steps.find((step) => step.name === "Inspect Terraform plan DOKS");
    const apply = steps.find((step) => step.name === "Terraform apply DOKS");
    const verify = steps.find((step) => step.name === "Verify DOKS cluster and nodes");
    expect(confirm.id).toBe("confirm");
    expect(apply.if).toBe("steps.confirm.outputs.apply == 'true'");
    expect(verify.if).toBe(apply.if);
    expect(confirm.run).toContain('"$CONFIRM" == "plan staging preview"');
    expect(input).toMatchObject({ type: "boolean", required: false, default: false });
    expect(confirm.run).toContain('"$CONFIRM" != "apply doks foundation"');
    expect(confirm.env).toEqual({
      CONFIRM: "${{ inputs.confirm }}",
      PREVIEW_POOL_ONLY: "${{ inputs.preview_pool_only == true && 'true' || 'false' }}",
    });
    expect(steps.filter((step) => step.run).every((step) => !step.run.includes("${{ inputs."))).toBe(true);
    expect(confirm.run).toContain('"$GITHUB_REF" != refs/heads/main');
    expect(confirm.run).toContain('"$TF_VAR_environment" != staging');
    expect(confirm.run).toContain('"$VERSION_CHANGE" != none');
    expect(confirm.env.PREVIEW_POOL_ONLY).toContain("inputs.preview_pool_only == true");
    expect(inspect.env.PREVIEW_POOL_ONLY).toBe(confirm.env.PREVIEW_POOL_ONLY);
    expect(inspect.run).toContain('terraform show -json tfplan > "$plan_json"');
    expect(inspect.run).toContain('assert-staging-preview-pool-only "$plan_json"');
    expect(inspect["continue-on-error"]).toBeUndefined();
    expect(apply.run).toBe("terraform apply -auto-approve tfplan");
    expect(steps.indexOf(inspect)).toBeLessThan(steps.indexOf(apply));
  });
});

describe("Platform Deploy PostgreSQL major unchanged guard", () => {
  it.each([
    ["16", "18"],
    ["18", "16"],
  ])("blocks an in-place PostgreSQL change from %s to %s independent of destructive approval", (before, after) => {
    const plan = savedPlan(
      postgresChange({
        actions: ["update"],
        before: { ...existingPostgres, version: before },
        after: { ...existingPostgres, version: after },
      }),
    );
    expect(assertNoDestructiveChanges(plan, { allowedDestructiveAddresses: [`${postgresAddress}[0]`] })).toEqual([]);
    expect(() => assertPostgresMajorUnchanged(plan)).toThrow(
      "in-place PostgreSQL major version changes are not allowed",
    );
  });

  it("allows a no-op after out-of-band version drift and same-ID non-version updates", () => {
    const moved = { ...postgresChange(), previous_address: postgresAddress };
    const unrelated = { ...postgresChange({ after_unknown: true }), address: `data.${postgresAddress}`, mode: "data" };
    const noOp = {
      ...savedPlan(moved, unrelated),
      applyable: false,
      resource_drift: [
        postgresChange({
          actions: ["update"],
          before: { ...existingPostgres, version: "16" },
        }),
      ],
    };
    expect(() => assertPostgresMajorUnchanged(noOp)).not.toThrow();
    expect(() =>
      assertPostgresMajorUnchanged(
        savedPlan(
          postgresChange({
            actions: ["update"],
            after: { ...existingPostgres, size: "synthetic-new-size" },
            after_unknown: { uri: true },
          }),
        ),
      ),
    ).not.toThrow();
  });

  it.each([
    ["numeric planned version", { after: { ...existingPostgres, version: 18 } }],
    ["absent planned version", { after: { id: existingPostgres.id } }],
    ["patch instead of a provider major", { after: { ...existingPostgres, version: "18.7" } }],
    ["unknown version even when present", { after_unknown: { version: true } }],
    ["unknown whole object", { after_unknown: true }],
    ["missing unknown mask", { after_unknown: undefined }],
    ["malformed unknown mask", { after_unknown: { version: "false" } }],
    ["missing before", { before: null }],
    ["malformed existing version", { before: { ...existingPostgres, version: "18 " } }],
    ["changed identity", { after: { ...existingPostgres, id: "00000000-0000-4000-8000-00000000000b" } }],
    ["changed identity spelling", { after: { ...existingPostgres, id: existingPostgres.id.toUpperCase() } }],
    ["unknown identity", { after_unknown: { id: true } }],
    ["unsupported action", { actions: ["read"] }],
    ["ambiguous action", { actions: ["update", "create"] }],
  ])("fails closed on %s", (_name, change) => {
    expect(() => assertPostgresMajorUnchanged(savedPlan(postgresChange(change)))).toThrow(
      /^Cannot apply Terraform plan for /,
    );
  });

  it.each([
    ["non-UUID", "update", "synthetic-cluster"],
    ["whitespace-padded UUID", "no-op", ` ${existingPostgres.id} `],
    ["UUID with a final newline", "update", `${existingPostgres.id}\n`],
    ["numeric ID", "no-op", 1],
  ])("rejects matching existing IDs with invalid syntax: %s", (_name, action, id) => {
    const cluster = { ...existingPostgres, id };
    const plan = savedPlan(postgresChange({ actions: [action], before: cluster, after: cluster }));
    expect(() => assertPostgresMajorUnchanged(plan)).toThrow(
      "existing cluster identity is missing, unknown, invalid, or changed",
    );
  });

  it.each([
    ["missing resource changes", { ...savedPlan(), resource_changes: undefined }],
    ["missing cluster row", savedPlan()],
    ["duplicate cluster rows", savedPlan(postgresChange(), postgresChange())],
    [
      "unknown or extra cluster instance",
      savedPlan(postgresChange(), { ...postgresChange(), address: `${postgresAddress}[1]` }),
    ],
    ["non-managed exact address", savedPlan({ ...postgresChange(), mode: "data" })],
    ["unexpected format", { ...savedPlan(postgresChange()), format_version: "2.0" }],
    ["incomplete plan", { ...savedPlan(postgresChange()), complete: false }],
  ])("rejects plan ambiguity: %s", (_name, plan) => {
    expect(() => assertPostgresMajorUnchanged(plan)).toThrow(/^Cannot apply Terraform plan for /);
  });

  it("allows only a fresh create with explicit null before and no prior cluster, move, drift, or import", () => {
    const fresh = postgresChange({
      actions: ["create"],
      before: null,
      after: { version: "18" },
      after_unknown: { id: true },
    });
    const plan = savedPlan(fresh);
    const priorState = (resources) => ({ values: { root_module: { resources } } });
    expect(() => assertPostgresMajorUnchanged(plan)).not.toThrow();
    expect(() => assertPostgresMajorUnchanged({ ...plan, prior_state: { values: { root_module: {} } } })).not.toThrow();
    expect(() =>
      assertPostgresMajorUnchanged({ ...plan, prior_state: priorState([]), resource_drift: [] }),
    ).not.toThrow();
    expect(() =>
      assertPostgresMajorUnchanged({
        ...plan,
        prior_state: priorState([{ address: "terraform_data.other" }]),
        resource_drift: [{ address: "terraform_data.other" }],
      }),
    ).not.toThrow();
    const rejects = [
      savedPlan({ ...fresh, change: { ...fresh.change, before: undefined } }),
      savedPlan({ ...fresh, change: { ...fresh.change, before: existingPostgres } }),
      savedPlan({ ...fresh, change: { ...fresh.change, importing: { id: existingPostgres.id } } }),
      savedPlan({ ...fresh, previous_address: postgresAddress }),
      { ...plan, prior_state: priorState([{ address: postgresAddress }]) },
      { ...plan, prior_state: {} },
      { ...plan, resource_drift: [{ address: postgresAddress }] },
    ];
    for (const rejected of rejects) {
      expect(() => assertPostgresMajorUnchanged(rejected)).toThrow(/^Cannot apply Terraform plan for /);
    }
    for (const inventory of [null, {}, [null], [{}], [[]], [{ address: 1 }], [{ address: "" }], [{ address: " " }]]) {
      for (const extra of [{ prior_state: priorState(inventory) }, { resource_drift: inventory }]) {
        expect(() => assertPostgresMajorUnchanged({ ...plan, ...extra })).toThrow(
          "cluster creation does not prove a fresh bootstrap",
        );
      }
    }
    expect(() =>
      assertPostgresMajorUnchanged({ ...plan, resource_drift: [{ address: ` ${postgresAddress} ` }] }),
    ).toThrow("cluster creation does not prove a fresh bootstrap");
  });

  it.each([[["delete"]], [["delete", "create"]], [["create", "delete"]]])(
    "leaves destructive action %j to its existing resource-scoped approval",
    (actions) => {
      const cluster = postgresChange({ actions });
      const plan = savedPlan(cluster);
      expect(() => assertPostgresMajorUnchanged(plan)).not.toThrow();
      expect(() => assertNoDestructiveChanges(plan)).toThrow("would delete durable database resources");
      expect(
        assertNoDestructiveChanges(plan, {
          destructiveChangeApproval: {
            addresses: [cluster.address],
            planFingerprint: destructiveChangesApprovalFingerprint(destructiveResourceChanges(plan)),
          },
        }),
      ).toHaveLength(1);
    },
  );

  it("fails the saved-plan CLI without echoing payloads or parse errors", () => {
    const dir = mkdtempSync(join(tmpdir(), "synthetic-postgres-plan-"));
    try {
      const fixture = join(dir, "plan.json");
      const secret = "synthetic-secret-marker";
      const run = (command) =>
        spawnSync(process.execPath, ["scripts/terraform-plan-inspection.mjs", command, fixture], { encoding: "utf8" });
      writeFileSync(fixture, JSON.stringify(savedPlan(postgresChange())));
      expect(run("assert-postgres-major-unchanged")).toMatchObject({ status: 0, stdout: "", stderr: "" });
      writeFileSync(fixture, JSON.stringify(savedPlan(postgresChange({ after: { version: secret } }))));
      const rejected = run("assert-postgres-major-unchanged");
      expect(rejected).toMatchObject({
        status: 1,
        stdout: "",
        stderr: expect.stringContaining("planned PostgreSQL major version is missing, unknown, or invalid"),
      });
      expect(rejected.stderr).not.toContain(secret);
      writeFileSync(fixture, `not JSON: ${secret}`);
      for (const command of ["assert-postgres-major-unchanged", "summarize-plan"]) {
        const result = run(command);
        expect(result).toMatchObject({ status: 1, stdout: "" });
        expect(result.stderr.trim()).toBe("Could not read Terraform plan JSON.");
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it.each(["staging", "production"])("guards the saved %s platform plan before its apply step", (environment) => {
    const { jobs } = parse(readFileSync(".github/workflows/platform-production.yml", "utf8"));
    const { steps } = jobs[`deploy-${environment}`];
    const planIndex = steps.findIndex((step) => step.id === "terraform_plan");
    const applyIndex = steps.findIndex((step) => step.name === "Terraform apply");
    const [plan, apply] = [steps[planIndex], steps[applyIndex]];
    const jsonPath = `artifacts/terraform-plans/${environment}-tfplan.json`;
    const show = `terraform show -json tfplan > ${jsonPath}`;
    const guard = `node ../../../scripts/terraform-plan-inspection.mjs assert-postgres-major-unchanged ${jsonPath}`;
    const lines = plan.run.split("\n");
    const savedPlanIndex = lines.findIndex((line) => /^terraform plan -out=tfplan(?: |$)/.test(line));
    expect(lines.includes("set -euo pipefail")).toBe(true);
    expect(savedPlanIndex).toBeGreaterThanOrEqual(0);
    expect(lines.indexOf(show)).toBeGreaterThan(savedPlanIndex);
    expect(lines.indexOf(guard)).toBeGreaterThan(lines.indexOf(show));
    expect(plan["continue-on-error"]).toBeUndefined();
    expect(applyIndex).toBeGreaterThan(planIndex);
    const deployCondition = "env.SHOULD_DEPLOY != 'false'";
    expect(plan.if).toBe(deployCondition);
    // Staging recovery still runs the no-op plan branch, but never applies a saved plan.
    expect(apply.if).toBe(
      environment === "staging" ? `inputs.staging_recovery_only != true && ${deployCondition}` : deployCondition,
    );
    expect(apply["working-directory"]).toBe(plan["working-directory"]);
    expect(/^terraform apply -auto-approve tfplan(?: |$)/m.test(apply.run)).toBe(true);
  });
});

describe("Staging PostgreSQL capacity", () => {
  const steps = parse(readFileSync(".github/workflows/platform-production.yml", "utf8")).jobs["deploy-staging"].steps;
  const plan = steps.find((step) => step.id === "terraform_plan").run;
  const apply = steps.find((step) => step.name === "Terraform apply").run;
  const before = {
    ...existingPostgres,
    name: "chase-sets-staging-postgres",
    engine: "pg",
    region: "nyc3",
    node_count: 1,
    size: "db-s-4vcpu-8gb",
    storage_size_mib: "143360",
    tags: ["staging"],
  };
  const after = { ...before, size: "db-s-6vcpu-16gb", storage_size_mib: "296960" };
  const resize = postgresChange({ actions: ["update"], before, after });
  const storageRepair = postgresChange({
    actions: ["update"],
    before: { ...after, storage_size_mib: "143360" },
    after,
  });
  const filter = plan.match(/if ! jq -e '([^']+)' artifacts\/terraform-plans\/staging-tfplan.json/)?.[1];
  const planRead = apply.match(/jq -e --arg id "\$cluster_id" '([^']+)'/)?.[1];
  const providerRead = apply.match(/jq -r --arg id "\$cluster_id" '([^']+)'/)?.[1];
  const accepts = (program, data) => {
    const result = spawnSync("jq", ["-e", "--arg", "id", before.id, program], {
      encoding: "utf8",
      input: JSON.stringify(data),
    });
    expect(result.stderr).toBe("");
    expect([0, 1]).toContain(result.status);
    return result.status === 0;
  };

  it("admits only the reviewed in-place size transition or a converged cluster", () => {
    expect(filter).toBeTruthy();
    expect(plan.indexOf(filter)).toBeGreaterThan(plan.indexOf("assert-postgres-major-unchanged"));
    expect(accepts(filter, savedPlan(resize))).toBe(true);
    expect(accepts(filter, savedPlan(resize, resourceChange("data.other", ["read"])))).toBe(true);
    expect(accepts(filter, savedPlan(storageRepair))).toBe(true);
    expect(accepts(filter, savedPlan(postgresChange({ before: after, after })))).toBe(true);
    for (const rejected of [
      savedPlan(),
      savedPlan(resize, resize),
      savedPlan({ ...resize, previous_address: "old" }),
      savedPlan({ ...resize, deposed: "old" }),
      savedPlan({ ...resize, change: { ...resize.change, importing: {} } }),
      savedPlan(resize, resourceChange("digitalocean_record.other", ["update"])),
      { ...savedPlan(resize), complete: false },
      { ...savedPlan(resize), errored: true },
      savedPlan(
        postgresChange({ actions: ["update"], before: { ...before, id: null }, after: { ...after, id: null } }),
      ),
      savedPlan(postgresChange({ before: after, after: { ...after, tags: [] } })),
      savedPlan(postgresChange({ actions: ["update"], before, after: { ...after, project_id: "different" } })),
      savedPlan(
        postgresChange({
          actions: ["update"],
          before: { ...before, size: "db-s-6vcpu-16gb" },
          after: { ...after, storage_size_mib: 61440 },
        }),
      ),
      savedPlan(
        postgresChange({
          actions: ["update"],
          before: { ...before, size: "db-s-6vcpu-16gb", storage_size_mib: 300000 },
          after,
        }),
      ),
      savedPlan(postgresChange({ actions: ["delete", "create"], before, after })),
      savedPlan(postgresChange({ actions: ["update"], before: after, after: before })),
      ...[
        { node_count: 2 },
        { name: "production" },
        { id: "other" },
        { storage_size_mib: "100000" },
        { region: "other" },
        { tags: [] },
        { version: "16" },
      ].map((delta) => savedPlan(postgresChange({ actions: ["update"], before, after: { ...after, ...delta } }))),
    ])
      expect(accepts(filter, rejected)).toBe(false);
  });

  it.each(["success", "apply", "output", "invalid-id", "read", "shape", "stale"])(
    "runs the staging apply shell with a stubbed %s path",
    (scenario) => {
      const bash =
        process.platform === "win32"
          ? resolve(execFileSync("git", ["--exec-path"], { encoding: "utf8" }).trim(), "../../../bin/bash.exe")
          : "bash";
      const dir = mkdtempSync(join(tmpdir(), "synthetic-staging-capacity-"));
      try {
        mkdirSync(join(dir, "artifacts/terraform-plans"), { recursive: true });
        mkdirSync(join(dir, "artifacts/release-health"), { recursive: true });
        writeFileSync(join(dir, "artifacts/terraform-plans/staging-tfplan.json"), JSON.stringify(savedPlan(resize)));
        const stubs = `
        export GITHUB_WORKSPACE="$PWD"
        terraform() {
          if [[ $1 == apply ]]; then [[ $SCENARIO != apply ]]; return; fi
          [[ "$*" == "output -raw postgres_cluster_id" ]] || return 2
          if [[ $SCENARIO == invalid-id ]]; then echo invalid; else echo "$EXPECTED_ID"; fi
          [[ $SCENARIO != output ]]
        }
        doctl() {
          [[ "$*" == "databases get $EXPECTED_ID --output json" ]] || return 2
          echo called > provider-called
          echo "$LIVE"
          [[ $SCENARIO != read ]]
        }
      `;
        const live =
          scenario === "shape"
            ? {}
            : {
                ...after,
                num_nodes: 1,
                status: "online",
                storage_size_mib: scenario === "stale" ? 143360 : 296960,
              };
        const result = spawnSync(bash, ["-c", stubs + apply], {
          cwd: dir,
          encoding: "utf8",
          env: {
            ...process.env,
            SCENARIO: scenario,
            EXPECTED_ID: before.id,
            LIVE: scenario === "shape" ? "{}" : JSON.stringify([live]),
          },
        });
        expect(result.status, result.stderr).toBe(scenario === "success" ? 0 : 1);
        expect(existsSync(join(dir, "provider-called"))).toBe(["success", "read", "shape", "stale"].includes(scenario));
        expect(result.stdout + result.stderr).not.toContain(before.id);
        const expectedReason = {
          "invalid-id": "terraform-output",
          read: "provider-read",
          shape: "provider-shape",
          stale: "storage",
        }[scenario];
        if (expectedReason) {
          expect(result.stderr).toContain(`reason=${expectedReason}`);
          const receipt = JSON.parse(
            readFileSync(join(dir, "artifacts/release-health/staging-capacity-receipt.json"), "utf8"),
          );
          expect(receipt).toEqual({
            schemaVersion: 1,
            kind: "staging-database-capacity",
            result: "refused",
            reason: expectedReason,
            expected: {
              name: "chase-sets-staging-postgres",
              region: "nyc3",
              engine: "pg",
              version: "18",
              size: "db-s-6vcpu-16gb",
              nodes: 1,
              status: "online",
              storageSizeMib: 296960,
            },
          });
          expect(JSON.stringify(receipt)).not.toContain(before.id);
        }
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  it("requires the same online PostgreSQL 18 instance with the confirmed tier and disk after apply", () => {
    expect(apply.indexOf("terraform output -raw postgres_cluster_id")).toBeGreaterThan(
      apply.indexOf("terraform apply"),
    );
    expect(planRead).toBeTruthy();
    expect(providerRead).toBeTruthy();
    expect(apply).toContain('capacity_reason="ok"');
    expect(apply).toContain("reason=${capacity_reason}");
    expect(apply).toContain('doctl databases get "$cluster_id" --output json');
    expect(accepts(planRead, savedPlan(resize))).toBe(true);
    expect(accepts(planRead, savedPlan(postgresChange({ before: { ...before, id: "other" } })))).toBe(false);
    const live = { ...after, num_nodes: 1, status: "online", storage_size_mib: 296960 };
    const classify = (data) => {
      const result = spawnSync("jq", ["-r", "--arg", "id", before.id, providerRead], {
        encoding: "utf8",
        input: JSON.stringify(data),
      });
      expect(result.stderr).toBe("");
      expect(result.status).toBe(0);
      return result.stdout.trim();
    };
    expect(classify([live])).toBe("ok");
    for (const data of [
      [],
      [live, live],
      ...[
        { id: "other" },
        { name: "production" },
        { size: before.size },
        { num_nodes: 2 },
        { version: "16" },
        { status: "resizing" },
        { storage_size_mib: 61440 },
        { storage_size_mib: "296960" },
      ].map((delta) => [{ ...live, ...delta }]),
    ]) {
      expect(classify(data)).not.toBe("ok");
    }
  });

  it("publishes a non-sensitive refusal receipt for capacity triage", () => {
    const receiptUpload = steps.find((step) => step.name === "Upload staging deployment root cause");
    expect(receiptUpload.with.path).toContain("artifacts/release-health/staging-capacity-receipt.json");
    const classify = steps.find((step) => step.id === "staging_failure_classification").run;
    expect(classify).toContain("--diagnostics artifacts/release-health/staging-capacity-receipt.json");
    expect(apply).toContain('kind: "staging-database-capacity"');
    expect(apply).toContain('result: "refused"');
    expect(apply).toContain("storageSizeMib: 296960");
  });
});

describe("Terraform plan inspection", () => {
  it("summarizes destructive Terraform changes", () => {
    expect(
      destructiveResourceChanges(
        planFor([
          resourceChange("digitalocean_uptime_check.platform", ["update"]),
          resourceChange("digitalocean_database_cluster.postgres", ["delete", "create"]),
          resourceChange('digitalocean_database_db.contexts["auth"]', ["delete"]),
          {
            address: "terraform_data.context_database_grants",
            type: "terraform_data",
            name: "context_database_grants",
            change: { actions: ["delete", "create"] },
          },
        ]),
      ),
    ).toEqual([
      {
        address: "digitalocean_database_cluster.postgres",
        type: "digitalocean_database_cluster",
        name: "postgres",
        actions: ["delete", "create"],
      },
      {
        address: 'digitalocean_database_db.contexts["auth"]',
        type: "digitalocean_database_db",
        name: 'contexts["auth"]',
        actions: ["delete"],
      },
    ]);
  });

  it("classifies durable database destructive Terraform changes separately", () => {
    expect(
      durableDatabaseDestructiveResourceChanges(
        planFor([
          resourceChange("digitalocean_uptime_check.platform", ["delete", "create"]),
          resourceChange("digitalocean_database_cluster.postgres", ["delete", "create"]),
          resourceChange('digitalocean_database_db.contexts["checkout"]', ["delete"]),
          resourceChange('digitalocean_database_user.contexts["checkout"]', ["delete"]),
          resourceChange('digitalocean_database_user.wake_listeners["checkout"]', ["delete"]),
          resourceChange('digitalocean_database_connection_pool.contexts["checkout"]', ["delete"]),
        ]),
      ),
    ).toEqual([
      {
        address: "digitalocean_database_cluster.postgres",
        type: "digitalocean_database_cluster",
        name: "postgres",
        actions: ["delete", "create"],
      },
      {
        address: 'digitalocean_database_db.contexts["checkout"]',
        type: "digitalocean_database_db",
        name: 'contexts["checkout"]',
        actions: ["delete"],
      },
      {
        address: 'digitalocean_database_user.contexts["checkout"]',
        type: "digitalocean_database_user",
        name: 'contexts["checkout"]',
        actions: ["delete"],
      },
      {
        address: 'digitalocean_database_user.wake_listeners["checkout"]',
        type: "digitalocean_database_user",
        name: 'wake_listeners["checkout"]',
        actions: ["delete"],
      },
      {
        address: 'digitalocean_database_connection_pool.contexts["checkout"]',
        type: "digitalocean_database_connection_pool",
        name: 'contexts["checkout"]',
        actions: ["delete"],
      },
    ]);
  });

  it("blocks durable database deletes with profile and restore guidance", () => {
    const plan = planFor([resourceChange('digitalocean_database_db.contexts["checkout"]', ["delete"])]);

    expect(() => assertNoDestructiveChanges(plan)).toThrow(
      /durable database resources without an audited resource-scoped emergency override[\s\S]*profile gating or retained context provisioning[\s\S]*PITR\/restore/,
    );
  });

  it("does not let a broad destructive override bypass durable database deletes", () => {
    const plan = planFor([resourceChange("digitalocean_database_cluster.postgres", ["delete", "create"])]);

    expect(() => assertNoDestructiveChanges(plan, { allowDestructiveChanges: true })).toThrow(
      "durable database resources without an audited resource-scoped emergency override",
    );
  });

  it("blocks destructive Terraform changes unless an override marker is present", () => {
    const plan = planFor([resourceChange("digitalocean_uptime_check.platform", ["delete", "create"])]);

    expect(() => assertNoDestructiveChanges(plan)).toThrow("Production Terraform plan contains destructive changes");
    expect(assertNoDestructiveChanges(plan, { allowDestructiveChanges: true })).toEqual([
      {
        address: "digitalocean_uptime_check.platform",
        type: "digitalocean_uptime_check",
        name: "platform",
        actions: ["delete", "create"],
      },
    ]);
  });

  it.each([
    ["delete", "create"],
    ["create", "delete"],
  ])("allows only the staging preview pool replacement with actions %j", (...actions) => {
    const plan = planFor([
      resourceChange("digitalocean_kubernetes_node_pool.preview[0]", actions),
      resourceChange("digitalocean_kubernetes_cluster.platform", ["update"]),
    ]);

    expect(assertNoDestructiveChanges(plan, { environment: "staging" })).toEqual(destructiveResourceChanges(plan));
  });

  it.each([
    "digitalocean_kubernetes_cluster.platform",
    'digitalocean_kubernetes_node_pool.runtime["web"]',
    "digitalocean_container_registry.platform",
    "digitalocean_database_cluster.postgres",
    'digitalocean_database_db.contexts["checkout"]',
    "digitalocean_kubernetes_node_pool.preview[1]",
    "module.other.digitalocean_kubernetes_node_pool.preview[0]",
  ])("refuses a staging preview replacement mixed with destructive changes to %s", (address) => {
    const plan = planFor([
      resourceChange("digitalocean_kubernetes_node_pool.preview[0]", ["delete", "create"]),
      resourceChange(address, ["delete", "create"]),
    ]);

    expect(() => assertNoDestructiveChanges(plan, { environment: "staging" })).toThrow(address);
  });

  it("refuses a staging preview pool deletion without replacement", () => {
    const plan = planFor([resourceChange("digitalocean_kubernetes_node_pool.preview[0]", ["delete"])]);

    expect(() => assertNoDestructiveChanges(plan, { environment: "staging" })).toThrow(
      "no reviewed override marker was found",
    );
  });

  it.each(["production", "preview", undefined])(
    "requires the reviewed marker for preview pool replacement outside staging (%s)",
    (environment) => {
      const plan = planFor([resourceChange("digitalocean_kubernetes_node_pool.preview[0]", ["delete", "create"])]);

      expect(() => assertNoDestructiveChanges(plan, { environment })).toThrow(
        "Production Terraform plan contains destructive changes and no reviewed override marker was found",
      );
    },
  );

  it("parses resource-scoped production destructive-change approval markers", () => {
    expect(
      approvedDestructiveChangeAddressesFromText(`
# Production Destructive Change Approval

Approval state: active
Plan fingerprint: sha256:${"a".repeat(64)}

## Approved Destructive Changes

- \`digitalocean_database_db.contexts["experience"]\`
- \`digitalocean_database_user.contexts["experience"]\`

## Evidence

The resources are retired by a reviewed context merge.
`),
    ).toEqual(['digitalocean_database_db.contexts["experience"]', 'digitalocean_database_user.contexts["experience"]']);
  });

  it("blocks active destructive approvals that do not match the current plan fingerprint", () => {
    const plan = planFor([resourceChange('digitalocean_database_db.contexts["experience"]', ["delete"])]);

    expect(() =>
      assertNoDestructiveChanges(plan, {
        destructiveChangeApproval: {
          state: "active",
          planFingerprint: `sha256:${"b".repeat(64)}`,
          addresses: ['digitalocean_database_db.contexts["experience"]'],
        },
      }),
    ).toThrow("approval plan fingerprint does not match the current Terraform plan");
  });

  it("allows active destructive approvals only when resources and plan fingerprint match", () => {
    const plan = planFor([resourceChange('digitalocean_database_db.contexts["experience"]', ["delete"])]);
    const destructiveChanges = destructiveResourceChanges(plan);

    expect(
      assertNoDestructiveChanges(plan, {
        destructiveChangeApproval: {
          state: "active",
          planFingerprint: destructiveChangesApprovalFingerprint(destructiveChanges),
          addresses: ['digitalocean_database_db.contexts["experience"]'],
        },
      }),
    ).toEqual(destructiveChanges);
  });

  it("pins the active owner approval to the reviewed decommission fingerprint", () => {
    const changes = destructiveResourceChanges(
      planFor([
        resourceChange("digitalocean_app.platform", ["delete"]),
        resourceChange("terraform_data.marker", ["delete"]),
      ]),
    );

    expect(changes.map((change) => change.address)).toEqual(["digitalocean_app.platform"]);
    expect(destructiveChangesApprovalFingerprint(changes)).toBe(
      "sha256:6eefaf301867bc08a35bbca0e5b9a68874eaabd2c0970239f2b30e15212cdf29",
    );
    const approvalText = readFileSync(resolve(".github/deployment/production-destructive-change-approved.md"), "utf8");
    const approval = destructiveChangeApprovalFromText(approvalText);

    expect(approval).toEqual({
      state: "active",
      planFingerprint: "sha256:6eefaf301867bc08a35bbca0e5b9a68874eaabd2c0970239f2b30e15212cdf29",
      addresses: ["digitalocean_app.platform"],
    });
    expect(approvalText).toContain(
      "Approval reference: https://github.com/chase-sets/chase-sets/issues/4055#issuecomment-5016949564",
    );
    expect(approvalText).toContain("Reviewed on: 2026-07-19");
    expect(approvalText).toContain("Owner: todd.skelton@chasesets.com");
    expect(
      assertNoDestructiveChanges(planFor([resourceChange("digitalocean_app.platform", ["delete"])]), {
        destructiveChangeApproval: approval,
      }),
    ).toEqual([changes[0]]);
  });

  it("summarizes Terraform plan change counts and changed resource addresses", () => {
    const summary = terraformPlanSummary(
      planFor([
        resourceChange("digitalocean_uptime_check.platform", ["update"]),
        resourceChange('digitalocean_database_db.contexts["checkout"]', ["create"]),
        resourceChange("digitalocean_record.old", ["delete"]),
        resourceChange("digitalocean_database_user.contexts", ["no-op"]),
        resourceChange("data.digitalocean_database_cluster.postgres", ["read"]),
      ]),
    );

    expect(summary).toEqual({
      add: 1,
      change: 1,
      destroy: 1,
      resources: [
        { address: 'digitalocean_database_db.contexts["checkout"]', actions: ["create"] },
        { address: "digitalocean_record.old", actions: ["delete"] },
        { address: "digitalocean_uptime_check.platform", actions: ["update"] },
      ],
      omittedResources: 0,
    });
  });

  it("renders Terraform plan summaries for workflow step summaries", () => {
    expect(
      renderTerraformPlanSummaryMarkdown(planFor([resourceChange("digitalocean_uptime_check.platform", ["update"])]), {
        title: "Production Terraform plan",
      }),
    ).toContain("### Production Terraform plan");
  });

  it("reads the managed Postgres cluster id from resource changes or plan values", () => {
    expect(
      postgresClusterIdFromPlan({
        resource_changes: [
          {
            type: "digitalocean_database_cluster",
            name: "postgres",
            change: { before: { id: "cluster-before" }, after: { id: "cluster-after" } },
          },
        ],
      }),
    ).toBe("cluster-after");
    expect(
      postgresClusterIdFromPlan({
        planned_values: {
          root_module: {
            child_modules: [
              {
                resources: [{ type: "digitalocean_database_cluster", name: "postgres", values: { id: "cluster" } }],
              },
            ],
          },
        },
      }),
    ).toBe("cluster");
  });
});
