#!/usr/bin/env node
import { appendFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
import process from "node:process";

export const RELEASE_LAG_VERSION = "release-lag/v1";
export const RELEASE_LAG_SLO_SECONDS = 30 * 60;

export function buildReleaseLag({
  checkedAt,
  mainSha,
  productionSha,
  mainEpoch,
  productionEpoch,
  driftCommits,
  isAncestor,
  deploymentRequired = true,
  releaseActive = false,
}) {
  if (!/^\b[0-9a-f]{40}\b$/.test(mainSha) || !/^\b[0-9a-f]{40}\b$/.test(productionSha)) {
    throw new Error("release-lag-sha-invalid");
  }
  if (
    !Number.isSafeInteger(mainEpoch) ||
    !Number.isSafeInteger(productionEpoch) ||
    mainEpoch < 0 ||
    productionEpoch < 0
  ) {
    throw new Error("release-lag-time-invalid");
  }
  if (!Number.isSafeInteger(driftCommits) || driftCommits < 0) throw new Error("release-lag-commit-count-invalid");
  if (typeof isAncestor !== "boolean") throw new Error("release-lag-ancestry-invalid");
  if (typeof deploymentRequired !== "boolean") throw new Error("release-lag-deployment-scope-invalid");
  if (typeof releaseActive !== "boolean") throw new Error("release-lag-active-release-invalid");
  const checkedEpoch = Date.parse(checkedAt);
  if (!Number.isFinite(checkedEpoch) || checkedEpoch < 0) throw new Error("release-lag-check-time-invalid");
  const driftSeconds = Math.max(0, mainEpoch - productionEpoch);
  const status = mainSha === productionSha ? "current" : isAncestor ? "lagging" : "diverged";
  const deliveryAgeSeconds = status === "current" ? 0 : Math.max(0, Math.floor(checkedEpoch / 1000) - mainEpoch);
  return {
    schemaVersion: RELEASE_LAG_VERSION,
    checkedAt,
    mainSha,
    productionSha,
    isAncestor,
    driftCommits,
    driftSeconds,
    deliveryAgeSeconds,
    status,
    deploymentRequired,
    releaseActive,
    breach:
      status === "diverged" || (deploymentRequired && !releaseActive && deliveryAgeSeconds > RELEASE_LAG_SLO_SECONDS),
  };
}

function option(name) {
  const index = process.argv.indexOf(name);
  return index === -1 ? undefined : process.argv[index + 1];
}

function normalizeBoolean(value) {
  const normalized = String(value ?? "")
    .trim()
    .toLowerCase();
  if (normalized === "true") return true;
  if (normalized === "false") return false;
  throw new Error("release-lag-deployment-scope-invalid");
}

function git(...args) {
  return execFileSync("git", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  const outPath = option("--out");
  if (!outPath) throw new Error("--out is required");
  const summaryPath = option("--summary");
  const checkedAt = option("--checked-at") ?? new Date().toISOString();
  const mainSha = git("rev-parse", "refs/remotes/origin/main");
  const productionSha = git("rev-parse", "refs/remotes/origin/production");
  const mainEpoch = Number(git("show", "-s", "--format=%ct", mainSha));
  const productionEpoch = Number(git("show", "-s", "--format=%ct", productionSha));
  const deploymentRequired = normalizeBoolean(process.env.RELEASE_DEPLOYMENT_REQUIRED ?? "true");
  const releaseActive = normalizeBoolean(process.env.RELEASE_ACTIVE ?? "false");
  let isAncestor = true;
  try {
    git("merge-base", "--is-ancestor", productionSha, mainSha);
  } catch (error) {
    if (error.status === 1) isAncestor = false;
    else throw error;
  }
  const driftCommits = isAncestor ? Number(git("rev-list", "--count", `${productionSha}..${mainSha}`)) : 0;
  const record = buildReleaseLag({
    checkedAt,
    mainSha,
    productionSha,
    mainEpoch,
    productionEpoch,
    driftCommits,
    isAncestor,
    deploymentRequired,
    releaseActive,
  });
  await mkdir(dirname(outPath), { recursive: true });
  let output = record;
  try {
    const existing = JSON.parse(await readFile(outPath, "utf8"));
    output = { ...existing, releaseLag: record };
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  await writeFile(outPath, `${JSON.stringify(output, null, 2)}\n`);
  if (summaryPath) {
    const line = `### Main to production\n\n- Status: **${record.status}**\n- Main: \`${record.mainSha}\`\n- Production: \`${record.productionSha}\`\n- Commit lag: **${record.driftCommits}**\n- Commit-time drift: **${record.driftSeconds}s**\n- Delivery age: **${record.deliveryAgeSeconds}s**\n- Deployment required: **${record.deploymentRequired ? "yes" : "no"}**\n- Matching release active: **${record.releaseActive ? "yes" : "no"}**\n- SLO breach: **${record.breach ? "yes" : "no"}** (30-minute bound for deployable changes)\n`;
    await appendFile(summaryPath, `\n${line}`);
  }
}
