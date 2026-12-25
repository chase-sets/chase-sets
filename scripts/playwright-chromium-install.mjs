import { appendFileSync, existsSync, lstatSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { buildPackageManagerInvocation } from "./lib/process.mjs";
import { INSTALLER_TIMEOUT_SECONDS, runInstaller } from "./provider-browser-install-timeout.mjs";
import { TIMING_RECORD_PREFIX } from "./provider-browser-install-timing.mjs";

// GitHub's ubuntu-24.04 image already has every library and tool Chromium needs. --with-deps only adds fonts and
// package updates there, and a slow Ubuntu mirror can hold that step for ten minutes.
export const PLAYWRIGHT_INSTALL_COMMAND = ["exec", "playwright", "install", "chromium"];
export const PLAYWRIGHT_INSTALL_SITE = "playwright-chromium";

export function resolveE2eCache(env = process.env) {
  const require = createRequire(import.meta.url);
  const playwrightRequire = createRequire(require.resolve("@playwright/test/package.json"));
  const coreRequire = createRequire(playwrightRequire.resolve("playwright/package.json"));
  const coreRoot = path.dirname(coreRequire.resolve("playwright-core/package.json"));
  const manifest = JSON.parse(readFileSync(path.join(coreRoot, "browsers.json"), "utf8"));
  const revisions = manifest.browsers
    .filter((browser) => ["chromium", "chromium-headless-shell", "ffmpeg"].includes(browser.name))
    .map((browser) => browser.revision);
  if (revisions.length !== 3) throw new Error("invalid-browser-manifest");
  const version = JSON.parse(readFileSync(path.join(coreRoot, "package.json"), "utf8")).version;
  const cachePath = validateCachePath(path.join(env.HOME, ".cache", "chase-sets-e2e-playwright"));
  return {
    cachePath,
    key: `e2e-playwright-${env.RUNNER_OS}-${env.RUNNER_ARCH}-${version}-${revisions.join("-")}`,
  };
}

function safeField(value, fallback) {
  return typeof value === "string" && /^[A-Za-z0-9._:-]{1,120}$/.test(value) ? value : fallback;
}

export function validateCachePath(cachePath, pathApi = path) {
  if (
    typeof cachePath !== "string" ||
    cachePath.length === 0 ||
    cachePath.includes("~") ||
    !pathApi.isAbsolute(cachePath)
  ) {
    throw new Error("invalid-cache-path");
  }
  const resolved = pathApi.resolve(cachePath);
  if (resolved === pathApi.parse(resolved).root) throw new Error("invalid-cache-path");
  return resolved;
}

function cacheEntries(root, { lstat = lstatSync, readdir = readdirSync } = {}) {
  const entries = [];
  const visit = (current) => {
    const stat = lstat(current);
    entries.push({ path: current, stat });
    if (!stat.isDirectory()) return;
    for (const name of readdir(current)) visit(path.join(current, name));
  };
  visit(root);
  return entries;
}

export function inspectCache(
  cachePath,
  { exists = existsSync, lstat = lstatSync, readdir = readdirSync, ownerUid = process.getuid?.() } = {},
) {
  if (!exists(cachePath)) return { state: "cold", complete: false, owned: true, manifestCount: 0 };
  let entries;
  try {
    entries = cacheEntries(cachePath, { lstat, readdir });
  } catch {
    return { state: "mismatched", complete: false, owned: false, manifestCount: 0 };
  }
  const owned = entries.every(({ stat }) => {
    if (stat.isSymbolicLink?.()) return false;
    return ownerUid === undefined || stat.uid === undefined || stat.uid === ownerUid;
  });
  const manifestCount = entries.filter(
    ({ path: entryPath, stat }) => !stat.isDirectory() && /(?:^|[\\/])(?:package|pnpm-lock)\.json$/.test(entryPath),
  ).length;
  const payload = entries.some(
    ({ path: entryPath, stat }) => !stat.isDirectory() && /(?:^|[\\/])chrome(?:\.exe)?$/.test(entryPath),
  );
  if (!owned) return { state: "mismatched", complete: false, owned, manifestCount };
  if (!payload) return { state: "incomplete", complete: false, owned, manifestCount };
  return { state: "complete", complete: true, owned, manifestCount };
}

export function removeCache(cachePath, { remove = rmSync, exists = existsSync } = {}) {
  remove(cachePath, { recursive: true, force: true });
  if (exists(cachePath)) throw new Error("cleanup-refusal");
}

function identityFromEnvironment(env) {
  const runId = /^\d{1,20}$/.test(env.GITHUB_RUN_ID ?? "") ? env.GITHUB_RUN_ID : "1";
  const jobId = /^\d{1,20}$/.test(env.GITHUB_JOB_ID ?? "") ? env.GITHUB_JOB_ID : runId;
  const runAttempt = /^\d{1,20}$/.test(env.GITHUB_RUN_ATTEMPT ?? "") ? Number(env.GITHUB_RUN_ATTEMPT) : 1;
  const headSha = /^[a-f0-9]{40}$/.test(env.BOUNDARY_HEAD_SHA ?? "")
    ? env.BOUNDARY_HEAD_SHA
    : /^[a-f0-9]{40}$/.test(env.GITHUB_SHA ?? "")
      ? env.GITHUB_SHA
      : "0".repeat(40);
  return { runId, jobId, runAttempt, headSha };
}

function diagnostic(site, attempt, reason, cache) {
  return `Playwright Chromium install failed ${JSON.stringify({ site, attempt, reason, cache })}`;
}

function refusal({ site, attempt, reason, cache, write }) {
  const line = diagnostic(site, attempt, reason, cache);
  write(line);
  return { status: 1, reason, cache, diagnostic: line };
}

export async function installPlaywrightChromium({
  env = process.env,
  runInstallerImpl = runInstaller,
  inspectCacheImpl = inspectCache,
  removeCacheImpl = removeCache,
  buildInvocationImpl = buildPackageManagerInvocation,
  now,
  cancelSignal,
  write = (line) => console.log(line),
} = {}) {
  const rawSite = env.PLAYWRIGHT_INSTALL_SITE;
  const rawAttempt = env.PLAYWRIGHT_INSTALL_ATTEMPT ?? env.GITHUB_RUN_ATTEMPT;
  if ((rawSite !== undefined && !safeField(rawSite, "")) || (rawAttempt !== undefined && !safeField(rawAttempt, ""))) {
    return refusal({
      site: PLAYWRIGHT_INSTALL_SITE,
      attempt: "1",
      reason: "invalid-environment",
      cache: "invalid",
      write,
    });
  }
  const site = safeField(rawSite, PLAYWRIGHT_INSTALL_SITE);
  const attempt = safeField(rawAttempt, "1");
  let cachePath;
  try {
    cachePath = validateCachePath(env.PLAYWRIGHT_BROWSERS_PATH);
  } catch {
    return refusal({ site, attempt, reason: "invalid-path", cache: "invalid", write });
  }
  const callerEnv = { ...env, INSTALLER_TIMEOUT_SECONDS: String(INSTALLER_TIMEOUT_SECONDS) };
  const cacheBefore = inspectCacheImpl(cachePath);
  const fail = (reason, cache = cacheBefore.state) => refusal({ site, attempt, reason, cache, write });
  if (cancelSignal?.aborted) return fail("cancelled");
  let result;
  try {
    const invocation = buildInvocationImpl(PLAYWRIGHT_INSTALL_COMMAND, { env: callerEnv });
    if (cancelSignal?.aborted) return fail("cancelled");
    result = await runInstallerImpl({
      identity: identityFromEnvironment(callerEnv),
      env: callerEnv,
      installerCommand: invocation.command,
      installerArgs: invocation.args,
      installerEnv: {
        PLAYWRIGHT_BROWSERS_PATH: cachePath,
        PLAYWRIGHT_INSTALL_SITE: site,
        PLAYWRIGHT_INSTALL_ATTEMPT: attempt,
      },
      cacheHit: cacheBefore.state === "complete",
      requireComplete: false,
      cancelSignal,
      timeoutSeconds: INSTALLER_TIMEOUT_SECONDS,
      now,
      write: (line) => {
        if (typeof line !== "string" || !line.startsWith(TIMING_RECORD_PREFIX)) write(line);
      },
    });
  } catch {
    return fail("authority-refusal");
  }
  if (!result) return fail("authority-refusal");
  const cacheAfter = result.status === 0 ? inspectCacheImpl(cachePath) : cacheBefore;
  const outcome = result.record?.terminalOutcome;
  if (["cleanup-failure", "cleanup-refusal"].includes(outcome)) return fail(outcome, cacheAfter.state);
  let reason = result.startRefused === true ? "start-refusal" : (outcome ?? "incomplete-cache");
  if (cancelSignal?.aborted || outcome === "cancelled") reason = "cancelled";
  else if (result.status === 0) {
    if (cacheAfter.complete) return { ...result, reason: "success", cache: cacheAfter.state };
    reason = "incomplete-cache";
  }
  try {
    removeCacheImpl(cachePath);
  } catch {
    return fail("cleanup-refusal", cacheAfter.state);
  }
  return fail(reason, cacheAfter.state);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.argv[2] === "--cache-identity") {
    const cache = resolveE2eCache();
    appendFileSync(process.env.GITHUB_OUTPUT, `path=${cache.cachePath}\nkey=${cache.key}\n`);
  } else {
    const controller = new AbortController();
    const cancel = () => controller.abort();
    process.on("SIGINT", cancel);
    process.on("SIGTERM", cancel);
    try {
      const result = await installPlaywrightChromium({ cancelSignal: controller.signal });
      process.exitCode = result.status;
    } finally {
      process.removeListener("SIGINT", cancel);
      process.removeListener("SIGTERM", cancel);
    }
  }
}
