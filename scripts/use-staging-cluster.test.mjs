import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parse } from "yaml";
import { checkWorkflowProviderCredentials } from "./workflow-provider-credentials.mjs";

const script = resolve("scripts/use-staging-cluster.sh");
const workflows = ".github/workflows";
const cleanupFile = `${workflows}/platform-preview-cleanup.yml`;
const cleanup = readFileSync(cleanupFile, "utf8");

describe.skipIf(process.platform === "win32")("use-staging-cluster.sh", () => {
  let root;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "use-staging-cluster-"));
  });

  afterEach(() => rmSync(root, { recursive: true, force: true }));

  function run({ doctl = "echo kubeconfig-from-digitalocean", kubectl = "true" } = {}) {
    const command = (name, body) =>
      writeFileSync(join(root, name), `#!/bin/sh\necho "${name} $* [$KUBECONFIG]" >> "${root}/calls"\n${body}\n`, {
        mode: 0o755,
      });
    command("doctl", doctl);
    command("kubectl", kubectl);
    writeFileSync(join(root, "env"), "EARLIER=kept\n");
    const { status } = spawnSync(script, {
      encoding: "utf8",
      env: { PATH: `${root}:${process.env.PATH}`, RUNNER_TEMP: root, GITHUB_ENV: join(root, "env") },
    });
    return { status, exported: readFileSync(join(root, "env"), "utf8") };
  }

  it("exports a private kubeconfig for the staging cluster once the cluster answers", () => {
    const kubeconfig = join(root, "chase-sets-staging.kubeconfig");

    expect(run()).toEqual({ status: 0, exported: `EARLIER=kept\nKUBECONFIG=${kubeconfig}\n` });
    expect(readFileSync(kubeconfig, "utf8")).toBe("kubeconfig-from-digitalocean\n");
    expect(statSync(kubeconfig).mode & 0o777).toBe(0o600);
    expect(readFileSync(join(root, "calls"), "utf8").trim().split("\n")).toEqual([
      "doctl kubernetes cluster kubeconfig show chase-sets-staging-doks []",
      `kubectl get namespace kube-system --request-timeout=15s [${kubeconfig}]`,
    ]);
  });

  it("fails without asking the cluster when DigitalOcean refuses the lookup", () => {
    expect(run({ doctl: "exit 1" })).toEqual({ status: 1, exported: "EARLIER=kept\n" });
    expect(readFileSync(join(root, "calls"), "utf8")).not.toContain("kubectl");
  });

  it("fails and exports nothing when the cluster does not answer", () => {
    expect(run({ kubectl: "exit 1" })).toEqual({ status: 1, exported: "EARLIER=kept\n" });
  });
});

const reachesCluster =
  /\bkubectl\b|\bhelm (?:status|history|get)\b|platform:kubernetes-deployment|(?:digitalocean-preview-cleanup-sweep|preview-pool-census|preview-wildcard-certificate|staging-bootstrap-hook-drill|staging-rollback-drill)\.mjs|staging-evidence-window\.mjs (?!inputs)/;

// A job already on another release takes the script from the commit its workflow runs at.
const extractsWorkflowScript = `git archive "$GITHUB_SHA" scripts/use-staging-cluster.sh | tar -x -C "$lookup"
"$lookup/scripts/use-staging-cluster.sh"`;

