import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";
import { repoRoot } from "../lib/repo.mjs";
import { cargoLockViolations, staleCargoLocks } from "./cargo-locks.mjs";

const manifest = (name, rest = "") => `[package]\nname = "${name}"\nversion = "0.1.0"\n${rest}`;
const locked = (name, dependencies = []) =>
  `[[package]]\nname = "${name}"\nversion = "0.1.0"\ndependencies = [${dependencies.map((each) => `"${each}"`)}]\n`;
const registry = (name) => `[[package]]\nname = "${name}"\nversion = "1.0.0"\nsource = "registry+https://example"\n`;

// What the check says of a repository, without the command it names.
function stale(contents) {
  const found = staleCargoLocks({ files: Object.keys(contents), read: (file) => contents[file] });
  return found.map((each) => each.split("; write it again")[0]);
}

const host = {
  "host/Cargo.toml": manifest("host", '[dependencies]\nrunner = { path = "../runner" }\n'),
  "host/Cargo.lock": locked("host", ["runner"]) + locked("runner", ["serde"]) + registry("serde"),
  "runner/Cargo.toml": manifest("runner", '[dependencies]\nserde = "1"\n[dev-dependencies]\ntempfile = "3"\n'),
};

describe("Cargo.lock files and the manifests of the crates they hold", () => {
  it("accepts a lock file that names what its crates use, without the tests of the crates it reaches", () => {
    expect(stale(host)).toEqual([]);
  });

  it("names what a crate reached by path has begun to use", () => {
    const runner = manifest("runner", '[dependencies]\nserde = "1"\nreports = { path = "../reports" }\n');
    expect(stale({ ...host, "runner/Cargo.toml": runner, "reports/Cargo.toml": manifest("reports") })).toEqual([
      "host/Cargo.lock: runner lacks reports, lacks reports",
    ]);
  });

  it("names what is no longer used", () => {
    expect(stale({ ...host, "runner/Cargo.toml": manifest("runner") })).toEqual([
      "host/Cargo.lock: runner still has serde",
    ]);
  });

  it("counts an optional dependency only where a feature asks for it", () => {
    const optional =
      '[features]\npostgres = ["dep:reports"]\n[dependencies]\nserde = "1"\nreports = { path = "../reports", optional = true }\n';
    const files = {
      ...host,
      "runner/Cargo.toml": manifest("runner", optional),
      "reports/Cargo.toml": manifest("reports"),
    };
    expect(stale(files)).toEqual([]);
    const asking = '[dependencies]\nrunner = { path = "../runner", features = ["postgres"] }\n';
    expect(stale({ ...files, "host/Cargo.toml": manifest("host", asking) })).toEqual([
      "host/Cargo.lock: runner lacks reports, lacks reports",
    ]);
    // A crate's own lock file holds all its features.
    expect(stale({ ...files, "runner/Cargo.lock": locked("runner", ["serde"]) })).toEqual([
      "runner/Cargo.lock: runner lacks reports, lacks reports",
    ]);
  });

  it("follows a feature that is handed on to another crate", () => {
    const files = {
      ...host,
      "host/Cargo.toml": manifest(
        "host",
        '[features]\npostgres = ["runner/postgres"]\n[dependencies]\nrunner = { path = "../runner" }\n',
      ),
      "runner/Cargo.toml": manifest(
        "runner",
        '[features]\npostgres = ["dep:driver"]\n[dependencies]\nserde = "1"\ndriver = { version = "1", optional = true }\n',
      ),
    };
    expect(stale(files)).toEqual(["host/Cargo.lock: runner lacks driver"]);
  });

  it("reads the members of a workspace, what they inherit and packages under another name", () => {
    const files = {
      "pilot/Cargo.toml":
        '[workspace]\nmembers = ["web"]\n[workspace.dependencies]\nkit = { package = "corten-kit", version = "1" }\nrunner = { path = "../runner" }\n',
      "pilot/web/Cargo.toml": manifest("web", "[dependencies]\nkit.workspace = true\nrunner.workspace = true\n"),
      "runner/Cargo.toml": manifest("runner"),
      "pilot/Cargo.lock": locked("web", ["corten-kit 1.0.0", "runner"]) + locked("runner") + registry("corten-kit"),
    };
    expect(stale(files)).toEqual([]);
    expect(stale({ ...files, "pilot/Cargo.lock": locked("web", ["runner"]) + locked("runner") })).toEqual([
      "pilot/Cargo.lock: web lacks corten-kit",
    ]);
  });

  it("turns on the feature of a dependency's name along with a feature of that dependency", () => {
    const files = {
      "runner/Cargo.toml": manifest(
        "runner",
        '[dependencies]\nreports = { path = "../reports", features = ["postgres"], default-features = false }\n',
      ),
      "runner/Cargo.lock": locked("runner", ["reports"]) + locked("reports", ["driver", "log"]),
      "reports/Cargo.toml": manifest(
        "reports",
        '[features]\npostgres = ["driver/tls"]\ndriver = ["dep:driver", "dep:log"]\n[dependencies]\ndriver = { version = "1", optional = true }\nlog = { version = "1", optional = true }\n',
      ),
    };
    expect(stale(files)).toEqual([]);
  });

  it("names the file it cannot read and still judges the others", () => {
    const files = {
      ...host,
      "runner/Cargo.toml": manifest("runner"),
      "odd/Cargo.toml": manifest("odd", 'description = """\nlong"""\n'),
      "odd/Cargo.lock": locked("odd"),
      "alone/Cargo.lock": locked("alone"),
    };
    const read = (file) => {
      if (files[file] === undefined) throw Object.assign(new Error("absent"), { code: "ENOENT" });
      return files[file];
    };
    expect(staleCargoLocks({ files: Object.keys(files), read })).toEqual([
      expect.stringMatching(/^host\/Cargo\.lock: runner still has serde; write it again with /),
      expect.stringMatching(/^odd\/Cargo\.lock cannot be judged: odd\/Cargo\.toml:\d+: /),
      "alone/Cargo.lock cannot be judged: alone/Cargo.toml is not there",
    ]);
  });

  it("names a crate and a lock file outside the workspace the root declares", () => {
    const reader = "bounded-contexts/shop/reader";
    const picture = "bounded-contexts/catalog/features/source-observations/api/seeding/picture-maker";
    const pilot = "deployables/corten-pilot";
    const tree = (members, changes = {}) => ({
      "Cargo.toml": `[workspace]\nmembers = ${JSON.stringify(members)}\n`,
      "Cargo.lock": members.map((each) => locked(path.posix.basename(each))).join(""),
      [reader + "/Cargo.toml"]: manifest("reader"),
      [picture + "/Cargo.toml"]: manifest("picture-maker", "[profile.dev]\nopt-level = 1\n"),
      [picture + "/Cargo.lock"]: locked("picture-maker"),
      [pilot + "/Cargo.toml"]: '[workspace]\nmembers = ["web"]\n',
      [pilot + "/Cargo.lock"]: locked("web"),
      [pilot + "/web/Cargo.toml"]: manifest("web"),
      ...changes,
    });
    const found = (contents) => {
      const files = Object.keys(contents).filter((file) => contents[file] !== undefined);
      return cargoLockViolations({ files, read: (file) => contents[file] });
    };
    expect(found(tree([reader]))).toEqual([]);
    // Without a Cargo.toml in the root, each crate may have a lock file of its own.
    const unshared = { "Cargo.toml": undefined, "Cargo.lock": undefined, [reader + "/Cargo.lock"]: locked("reader") };
    expect(found(tree([], unshared))).toEqual([]);

    const violations = (members, changes) => found(tree(members, changes));
    expect(violations([])).toEqual([
      expect.stringMatching(/^bounded-contexts\/shop\/reader\/Cargo\.toml: add "bounded-contexts\/shop\/reader" to /),
    ]);
    expect(violations([reader], { [reader + "/Cargo.lock"]: locked("reader") })).toEqual([
      expect.stringMatching(/^bounded-contexts\/shop\/reader\/Cargo\.lock: .*delete this one/),
    ]);
    expect(
      violations([reader], { [reader + "/Cargo.toml"]: manifest("reader", "[profile.dev.package.sha2]\n") }),
    ).toEqual([expect.stringMatching(/^bounded-contexts\/shop\/reader\/Cargo\.toml: cargo ignores \[profile\]/)]);
    expect(violations([reader], { [picture + "/Cargo.lock"]: undefined })).toEqual([
      expect.stringMatching(/picture-maker\/Cargo\.toml: .*which is missing/),
    ]);
    const tool = { "deployables/new/Cargo.toml": manifest("new"), "deployables/new/Cargo.lock": locked("new") };
    expect(violations([reader], tool)).toEqual([
      expect.stringMatching(/^deployables\/new\/Cargo\.toml: only crates under .*`ownLockFiles`/),
      expect.stringMatching(/^deployables\/new\/Cargo\.lock: only crates under .*`ownLockFiles`/),
    ]);
    expect(violations([reader], { "Cargo.toml": "<<<<<<< HEAD\n" })).toContainEqual(
      expect.stringMatching(/^Cargo\.toml:1: /),
    );
    // A crate that cannot be read does not hide what is wrong with the others.
    const other = "infrastructure/other/Cargo.toml";
    const unreadable = violations([], { [other]: "<<<<<<< HEAD\n" });
    expect(unreadable).toContainEqual(expect.stringMatching(/^infrastructure\/other\/Cargo\.toml:1: /));
    expect(unreadable).toContainEqual(expect.stringMatching(/reader\/Cargo\.toml: add /));
    const gone = Object.assign(new Error("gone"), { code: "ENOENT" });
    const contents = tree([reader]);
    const read = (file) => {
      if (file === other) throw gone;
      return contents[file];
    };
    expect(cargoLockViolations({ files: [...Object.keys(contents), other], read })).toContain(other + " is not there");
  });

  it("fails as a command with the lock file and the repair, and passes once it is repaired", () => {
    const root = mkdtempSync(path.join(tmpdir(), "cargo-locks-"));
    try {
      const write = (file, contents) => {
        mkdirSync(path.join(root, path.dirname(file)), { recursive: true });
        writeFileSync(path.join(root, file), contents);
      };
      const check = () =>
        spawnSync(process.execPath, [path.join(repoRoot, "scripts/check-structure/cargo-locks.mjs")], {
          cwd: root,
          encoding: "utf8",
        });
      for (const [file, contents] of Object.entries(host)) write(file, contents);
      execFileSync("git", ["init", "-q"], { cwd: root });
      execFileSync("git", ["add", "."], { cwd: root, stdio: "ignore" });
      expect(check()).toMatchObject({ status: 0, stdout: "", stderr: "" });
      write("host/Cargo.lock", locked("host", ["runner"]) + locked("runner"));
      const found = check();
      expect(found.status).toBe(1);
      expect(found.stdout).toBe(
        "::error title=Cargo.lock::host/Cargo.lock: runner lacks serde; write it again with " +
          "`cargo metadata --format-version 1 --manifest-path host/Cargo.toml` and discard what that prints\n",
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("runs in merge groups before the job that every other check waits for has selected them", () => {
    const workflow = parseYaml(readFileSync(path.join(repoRoot, ".github/workflows/platform-pr.yml"), "utf8"));
    const steps = workflow.jobs["change-scope"].steps;
    const index = steps.findIndex((step) => step.run === "node ./scripts/check-structure/cargo-locks.mjs");
    expect(steps[index].if).toBe("github.event_name == 'merge_group'");
    expect(steps[index]["continue-on-error"]).toBeUndefined();
    expect(index).toBeLessThan(steps.findIndex((step) => step.id === "scope"));
  });
});
