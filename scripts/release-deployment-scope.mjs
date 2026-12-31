#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { appendFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { classifyChanges, listChangedFiles, toOutputMap } from "./change-scope.mjs";
import { readEnv, readOption } from "./lib/cli-options.mjs";
import { listWorkspacePackages, repoRoot } from "./lib/repo.mjs";

const nonDeployingReleasePaths = new Set([
  "scripts/digitalocean-preview-cleanup-sweep.mjs", // Runs in separate preview cleanup workflows.
  "deployables/platform-api/scripts/check-bootstrap-db-enrollment.mjs", // Runs in test and DB evidence tooling.
]);

// Written only when no release diff can be read: a staging-only recovery, or a push with no base commit.
const forceDeployOutput = {
  deploy: "true",
  exposure_posture_changed: "false",
  exposure_posture_categories: "",
  exposure_posture_categories_json: "[]",
  changed_files_json: "[]",
};

export function parseReleaseDeploymentScopeArgs(argv, env = process.env) {
  return {
    eventName: readOption(argv, "--event-name") ?? readEnv("GITHUB_EVENT_NAME", env),
    releaseCommit: readOption(argv, "--release-commit") ?? readEnv("RELEASE_COMMIT", env),
    forceDeploy: parseBoolean(
      readOption(argv, "--force-deploy") ?? readEnv("FORCE_DEPLOY", env) ?? "false",
      "FORCE_DEPLOY",
    ),
    // False only for a staging-only recovery, which never reaches production or its marker.
    productionBound: parseBoolean(
      readOption(argv, "--production-bound") ?? readEnv("PRODUCTION_BOUND", env) ?? "true",
      "PRODUCTION_BOUND",
    ),
    githubOutputPath: readOption(argv, "--github-output") ?? readEnv("GITHUB_OUTPUT", env),
    changedFilesOutPath: readOption(argv, "--changed-files-out") ?? readEnv("CHANGED_FILES_OUT", env),
    gitPath: readOption(argv, "--git") ?? readEnv("GIT_PATH", env) ?? "git",
  };
}

export function resolveReleaseDeploymentScope(options, dependencies = {}) {
  const exec = dependencies.execFileSync ?? execFileSync;
  const append = dependencies.appendFileSync ?? appendFileSync;
  const writeFile = dependencies.writeFileSync ?? writeFileSync;
  const log = dependencies.log ?? console.log;
  const cwd = dependencies.cwd ?? repoRoot;
  const gitPath = options.gitPath ?? "git";
  const eventName = requireNonEmpty(options.eventName, "event name is required.");
  const releaseCommit = requireNonEmpty(options.releaseCommit, "release commit is required.");

  const forced = eventName === "workflow_dispatch" && options.forceDeploy === true;
  // A forced release that can reach production is scoped from the marker like any other dispatch.
  const productionBound = options.productionBound !== false;
  // Every ordinary Platform Deploy is a dispatch, including automatic promotion.
  // A cached ref or the candidate's parent can hide earlier, coalesced changes.
  const requireMarker = eventName === "workflow_dispatch" && (!options.forceDeploy || productionBound);
  git(exec, gitPath, ["fetch", "origin", "refs/heads/production"], { cwd, ignoreFailure: !requireMarker });

  if (forced && !productionBound) {
    writeOutputs(append, options.githubOutputPath, forceDeployOutput);
    writeChangedFilesFile(writeFile, options.changedFilesOutPath, forceDeployOutput.changed_files_json);
    log(`Staging-only force deployment requested for ${releaseCommit}.`);
    return { deploy: true, reason: "manual-force", baseCommit: null, latestMain: null, output: forceDeployOutput };
  }

  const baseCommit = requireMarker
    ? git(exec, gitPath, ["rev-parse", "--verify", "FETCH_HEAD^{commit}"], { cwd }).stdout.trim()
    : resolveReleaseDiffBase({ exec, gitPath, cwd, releaseCommit });
  if (requireMarker && !/^[a-f0-9]{40}$/.test(baseCommit)) {
    throw new Error("Cannot verify the production marker for release scope.");
  }
  if (forced) {
    // The marker only moves forward. Forcing a commit it does not contain would upgrade production and then be
    // refused at publication, leaving Helm on a release that no later run can capture.
    try {
      exec(gitPath, ["merge-base", "--is-ancestor", baseCommit, releaseCommit], { cwd, encoding: "utf8" });
    } catch (error) {
      // Exit 1 is git's answer "not an ancestor"; anything else decided nothing.
      if (error?.status !== 1) {
        throw new Error("Cannot verify that the forced release contains the production marker.");
      }
      throw new Error(
        `Forced release ${releaseCommit} does not contain the production marker ${baseCommit}. Deploy a commit that descends from the marker (revert on main to go back), or restore an earlier release with the emergency Helm rollback.`,
      );
    }
  }
  if (!baseCommit) {
    writeOutputs(append, options.githubOutputPath, forceDeployOutput);
    writeChangedFilesFile(writeFile, options.changedFilesOutPath, forceDeployOutput.changed_files_json);
    log(`No base commit was available for ${releaseCommit}; deployment is required.`);
    return { deploy: true, reason: "missing-base", baseCommit: null, latestMain: null, output: forceDeployOutput };
  }

  const changedFiles = (dependencies.listChangedFiles ?? listChangedFiles)(baseCommit, releaseCommit, {
    cwd,
    execFileSync: exec,
  });
  const classify = dependencies.classifyChanges ?? classifyChanges;
  const scopeInput = {
    changedFiles,
    workspaces: dependencies.workspaces ?? listWorkspacePackages({ repoRoot: cwd }),
    baseDir: cwd,
  };
  const scope = classify(scopeInput);
  // Keep the full scope for downstream policy; only the application release decision excludes these paths.
  const deploy =
    scope.deployRequired &&
    (!changedFiles.some((file) => nonDeployingReleasePaths.has(file)) ||
      !corroborateChangedFiles(exec, cwd, baseCommit, releaseCommit, changedFiles) ||
      classify({ ...scopeInput, changedFiles: changedFiles.filter((file) => !nonDeployingReleasePaths.has(file)) })
        .deployRequired);
  // Force overrides only the decision to deploy; the changed files still choose the recovery mode and posture.
  const output = { ...toOutputMap(scope), deploy: String(forced || deploy) };
  // The recovery mode reads the text of these same changes.
  writeOutputs(append, options.githubOutputPath, { ...output, release_base_commit: baseCommit });
  writeChangedFilesFile(writeFile, options.changedFilesOutPath, output.changed_files_json);
  log(JSON.stringify(output, null, 2));
  if (forced) log(`Manual force deployment requested for ${releaseCommit}.`);
  return {
    deploy: forced || deploy,
    reason: forced ? "manual-force" : "scoped",
    baseCommit,
    latestMain: null,
    output,
    scope,
  };
}

