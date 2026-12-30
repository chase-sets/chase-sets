#!/usr/bin/env node
// Proves what a failed production release would be rolled back to: the release the production marker names, its image
// and the Helm revision that serves it. "capture" records that target directly before `Terraform apply`. "check" asks
// the same questions before the restore point and changes nothing. It imports only Node built-ins because Platform Deploy
// extracts this one file from the workflow's commit; the deployment tool comes from the release in the workspace.
import { spawnSync } from "node:child_process";
import { appendFileSync, mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const EVIDENCE = "artifacts/release-health";
const IDENTITY_MISMATCH =
  /does not match captured rollback identity|production marker.*mismatch|rollback identity.*mismatch/i;

/** Runs a command and returns its exit and output. Piped stderr is only returned, never logged. */
function runCommand(command, args, { cwd, stdout = "inherit", stderr = "inherit" }) {
  const result = spawnSync(command, args, {
    cwd,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    stdio: ["ignore", stdout, stderr],
  });
  return {
    exit: result.error?.code ?? result.status ?? result.signal,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
  };
}

/** A refusal whose `receipt` is the reason the incident notice reads. */
function refusal(message, receipt) {
  return Object.assign(new Error(message), { receipt });
}

function required(env, name) {
  if (!env[name]) throw new Error(`${name} is required.`);
  return env[name];
}

function proveRollbackTarget(mode, env, { root, run }) {
  const repository = required(env, "PLATFORM_IMAGE_REPOSITORY");
  const namespace = required(env, "CHASE_SETS_KUBERNETES_NAMESPACE");
  const release = required(env, "CHASE_SETS_HELM_RELEASE");
  const indexPath = join(required(env, "RUNNER_TEMP"), "production-rollback-index.json");
  const output =
    mode === "check"
      ? // A release older than this option ignores it and captures, which can already repair a failed rollback here.
        ["--check-only"]
      : [`--out=${EVIDENCE}/production-rollback-target.json`, `--github-output=${required(env, "GITHUB_OUTPUT")}`];

  const execute = (command, args, options) => {
    const { exit, stdout } = run(command, args, { cwd: root, ...options });
    if (exit !== 0) throw new Error(`${[command, ...args.slice(0, 3)].join(" ")} failed (${exit}).`);
    return stdout.replace(/\n+$/, "");
  };
  const read = (command, args) => execute(command, args, { stdout: "pipe" });

  execute("git", ["fetch", "origin", "refs/heads/production", "--tags"]);
  const commit = read("git", ["rev-parse", "refs/remotes/origin/production"]);
  const releaseTag = read("git", ["tag", "--points-at", commit, "--list", "release-*"]).split("\n").sort().at(-1);
  if (!releaseTag) {
    throw refusal(
      `Production marker ${commit} has no release-* tag; refusing mutation without rollback identity.`,
      "production marker has no release tag",
    );
  }

  const lookup = run("doctl", ["registry", "get", "--format", "Name", "--no-header"], {
    cwd: root,
    stdout: "pipe",
    stderr: "ignore",
  });
  const registry = lookup.stdout.replace(/\s/g, "");
  if (!registry) {
    throw new Error(
      "DigitalOcean Container Registry does not exist; refusing cutover without rollback image evidence.",
    );
  }
  execute("doctl", ["registry", "login", "--expiry-seconds", "3600"]);
  const image = `registry.digitalocean.com/${registry}/${repository}`;
  const inspect = ["buildx", "imagetools", "inspect"];
  const digest = read("docker", [...inspect, `${image}:${releaseTag}`, "--format", "{{.Manifest.Digest}}"]);
  if (!/^sha256:[0-9a-f]{64}$/.test(digest)) {
    throw new Error(
      `Last-known-good release image ${image}:${releaseTag} did not resolve to an immutable sha256 digest.`,
    );
  }
  // The deployment tool hashes this file, so the newline docker adds for display must not reach it.
  writeFileSync(indexPath, read("docker", [...inspect, `${image}@${digest}`, "--raw"]));

  const capture = run(
    "node",
    [
      "./scripts/platform-kubernetes-deployment.mjs",
      "capture-rollback-target",
      `--registry-name=${registry}`,
      `--repository=${repository}`,
      `--tag=${commit}`,
      `--digest=${digest}`,
      `--index-manifest=${indexPath}`,
      "--platform=linux/amd64",
      `--last-known-good-commit=${commit}`,
      `--release-tag=${releaseTag}`,
      `--namespace=${namespace}`,
      `--release=${release}`,
      ...output,
    ],
    { cwd: root, stderr: "pipe" },
  );
  if (capture.exit !== 0) {
    throw IDENTITY_MISMATCH.test(capture.stderr)
      ? refusal("Production rollback target capture refused: rollback identity mismatch.", "rollback identity mismatch")
      : refusal(
          "Production rollback target capture failed; refusing production mutation.",
          "rollback target capture failed",
        );
  }
  // Both hold by now: the image was just resolved, and only a release that passed production's smoke has this tag.
  return {
    image_exists: "true",
    smoke_verified: "true",
    last_known_good_commit: commit,
    rollback_release_tag: releaseTag,
  };
}

export function productionRollbackTarget(mode, env, { root, run = runCommand } = {}) {
  if (!["check", "capture"].includes(mode) || !root) {
    throw new Error("Usage: production-rollback-target.mjs <check|capture> <workspace of the release>");
  }
  mkdirSync(join(root, EVIDENCE), { recursive: true });
  try {
    return proveRollbackTarget(mode, env, { root, run });
  } catch (error) {
    const receipt = {
      schemaVersion: "platform-deploy-step-failure/v1",
      phase: "production-marker",
      message: error.receipt ?? "rollback target capture failed before mutation",
    };
    writeFileSync(join(root, EVIDENCE, "production-rollback-target-failure.json"), `${JSON.stringify(receipt)}\n`);
    throw error;
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === realpathSync(process.argv[1])) {
  try {
    const [mode, root] = process.argv.slice(2);
    const outputs = productionRollbackTarget(mode, process.env, { root });
    if (mode === "capture") {
      const lines = Object.entries(outputs).map(([name, value]) => `${name}=${value}\n`);
      appendFileSync(process.env.GITHUB_OUTPUT, lines.join(""));
    }
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
