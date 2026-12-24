import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { hostedCandidateFiles, runStaticChecks } from "./check-static.mjs";
import { buildMinimalProcessEnvironment } from "./lib/process.mjs";
import { readJson, repoRoot } from "./lib/repo.mjs";

describe("static check entrypoint", () => {
  it("keeps the no-argument local default on the canonical full gate", async () => {
    const run = vi.fn(() => 9);
    const acquire = vi.fn();
    expect(await runStaticChecks([], { runChain: run, acquire })).toBe(9);
    expect(acquire).toHaveBeenCalledExactlyOnceWith("repository-gate");
    expect(run).toHaveBeenCalledExactlyOnceWith(["run", "verify:static"]);
    expect(acquire.mock.invocationCallOrder[0]).toBeLessThan(run.mock.invocationCallOrder[0]);
  });

  it("runs the actual source commands in order, omitting only the final script battery", async () => {
    const run = vi.fn(() => 0);
    const pkg = readJson(path.join(repoRoot, "package.json"));
    const commands = pkg.scripts["verify:static"].split(" && ");
    expect(commands.pop()).toBe("pnpm run test:scripts");
    expect(await runStaticChecks(["--", "--checks-only"], { run, acquire: vi.fn(), env: {} })).toBe(0);
    expect(run.mock.calls).toEqual(commands.map((command) => [command.split(" ").slice(1)]));
  });

  it.each([
    ["pull_request", ["bounded-contexts/catalog/context.json"], true],
    ["pull_request", ["README.md", "scripts/check-structure/run.mjs"], false],
    ["pull_request", ["scripts/check-structure/brand-foil-sites.mjs"], false],
    ["pull_request", ["scripts/check-structure/managed-postgres-client-policy.mjs"], true],
    ["pull_request", ["scripts/check-structure/managed-postgres-client-policy.test.mjs"], true],
    ["pull_request", ["scripts/check-structure/managed-postgres-writers/example.json"], true],
    ["pull_request", ["scripts/check-structure/managed-postgres-client-policy.mjs.bak"], false],
    ["pull_request", ["scripts/check-structure/managed-postgres-writers.mjs"], false],
    ["pull_request", ["scripts/check-structure/unknown-new-rule.mjs"], false],
    [
      "pull_request",
      ["scripts/check-structure/managed-postgres-client-policy.mjs", "scripts/check-structure/run.mjs"],
      false,
    ],
    ["pull_request", ["pnpm-lock.yaml"], false],
    ["pull_request", ["package.json"], false],
    ["pull_request", ["scripts/check-static.mjs"], false],
    ["pull_request", ["scripts/verify-static-surfaces.mjs"], false],
    ["pull_request", [".gitignore"], false],
    ["pull_request", ["scripts/.gitattributes"], false],
    ["pull_request", ["scripts/opaque-violation.data"], false],
    ["pull_request", [], false],
    ["merge_group", ["scripts/check-structure/managed-postgres-client-policy.mjs"], true],
    ["merge_group", ["README.md"], true],
    ["merge_group", ["README.md", "scripts/check-structure/run.mjs"], false],
    ["merge_group", ["scripts/check-static.mjs"], false],
    ["merge_group", ["pnpm-lock.yaml"], false],
    ["merge_group", [], false],
    ["push", ["README.md"], false],
  ])(
    "keeps the structure scan and scopes only the extra mutation proof on %s %j",
    async (event, files, aggregateOnly) => {
      const run = vi.fn(() => 0);
      const readCandidateFiles = vi.fn(() => files);
      const env = { GITHUB_ACTIONS: "true", GITHUB_EVENT_NAME: event, GITHUB_JOB: "static-source" };
      expect(await runStaticChecks(["--checks-only"], { run, acquire: vi.fn(), env, readCandidateFiles })).toBe(0);
      const chain = readJson(path.join(repoRoot, "package.json")).scripts["verify:static"].split(" && ").slice(0, -1);
      expect(run.mock.calls).toEqual(
        chain.map((command) => [
          aggregateOnly && command === "pnpm run check:structure"
            ? ["exec", "node", "./scripts/check-structure.mjs"]
            : command.split(" ").slice(1),
        ]),
      );
      expect(readCandidateFiles).toHaveBeenCalledTimes(event === "push" ? 0 : 1);
    },
  );

  function gitFixture(prefix) {
    const root = mkdtempSync(path.join(tmpdir(), prefix));
    const git = (...args) =>
      execFileSync("git", ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", ...args], {
        cwd: root,
        encoding: "utf8",
        windowsHide: true,
      }).trim();
    return { root, git };
  }

  it("uses the first parent of the exact PR merge and sees both sides of a rename", () => {
    const { root, git } = gitFixture("static-merge-");
    try {
      git("init", "-q", "-b", "main");
      const input = "scripts/check-structure/rule.mjs";
      mkdirSync(path.dirname(path.join(root, input)), { recursive: true });
      writeFileSync(path.join(root, input), "fixture\n");
      git("add", ".");
      git("commit", "-qm", "base");
      git("update-ref", "refs/remotes/origin/main", "HEAD");
      git("switch", "-qc", "change");
      git("mv", input, "unrelated.md");
      git("commit", "-qm", "move");
      git("switch", "-q", "main");
      git("merge", "--no-ff", "-qm", "synthetic", "change");
      const env = {
        GITHUB_EVENT_NAME: "pull_request",
        GITHUB_SHA: git("rev-parse", "HEAD"),
        GITHUB_REF: "refs/pull/1/merge",
        CHANGED_FILES_JSON: '["unrelated.md"]',
      };
      expect(hostedCandidateFiles(env, root)).toEqual([input, "unrelated.md"]);
      expect(hostedCandidateFiles({ ...env, GITHUB_SHA: git("rev-parse", "HEAD^2") }, root)).toEqual([]);
      expect(hostedCandidateFiles({ ...env, GITHUB_REF: "refs/heads/main" }, root)).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("compares a merge group with main, including the entries queued ahead of it", () => {
    const { root, git } = gitFixture("static-group-");
    const commit = (file) => {
      writeFileSync(path.join(root, file), "fixture\n");
      git("add", ".");
      git("commit", "-qm", file);
    };
    try {
      git("init", "-q", "-b", "main");
      commit("base.md");
      git("update-ref", "refs/remotes/origin/main", "HEAD");
      const env = { GITHUB_EVENT_NAME: "merge_group", GITHUB_REF: "refs/heads/gh-readonly-queue/main/pr-2-fixture" };
      expect(hostedCandidateFiles({ ...env, GITHUB_SHA: git("rev-parse", "HEAD") }, root)).toEqual([]);
      commit("ahead.md");
      commit("own.md");
      env.GITHUB_SHA = git("rev-parse", "HEAD");
      expect(hostedCandidateFiles(env, root)).toEqual(["ahead.md", "own.md"]);
      expect(hostedCandidateFiles({ ...env, GITHUB_SHA: git("rev-parse", "HEAD^") }, root)).toEqual([]);
      expect(hostedCandidateFiles({ ...env, GITHUB_REF: "refs/heads/main" }, root)).toEqual([]);
      expect(hostedCandidateFiles({ ...env, GITHUB_REF: undefined }, root)).toEqual([]);
      git("update-ref", "refs/remotes/origin/main", "HEAD^");
      expect(hostedCandidateFiles(env, root)).toEqual(["own.md"]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("retains the full command if the structure chain gains a new step", async () => {
    const pkg = readJson(path.join(repoRoot, "package.json"));
    pkg.scripts["check:structure"] += " && node extra.mjs";
    const run = vi.fn(() => 0);
    const env = { GITHUB_ACTIONS: "true", GITHUB_EVENT_NAME: "pull_request", GITHUB_JOB: "static-source" };
    await runStaticChecks(["--checks-only"], {
      run,
      acquire: vi.fn(),
      env,
      loadPackage: () => pkg,
      readCandidateFiles: () => ["README.md"],
    });
    expect(run).toHaveBeenCalledWith(["run", "check:structure"]);
  });

  it("refuses before loading the body or spawning a command", async () => {
    const loadPackage = vi.fn();
    const run = vi.fn();
    const acquire = vi.fn(() => {
      throw new Error("synthetic admission refusal");
    });
    await expect(runStaticChecks(["--checks-only"], { acquire, loadPackage, run })).rejects.toThrow(
      "synthetic admission refusal",
    );
    expect(loadPackage).not.toHaveBeenCalled();
    expect(run).not.toHaveBeenCalled();
  });

  it("refuses direct invocations before evaluating dependencies in an uninstalled checkout", () => {
    const fixture = mkdtempSync(path.join(tmpdir(), "check-static-admission-"));
    const checkout = path.join(fixture, "checkout");
    const controller = path.join(fixture, ".orchestrator");
    try {
      mkdirSync(path.join(checkout, "scripts", "lib"), { recursive: true });
      mkdirSync(controller);
      for (const relativePath of [
        "scripts/check-static.mjs",
        "scripts/verify-static-surfaces.mjs",
        "scripts/lib/heavy-slot.mjs",
        "scripts/lib/process.mjs",
        "scripts/lib/repo.mjs",
        "scripts/lib/verify-static-chain.mjs",
      ]) {
        copyFileSync(path.join(repoRoot, relativePath), path.join(checkout, relativePath));
      }
      const marker = "SYNTHETIC_STATIC_BODY_STARTED";
      const pnpm = path.join(fixture, "pnpm-fixture.cjs");
      writeFileSync(pnpm, `console.log("${marker}");\n`);
      writeFileSync(
        path.join(checkout, "package.json"),
        JSON.stringify({ scripts: { "verify:static": "pnpm run synthetic:body && pnpm run test:scripts" } }),
      );
      writeFileSync(path.join(controller, "invoke-heavy-verifier.ps1"), "# Inert fixture.\n");
      writeFileSync(
        path.join(controller, "heavy-slot.cjs"),
        'module.exports = (kind) => { console.error("synthetic refusal: " + kind); process.exit(73); };\n',
      );
      for (const args of [[], ["--", "--checks-only"]]) {
        const run = spawnSync(process.execPath, [path.join(checkout, "scripts", "check-static.mjs"), ...args], {
          cwd: checkout,
          env: buildMinimalProcessEnvironment(process.env, { npm_execpath: pnpm }),
          encoding: "utf8",
          windowsHide: true,
        });
        expect(run.error).toBeUndefined();
        expect(run.status, run.stderr).toBe(73);
        expect(run.stderr.trim()).toBe("synthetic refusal: repository-gate");
        expect(run.stdout).not.toContain(marker);
      }
    } finally {
      rmSync(fixture, { recursive: true, force: true });
    }
  });

  function controlledChecks(count) {
    const names = Array.from({ length: count }, (_, index) => `synthetic:${index}`);
    const scripts = Object.fromEntries(names.map((name) => [name, "node synthetic.mjs"]));
    scripts["verify:static"] = [...names, "test:scripts"].map((name) => `pnpm run ${name}`).join(" && ");
    const pending = new Map();
    const run = vi.fn(([, name]) => new Promise((resolve, reject) => pending.set(name, { resolve, reject })));
    const result = runStaticChecks(["--checks-only"], {
      run,
      loadPackage: () => ({ scripts }),
      acquire: vi.fn(),
      env: {},
    });
    const settle = async (index, method, value) => {
      pending.get(names[index])[method](value);
      await new Promise((resolve) => setImmediate(resolve));
    };
    return { run, result, settle };
  }

  it("runs three checks at a time and starts the next as soon as one passes", async () => {
    const { run, result, settle } = controlledChecks(5);
    expect(run).toHaveBeenCalledTimes(3);
    await settle(1, "resolve", 0);
    expect(run).toHaveBeenCalledTimes(4);
    await settle(3, "resolve", 0);
    expect(run).toHaveBeenCalledTimes(5);
    for (const index of [0, 2, 4]) await settle(index, "resolve", 0);
    expect(await result).toBe(0);
    expect(run).toHaveBeenCalledTimes(5);
  });

  it("starts nothing after a failure, waits for running checks and reports the first failure in order", async () => {
    const { run, result, settle } = controlledChecks(6);
    let settled = false;
    void result.then(() => (settled = true));
    await settle(2, "resolve", 73);
    await settle(1, "resolve", 9);
    expect(settled).toBe(false);
    await settle(0, "resolve", 0);
    expect(await result).toBe(9);
    expect(run).toHaveBeenCalledTimes(3);
  });

  it("fails when a check cannot start, after running checks finish", async () => {
    const { run, result, settle } = controlledChecks(5);
    const refusal = expect(result).rejects.toThrow("synthetic spawn failure");
    await settle(0, "reject", new Error("synthetic spawn failure"));
    await settle(1, "resolve", 0);
    await settle(2, "resolve", 0);
    await refusal;
    expect(run).toHaveBeenCalledTimes(3);
  });

  it.each([
    [0, "Passed: pnpm run synthetic:body"],
    [7, "Failed (exit 7): pnpm run synthetic:body"],
  ])("prints the whole output of a real check and returns its exit %i", (exit, summary) => {
    const root = mkdtempSync(path.join(tmpdir(), "check-static-run-"));
    try {
      mkdirSync(path.join(root, "scripts", "lib"), { recursive: true });
      for (const relativePath of [
        "scripts/check-static.mjs",
        "scripts/lib/heavy-slot.mjs",
        "scripts/lib/process.mjs",
        "scripts/lib/repo.mjs",
        "scripts/lib/verify-static-chain.mjs",
      ])
        copyFileSync(path.join(repoRoot, relativePath), path.join(root, relativePath));
      const pnpm = path.join(root, "pnpm-fixture.cjs");
      writeFileSync(
        pnpm,
        `console.log("out", process.env.GIT_OPTIONAL_LOCKS); console.error("err"); process.exitCode = ${exit};\n`,
      );
      writeFileSync(
        path.join(root, "package.json"),
        JSON.stringify({ scripts: { "verify:static": "pnpm run synthetic:body && pnpm run test:scripts" } }),
      );
      const run = spawnSync(process.execPath, [path.join(root, "scripts", "check-static.mjs"), "--checks-only"], {
        cwd: root,
        env: buildMinimalProcessEnvironment(process.env, { npm_execpath: pnpm, PNPM_HOME: root }),
        encoding: "utf8",
        windowsHide: true,
      });
      expect(run.status, run.stderr).toBe(exit);
      for (const text of ["Started: pnpm run synthetic:body", "out 0", "err", summary])
        expect(run.stdout).toContain(text);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.each([
    "pnpm run format:check",
    "pnpm run test:scripts && pnpm run test:scripts",
    'pnpm run format:check -- "quoted value" && pnpm run test:scripts',
  ])("rejects an unexpected chain before it starts: %s", async (chain) => {
    const run = vi.fn();
    const loadPackage = () => ({ scripts: { "verify:static": chain } });
    await expect(runStaticChecks(["--checks-only"], { run, loadPackage, acquire: vi.fn() })).rejects.toThrow();
    expect(run).not.toHaveBeenCalled();
  });
});
