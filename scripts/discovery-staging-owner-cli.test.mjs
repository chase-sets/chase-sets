import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { parse } from "yaml";

import { readBoundDiscoveryWriterWorkloads, readDiscoveryStagingOwnerInputs } from "./discovery-staging-owner-cli.mjs";
import { proveDiscoveryStagingWriter } from "./discovery-staging-writer-authority.mjs";
import { selectStagingDeployGeneration } from "./staging-deploy-generation.mjs";

const workflow = parse(
  readFileSync(new URL("../.github/workflows/discovery-suggestion-staging-owner.yml", import.meta.url), "utf8"),
);
const exporter = parse(
  readFileSync(new URL("../.github/actions/export-managed-postgres-authority/action.yml", import.meta.url), "utf8"),
);
const head = "a".repeat(40);
const doks = "11111111-1111-4111-8111-111111111111";
const postgres = "22222222-2222-4222-8222-222222222222";
const confirm = "install staging Discovery suggestion views";
const trusted = {
  GITHUB_ACTIONS: "true",
  GITHUB_REPOSITORY: "chase-sets/chase-sets",
  GITHUB_EVENT_NAME: "workflow_dispatch",
  GITHUB_REF: "refs/heads/main",
};
const cliEnv = {
  ...trusted,
  DEPLOYMENT_ENVIRONMENT: "staging",
  DISCOVERY_OWNER_CONFIRM: confirm,
  DISCOVERY_WRITER_HEAD: head,
  DISCOVERY_WRITER_RUN: "123",
  DISCOVERY_WRITER_ATTEMPT: "1",
  DISCOVERY_STAGING_DOKS_ID: doks,
  DISCOVERY_STAGING_POSTGRES_ID: postgres,
  GITHUB_TOKEN: "synthetic",
};

it("joins the shared staging exclusion only after admission and reads readiness before the narrow export", () => {
  expect(Object.keys(workflow.on)).toEqual(["workflow_dispatch"]);
  expect(workflow.concurrency).toBeUndefined();
  expect(workflow.jobs.admit.environment).toBeUndefined();
  expect(workflow.jobs.admit.concurrency).toBeUndefined();
  const install = workflow.jobs["install-views"];
  expect(install).toMatchObject({
    needs: "admit",
    environment: "staging",
    concurrency: { group: "platform-deploy-staging", "cancel-in-progress": false },
    permissions: { actions: "read", contents: "read" },
  });
  const index = install.steps.findIndex(({ uses }) => uses === "./.github/actions/export-managed-postgres-authority");
  expect(install.steps[index].with).toEqual({
    mode: "staging-discovery-owner-file",
    environment: "staging",
    contexts: "discovery",
    "connection-mode": "direct",
    "approved-cluster-id": "${{ inputs.staging_postgres_id }}",
  });
  expect(install.steps[index - 1].run).toContain("discovery-staging-owner-cli.mjs preflight");
  expect(install.steps[index + 1].run).toContain("discovery-staging-owner-cli.mjs install");
  expect(install.steps[index + 1].run).toContain(
    'trap \'rm -f -- "$RUNNER_TEMP/discovery-staging-owner-authority.json" "$RUNNER_TEMP/digitalocean-managed-postgres-ca.pem"\' EXIT',
  );
  expect(install.steps[index + 2].if).toBe("always()");
  expect(install.steps.filter(({ uses }) => uses?.startsWith("actions/upload-artifact"))).toEqual([
    expect.objectContaining({
      with: expect.objectContaining({ path: "${{ runner.temp }}/discovery-staging-install-receipt.json" }),
    }),
  ]);
});