describe("staging cluster lookup in workflows", () => {
  it("uses the cluster name that the reviewed Terraform plan must keep", () => {
    const name = /kubeconfig show (\S+)/.exec(readFileSync(script, "utf8"))[1];

    expect(name).toBe("chase-sets-staging-doks");
    expect(readFileSync("scripts/terraform-plan-inspection.mjs", "utf8")).toContain(
      `plannedOutputs?.cluster_name?.value !== "${name}"`,
    );
  });

  it("installs doctl before each lookup, reaches the cluster after it and runs a script the checkout has", () => {
    const configured = [];
    for (const file of readdirSync(workflows).filter((name) => name.endsWith(".yml"))) {
      for (const [id, job] of Object.entries(parse(readFileSync(join(workflows, file), "utf8")).jobs)) {
        const steps = job.steps ?? [];
        const lookup = steps.findIndex((step) => /\/scripts\/use-staging-cluster\.sh"?$/.test(step.run?.trim()));
        const use = steps.findIndex((step) => reachesCluster.test(step.run));
        if (lookup === -1 && (use === -1 || file !== basename(cleanupFile))) continue;
        const name = `${basename(file, ".yml")}#${id}`;
        const doctl = steps.findIndex((step) => step.uses?.startsWith("digitalocean/action-doctl@"));
        expect(doctl, name).toBeGreaterThan(-1);
        expect(lookup, name).toBeGreaterThan(doctl);
        expect(use, name).toBeGreaterThan(lookup);
        const otherRelease = steps.findIndex((step) =>
          /resolve-release-commit\.mjs[^;]*--checkout true|git checkout --detach "\$release_commit"/i.test(step.run),
        );
        const fromWorkflowCommit = steps[lookup].run !== "./scripts/use-staging-cluster.sh";
        if (fromWorkflowCommit) {
          expect(steps[lookup].run, name).toContain(extractsWorkflowScript);
          const checkout = steps.find((step) => step.uses?.startsWith("actions/checkout@"));
          expect(checkout?.with?.["fetch-depth"], `${name} needs the workflow's commit`).toBe(0);
        } else if (otherRelease !== -1) expect(otherRelease, name).toBeGreaterThan(lookup);
        const notes = [
          steps.some((step) => step.uses?.startsWith("hashicorp/setup-terraform@")) && "keeps Terraform",
          otherRelease !== -1 && (fromWorkflowCommit ? "after checking out a release" : "then checks out a release"),
        ].filter(Boolean);
        configured.push(notes.length ? `${name} (${notes.join(", ")})` : name);
      }
    }
    expect(configured).toEqual([
      "platform-ephemeral-verification#verify-release (after checking out a release)",
      "platform-pr#preview-deploy-smoke",
      "platform-preview-cleanup-worker#destroy-preview (keeps Terraform)",
      "platform-preview-cleanup#discover-preview-cleanup",
      "platform-preview-cleanup#discover-stale-verification",
      "platform-preview-cleanup#destroy-stale-verification",
      "platform-preview-cleanup#discover-stale-gate",
      "platform-preview-cleanup#destroy-stale-gate",
      "platform-preview-cleanup#retire-idle-draft-previews",
      "platform-preview-pool-census#census",
      "platform-preview-wildcard-tls#restore-preview-wildcard-tls",
      "platform-production#reconcile-managed-postgres-ca-staging (keeps Terraform)",
      "platform-production#deploy-staging (keeps Terraform, after checking out a release)",
      "platform-staging-advisory-evidence#staging-advisory-evidence (keeps Terraform, then checks out a release)",
      "platform-staging-bootstrap-hook-drill#staging-bootstrap-hook-drill (keeps Terraform, then checks out a release)",
      "platform-staging-cluster-addons#apply-staging-cluster-addons (after checking out a release)",
      "platform-staging-evidence-window-cleanup#evidence-window-cleanup (keeps Terraform)",
      "platform-staging-evidence-window#staging-evidence-window (keeps Terraform)",
      "platform-staging-helm-recovery#staging-helm-recovery",
      "platform-staging-rollback-drill#staging-rollback-drill",
      "platform-staging-wake-drills#staging-wake-drill (keeps Terraform, then checks out a release)",
    ]);
  });

  it("requires the DigitalOcean token on each lookup step", () => {
    const lookup = "        run: ./scripts/use-staging-cluster.sh";
    const token = "          DIGITALOCEAN_ACCESS_TOKEN: ${{ secrets.DIGITALOCEAN_ACCESS_TOKEN }}\n";
    const refused = (source) =>
      checkWorkflowProviderCredentials(source, { workflowFile: cleanupFile }).violations.filter((violation) =>
        violation.includes("Kubernetes context"),
      );

    expect(refused(cleanup)).toEqual([]);
    expect(refused(cleanup.replaceAll(token + lookup, lookup))).toHaveLength(6);
  });
});
