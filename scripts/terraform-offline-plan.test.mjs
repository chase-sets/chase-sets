import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parse } from "yaml";
import { classifyChanges } from "./change-scope.mjs";

const script = path.resolve("scripts/terraform-offline-plan.sh");
const terraformRoot = "infrastructure/digitalocean/platform";
const folders = [];

afterEach(() => {
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});

/** Plans one root of a small checkout with a stand-in Terraform that records where and how it is called. */
function offlinePlan({ args = [terraformRoot], failing = "" } = {}) {
  const folder = mkdtempSync(path.join(tmpdir(), "offline-plan-"));
  folders.push(folder);
  const checkout = path.join(folder, "checkout");
  const runnerTemp = path.join(folder, "runner");
  const bin = path.join(folder, "bin");
  const calls = path.join(folder, "calls");
  const files = {
    [`${terraformRoot}/versions.tf`]: 'terraform {\n  backend "s3" {}\n}\n',
    "infrastructure/observability/stack/alerts.yml": "groups: []\n",
  };
  for (const [file, content] of Object.entries(files)) {
    mkdirSync(path.join(checkout, path.dirname(file)), { recursive: true });
    writeFileSync(path.join(checkout, file), content);
  }
  mkdirSync(runnerTemp);
  mkdirSync(bin);
  writeFileSync(
    path.join(bin, "terraform"),
    '#!/usr/bin/env bash\necho "$PWD: $*" >> "$CALLS"\n[ "$1" != "$FAILING" ]\n',
  );
  chmodSync(path.join(bin, "terraform"), 0o755);
  const result = spawnSync("bash", [script, ...args], {
    cwd: checkout,
    encoding: "utf8",
    env: { PATH: `${bin}:${process.env.PATH}`, RUNNER_TEMP: runnerTemp, CALLS: calls, FAILING: failing },
  });
  const copy = path.join(runnerTemp, "offline-plan");
  return {
    status: result.status,
    stderr: result.stderr,
    calls: existsSync(calls) ? readFileSync(calls, "utf8").trim().split("\n") : [],
    copy,
    override: path.join(terraformRoot, "offline_override.tf"),
    checkout,
    files,
  };
}

describe.skipIf(process.platform === "win32")("offline Terraform plan", () => {
  it("checks and plans a copy of the root with local state", () => {
    const plan = offlinePlan({ args: [terraformRoot, "-var=doks_ingress_target=203.0.113.10"] });
    expect(plan.status, plan.stderr).toBe(0);
    expect(plan.calls).toEqual(
      [
        "init",
        "fmt -check -recursive",
        "validate",
        "plan -refresh=false -lock=false -out=tfplan -var=doks_ingress_target=203.0.113.10",
      ].map((call) => `${path.join(plan.copy, terraformRoot)}: ${call}`),
    );
    expect(readFileSync(path.join(plan.copy, plan.override), "utf8")).toBe('terraform {\n  backend "local" {}\n}\n');
    for (const [file, content] of Object.entries(plan.files)) {
      expect(readFileSync(path.join(plan.copy, file), "utf8")).toBe(content);
    }
    expect(existsSync(path.join(plan.checkout, plan.override))).toBe(false);
  });

  it.each([
    ["init", 1],
    ["fmt", 2],
    ["validate", 3],
    ["plan", 4],
  ])("fails and stops when terraform %s fails", (failing, calls) => {
    const plan = offlinePlan({ failing });
    expect(plan.status).toBe(1);
    expect(plan.calls).toHaveLength(calls);
  });

  it.each([
    ["no root", [], "Name the Terraform root to plan."],
    ["a root that does not exist", ["infrastructure/digitalocean/missing"], "No such file or directory"],
  ])("fails before Terraform runs when given %s", (_name, args, message) => {
    const plan = offlinePlan({ args });
    expect(plan.status).not.toBe(0);
    expect(plan.stderr).toContain(message);
    expect(plan.calls).toEqual([]);
  });
});

describe("pull request Terraform plans", () => {
  const jobs = parse(readFileSync(".github/workflows/platform-pr.yml", "utf8")).jobs;
  const ingress = "-var=doks_ingress_target=203.0.113.10";

  it.each([
    ["preview", ["platform", "catalog-assets", "state-bootstrap"]],
    ["production", [`platform ${ingress}`, "catalog-assets", "doks"]],
    ["staging", [`environment-dns ${ingress}`, `platform ${ingress}`, "catalog-assets", "doks"]],
    ["observability", ["observability"]],
  ])("plans every %s root with the script and reads no remote state", (name, roots) => {
    const runs = jobs[`terraform-${name}-plan`].steps.map((step) => step.run ?? "").join("\n");
    const planned = [
      ...runs.matchAll(/^bash scripts\/terraform-offline-plan\.sh infrastructure\/digitalocean\/(.+)$/gm),
    ];
    expect(planned.map((match) => match[1])).toEqual(roots);
    expect(runs).not.toMatch(/terraform (-chdir=\S+ )?(init|plan)\b/);
  });

  it("inspects the production plans the script saved", () => {
    const steps = jobs["terraform-production-plan"].steps;
    const inspect =
      'node "$GITHUB_WORKSPACE/scripts/terraform-plan-inspection.mjs" assert-no-destructive-changes tfplan';
    const noAppPlatform = `jq -e 'all(.planned_values.root_module.resources[]?; .type != "digitalocean_app")' tfplan.json >/dev/null`;
    for (const [root, args, calls] of [
      ["platform", ` ${ingress}`, ["terraform show -json tfplan > tfplan.json", noAppPlatform, inspect]],
      ["doks", "", [`${inspect} --allow-file="$GITHUB_WORKSPACE/\${DESTRUCTIVE_CHANGE_ALLOW_FILE}"`]],
    ]) {
      const folder = `cd "$RUNNER_TEMP/offline-plan/infrastructure/digitalocean/${root}"`;
      const step = steps.find((candidate) => candidate.run?.includes(folder));
      expect(Object.keys(step)).toEqual(["name", "run"]);
      expect(step.run.trim().split("\n")).toEqual([
        "set -euo pipefail",
        `bash scripts/terraform-offline-plan.sh infrastructure/digitalocean/${root}${args}`,
        folder,
        ...calls,
      ]);
    }
  });

  it("runs them all, and no deploy, when only the script changes", () => {
    const scope = classifyChanges({ changedFiles: ["scripts/terraform-offline-plan.sh"], workspaces: [] });
    expect(scope.terraformRequired).toBe(true);
    expect(scope.deployRequired).toBe(false);
    expect(scope.clusterPreviewRequired).toBe(false);
    expect(scope.dockerImageRequired).toBe(false);
  });
});
