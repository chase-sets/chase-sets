import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parse } from "yaml";
import { checkWorkflowProviderCredentials } from "./workflow-provider-credentials.mjs";

const script = resolve("scripts/use-staging-cluster.sh");
const cleanupFile = ".github/workflows/platform-preview-cleanup.yml";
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

describe("staging cluster lookup in preview cleanup", () => {
  it("uses the cluster name that the reviewed Terraform plan must keep", () => {
    const name = /kubeconfig show (\S+)/.exec(readFileSync(script, "utf8"))[1];

    expect(name).toBe("chase-sets-staging-doks");
    expect(readFileSync("scripts/terraform-plan-inspection.mjs", "utf8")).toContain(
      `plannedOutputs?.cluster_name?.value !== "${name}"`,
    );
  });

  it("gives every job that reaches the cluster its context first, and none of them Terraform", () => {
    const configured = [];
    for (const [id, job] of Object.entries(parse(cleanup).jobs)) {
      const steps = job.steps ?? [];
      expect(
        steps.filter((step) => step.uses?.startsWith("hashicorp/setup-terraform@") || /\bterraform\b/.test(step.run)),
      ).toEqual([]);
      const lookup = steps.findIndex((step) => step.run === "./scripts/use-staging-cluster.sh");
      const use = steps.findIndex((step) =>
        /\bkubectl\b|platform:kubernetes-deployment|digitalocean-preview-cleanup-sweep\.mjs/.test(step.run),
      );
      if (use === -1 && lookup === -1) continue;
      const doctl = steps.findIndex((step) => step.uses?.startsWith("digitalocean/action-doctl@"));
      expect(doctl, id).toBeGreaterThan(-1);
      expect(lookup, id).toBeGreaterThan(doctl);
      expect(use, id).toBeGreaterThan(lookup);
      configured.push(id);
    }
    expect(configured).toEqual([
      "discover-preview-cleanup",
      "discover-stale-verification",
      "destroy-stale-verification",
      "discover-stale-gate",
      "destroy-stale-gate",
      "retire-idle-draft-previews",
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