it.each(["staging-discovery-owner-file", "staging-discovery-reader-preflight-file"])(
  "pulls state privately for %s and removes it even when the canonical exporter refuses",
  (mode) => {
    const step = exporter.runs.steps.find(({ if: condition }) => condition?.includes("staging-discovery-owner-file"));
    expect(step.run).not.toMatch(/GITHUB_ENV|GITHUB_OUTPUT/);
    const bash = process.platform === "win32" ? "C:/Program Files/Git/bin/bash.exe" : "bash";
    const directory = mkdtempSync(join(tmpdir(), "discovery-owner-mode-test-"));
    try {
      for (const code of [0, 47]) {
        const result = spawnSync(
          bash,
          [
            "-c",
            `
        umask 022
        terraform() { printf '{}'; }
        node() {
          test "$2" = --mode && test "$3" = "$AUTHORITY_MODE" && test "$4" = --state &&
            test "$(stat -c %a "$5")" = 600 && test "$9" = "$AUTHORITY_APPROVED_CLUSTER_ID" &&
            test "$(cat "$5")" = '{}' || return 22
          return "$TEST_EXIT"
        }
        ${step.run}
      `,
          ],
          {
            env: {
              ...process.env,
              RUNNER_TEMP: directory.replaceAll("\\", "/"),
              AUTHORITY_APPROVED_CLUSTER_ID: postgres,
              AUTHORITY_MODE: mode,
              TEST_EXIT: String(code),
            },
            encoding: "utf8",
          },
        );
        if (result.error) throw result.error;
        expect(result.status, result.stderr).toBe(code);
        expect(result.stdout).toBe("");
        expect(readdirSync(directory)).toEqual([]);
      }
    } finally {
      rmdirSync(directory);
    }
  },
);

it("runs the actual Bash admission against a trusted dispatch and refuses unprotected/wrong inputs", () => {
  const bash = process.platform === "win32" ? "C:/Program Files/Git/bin/bash.exe" : "bash";
  const admit = workflow.jobs.admit.steps[0].run;
  const env = {
    ...process.env,
    ...trusted,
    PROTECTED_REF: "true",
    CONFIRM: confirm,
    WRITER_HEAD: head,
    WRITER_RUN: "123",
    WRITER_ATTEMPT: "1",
    STAGING_DOKS_ID: doks,
    STAGING_POSTGRES_ID: postgres,
  };
  const status = (override) => {
    const result = spawnSync(bash, ["-c", admit], {
      env: { ...env, ...override },
      encoding: "utf8",
      cwd: process.cwd(),
    });
    if (result.error) throw result.error;
    return result.status;
  };
  expect(status({})).toBe(0);
  for (const override of [
    { CONFIRM: confirm.toUpperCase() },
    { GITHUB_REF: "refs/tags/main" },
    { GITHUB_EVENT_NAME: "pull_request" },
    { PROTECTED_REF: "false" },
    { WRITER_ATTEMPT: "101" },
    { WRITER_ATTEMPT: "08" },
    { STAGING_DOKS_ID: "stage" },
  ])
    expect(status(override)).toBe(1);
});

it("does not admit a CLI install outside the exact trusted staging workflow", () => {
  expect(readDiscoveryStagingOwnerInputs("install", cliEnv)).toMatchObject({
    head,
    runId: "123",
    runAttempt: 1,
    expectedDoksId: doks,
    expectedDatabaseId: postgres,
    token: "synthetic",
  });
  expect(() => readDiscoveryStagingOwnerInputs("apply", cliEnv)).toThrow("dispatch-refused");
  expect(() => readDiscoveryStagingOwnerInputs("install", { ...cliEnv, DEPLOYMENT_ENVIRONMENT: "production" })).toThrow(
    "dispatch-refused",
  );
  expect(() => readDiscoveryStagingOwnerInputs("install", { ...cliEnv, DISCOVERY_WRITER_ATTEMPT: "1e0" })).toThrow(
    "dispatch-refused",
  );
});

