import { EventEmitter } from "node:events";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parse } from "yaml";
import { gitListingOptions } from "./lib/git-listing.mjs";
import {
  inspectCache,
  installPlaywrightChromium,
  removeCache,
  validateCachePath,
  resolveBrowserCache,
} from "./playwright-chromium-install.mjs";
import { runInstaller } from "./provider-browser-install-timeout.mjs";
import { classifyDeploymentRootCause } from "./platform-deploy-incident.mjs";
import { checkGithubActionsRuntime } from "./check-github-actions-runtime.mjs";
import {
  releaseQualificationScopeRegistry,
  validateReleaseQualificationScopeRegistry,
} from "./release-qualification-scope.mjs";

const directories = [];

const makeCache = () => {
  const root = mkdtempSync(path.join(tmpdir(), "playwright-chromium-install-"));
  directories.push(root);
  return root;
};
const envFor = (cachePath) => ({
  PLAYWRIGHT_BROWSERS_PATH: cachePath,
  PLAYWRIGHT_INSTALL_SITE: "staging-uat",
  PLAYWRIGHT_INSTALL_ATTEMPT: "2",
  GITHUB_RUN_ID: "123",
  GITHUB_RUN_ATTEMPT: "2",
  GH_TOKEN: "PRIVATE_TOKEN",
  PROVIDER_SECRET: "PRIVATE_PROVIDER",
});
const failedAttempt = (terminalOutcome) => async () => ({ status: 1, record: { terminalOutcome } });

afterEach(() => {
  vi.useRealTimers();
  while (directories.length > 0) rmSync(directories.pop(), { recursive: true, force: true });
});

// Real supervisor lifecycle with a fake detached child per attempt and fake time.
function supervisedInstall({
  signalGroupImpl = vi.fn(),
  cancelSignal,
  removeCacheImpl = removeCache,
  site,
  cache = makeCache(),
} = {}) {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-10-27T00:00:00Z"));
  const children = [];
  const spawnImpl = vi.fn(() => {
    const child = Object.assign(new EventEmitter(), {
      pid: 4567 + children.length,
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      send: vi.fn(),
    });
    children.push(child);
    return child;
  });
  const lines = [];
  const startedAt = Date.now();
  const result = installPlaywrightChromium({
    env: {
      ...envFor(cache),
      ...(site === undefined ? {} : { PLAYWRIGHT_INSTALL_SITE: site }),
    },
    cancelSignal,
    now: () => new Date(),
    removeCacheImpl,
    runInstallerImpl: (options) => runInstaller({ ...options, spawnImpl, signalGroupImpl }),
    write: (line) => lines.push(line),
  });
  return {
    cache,
    children,
    elapsedMs: () => Date.now() - startedAt,
    lines,
    result,
    signalGroupImpl,
    spawnImpl,
  };
}

const workflowJob = (file, id) => parse(readFileSync(`.github/workflows/${file}`, "utf8")).jobs[id];
const deployInstallStep = () =>
  workflowJob("platform-production.yml", "deploy-staging").steps.find(
    (step) => step.name === "Install Playwright Chromium for staging critical flows",
  );
const bash =
  process.platform === "win32"
    ? path.resolve(execFileSync("git", ["--exec-path"], { encoding: "utf8" }).trim(), "../../../bin/bash.exe")
    : "bash";

// Execute the workflow shell and real helper, replacing only its underlying installer.
function executeDeployInstall(outcomes) {
  const root = makeCache();
  const callsPath = path.join(root, "calls.jsonl");
  const sleeperPath = path.join(root, "sleeps.txt");
  writeFileSync(callsPath, "");
  writeFileSync(sleeperPath, "");
  const bridge = path.join(root, "installer.mjs");
  writeFileSync(
    bridge,
    `
    import { appendFileSync, readFileSync } from 'node:fs';
    import { installPlaywrightChromium } from ${JSON.stringify(pathToFileURL(path.resolve("scripts/playwright-chromium-install.mjs")).href)};
    const outcomes = ${JSON.stringify(outcomes)};
    let lastOutcome;
    const result = await installPlaywrightChromium({
      env: process.env,
      inspectCacheImpl: () => ({state: 'complete', complete: true, owned: true}),
      removeCacheImpl: () => { if (lastOutcome === 'cleanup-refusal') throw new Error('synthetic refusal'); },
      delayImpl: async () => {},
      runInstallerImpl: async ({timeoutSeconds}) => {
        const count = readFileSync(process.env.PROBE_CALLS, 'utf8').trim().split('\\n').filter(Boolean).length;
        lastOutcome = outcomes[Math.min(count, outcomes.length - 1)];
        appendFileSync(process.env.PROBE_CALLS, JSON.stringify({attempt: process.env.PLAYWRIGHT_INSTALL_ATTEMPT, timeoutSeconds}) + '\\n');
        return {status: lastOutcome === 'success' ? 0 : 1, record: {terminalOutcome: lastOutcome}};
      },
    });
    process.exitCode = result.status;
  `,
  );
  const step = deployInstallStep();
  const quote = (value) => `'${value.replaceAll("'", "'\\''")}'`;
  const invocation = `${quote(process.execPath.replaceAll("\\", "/"))} ${quote(bridge.replaceAll("\\", "/"))}`;
  const run = step.run.replaceAll("node scripts/playwright-chromium-install.mjs", invocation);
  const result = spawnSync(
    bash,
    ["-e", "-o", "pipefail", "-c", `sleep() { printf '%s\\n' "$1" >> "$PROBE_SLEEPS"; }\n${run}`],
    {
      cwd: root,
      env: {
        ...process.env,
        ...step.env,
        PLAYWRIGHT_BROWSERS_PATH: path.join(root, "browser"),
        PROBE_CALLS: callsPath,
        PROBE_SLEEPS: sleeperPath.replaceAll("\\", "/"),
      },
      encoding: "utf8",
    },
  );
  expect(result.error).toBeUndefined();
  const calls = readFileSync(callsPath, "utf8")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
  return {
    ...result,
    calls,
    sleeps: readFileSync(sleeperPath, "utf8").trim(),
    classified: readFileSync(path.join(root, "artifacts/release-health/staging-browser-install.txt"), "utf8"),
    retained: readFileSync(path.join(root, "artifacts/release-health/staging-browser-install-attempts.txt"), "utf8"),
  };
}

