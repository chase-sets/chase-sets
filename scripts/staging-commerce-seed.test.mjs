import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runStagingCommerceSeedCli } from "./staging-commerce-seed.mjs";

const releaseCommit = "a".repeat(40);
const imageDigest = `sha256:${"b".repeat(64)}`;
const imageID = `registry.digitalocean.com/chase-sets/chase-sets-platform@${imageDigest}`;
const evidenceDirectory = "artifacts/release-health/staging-representative-commerce-state";
const completeEvidence = {
  schemaVersion: "representative-commerce-state.evidence/v2",
  type: "representative-commerce-state.complete",
  environmentName: "staging",
  checkedAt: "2026-12-25T19:00:00.000Z",
  dataProfiles: ["critical-bootstrap", "catalog-integration-bootstrap", "representative-commerce-state"],
};

function pod(name, { phase = "Running", ready = true, image = imageID, container = "platform-api" } = {}) {
  return {
    metadata: { name },
    status: { phase, containerStatuses: [{ name: container, ready, imageID: image }] },
  };
}

describe("staging commerce seed", () => {
  let root;
  let env;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "staging-commerce-seed-"));
    const kubeconfig = join(root, "kubeconfig");
    writeFileSync(kubeconfig, "apiVersion: v1\n");
    env = {
      KUBECONFIG: kubeconfig,
      EXPECTED_RELEASE_COMMIT: releaseCommit,
      EXPECTED_IMAGE_DIGEST: imageDigest,
      CHASE_SETS_KUBERNETES_NAMESPACE: "chase-sets-platform",
      REPRESENTATIVE_COMMERCE_STATE_CATALOG_RECOVERY_TIMEOUT_MS: "1800000",
    };
  });

  afterEach(() => rmSync(root, { recursive: true, force: true }));

  function run({ pods = [pod("api-1")], evidence = JSON.stringify(completeEvidence), environment = env, fail } = {}) {
    const calls = [];
    const output = { out: "", err: "" };
    const kubectl = (args, options) => {
      calls.push(args);
      if (fail?.(args)) throw new Error("kubectl failed");
      if (args[0] === "get") {
        expect(options).toEqual({ capture: true });
        return JSON.stringify({ items: pods });
      }
      if (args[0] === "cp" && evidence !== null) writeFileSync(args.at(-1), evidence);
      return null;
    };
    const io = {
      stdout: { write: (text) => (output.out += text) },
      stderr: { write: (text) => (output.err += text) },
    };
    const status = runStagingCommerceSeedCli(environment, { kubectl, root, io });
    return { status, calls, ...output };
  }

  const bindingPath = () => join(root, evidenceDirectory, "release-binding.json");

  it("seeds from the deployed pod and binds the evidence to the release", () => {
    const evidence = `${JSON.stringify(completeEvidence, null, 2)}\n`;
    const result = run({ evidence });

    expect(result).toMatchObject({ status: 0, err: "" });
    const target = ["--namespace", "chase-sets-platform", "--container", "platform-api"];
    expect(result.calls).toEqual([
      [
        ...["get", "pods", "--namespace", "chase-sets-platform"],
        ...["-l", "app.kubernetes.io/component=platform-api", "-o", "json"],
      ],
      ["exec", ...target, "api-1", "--", "rm", "-f", "/tmp/representative-commerce-state.json"],
      [
        ...["exec", ...target, "api-1", "--", "env"],
        "DEPLOYMENT_ENVIRONMENT=staging",
        "REPRESENTATIVE_COMMERCE_STATE_CATALOG_RECOVERY_TIMEOUT_MS=1800000",
        "REPRESENTATIVE_COMMERCE_STATE_CONFIRM=seed staging commerce",
        "REPRESENTATIVE_COMMERCE_STATE_EVIDENCE_OUT=/tmp/representative-commerce-state.json",
        ...["pnpm", "--filter", "@chase-sets/app-platform-api", "run", "representative-commerce-state:production"],
      ],
      [
        ...["cp", ...target, "api-1:/tmp/representative-commerce-state.json"],
        join(root, evidenceDirectory, "representative-commerce-state.json"),
      ],
    ]);
    expect(JSON.parse(readFileSync(bindingPath(), "utf8"))).toEqual({
      schemaVersion: "staging-representative-commerce-state-release-binding/v1",
      environment: "staging",
      releaseCommit,
      imageDigest,
      podName: "api-1",
      imageID,
      evidenceSha256: createHash("sha256").update(evidence).digest("hex"),
    });
  });

  it("uses the first ready pod that runs the deployed image", () => {
    const result = run({
      pods: [
        pod("api-5"),
        pod("api-4"),
        pod("api-3", { image: `registry.example/platform@sha256:${"c".repeat(64)}` }),
        pod("api-2", { ready: false }),
        pod("api-1", { phase: "Succeeded" }),
        pod("api-0", { container: "sidecar" }),
        { metadata: { name: "api-00" }, status: { phase: "Running" } },
      ],
    });

    expect(result.status).toBe(0);
    expect(JSON.parse(readFileSync(bindingPath(), "utf8")).podName).toBe("api-4");
  });

  it("runs nothing in a pod when no ready pod runs the deployed image", () => {
    const result = run({ pods: [pod("api-1", { ready: false })] });

    expect(result).toMatchObject({
      status: 1,
      err: "No ready platform-api pod runs the exact deployed image digest.\n",
    });
    expect(result.calls).toHaveLength(1);
  });

  it.each([
    ["KUBECONFIG", undefined, "staging Kubernetes credential"],
    ["KUBECONFIG", "/no/such/kubeconfig", "staging Kubernetes credential"],
    ["EXPECTED_RELEASE_COMMIT", "a".repeat(39), "deployed release commit"],
    ["EXPECTED_IMAGE_DIGEST", "b".repeat(64), "deployed image digest"],
    ["CHASE_SETS_KUBERNETES_NAMESPACE", "", "CHASE_SETS_KUBERNETES_NAMESPACE"],
    [
      "REPRESENTATIVE_COMMERCE_STATE_CATALOG_RECOVERY_TIMEOUT_MS",
      undefined,
      "REPRESENTATIVE_COMMERCE_STATE_CATALOG_RECOVERY_TIMEOUT_MS",
    ],
  ])("refuses %s=%s before calling the cluster", (name, value, message) => {
    const result = run({ environment: { ...env, [name]: value } });

    expect(result.status).toBe(1);
    expect(result.err).toContain(message);
    expect(result.calls).toEqual([]);
  });

  it.each([
    ["missing", null],
    ["empty", ""],
    ["unreadable", "{"],
    ["null", "null"],
    ["another schema", JSON.stringify({ ...completeEvidence, schemaVersion: "v1" })],
    ["a failed run", JSON.stringify({ ...completeEvidence, type: "representative-commerce-state.failed" })],
    ["another environment", JSON.stringify({ ...completeEvidence, environmentName: "preview" })],
    ["no check time", JSON.stringify({ ...completeEvidence, checkedAt: "" })],
    ["fewer data profiles", JSON.stringify({ ...completeEvidence, dataProfiles: ["critical-bootstrap"] })],
  ])("refuses evidence that is %s and writes no binding", (_case, evidence) => {
    expect(run({ evidence }).status).toBe(1);
    expect(existsSync(bindingPath())).toBe(false);
  });

  it.each(["get", "rm", "pnpm", "cp"])("stops when the %s command fails", (command) => {
    expect(() => run({ fail: (args) => args.includes(command) })).toThrow("kubectl failed");
    expect(existsSync(bindingPath())).toBe(false);
  });

  // An entry point that does nothing would exit 0 and leave staging unseeded. The deploy runs the script
  // from the folder it was extracted to and names the workspace that keeps the evidence.
  function runCommand({ environment = env, workspace = [root], kubectl } = {}) {
    const seeder = join(root, "seeder");
    mkdirSync(seeder);
    if (kubectl) writeFileSync(join(seeder, "kubectl"), `#!/bin/sh\necho "$1" >> calls\n${kubectl}\n`, { mode: 0o755 });
    writeFileSync(join(seeder, "pods.json"), JSON.stringify({ items: [pod("api-1")] }));
    writeFileSync(join(seeder, "evidence.json"), JSON.stringify(completeEvidence));
    const result = spawnSync(process.execPath, [resolve("scripts/staging-commerce-seed.mjs"), ...workspace], {
      cwd: seeder,
      env: { ...environment, PATH: `${seeder}:${process.env.PATH}` },
      encoding: "utf8",
    });
    return { ...result, calls: () => readFileSync(join(seeder, "calls"), "utf8") };
  }

  it("refuses when it runs as a command without a credential", () => {
    const result = runCommand({ environment: { ...env, KUBECONFIG: "" } });

    expect(result.status).toBe(1);
    expect(result.stderr).toContain("staging Kubernetes credential");
  });

  it("refuses when it runs as a command without a workspace", () => {
    const result = runCommand({ workspace: [] });

    expect(result.status).toBe(1);
    expect(result.stderr).toContain("workspace that keeps its evidence");
  });

  // The stand-in kubectl is a shell script, which Windows cannot start by that name.
  it.skipIf(process.platform === "win32")(
    "keeps the evidence in the workspace when it runs from another folder",
    () => {
      const result = runCommand({
        kubectl: 'case "$1" in get) cat pods.json ;; cp) for last; do :; done; cp evidence.json "$last" ;; esac',
      });

      expect(result).toMatchObject({ status: 0, stderr: "" });
      expect(result.calls()).toBe("get\nexec\nexec\ncp\n");
      expect(JSON.parse(readFileSync(bindingPath(), "utf8"))).toMatchObject({
        releaseCommit,
        imageDigest,
        podName: "api-1",
      });
      expect(existsSync(join(root, "seeder", "artifacts"))).toBe(false);
    },
  );

  it.skipIf(process.platform === "win32")("stops at the first kubectl command that exits non-zero", () => {
    const result = runCommand({ kubectl: 'if [ "$1" = get ]; then cat pods.json; else exit 7; fi' });

    expect(result.status).toBe(1);
    expect(result.stderr).toContain("kubectl exec failed (exit 7).");
    expect(result.calls()).toBe("get\nexec\n");
    expect(existsSync(bindingPath())).toBe(false);
  });
});
