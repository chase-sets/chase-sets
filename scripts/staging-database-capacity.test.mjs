import { execFileSync, spawnSync } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import {
  isReviewedCapacityPlan,
  liveCapacityReason,
  plansClusterId,
  verifyLiveCapacity,
} from "./staging-database-capacity.mjs";

const script = resolve("scripts/staging-database-capacity.mjs");
const steps = parse(readFileSync(".github/workflows/platform-production.yml", "utf8")).jobs["deploy-staging"].steps;
const planStep = steps.find((step) => step.id === "terraform_plan");
const applyStep = steps.find((step) => step.name === "Terraform apply");

const before = {
  id: "00000000-0000-4000-8000-00000000000a",
  version: "18",
  name: "chase-sets-staging-postgres",
  engine: "pg",
  region: "nyc3",
  node_count: 1,
  size: "db-s-4vcpu-8gb",
  storage_size_mib: "143360",
  tags: ["staging"],
};
const after = { ...before, size: "db-s-6vcpu-16gb", storage_size_mib: "296960" };
const live = { ...after, num_nodes: 1, status: "online", storage_size_mib: 296960 };

function postgresChange(change = {}) {
  return {
    address: "digitalocean_database_cluster.postgres[0]",
    mode: "managed",
    type: "digitalocean_database_cluster",
    name: "postgres",
    change: { actions: ["no-op"], before, after: before, after_unknown: {}, ...change },
  };
}

function resourceChange(address, actions) {
  return { address, type: address.split(".")[0], name: address.split(".").at(-1), change: { actions } };
}

function savedPlan(...resourceChanges) {
  return { format_version: "1.2", complete: true, errored: false, resource_changes: resourceChanges };
}

const resize = postgresChange({ actions: ["update"], before, after });

describe("Staging database capacity plan", () => {
  it.each([
    ["the size and disk increase", savedPlan(resize)],
    ["an increase beside a data read", savedPlan(resize, resourceChange("data.other", ["read"]))],
    [
      "a disk-only increase",
      savedPlan(postgresChange({ actions: ["update"], before: { ...after, storage_size_mib: "143360" }, after })),
    ],
    [
      "an increase from the smallest tier",
      savedPlan(postgresChange({ actions: ["update"], before: { ...before, size: "db-s-2vcpu-4gb" }, after })),
    ],
    ["a cluster that is already converged", savedPlan(postgresChange({ before: after, after }))],
  ])("admits %s", (_name, plan) => {
    expect(isReviewedCapacityPlan(plan)).toBe(true);
  });

  it("rejects every other plan", () => {
    const rejected = [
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
      savedPlan(postgresChange({ actions: ["update"], before: { ...before, size: "db-s-8vcpu-32gb" }, after })),
      savedPlan(postgresChange({ actions: ["update"], before: { ...before, storage_size_mib: null }, after })),
      savedPlan(postgresChange({ actions: ["update"], before: { ...before, storage_size_mib: "" }, after })),
      savedPlan(postgresChange({ actions: ["update"], before, after: { ...after, storage_size_mib: " 296960" } })),
      savedPlan(postgresChange({ actions: ["update"], before, after: { ...after, storage_size_mib: ["296960"] } })),
      savedPlan(postgresChange({ actions: ["update"], before: { ...before, storage_size_mib: ["143360"] }, after })),
      savedPlan(postgresChange({ actions: ["update"], before: after, after })),
      savedPlan(postgresChange({ actions: ["create"], before: null, after })),
      { ...savedPlan(resize), resource_changes: undefined },
      null,
    ];
    rejected.forEach((plan, index) => expect(isReviewedCapacityPlan(plan), `plan ${index}`).toBe(false));
  });
});