const installCommand = "node scripts/playwright-chromium-install.mjs";
const attemptsIn = (step) => (step.run ?? "").split(installCommand).length - 1;
// The installer stops an attempt after 600 seconds and gives it 5 more to end; a retry follows 5 seconds later.
const attemptSeconds = (attempts) => 605 * attempts + 5 * (attempts - 1);

// Tests below add up the whole job for these two, whose browser steps carry no limit of their own.
const usesTimedApart = new Set(["platform-pr.yml/e2e-tests", "platform-production.yml/deploy-staging"]);

function workflowJobs() {
  return readdirSync(".github/workflows")
    .filter((file) => /\.ya?ml$/.test(file))
    .flatMap((file) =>
      Object.entries(parse(readFileSync(`.github/workflows/${file}`, "utf8")).jobs ?? {}).map(([id, job]) => ({
        where: `${file}/${id}`,
        job,
      })),
    );
}

function workflowInstallations() {
  return workflowJobs().flatMap(({ where, job }) =>
    (job.steps ?? []).flatMap((step, at) =>
      attemptsIn(step) > 0 && !step.run.includes("--cache-identity") ? [{ where, job, at }] : [],
    ),
  );
}

function installationProblems({ where, job, at }) {
  const install = job.steps[at];
  const browsers = install.env?.PLAYWRIGHT_BROWSERS_PATH;
  const uses = job.steps.slice(at + 1).filter((step) => step.env?.PLAYWRIGHT_BROWSERS_PATH);
  // A job that first restores main's saved copy seldom downloads, so its limit may end with the one attempt.
  const restoresCopy = job.steps
    .slice(0, at)
    .some((step) => step.run?.includes("--cache-identity") && browsers?.includes(`steps.${step.id}.outputs.path`));
  const needed = restoresCopy ? 600 : attemptSeconds(attemptsIn(install));
  const useSeconds = uses.reduce((total, step) => total + (step["timeout-minutes"] ?? 0) * 60, 0);
  const caches = job.steps.filter(
    (step) => step.uses?.startsWith("actions/cache@") && /playwright/i.test(step.name ?? ""),
  );
  return [
    job["runs-on"] !== "ubuntu-24.04" && "must run on ubuntu-24.04",
    !install.env?.PLAYWRIGHT_INSTALL_SITE && "sets no PLAYWRIGHT_INSTALL_SITE",
    /cache-hit/.test(install.if ?? "") && "must check the browser on a cache hit too",
    install["continue-on-error"] !== undefined && "must not set continue-on-error",
    attemptsIn(install) === 1 &&
      install.run.trim() !== installCommand &&
      "must run the installer alone, or it can hide a failure",
    !((install["timeout-minutes"] ?? 0) * 60 >= needed) && `needs ${needed} seconds for its attempts`,
    !(needed + useSeconds + 55 <= job["timeout-minutes"] * 60) && "job limit is too short for the install and its use",
    !usesTimedApart.has(where) &&
      uses.some((step) => !step["timeout-minutes"]) &&
      "a step uses the browser without a limit",
    (!browsers || uses.some((step) => step.env.PLAYWRIGHT_BROWSERS_PATH !== browsers)) &&
      "install and use must share the same browser path",
    uses.length === 0 && "no later step uses the browser",
    JSON.stringify(job.env ?? {}).includes("runner.temp") && "runner.temp is not available in a job environment",
    caches.some((step) => step.with.path !== browsers) && "cache path differs from the browser path",
    caches.some((step) => /always\(\)|failure\(\)/.test(step.if ?? "")) && "must not cache a failed install",
  ].filter(Boolean);
}