it("gives each CLI phase a fresh clock accepted by the real deploy selector", async () => {
  const transport = vi.fn(async () => Response.json({ total_count: 0, workflow_runs: [] }));
  const git = vi.fn();
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    for (const [mode, instant] of [
      ["preflight", "2026-11-30T15:00:00.000Z"],
      ["install", "2026-11-30T15:01:00.000Z"],
    ]) {
      vi.setSystemTime(new Date(instant));
      const input = readDiscoveryStagingOwnerInputs(mode, cliEnv);
      transport.mockClear();
      await expect(
        proveDiscoveryStagingWriter(input, {
          selectDeployment: (selectorInput) => selectStagingDeployGeneration({ ...selectorInput, transport }),
          git,
        }),
      ).rejects.toThrow("discovery-staging-deploy-not-proven");
      expect(transport).toHaveBeenCalledOnce();
      expect(input.now).toBe(instant);
      expect(git).not.toHaveBeenCalled();
    }
  } finally {
    vi.useRealTimers();
  }
});

const kubectlEnv = {
  BOUND_DISCOVERY_STAGING_DOKS_ID: doks,
  RUNNER_TEMP: tmpdir(),
  KUBECONFIG: join(tmpdir(), "discovery-owner-staging.kubeconfig"),
};

it.each([false, true])("reads only the bound fixed kubectl context (Argo resource installed: %s)", async (argo) => {
  const env = kubectlEnv;
  const items = [{ kind: "Deployment" }, { kind: "ReplicaSet" }, { kind: "Pod" }];
  if (argo) items.push({ kind: "Rollout" });
  const discovery = argo
    ? "analysisruns.argoproj.io\r\nrollouts.argoproj.io\r\n"
    : "other-rollouts.argoproj.io\nrollouts.argoproj.io.preview\n";
  const read = vi.fn(async (_command, args) =>
    args.includes("api-resources") ? { stdout: discovery } : { stdout: JSON.stringify({ kind: "List", items }) },
  );
  await expect(readBoundDiscoveryWriterWorkloads(doks, env, read)).resolves.toEqual({
    clusterId: doks,
    deployments: { items: [items[0]] },
    rollouts: { items: argo ? [items[3]] : [] },
    replicaSets: { items: [items[1]] },
    pods: { items: [items[2]] },
  });
  const kubectlOptions = expect.objectContaining({ timeout: 20_000 });
  expect(read).toHaveBeenNthCalledWith(
    1,
    "kubectl",
    expect.arrayContaining([
      "--kubeconfig",
      env.KUBECONFIG,
      "api-resources",
      "--api-group=argoproj.io",
      "--cached=false",
    ]),
    kubectlOptions,
  );
  expect(read).toHaveBeenNthCalledWith(
    2,
    "kubectl",
    expect.arrayContaining([
      "--kubeconfig",
      env.KUBECONFIG,
      "--chunk-size=0",
      "get",
      argo ? "deployments,replicasets,pods,rollouts.argoproj.io" : "deployments,replicasets,pods",
    ]),
    kubectlOptions,
  );
  await expect(readBoundDiscoveryWriterWorkloads(postgres, env, read)).rejects.toThrow("cluster-mismatch");
  await expect(readBoundDiscoveryWriterWorkloads(doks, { ...env, KUBECONFIG: "other" }, read)).rejects.toThrow(
    "cluster-mismatch",
  );
  expect(read).toHaveBeenCalledTimes(2);
  read.mockResolvedValueOnce({ stdout: argo ? "rollouts.argoproj.io\n" : "" });
  read.mockResolvedValueOnce({ stdout: JSON.stringify({ kind: "List", metadata: { continue: "partial" }, items }) });
  await expect(readBoundDiscoveryWriterWorkloads(doks, env, read)).rejects.toThrow("inventory-incomplete");
});

it("does not downgrade failed or partial API discovery to Deployment-only evidence", async () => {
  const read = vi.fn().mockRejectedValueOnce(new Error("synthetic discovery failure"));
  await expect(readBoundDiscoveryWriterWorkloads(doks, kubectlEnv, read)).rejects.toThrow(
    "synthetic discovery failure",
  );
  expect(read).toHaveBeenCalledOnce();
  read.mockClear().mockResolvedValueOnce({ stdout: "", stderr: "partial discovery" });
  await expect(readBoundDiscoveryWriterWorkloads(doks, kubectlEnv, read)).rejects.toThrow("inventory-incomplete");
  expect(read).toHaveBeenCalledOnce();
});
