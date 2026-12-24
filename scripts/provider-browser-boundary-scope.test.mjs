import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { gitListingOptions } from "./lib/git-listing.mjs";
import {
  shouldRunProviderBrowserBoundary,
  touchesProviderBrowserBoundary,
} from "./lib/provider-browser-boundary-scope.mjs";
import { repoRoot } from "./lib/repo.mjs";

const selector = "scripts/lib/provider-browser-boundary-scope.mjs";
const workflow = parse(readFileSync(path.join(repoRoot, ".github/workflows/platform-pr.yml"), "utf8"));
const step = (name) => workflow.jobs.static.steps.find((candidate) => candidate.name === name);

// Repository files reached from the entries through relative imports.
function importClosure(entries) {
  const reached = new Set();
  const pending = [...entries];
  while (pending.length > 0) {
    const file = pending.pop();
    if (reached.has(file)) continue;
    reached.add(file);
    if (!file.endsWith(".mjs")) continue;
    const source = readFileSync(path.join(repoRoot, file), "utf8");
    for (const [, specifier] of source.matchAll(/(?:\bfrom\s+|\bimport\s*\(?\s*)"(\.{1,2}\/[^"]+)"/g)) {
      pending.push(path.posix.join(path.posix.dirname(file), specifier));
    }
  }
  return [...reached].sort();
}

describe("provider browser boundary scope", () => {
  it("selects every file the install, control and cleanup steps run or import", () => {
    const commands = [
      step("Install provider browser boundary").run,
      step("Installed-boundary controls").run,
      step("Remove owned provider browser boundary").run,
    ].join("\n");
    const executed = [...new Set(commands.match(/scripts\/[^\s"]+\.(?:mjs|py|sh)/g))];
    expect(executed.length).toBeGreaterThan(20);
    const reached = importClosure([
      ...executed,
      "vitest.scripts.config.mjs",
      "scripts/lib/tracked-checkout-write-guard.mjs",
    ]);
    expect(reached).toContain("scripts/lib/heavy-slot.mjs");
    expect(reached).toContain("scripts/provider-object-disposition/test-window-browser.mjs");
    expect(reached.filter((file) => !existsSync(path.join(repoRoot, file)))).toEqual([]);
    expect(reached.filter((file) => !touchesProviderBrowserBoundary([file]))).toEqual([]);
  });

  it("selects every boundary source, the toolchain pins, the workflow and the selector", () => {
    const sources = execFileSync(
      "git",
      ["ls-files", "--", "scripts/provider-object-disposition"],
      gitListingOptions({ cwd: repoRoot, encoding: "utf8" }),
    )
      .split(/\r?\n/)
      .filter((file) => file && !file.endsWith(".md"));
    expect(sources.length).toBeGreaterThan(50);
    for (const file of [
      ...sources,
      "package.json",
      "pnpm-lock.yaml",
      "pnpm-workspace.yaml",
      ".npmrc",
      ".github/actions/setup-pnpm-workspace/action.yml",
      ".github/workflows/platform-pr.yml",
      selector,
    ]) {
      expect(shouldRunProviderBrowserBoundary(JSON.stringify(["docs/README.md", file])), file).toBe(true);
    }
  });

  it("skips the controls only for a known list without a boundary input", () => {
    for (const file of [
      "scripts/provider-object-disposition/browser-boundary/README.md",
      "bounded-contexts/payments/index.ts",
      "deployables/corten-pilot/pnpm-lock.yaml",
      "scripts/change-scope.mjs",
      ".github/workflows/platform-production.yml",
    ]) {
      expect(shouldRunProviderBrowserBoundary(JSON.stringify([file])), file).toBe(false);
    }
    for (const unknown of [undefined, "", "nope", "null", "{}", "[]", '[""]', "[1]"]) {
      expect(shouldRunProviderBrowserBoundary(unknown), String(unknown)).toBe(true);
    }
  });

  it("prints the selection the workflow stores and refuses arguments", () => {
    const run = (changedFilesJson, args = []) =>
      spawnSync(process.execPath, [selector, ...args], {
        cwd: repoRoot,
        encoding: "utf8",
        env: { ...process.env, CHANGED_FILES_JSON: changedFilesJson },
      });
    expect(run('["docs/README.md"]').stdout).toBe("false\n");
    expect(run('["pnpm-lock.yaml"]').stdout).toBe("true\n");
    expect(run("").stdout).toBe("true\n");
    const refused = run("[]", ["--image"]);
    expect(refused.status).not.toBe(0);
    expect(refused.stdout).toBe("");
  });

  it("runs the controls unless Change Scope explicitly rules them out, and always cleans up", () => {
    const scope = workflow.jobs["change-scope"];
    expect(scope.outputs.provider_browser_boundary).toBe("${{ steps.provider-browser-boundary.outputs.selected }}");
    const select = scope.steps.find((candidate) => candidate.id === "provider-browser-boundary");
    expect(select.env).toEqual({ CHANGED_FILES_JSON: "${{ steps.scope.outputs.changed_files_json }}" });
    expect(select.if).toBeUndefined();
    expect(select["continue-on-error"]).toBeUndefined();
    expect(select.run.trim().split("\n")).toEqual([
      "set -euo pipefail",
      `selected="$(node ./${selector})"`,
      'echo "selected=$selected" >> "$GITHUB_OUTPUT"',
    ]);
    const selected = "needs['change-scope'].outputs.provider_browser_boundary != 'false'";
    expect(step("Install provider browser boundary").if).toBe(selected);
    expect(step("Installed-boundary controls").if).toBe(selected);
    expect(step("Record unselected installed-boundary controls").if).toBe(selected.replace("!=", "=="));
    expect(step("Remove owned provider browser boundary").if).toBe("always()");
  });
});
