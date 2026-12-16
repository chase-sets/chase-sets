import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { hostedPrFiles, runStaticChecks } from "./check-static.mjs";
import { buildMinimalProcessEnvironment } from "./lib/process.mjs";
import { readJson, repoRoot } from "./lib/repo.mjs";

describe("static check entrypoint", () => {
  it("keeps the no-argument local default on the canonical full gate", () => {
    const run = vi.fn(() => 9);
    const acquire = vi.fn();
    expect(runStaticChecks([], { run, acquire })).toBe(9);
    expect(acquire).toHaveBeenCalledExactlyOnceWith("repository-gate");
    expect(run).toHaveBeenCalledExactlyOnceWith(["run", "verify:static"]);
    expect(acquire.mock.invocationCallOrder[0]).toBeLessThan(run.mock.invocationCallOrder[0]);
  });

  it("runs the actual source commands in order, omitting only the final script battery", () => {
    const run = vi.fn(() => 0);
    const pkg = readJson(path.join(repoRoot, "package.json"));
    const commands = pkg.scripts["verify:static"].split(" && ");
    expect(commands.pop()).toBe("pnpm run test:scripts");
    expect(runStaticChecks(["--", "--checks-only"], { run, acquire: vi.fn(), env: {} })).toBe(0);
    expect(run.mock.calls).toEqual(commands.map((command) => [command.split(" ").slice(1)]));
  });

  it.each([
    ["pull_request", ["bounded-contexts/catalog/context.json"], true],
    ["pull_request", ["README.md", "scripts/check-structure/run.mjs"], false],
    ["pull_request", ["scripts/check-structure/brand-foil-sites.mjs"], false],
    ["pull_request", ["pnpm-lock.yaml"], false],
    ["pull_request", ["package.json"], false],
    ["pull_request", ["scripts/check-static.mjs"], false],
    ["pull_request", ["scripts/verify-static-surfaces.mjs"], false],
    ["pull_request", [".gitignore"], false],
    ["pull_request", ["scripts/.gitattributes"], false],
    ["pull_request", ["scripts/opaque-violation.data"], false],
    ["pull_request", [], false],
    ["merge_group", ["README.md"], false],
    ["push", ["README.md"], false],
  ])("keeps the structure scan and scopes only the extra mutation proof on %s %j", (event, files, aggregateOnly) => {
    const run = vi.fn(() => 0);
    const readPrFiles = vi.fn(() => files);
    const env = { GITHUB_ACTIONS: "true", GITHUB_EVENT_NAME: event, GITHUB_JOB: "static-source" };
    expect(runStaticChecks(["--checks-only"], { run, acquire: vi.fn(), env, readPrFiles })).toBe(0);
    const chain = readJson(path.join(repoRoot, "package.json")).scripts["verify:static"].split(" && ").slice(0, -1);
    expect(run.mock.calls).toEqual(
      chain.map((command) => [
        aggregateOnly && command === "pnpm run check:structure"
          ? ["exec", "node", "./scripts/check-structure.mjs"]
          : command.split(" ").slice(1),
      ]),
    );
    expect(readPrFiles).toHaveBeenCalledTimes(event === "pull_request" ? 1 : 0);
  });

  it("uses the first parent of the exact PR merge and sees both sides of a rename", () => {
    const root = mkdtempSync(path.join(tmpdir(), "static-merge-"));
    const git = (...args) =>
      execFileSync("git", ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", ...args], {
        cwd: root,
        encoding: "utf8",
        windowsHide: true,
      }).trim();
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
        GITHUB_SHA: git("rev-parse", "HEAD"),
        GITHUB_REF: "refs/pull/1/merge",
        CHANGED_FILES_JSON: '["unrelated.md"]',
      };
      expect(hostedPrFiles(env, root)).toEqual([input, "unrelated.md"]);
      expect(hostedPrFiles({ ...env, GITHUB_SHA: git("rev-parse", "HEAD^2") }, root)).toEqual([]);
      expect(hostedPrFiles({ ...env, GITHUB_REF: "refs/heads/main" }, root)).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("retains the full command if the structure chain gains a new step", () => {
    const pkg = readJson(path.join(repoRoot, "package.json"));
    pkg.scripts["check:structure"] += " && node extra.mjs";
    const run = vi.fn(() => 0);
    const env = { GITHUB_ACTIONS: "true", GITHUB_EVENT_NAME: "pull_request", GITHUB_JOB: "static-source" };
    runStaticChecks(["--checks-only"], {
      run,
      acquire: vi.fn(),
      env,
      loadPackage: () => pkg,
      readPrFiles: () => ["README.md"],
    });
    expect(run).toHaveBeenCalledWith(["run", "check:structure"]);
  });

  it("refuses before loading the body or spawning a command", () => {
    const loadPackage = vi.fn();
    const run = vi.fn();
    const acquire = vi.fn(() => {
      throw new Error("synthetic admission refusal");
    });
    expect(() => runStaticChecks(["--checks-only"], { acquire, loadPackage, run })).toThrow(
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

  it("preserves a failed check status and does not run later checks", () => {
    const run = vi.fn().mockReturnValueOnce(0).mockReturnValueOnce(73);
    expect(runStaticChecks(["--checks-only"], { run, acquire: vi.fn(), env: {} })).toBe(73);
    expect(run).toHaveBeenCalledTimes(2);
  });

  it.each([
    "pnpm run format:check",
    "pnpm run test:scripts && pnpm run test:scripts",
    'pnpm run format:check -- "quoted value" && pnpm run test:scripts',
  ])("rejects an unexpected chain before it starts: %s", (chain) => {
    const run = vi.fn();
    const loadPackage = () => ({ scripts: { "verify:static": chain } });
    expect(() => runStaticChecks(["--checks-only"], { run, loadPackage, acquire: vi.fn() })).toThrow();
    expect(run).not.toHaveBeenCalled();
  });
});