describe("Playwright Chromium installer primitive", () => {
  it.each(["timeout", "partial-download", "incomplete-cache", "cancelled", "cleanup-failure"])(
    "runs one 600-second installer without a retry on %s",
    async (reason) => {
      const runInstallerImpl = vi.fn(failedAttempt(reason));
      const result = await installPlaywrightChromium({
        env: envFor(makeCache()),
        runInstallerImpl,
        write: () => {},
      });
      expect(result).toMatchObject({ status: 1, reason });
      expect(runInstallerImpl).toHaveBeenCalledOnce();
      expect(runInstallerImpl.mock.calls[0][0].timeoutSeconds).toBe(600);
    },
  );

  it.each(["platform-pr-e2e", "platform-pr-corten-public-browser", "platform-production-deploy-staging"])(
    "reports a warm %s refusal in one fixed line without provider output or a retry",
    async (site) => {
      const cache = makeCache();
      mkdirSync(path.join(cache, "chromium-1"));
      writeFileSync(path.join(cache, "chromium-1", "chrome"), "payload");
      const f = supervisedInstall({ site, cache });
      f.children[0].emit("message", { installerStatus: 1 });
      f.children[0].stderr.write("E: Failed to fetch https://private.invalid/pkg.deb  503\n");
      f.children[0].stdout.write("private output\n");
      await vi.advanceTimersByTimeAsync(5_000);
      expect(await f.result).toMatchObject({ status: 1, reason: "refused", cache: "complete" });
      expect(f.lines).toEqual([
        `Playwright Chromium install failed {"site":"${site}","attempt":"2","reason":"refused","cache":"complete"}`,
      ]);
      expect(f.children).toHaveLength(1);
    },
  );

  it("supervisor enforces 600 seconds plus five-second grace without a retry", async () => {
    const f = supervisedInstall();
    await vi.advanceTimersByTimeAsync(599_999);
    expect(f.signalGroupImpl).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(f.signalGroupImpl.mock.calls).toEqual([[4567, "TERM"]]);
    await vi.advanceTimersByTimeAsync(4_999);
    expect(f.signalGroupImpl.mock.calls).toEqual([[4567, "TERM"]]);
    await vi.advanceTimersByTimeAsync(1);
    await expect(f.result).resolves.toMatchObject({ status: 1, reason: "timeout" });
    expect(f.signalGroupImpl.mock.calls).toEqual([
      [4567, "TERM"],
      [4567, "KILL"],
    ]);
    expect(f.spawnImpl).toHaveBeenCalledOnce();
    expect(f.elapsedMs()).toBe(605_000);
  });

  it.each(["timeout", "partial-download", "cache-restore-failure", "incomplete-cache"])(
    "deploy recovers %s with at most two underlying installs and no stale classification",
    (reason) => {
      const result = executeDeployInstall([reason, "success"]);
      expect(result.status, result.stderr).toBe(0);
      expect(result.calls).toEqual([
        { attempt: "1", timeoutSeconds: 600 },
        { attempt: "2", timeoutSeconds: 600 },
      ]);
      expect(result.sleeps).toBe("5");
      expect(result.retained).toContain(`"reason":"${reason}"`);
      expect(result.classified).toBe("");
      expect(
        classifyDeploymentRootCause({ diagnostics: [result.classified, "projection convergence timed out"] })
          .rootCauseCode,
      ).toBe("blocking-staging-verification");
      expect(
        classifyDeploymentRootCause({ diagnostics: [result.classified, "unrecognized probe failure"] }).rootCauseCode,
      ).toBe("unknown");
    },
  );

  it("deploy terminal retry failure stays red with only attempt-2 diagnostic", () => {
    const result = executeDeployInstall(["timeout", "partial-download"]);
    expect(result.status).not.toBe(0);
    expect(result.calls).toEqual([
      { attempt: "1", timeoutSeconds: 600 },
      { attempt: "2", timeoutSeconds: 600 },
    ]);
    expect(result.classified.trim().split("\n")).toHaveLength(1);
    expect(result.classified).toContain('"attempt":"2","reason":"partial-download"');
    expect(classifyDeploymentRootCause({ diagnostics: [result.classified] }).rootCauseCode).toBe(
      "staging-browser-install",
    );
  });

  it.each([
    "cancelled",
    "cleanup-refusal",
    "cleanup-failure",
    "refused",
    "checksum",
    "authority-refusal",
    "start-refusal",
  ])("deploy does not retry terminal %s or swallow its exit", (reason) => {
    const result = executeDeployInstall([reason, "success"]);
    expect(result.status).not.toBe(0);
    expect(result.calls).toEqual([{ attempt: "1", timeoutSeconds: 600 }]);
    expect(result.sleeps).toBe("");
    expect(result.classified).toContain(`"reason":"${reason}"`);
  });

  it("installs Chromium the same way, with time for every attempt, in every workflow", () => {
    // This job stops before a slow install and its full test step both fit. It only repeats synthetic tests on a pull
    // request, so a stopped run costs a rerun and leaves nothing behind.
    const accepted = "platform-pr.yml/catalog-uat-synthetic: job limit is too short for the install and its use";
    const found = workflowInstallations();
    const problems = found.flatMap((each) => installationProblems(each).map((problem) => `${each.where}: ${problem}`));
    expect(problems).toEqual([accepted]);
    const sites = found.map(({ job, at }) => job.steps[at].env.PLAYWRIGHT_INSTALL_SITE);
    expect(sites.filter((site, position) => sites.indexOf(site) !== position)).toEqual([]);
    const raw = workflowJobs().filter(({ job }) =>
      (job.steps ?? []).some((step) => /playwright install/.test(step.run ?? "")),
    );
    expect(raw.map(({ where }) => `${where}: installs a browser without ${installCommand}`)).toEqual([]);
  });

  it.each([
    ["another runner image", ({ job }) => (job["runs-on"] = "ubuntu-latest"), "must run on ubuntu-24.04"],
    ["no site", ({ install }) => delete install.env.PLAYWRIGHT_INSTALL_SITE, "PLAYWRIGHT_INSTALL_SITE"],
    ["a cache-hit skip", ({ install }) => (install.if = "steps.cache.outputs.cache-hit != 'true'"), "cache hit"],
    ["an ignored failure", ({ install }) => (install["continue-on-error"] = true), "continue-on-error"],
    ["a hidden failure", ({ install }) => (install.run += " || true"), "must run the installer alone"],
    ["a use without a limit", ({ use }) => delete use["timeout-minutes"], "uses the browser without a limit"],
    ["no limit", ({ install }) => delete install["timeout-minutes"], "needs 605 seconds"],
    ["a limit below one attempt", ({ install }) => (install["timeout-minutes"] = 10), "needs 605 seconds"],
    ["a job too short for its steps", ({ job }) => (job["timeout-minutes"] = 60), "job limit"],
    [
      "another browser for the tests",
      ({ use }) => (use.env.PLAYWRIGHT_BROWSERS_PATH = "/tmp/other"),
      "same browser path",
    ],
    ["no step that uses the browser", ({ job, use }) => job.steps.splice(job.steps.indexOf(use), 1), "no later step"],
    ["runner.temp in the job environment", ({ job }) => (job.env = { A: "${{ runner.temp }}/a" }), "runner.temp"],
    [
      "a cache of another path",
      ({ job }) => job.steps.push({ name: "Cache Playwright", uses: "actions/cache@v5", with: { path: "/tmp/other" } }),
      "cache path",
    ],
  ])("rejects %s", (_, breakIt, message) => {
    const found = workflowInstallations().find(({ where }) => where.endsWith("/staging-provider-uat"));
    const { job, at } = found;
    const install = job.steps[at];
    const use = job.steps.find((step, position) => position > at && step.env?.PLAYWRIGHT_BROWSERS_PATH);
    expect(installationProblems(found)).toEqual([]);
    breakIt({ job, install, use });
    expect(installationProblems(found)).toEqual([expect.stringContaining(message)]);
  });

  it("leaves a staging release its time after two attempts and reports only the last one", () => {
    const production = workflowJob("platform-production.yml", "deploy-staging");
    const install = production.steps.find((step) => attemptsIn(step) > 0);
    expect(attemptsIn(install)).toBe(2);
    expect(install.run).toContain("staging-browser-install-attempts.txt");
    expect(install.run).toContain('exit "$status"');
    const restOfReleaseSeconds = 9530;
    expect(attemptSeconds(2) + restOfReleaseSeconds + 55).toBeLessThanOrEqual(production["timeout-minutes"] * 60);
    install["timeout-minutes"] = 20;
    const where = "platform-production.yml/deploy-staging";
    expect(installationProblems({ where, job: production, at: production.steps.indexOf(install) })).toEqual([
      "needs 1215 seconds for its attempts",
    ]);
    const classifier = production.steps.find((step) => (step.run ?? "").includes("classify-root-cause"));
    expect(classifier.run).toContain("--diagnostics artifacts/release-health/staging-browser-install.txt");
    expect(classifier.run).not.toContain("staging-browser-install-attempts.txt");
  });

  it("admits advisory evidence only while every later step can still finish", () => {
    const advisory = workflowJob("platform-staging-advisory-evidence.yml", "staging-advisory-evidence");
    const preflightAt = advisory.steps.findIndex((step) => step.id === "advisory_preflight");
    expect(preflightAt).toBeGreaterThanOrEqual(0);
    const admissionMinutes = Number(
      readFileSync("scripts/staging-advisory-evaluator.mjs", "utf8").match(
        /const deadline = startedAt \+ (\d+) \* 60 \* 1000/,
      )?.[1],
    );
    const later = advisory.steps.slice(preflightAt + 1);
    for (const step of later) expect(step["timeout-minutes"], step.name).toBeGreaterThan(0);
    expect(admissionMinutes + later.reduce((total, step) => total + step["timeout-minutes"], 0)).toBeLessThanOrEqual(
      advisory["timeout-minutes"],
    );
  });

  it("installs E2E Chromium inside the unchanged 25-minute required job", () => {
    const workflow = parse(readFileSync(".github/workflows/platform-pr.yml", "utf8"));
    const job = workflow.jobs["e2e-tests"];
    expect(job["timeout-minutes"]).toBe(25);
    expect(job["continue-on-error"]).toBeUndefined();
    const at = job.steps.findIndex((step) => step.name === "Restore Playwright Chromium");
    const [cache, install, suites] = job.steps.slice(at, at + 3);
    expect(cache.with).toEqual({
      path: "${{ steps.e2e-browser-cache.outputs.path }}",
      key: "${{ steps.e2e-browser-cache.outputs.key }}",
    });
    expect(install).toEqual({
      name: "Install Playwright Chromium",
      "timeout-minutes": 10,
      env: {
        PLAYWRIGHT_BROWSERS_PATH: "${{ steps.e2e-browser-cache.outputs.path }}",
        PLAYWRIGHT_INSTALL_SITE: "platform-pr-e2e",
      },
      run: "node scripts/playwright-chromium-install.mjs",
    });
    expect(job["runs-on"]).toBe("ubuntu-24.04");
    expect(install["timeout-minutes"] * 60 + 60 + 780 + 60).toBeLessThanOrEqual(job["timeout-minutes"] * 60);
    expect(suites.name).toBe("Run marketplace e2e suites");
    expect(suites.env.PLAYWRIGHT_BROWSERS_PATH).toBe(install.env.PLAYWRIGHT_BROWSERS_PATH);
    expect(suites.if).toBeUndefined();
    expect(suites["continue-on-error"]).toBeUndefined();
    expect(suites.run.startsWith("set -o pipefail\n")).toBe(true);
    expect(job.steps.some((step) => step.name === "Resolve Playwright Chromium cache")).toBe(true);
    expect(workflow.jobs["pr-required"].needs).toContain("e2e-tests");
    expect(workflow.jobs["pr-required"].steps.map((step) => step.run ?? "").join("\n")).toContain(
      `require_job "E2E Tests" "\${{ needs['e2e-tests'].result }}" "\${{ needs['change-scope'].outputs.e2e_tests_required }}"`,
    );
  });

  it.each(["success", "failure", "cancelled", "skipped", "unknown"])(
    "AC3 forced E2E result %s preserves the real Required shell polarity",
    (outcome) => {
      const run = workflowJob("platform-pr.yml", "pr-required").steps.find(
        (step) => step.name === "Verify required jobs",
      ).run;
      const boundary = run.indexOf('require_job "Known Failure Guard"');
      expect(boundary).toBeGreaterThan(0);
      const shell = `${run.slice(0, boundary)}\nrequire_job "E2E Tests" "${outcome}" "true"\n`;
      const result = spawnSync(bash, ["-e", "-o", "pipefail", "-c", shell], {
        encoding: "utf8",
        env: { PATH: process.env.PATH, SYSTEMROOT: process.env.SYSTEMROOT },
      });
      expect(result.error).toBeUndefined();
      expect(result.status === 0).toBe(outcome === "success");
      if (outcome !== "success")
        expect(result.stderr).toContain(`E2E Tests was required but finished with result '${outcome}'`);
    },
  );

  it.each(["relative/cache", "~/cache", path.parse(process.cwd()).root])(
    "refuses unsafe cache path: %s",
    async (cachePath) => {
      expect(() => validateCachePath(cachePath)).toThrow("invalid-cache-path");
      const lines = [];
      const result = await installPlaywrightChromium({ env: envFor(cachePath), write: (line) => lines.push(line) });
      expect(result).toMatchObject({ status: 1, reason: "invalid-path", cache: "invalid" });
      expect(lines[0]).toContain("Playwright Chromium install failed");
      expect(lines[0]).not.toMatch(/PRIVATE/);
    },
  );

  it("AC1 delegates lifecycle to the shipped supervisor module, not a copied process loop", () => {
    const source = readFileSync("scripts/playwright-chromium-install.mjs", "utf8");
    expect(source).toContain('from "./provider-browser-install-timeout.mjs"');
    expect(source).toContain("runInstaller");
    expect(source).not.toMatch(/signalGroup|superviseInstaller|spawn\s*\(/);
  });

  it("AC2 executes one bounded installer attempt and preserves terminal cancellation", async () => {
    const cache = makeCache();
    const controller = new AbortController();
    let options;
    const runInstallerImpl = vi.fn(async (value) => {
      options = value;
      controller.abort();
      return { status: 1, record: { terminalOutcome: "cancelled" } };
    });
    const result = await installPlaywrightChromium({
      env: envFor(cache),
      cancelSignal: controller.signal,
      runInstallerImpl,
      write: () => {},
    });
    expect(runInstallerImpl).toHaveBeenCalledOnce();
    expect(options).toMatchObject({
      installerArgs: ["exec", "playwright", "install", "chromium"],
      cancelSignal: controller.signal,
    });
    expect(result).toMatchObject({ status: 1, reason: "cancelled" });
  });

  it("AC2 composes the real supervisor with the primitive command, env boundary and release", async () => {
    vi.useFakeTimers();
    const cache = makeCache();
    const child = Object.assign(new EventEmitter(), {
      pid: 4567,
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      send: vi.fn(),
    });
    const spawnImpl = vi.fn(() => child);
    const signalGroupImpl = vi.fn();
    const buildInvocationImpl = vi.fn(() => ({ command: process.execPath, args: ["-e", "process.exit(0)"] }));
    const lines = [];
    const resultPromise = installPlaywrightChromium({
      env: envFor(cache),
      buildInvocationImpl,
      runInstallerImpl: (options) => runInstaller({ ...options, spawnImpl, signalGroupImpl }),
      write: (line) => lines.push(line),
    });
    const spawnArgs = spawnImpl.mock.calls[0][1];
    expect(JSON.parse(Buffer.from(spawnArgs[2], "base64url").toString("utf8"))).toEqual({
      command: process.execPath,
      args: ["-e", "process.exit(0)"],
    });
    expect(spawnImpl.mock.calls[0][2].env).toMatchObject({
      PLAYWRIGHT_BROWSERS_PATH: path.resolve(cache),
      PLAYWRIGHT_INSTALL_SITE: "staging-uat",
      PLAYWRIGHT_INSTALL_ATTEMPT: "2",
    });
    expect(spawnImpl.mock.calls[0][2].env).not.toHaveProperty("GH_TOKEN");
    expect(spawnImpl.mock.calls[0][2].env).not.toHaveProperty("PROVIDER_SECRET");
    mkdirSync(path.join(cache, "chromium-1"), { recursive: true });
    writeFileSync(path.join(cache, "chromium-1", "chrome"), "payload");
    writeFileSync(path.join(cache, "chromium-1", "package.json"), "{}");
    child.emit("message", { installerStatus: 0 });
    expect(child.send).toHaveBeenCalledWith("release");
    child.emit("close", 0);
    await expect(resultPromise).resolves.toMatchObject({ status: 0, reason: "success" });
    expect(lines).toEqual([]);
    expect(signalGroupImpl).not.toHaveBeenCalled();
  });

  it("AC2 emits one primitive terminal line when the supervisor succeeds without a cache payload", async () => {
    vi.useFakeTimers();
    const cache = makeCache();
    const child = Object.assign(new EventEmitter(), {
      pid: 4567,
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      send: vi.fn(),
    });
    const lines = [];
    const resultPromise = installPlaywrightChromium({
      env: envFor(cache),
      runInstallerImpl: (options) => runInstaller({ ...options, spawnImpl: () => child, signalGroupImpl: vi.fn() }),
      write: (line) => lines.push(line),
    });
    child.emit("message", { installerStatus: 0 });
    child.emit("close", 0);
    await expect(resultPromise).resolves.toMatchObject({ status: 1, reason: "incomplete-cache" });
    expect(lines).toEqual([expect.stringContaining('"reason":"incomplete-cache"')]);
    expect(lines[0]).not.toContain("provider-browser-install-timing/v1");
  });

  it("AC2 uses the fake child lifecycle for cancellation, timeout, cleanup refusal and spawn refusal", async () => {
    vi.useFakeTimers();
    const runCase = ({ cancel = false, signalGroupImpl = vi.fn(), emitError = false } = {}) => {
      const cache = makeCache();
      const child = Object.assign(new EventEmitter(), {
        pid: 4567,
        stdout: new PassThrough(),
        stderr: new PassThrough(),
        send: vi.fn(),
      });
      const spawnImpl = vi.fn(() => child);
      const controller = new AbortController();
      const lines = [];
      const resultPromise = installPlaywrightChromium({
        env: envFor(cache),
        cancelSignal: cancel ? controller.signal : undefined,
        runInstallerImpl: (options) => runInstaller({ ...options, spawnImpl, signalGroupImpl }),
        write: (line) => lines.push(line),
      });
      if (emitError) child.emit("error", new Error("synthetic spawn failure"));
      else if (cancel) controller.abort();
      else vi.advanceTimersByTime(600_000);
      return { child, controller, lines, resultPromise, signalGroupImpl, spawnImpl };
    };

    const cancelled = runCase({ cancel: true });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(await cancelled.resultPromise).toMatchObject({ status: 1, reason: "cancelled" });
    expect(cancelled.signalGroupImpl.mock.calls).toEqual([
      [4567, "TERM"],
      [4567, "KILL"],
    ]);
    expect(cancelled.spawnImpl).toHaveBeenCalledOnce();
    expect(cancelled.lines).toHaveLength(1);
    expect(cancelled.lines[0]).not.toContain("provider-browser-install-timing/v1");

    const timedOut = runCase();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(await timedOut.resultPromise).toMatchObject({ status: 1, reason: "timeout" });
    expect(timedOut.signalGroupImpl.mock.calls).toEqual([
      [4567, "TERM"],
      [4567, "KILL"],
    ]);

    const cleanup = runCase({
      signalGroupImpl: vi.fn(() => {
        throw new Error("synthetic cleanup refusal");
      }),
    });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(await cleanup.resultPromise).toMatchObject({ status: 1, reason: "cleanup-failure" });
    expect(cleanup.signalGroupImpl.mock.calls).toEqual([
      [4567, "TERM"],
      [4567, "KILL"],
    ]);

    const refused = runCase({ emitError: true });
    expect(await refused.resultPromise).toMatchObject({ status: 1, reason: "start-refusal" });
    expect(refused.signalGroupImpl).not.toHaveBeenCalled();
    expect(refused.lines).toHaveLength(1);
  });

  it("AC5 refuses invalid environment fields before composition", async () => {
    for (const [key, value] of [
      ["PLAYWRIGHT_INSTALL_SITE", "bad site;x"],
      ["PLAYWRIGHT_INSTALL_ATTEMPT", "bad attempt"],
    ]) {
      const cache = makeCache();
      const runInstallerImpl = vi.fn();
      const lines = [];
      const result = await installPlaywrightChromium({
        env: { ...envFor(cache), [key]: value },
        runInstallerImpl,
        write: (line) => lines.push(line),
      });
      expect(result).toMatchObject({ status: 1, reason: "invalid-environment", cache: "invalid" });
      expect(runInstallerImpl).not.toHaveBeenCalled();
      expect(lines).toEqual([expect.stringContaining('"reason":"invalid-environment"')]);
    }
  });

  it("AC5 propagates the CLI refusal exit and never prints the caller secret", () => {
    const result = spawnSync(process.execPath, ["scripts/playwright-chromium-install.mjs"], {
      cwd: process.cwd(),
      env: {
        PATH: process.env.PATH,
        PLAYWRIGHT_BROWSERS_PATH: "relative/cache",
        GH_TOKEN: "PRIVATE_TOKEN",
      },
      encoding: "utf8",
    });
    expect(result.status).toBe(1);
    expect(`${result.stdout}\n${result.stderr}`).toContain('"reason":"invalid-path"');
    expect(`${result.stdout}\n${result.stderr}`).not.toContain("PRIVATE_TOKEN");
  });

  it("AC3 passes only explicit non-secret child metadata and never relays raw provider output", async () => {
    const cache = makeCache();
    const captured = [];
    const runInstallerImpl = vi.fn(async ({ installerEnv }) => {
      captured.push(installerEnv);
      mkdirSync(path.join(cache, "chromium-1"), { recursive: true });
      writeFileSync(path.join(cache, "chromium-1", "chrome"), "payload");
      writeFileSync(path.join(cache, "chromium-1", "package.json"), "{}");
      return { status: 0, record: { terminalOutcome: "success" } };
    });
    const lines = [];
    const result = await installPlaywrightChromium({
      env: envFor(cache),
      runInstallerImpl,
      write: (line) => lines.push(line),
    });
    expect(result.status).toBe(0);
    expect(captured).toEqual([
      {
        PLAYWRIGHT_BROWSERS_PATH: path.resolve(cache),
        PLAYWRIGHT_INSTALL_SITE: "staging-uat",
        PLAYWRIGHT_INSTALL_ATTEMPT: "2",
      },
    ]);
    expect(lines.join("\n")).not.toMatch(/PRIVATE|provider response|<html>/);
  });

  it("AC4 distinguishes cold, incomplete and recursively unowned caches", () => {
    const cache = makeCache();
    expect(inspectCache(cache).state).toBe("incomplete");
    mkdirSync(path.join(cache, "chromium-1"), { recursive: true });
    writeFileSync(path.join(cache, "chromium-1", "chrome"), "payload");
    writeFileSync(path.join(cache, "chromium-1", "package.json"), "{}");
    expect(inspectCache(cache).state).toBe("complete");
    const stats = new Map([
      [cache, { isDirectory: () => true, isSymbolicLink: () => false, uid: 7 }],
      [path.join(cache, "chromium-1"), { isDirectory: () => true, isSymbolicLink: () => false, uid: 7 }],
      [path.join(cache, "chromium-1", "chrome"), { isDirectory: () => false, isSymbolicLink: () => false, uid: 8 }],
    ]);
    const mismatched = inspectCache(cache, {
      ownerUid: 7,
      lstat: (entry) => stats.get(entry),
      readdir: (entry) => (entry === cache ? ["chromium-1"] : ["chrome"]),
    });
    expect(mismatched).toMatchObject({ state: "mismatched", owned: false });
  });

  it("AC4 removes the incomplete failed tree before cache publication", async () => {
    const cache = makeCache();
    mkdirSync(path.join(cache, "restored", "deps"), { recursive: true });
    writeFileSync(path.join(cache, "restored", "deps", "package.json"), "{}");
    const result = await installPlaywrightChromium({
      env: envFor(cache),
      runInstallerImpl: async () => ({ status: 1, record: { terminalOutcome: "timeout" } }),
      write: () => {},
    });
    expect(result).toMatchObject({ status: 1, reason: "timeout" });
    expect(() => validateCachePath(cache)).not.toThrow();
    expect(inspectCache(cache).state).toBe("cold");
  });

  it("AC5 emits stable refusal diagnostics for authority and cleanup failures", async () => {
    const cache = makeCache();
    const lines = [];
    const authority = await installPlaywrightChromium({
      env: envFor(cache),
      runInstallerImpl: async () => {
        throw new Error("secret exception must not escape");
      },
      write: (line) => lines.push(line),
    });
    expect(authority).toMatchObject({ status: 1, reason: "authority-refusal", cache: "incomplete" });
    const cleanup = await installPlaywrightChromium({
      env: envFor(cache),
      runInstallerImpl: async () => ({ status: 1, record: { terminalOutcome: "refused" } }),
      removeCacheImpl: () => {
        throw new Error("secret cleanup exception");
      },
      write: (line) => lines.push(line),
    });
    expect(cleanup).toMatchObject({ status: 1, reason: "cleanup-refusal" });
    expect(lines.join("\n")).toMatch(/site/);
    expect(lines.join("\n")).not.toMatch(/secret|PRIVATE/);
  });

  it("does not allow the installer to treat a directory-only cache as authority", async () => {
    const cache = makeCache();
    const runInstallerImpl = vi.fn(async () => ({ status: 0, record: { terminalOutcome: "success" } }));
    const result = await installPlaywrightChromium({ env: envFor(cache), runInstallerImpl, write: () => {} });
    expect(runInstallerImpl).toHaveBeenCalledOnce();
    expect(result).toMatchObject({ status: 1, reason: "incomplete-cache" });
  });
});

describe("browser cache identity and retirement", () => {
  it("restores the copy that Deploy Staging saves on main", () => {
    const temp = makeCache();
    const cache = resolveBrowserCache({ RUNNER_TEMP: temp, RUNNER_OS: "Linux" });
    const release = workflowJob("platform-production.yml", "deploy-staging").steps;
    const saved = release.find((step) => step.name === "Cache Playwright Chromium for staging critical flows");
    expect(saved.uses).toMatch(/^actions\/cache@/);
    const version = release.find((step) => step.id === "staging-playwright-chromium");
    expect(version.run).toContain(`version="$(pnpm exec playwright --version | awk '{print $2}')"`);
    const installed = JSON.parse(readFileSync("node_modules/@playwright/test/package.json", "utf8")).version;
    const resolved = (value) =>
      value
        .replace("${{ runner.temp }}", temp)
        .replace("${{ runner.os }}", "Linux")
        .replace("${{ steps.staging-playwright-chromium.outputs.version }}", installed);
    expect(cache.cachePath).toBe(path.resolve(resolved(saved.with.path)));
    expect(cache.key).toBe(resolved(saved.with.key));
  });

  it("never saves a browser copy from a pull request or merge group", () => {
    const { jobs } = parse(readFileSync(".github/workflows/platform-pr.yml", "utf8"));
    const restores = [];
    const identities = [];
    for (const [id, { steps = [] }] of Object.entries(jobs)) {
      const identity = steps.find((step) => (step.run ?? "").includes("--cache-identity"));
      if (identity) identities.push(id);
      for (const step of steps.filter((step) => /^actions\/cache/.test(step.uses ?? ""))) {
        if (
          !/playwright/i.test(JSON.stringify(step)) &&
          step.with.path !== `\${{ steps.${identity?.id}.outputs.path }}`
        )
          continue;
        restores.push(id);
        expect(step.uses, id).toMatch(/^actions\/cache\/restore@/);
        expect(step.with, id).toEqual({
          path: `\${{ steps.${identity.id}.outputs.path }}`,
          key: `\${{ steps.${identity.id}.outputs.key }}`,
        });
        expect(step.if, id).toBeUndefined();
      }
    }
    expect(identities).not.toEqual([]);
    expect(restores).toEqual(identities);
  });

  it("AC4 tracked-inventory/registry/runtime preflight rejects stale diagnostic paths and policy", () => {
    const tracked = execFileSync(
      "git",
      ["ls-files", "--", ".github/workflows"],
      gitListingOptions({ encoding: "utf8" }),
    )
      .trim()
      .split(/\r?\n/)
      .filter((file) => existsSync(file));
    for (const file of tracked)
      expect(releaseQualificationScopeRegistry.workflows[path.basename(file)], file).toBeTruthy();
    expect(validateReleaseQualificationScopeRegistry(releaseQualificationScopeRegistry)).toEqual([]);
    expect(checkGithubActionsRuntime()).toEqual({ passed: true, violations: [] });
    const retired = "playwright-chromium-install-" + "diagnostics";
    expect(Object.keys(releaseQualificationScopeRegistry.workflows).some((name) => name.includes(retired))).toBe(false);
    const retiredPolicy = "diagnostic" + "-retry";
    const references = spawnSync(
      "git",
      [
        "grep",
        "-n",
        "-E",
        `${retired}|${retiredPolicy}`,
        "--",
        ".github/workflows",
        "scripts/playwright-chromium-install.mjs",
        "scripts/playwright-chromium-install.test.mjs",
        "scripts/release-qualification-scope.mjs",
      ],
      { encoding: "utf8" },
    );
    expect(references.stdout.trim()).toBe("");
    expect(references.status).toBe(1);
  });
});