function corroborateChangedFiles(exec, cwd, baseCommit, releaseCommit, changedFiles) {
  try {
    // Match listChangedFiles' comparison range, but bypass its display-path quoting and trimming.
    const mergeBase = exec("git", ["merge-base", baseCommit, releaseCommit], { cwd, encoding: "utf8" }).trim();
    if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(mergeBase)) return false;
    const paths = exec("git", ["diff", "--no-renames", "--name-only", "-z", `${mergeBase}...${releaseCommit}`], {
      cwd,
      encoding: "buffer",
    });
    return Buffer.isBuffer(paths) && paths.equals(Buffer.from(`${changedFiles.join("\0")}\0`));
  } catch {
    return false;
  }
}

export function resolveReleaseDiffBase({ exec = execFileSync, gitPath = "git", cwd = repoRoot, releaseCommit }) {
  if (remoteRefExists(exec, gitPath, "refs/remotes/origin/production", cwd)) {
    const productionCommit = revParse(exec, gitPath, "refs/remotes/origin/production", cwd);
    return productionCommit;
  }

  return revParse(exec, gitPath, `${releaseCommit}^`, cwd, { ignoreFailure: true });
}

function remoteRefExists(exec, gitPath, ref, cwd) {
  return git(exec, gitPath, ["show-ref", "--verify", "--quiet", ref], { cwd, ignoreFailure: true }).status === 0;
}

function revParse(exec, gitPath, ref, cwd, options = {}) {
  const result = git(exec, gitPath, ["rev-parse", ref], { cwd, ignoreFailure: options.ignoreFailure });
  return result.status === 0 ? result.stdout.trim() : "";
}

function git(exec, gitPath, args, options = {}) {
  try {
    const stdout = exec(gitPath, args, { cwd: options.cwd, encoding: "utf8" });
    return { status: 0, stdout };
  } catch (error) {
    if (options.ignoreFailure) {
      return {
        status: typeof error?.status === "number" ? error.status : 1,
        stdout: error?.stdout ?? "",
      };
    }
    throw error;
  }
}

function writeOutputs(append, outputPath, output) {
  const content = Object.entries(output)
    .map(([key, value]) => `${key}=${value}`)
    .join("\n");
  if (outputPath) {
    append(outputPath, `${content}\n`, "utf8");
  }
}

// The changed-files list can grow past the operating-system per-argument length
// limit, so it is handed to downstream steps through a file rather than an
// inline CLI argument or environment variable (both share that limit).
function writeChangedFilesFile(writeFile, outPath, changedFilesJson) {
  if (outPath) {
    writeFile(outPath, `${changedFilesJson}\n`, "utf8");
  }
}

function requireNonEmpty(value, message) {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new Error(message);
  }
  return value.trim();
}

function parseBoolean(value, name) {
  const normalized = String(value ?? "")
    .trim()
    .toLowerCase();
  if (normalized === "true") {
    return true;
  }
  if (normalized === "false") {
    return false;
  }
  throw new Error(`${name} must be true or false.`);
}

function main(argv) {
  try {
    resolveReleaseDeploymentScope(parseReleaseDeploymentScopeArgs(argv));
    return 0;
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    return 1;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2));
}