describe("Staging database live capacity", () => {
  it("names the first thing that is wrong", () => {
    expect(liveCapacityReason([live], before.id)).toBe("ok");
    expect(liveCapacityReason([{ ...live, storage_size_mib: 300000 }], before.id)).toBe("ok");
    for (const [data, reason] of [
      [{}, "provider-shape"],
      [[null], "provider-shape"],
      [[], "provider-count"],
      [[live, live], "provider-count"],
      [[{ ...live, id: "other" }], "id"],
      [[{ ...live, name: "production" }], "name"],
      [[{ ...live, region: "other" }], "region"],
      [[{ ...live, engine: "mysql" }], "engine"],
      [[{ ...live, version: "16" }], "version"],
      [[{ ...live, size: before.size }], "size"],
      [[{ ...live, num_nodes: 2 }], "nodes"],
      [[{ ...live, status: "resizing" }], "status"],
      [[{ ...live, storage_size_mib: 61440 }], "storage"],
      [[{ ...live, storage_size_mib: "296960" }], "storage"],
    ])
      expect(liveCapacityReason(data, before.id)).toBe(reason);
  });

  async function verify(responses, clusterId = before.id) {
    const reads = [];
    const waits = [];
    const lines = [];
    const reason = await verifyLiveCapacity(savedPlan(resize), clusterId, {
      readDatabase: (id) => {
        reads.push(id);
        return responses[Math.min(reads.length, responses.length) - 1];
      },
      sleep: async (ms) => waits.push(ms),
      log: (line) => lines.push(line),
    });
    return { reason, reads, waits, lines };
  }
  const settling = JSON.stringify([{ ...live, storage_size_mib: 143360 }]);

  it("reads once when the provider already reports the reviewed capacity", async () => {
    expect(await verify([JSON.stringify([live])])).toEqual({ reason: "ok", reads: [before.id], waits: [], lines: [] });
  });

  it("waits while the resize is settling and stops after ten reads", async () => {
    const resizing = JSON.stringify([{ ...live, status: "resizing" }]);
    const settled = await verify([resizing, settling, JSON.stringify([live])]);
    expect(settled).toMatchObject({ reason: "ok", waits: [15_000, 15_000] });
    expect(settled.lines).toEqual([
      "Staging database capacity is settling; retrying provider check (attempt 2/10).",
      "Staging database capacity is settling; retrying provider check (attempt 3/10).",
    ]);
    const stale = await verify([settling]);
    expect(stale.reason).toBe("storage");
    expect(stale.reads).toHaveLength(10);
    expect(stale.waits).toHaveLength(9);
  });

  it.each([
    [null, "provider-read"],
    ["", "provider-shape"],
    ["not json", "provider-shape"],
    ["{}", "provider-shape"],
    [JSON.stringify([{ ...live, version: "16" }]), "version"],
  ])("refuses %s without another read", async (response, reason) => {
    expect(await verify([response])).toMatchObject({ reason, reads: [before.id], waits: [] });
  });

  it("asks the provider only about the cluster in the saved plan", async () => {
    expect(await verify([], "invalid")).toMatchObject({ reason: "terraform-output", reads: [] });
    expect(await verify([], "")).toMatchObject({ reason: "terraform-output", reads: [] });
    const other = "00000000-0000-4000-8000-00000000000b";
    expect(await verify([], other)).toMatchObject({ reason: "terraform-plan", reads: [] });
    expect(plansClusterId(savedPlan(postgresChange({ before: null })), before.id)).toBe(false);
  });
});

