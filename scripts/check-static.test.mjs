import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { runStaticChecks } from "./check-static.mjs";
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
    expect(runStaticChecks(["--", "--checks-only"], { run, acquire: vi.fn() })).toBe(0);
    expect(run.mock.calls).toEqual(commands.map((command) => [command.split(" ").slice(1)]));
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

  it("preserves a failed check status and does not run later checks", () => {
    const run = vi.fn().mockReturnValueOnce(0).mockReturnValueOnce(73);
    expect(runStaticChecks(["--checks-only"], { run, acquire: vi.fn() })).toBe(73);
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
