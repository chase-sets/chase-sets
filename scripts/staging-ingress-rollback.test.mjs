import assert from "node:assert/strict";
import { test } from "vitest";
import { executeStagingIngressRollback, stagingIngressRollbackLaunch } from "./staging-ingress-rollback.mjs";

const head = "a".repeat(40);
const source = "b".repeat(40);
const env = {
  GITHUB_ACTIONS: "true",
  GITHUB_REPOSITORY: "chase-sets/chase-sets",
  GITHUB_EVENT_NAME: "workflow_dispatch",
  GITHUB_REF: "refs/heads/main",
  GITHUB_WORKFLOW_REF: "chase-sets/chase-sets/.github/workflows/platform-staging-cluster-addons.yml@refs/heads/main",
  CONFIRM: "restore staging ingress nginx",
  INGRESS_RESTORE_MODE: "true",
  INGRESS_NGINX_ONLY: "true",
  PREFLIGHT_ONLY: "false",
  GITHUB_RUN_ID: "300",
  RESTORE_SOURCE_RUN: "200",
  RESTORE_SOURCE_ATTEMPT: "3",
  GITHUB_SHA: head,
  RELEASE_REF: head,
  RESTORE_SOURCE_COMMIT: source,
  KUBE_CONTEXT: "do-nyc3-chase-sets-staging",
  KUBE_SYSTEM_UID: "018fb168-1dce-43ae-a520-027ee8f4b28e",
};

test("binds a protected main restore launch to its separate source attempt and staging identity", () => {
  assert.deepEqual(stagingIngressRollbackLaunch(env), {
    runId: "200",
    runAttempt: "3",
    commit: source,
    context: env.KUBE_CONTEXT,
    clusterUID: env.KUBE_SYSTEM_UID,
  });
});

for (const [label, patch] of [
  ["workstation", { GITHUB_ACTIONS: undefined }],
  ["a pull request trigger", { GITHUB_EVENT_NAME: "pull_request" }],
  ["a side branch", { GITHUB_REF: "refs/heads/codex/recovery" }],
  ["another workflow", { GITHUB_WORKFLOW_REF: env.GITHUB_WORKFLOW_REF.replace("cluster-addons", "helm-recovery") }],
  ["a fork", { GITHUB_REPOSITORY: "example/chase-sets" }],
  ["a general apply confirmation", { CONFIRM: "apply staging cluster addons" }],
  ["full maintenance", { INGRESS_NGINX_ONLY: "false" }],
  ["a preflight", { PREFLIGHT_ONLY: "true" }],
  ["a mismatched release ref", { RELEASE_REF: source }],
  ["a self-referencing artifact", { RESTORE_SOURCE_RUN: "300" }],
  ["a production context", { KUBE_CONTEXT: "do-nyc3-chase-sets-staging-production" }],
  ["an unbound namespace UID", { KUBE_SYSTEM_UID: undefined }],
])
  test(`refuses ${label} without touching injected ports`, async () => {
    const untouched = new Proxy(
      {},
      {
        get: () => {
          throw new Error("unexpected port");
        },
      },
    );
    await assert.rejects(executeStagingIngressRollback({ ...env, ...patch }, untouched), {
      message: "staging-ingress-rollback-launch-refused",
    });
  });

test("refuses a moved checkout or a non-ancestor source before GitHub or Kubernetes operations", async () => {
  for (const [checkedOut, ancestor] of [
    [source, true],
    [head, false],
  ]) {
    const ports = {
      head: () => checkedOut,
      isAncestor(commit) {
        assert.equal(commit, source);
        return ancestor;
      },
      api() {
        assert.fail("unexpected GitHub read");
      },
      cluster() {
        assert.fail("unexpected Kubernetes operation");
      },
    };
    await assert.rejects(executeStagingIngressRollback(env, ports), {
      message: "staging-ingress-rollback-checkout-refused",
    });
  }
});

test("even a trusted launch cannot touch Kubernetes before the apply artifact is authenticated", async () => {
  const observed = [];
  await assert.rejects(
    executeStagingIngressRollback(env, {
      head: () => head,
      isAncestor: () => true,
      async api(route) {
        observed.push(route);
        return { id: 1, path: ".github/workflows/other.yml", state: "active" };
      },
      get cluster() {
        assert.fail("unexpected Kubernetes operation");
      },
    }),
    { message: "staging-ingress-workflow-identity-invalid" },
  );
  assert.deepEqual(observed, ["actions/workflows/platform-staging-cluster-addons.yml"]);
});