describe("Staging database capacity in the release", () => {
  const bash =
    process.platform === "win32"
      ? resolve(execFileSync("git", ["--exec-path"], { encoding: "utf8" }).trim(), "../../../bin/bash.exe")
      : "bash";

  /** Runs both steps' own shell with stub commands, in a release checkout older than the capacity script. */
  function deploy(plan, scenario = "success") {
    const root = mkdtempSync(join(tmpdir(), "synthetic-staging-capacity-"));
    try {
      const workspace = join(root, "workspace");
      const cwd = join(workspace, "infrastructure/digitalocean/platform");
      const bin = join(root, "bin");
      for (const directory of [cwd, bin, join(root, "runner"), join(workspace, "scripts")])
        mkdirSync(directory, { recursive: true });
      const git = (...args) =>
        execFileSync("git", ["-c", "user.name=test", "-c", "user.email=test@example.invalid", ...args], {
          cwd: workspace,
          encoding: "utf8",
        }).trim();
      git("init", "--quiet");
      git("config", "core.autocrlf", "false");
      writeFileSync(join(workspace, "scripts/staging-database-capacity.mjs"), readFileSync(script));
      writeFileSync(
        join(workspace, "scripts/terraform-plan-inspection.mjs"),
        'import { appendFileSync } from "node:fs";\nappendFileSync(process.env.CALLS, `${process.argv[2]}\\n`);\n',
      );
      git("add", "--all");
      git("commit", "--quiet", "--no-gpg-sign", "--message=workflow");
      const workflowCommit = git("rev-parse", "HEAD");
      git("rm", "--quiet", "scripts/staging-database-capacity.mjs");

      const stub = (name, body) => {
        writeFileSync(join(bin, name), `#!/usr/bin/env bash\n${body}`);
        chmodSync(join(bin, name), 0o755);
      };
      stub(
        "terraform",
        `case "$*" in
  "plan -out=tfplan" | "show -no-color tfplan") ;;
  "show -json tfplan") echo "$PLAN" ;;
  "apply -auto-approve tfplan") echo apply >> "$CALLS"; [[ $SCENARIO != apply ]] ;;
  "output -raw postgres_cluster_id")
    if [[ $SCENARIO == invalid-id ]]; then echo invalid; else echo "$EXPECTED_ID"; fi
    [[ $SCENARIO != output ]] ;;
  *) exit 2 ;;
esac
`,
      );
      stub(
        "doctl",
        `[[ "$*" == "databases get $EXPECTED_ID --output json" ]] || exit 2
echo provider >> "$CALLS"
echo "$LIVE"
[[ $SCENARIO != read ]]
`,
      );
      const calls = join(root, "calls");
      writeFileSync(calls, "");
      const run = (step) =>
        spawnSync(bash, ["-c", step.run], {
          cwd,
          encoding: "utf8",
          env: {
            ...process.env,
            PATH: `${bin}${delimiter}${process.env.PATH}`,
            GITHUB_WORKSPACE: workspace,
            GITHUB_SHA: workflowCommit,
            GITHUB_OUTPUT: join(root, "output"),
            GITHUB_STEP_SUMMARY: join(root, "summary"),
            RUNNER_TEMP: join(root, "runner").replaceAll("\\", "/"),
            STAGING_RECOVERY_ONLY: "false",
            DESTRUCTIVE_CHANGE_ALLOW_FILE: "none",
            CALLS: calls,
            SCENARIO: scenario,
            PLAN: typeof plan === "string" ? plan : JSON.stringify(plan),
            EXPECTED_ID: before.id,
            LIVE: scenario === "shape" ? "{}" : JSON.stringify([live]),
          },
        });
      const planned = run(planStep);
      const applied = planned.status === 0 ? run(applyStep) : null;
      return { planned, applied, calls: readFileSync(calls, "utf8").trimEnd().split("\n") };
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
  const planCalls = ["summarize-plan", "assert-postgres-major-unchanged", "assert-no-destructive-changes"];

  it("plans before it applies", () => {
    expect(planStep.run).toContain("staging-database-capacity.mjs");
    expect(steps.indexOf(planStep)).toBeLessThan(steps.indexOf(applyStep));
  });

  it("refuses an unreviewed plan before any apply", () => {
    const { planned, applied, calls } = deploy(savedPlan(resize, resize));
    expect(planned.status, planned.stderr).toBe(1);
    expect(planned.stderr.trim()).toBe("Staging database plan is outside the reviewed capacity transition.");
    expect(applied).toBeNull();
    expect(calls).toEqual(planCalls);
  });

  it("does not quote an unreadable plan", () => {
    const { planned } = deploy("private-plan-text");
    expect(planned.status, planned.stderr).toBe(1);
    expect(planned.stderr.trim()).toBe("Staging database plan is not valid JSON.");
  });

  // Windows cannot start an extensionless doctl stub from Node.
  it.skipIf(process.platform === "win32").each([
    ["success", 0, null],
    ["apply", 1, null],
    ["output", 1, null],
    ["invalid-id", 1, "terraform-output"],
    ["read", 1, "provider-read"],
    ["shape", 1, "provider-shape"],
  ])("runs the plan and apply shells with a stubbed %s path", (scenario, status, reason) => {
    const { planned, applied, calls } = deploy(savedPlan(resize), scenario);
    expect(planned.status, planned.stderr).toBe(0);
    expect(applied.status, applied.stderr).toBe(status);
    expect(calls).toEqual([
      ...planCalls,
      "apply",
      ...(["success", "read", "shape"].includes(scenario) ? ["provider"] : []),
    ]);
    expect(applied.stdout + applied.stderr).not.toContain(before.id);
    if (reason)
      expect(applied.stderr).toContain(`is not verified (reason=${reason}); refusing application deployment.`);
  });

  it("still runs when it is started through a linked directory", () => {
    const root = mkdtempSync(join(tmpdir(), "synthetic-staging-capacity-link-"));
    try {
      symlinkSync(resolve("scripts"), join(root, "linked"), "junction");
      const result = spawnSync(process.execPath, [join(root, "linked/staging-database-capacity.mjs")], {
        encoding: "utf8",
      });
      expect(result.status).toBe(1);
      expect(result.stderr).toContain("Usage:");
    } finally {
      unlinkSync(join(root, "linked"));
      rmSync(root, { recursive: true, force: true });
    }
  });
});
