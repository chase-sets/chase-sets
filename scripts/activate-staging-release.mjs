#!/usr/bin/env node
// The last check before Deploy Staging changes anything: decides whether this commit and its images become the active
// release, or whether the run skips its deploy because main no longer contains the commit. It imports only Node
// built-ins because Platform Deploy extracts this one file from the workflow's commit.
import { spawnSync } from "node:child_process";
import { appendFileSync, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";

const CORTEN_IMAGE_PREFIX = "registry.digitalocean.com/chase-sets/chase-sets-corten";
const CORTEN_APPS = ["ADMIN", "MARKETPLACE", "PUBLIC"];

function runGit(args, cwd) {
  const result = spawnSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] });
  return { exit: result.error?.code ?? result.status ?? result.signal, stdout: result.stdout };
}

function flag(env, name) {
  if (env[name] !== "true" && env[name] !== "false") throw new Error(`${name} must be true or false.`);
  return env[name] === "true";
}

export function activateStagingRelease(env, { git = runGit, root, now = new Date() } = {}) {
  const { RELEASE_COMMIT: commit, RELEASE_IMAGE_DIGEST: digest } = env;
  if (!root || !/^[0-9a-f]{40}$/.test(commit ?? ""))
    throw new Error("Usage: activate-staging-release.mjs <workspace>, with RELEASE_COMMIT set to a full commit.");
  if (!/^sha256:[0-9a-f]{64}$/.test(digest ?? ""))
    throw new Error(`Candidate ${commit} has no immutable release image digest; refusing staging mutation.`);
  if (
    flag(env, "STAGING_RECOVERY_ONLY") &&
    (digest !== env.RECOVERY_PLATFORM_DIGEST ||
      CORTEN_APPS.some(
        (app) =>
          env[`CORTEN_${app}_IMAGE`] !==
          `${CORTEN_IMAGE_PREFIX}-${app.toLowerCase()}:${commit}@${env[`RECOVERY_${app}_DIGEST`]}`,
      ))
  )
    throw new Error("Staging-only recovery requires all four prior immutable image identities before deployment.");
  for (const name of CORTEN_APPS.map((app) => `CORTEN_${app}_IMAGE`)) {
    if (!/@sha256:[0-9a-f]{64}$/.test(env[name] ?? ""))
      throw new Error(`Candidate ${commit} has no immutable ${name} reference; refusing staging mutation.`);
  }

  let latestMain = commit;
  let lineage = "";
  if (flag(env, "AUTOMATIC_RELEASE")) {
    const unverified = () => new Error(`Cannot verify candidate ${commit} against main; refusing staging mutation.`);
    if (git(["fetch", "--quiet", "origin", "refs/heads/main"], root).exit !== 0) throw unverified();
    const tip = git(["rev-parse", "refs/remotes/origin/main"], root);
    if (tip.exit !== 0) throw unverified();
    latestMain = tip.stdout.trim();
    const { exit } = git(["merge-base", "--is-ancestor", commit, latestMain], root);
    if (exit === 1) {
      // A candidate removed from main cannot carry a requested activation.
      if (env.AGENT_GRANT_REVOCATION_ACTIVATION !== "none") throw new Error("revocation_activation_not_deployed");
      return {
        outputs: { superseded: "true", latest_main: latestMain },
        environment: { SHOULD_DEPLOY: "false" },
        message: `Candidate ${commit} is no longer on main's lineage; superseded by ${latestMain} before staging mutation.`,
      };
    }
    if (exit !== 0) throw unverified();
    // Only pending runs coalesce. A running ancestor must make progress even when merges arrive faster than the build
    // and staging setup.
    lineage = `Candidate ${commit} remains on main's lineage; continuing with latest pending ${latestMain}.\n`;
  }
  return {
    outputs: {
      superseded: "false",
      latest_main: latestMain,
      active_release_commit: commit,
      active_image_digest: digest,
      activated_at: `${now.toISOString().slice(0, 19)}Z`,
    },
    environment: {},
    message: `${lineage}Activated immutable release ${commit}@${digest}.`,
  };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === realpathSync(process.argv[1])) {
  try {
    const { outputs, environment, message } = activateStagingRelease(process.env, { root: process.argv[2] });
    const lines = (values) =>
      Object.entries(values)
        .map(([name, value]) => `${name}=${value}\n`)
        .join("");
    appendFileSync(process.env.GITHUB_OUTPUT, lines(outputs));
    appendFileSync(process.env.GITHUB_ENV, lines(environment));
    console.log(message);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
