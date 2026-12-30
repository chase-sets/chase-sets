import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parse } from "yaml";
import { describeProductionOutcome } from "./production-release-outcome.mjs";

const script = "scripts/production-release-outcome.mjs";
const steps = parse(readFileSync(".github/workflows/platform-production.yml", "utf8")).jobs["deploy-production"].steps;
const step = steps.find(({ name }) => name === "Resolve terminal release state");

const commit = "a".repeat(40);
const previous = "b".repeat(40);
const newer = "c".repeat(40);
const digest = `sha256:${"d".repeat(64)}`;
const previousDigest = `sha256:${"e".repeat(64)}`;
const mode = "automatic";
const failed = {
  RELEASE_COMMIT: commit,
  RELEASE_IMAGE_DIGEST: digest,
  RELEASE_STATE_MODE: mode,
  PRODUCTION_MARKER_UPDATED: "false",
  PRODUCTION_ROLLBACK_RESULT: "not-attempted",
  ROLLBACK_TARGET_COMMIT: "",
  ROLLBACK_OBSERVED_DIGEST: "",
};
const promoted = { ...failed, PRODUCTION_MARKER_UPDATED: "true" };
const rolledBack = {
  PRODUCTION_ROLLBACK_RESULT: "success",
  ROLLBACK_TARGET_COMMIT: previous,
  ROLLBACK_OBSERVED_DIGEST: previousDigest,
};
const release = { commit, imageDigest: digest, mode };

describe("production release outcome", () => {
  it.each([
    ["fails without a marker", failed, { type: "failed", ...release }],
    ["is promoted once the marker moved", promoted, { type: "promoted", ...release }],
    [
      "is rolled back to the release now serving, even after the marker moved",
      { ...promoted, ...rolledBack },
      { type: "rolled-back", commit: previous, imageDigest: previousDigest, mode },
    ],
    [
      "stays failed when the rollback did not succeed",
      { ...failed, ...rolledBack, PRODUCTION_ROLLBACK_RESULT: "failure" },
      { type: "failed", ...release },
    ],
  ])("%s", (_name, env, outcome) => {
    expect(describeProductionOutcome(env)).toEqual([{ type: "active", ...release }, outcome]);
  });

  it("names the newest waiting commit and how many it covers", () => {
    expect(
      describeProductionOutcome({ ...promoted, RELEASE_STATE_MODE: "manual" }, { commit: newer, count: 3 }),
    ).toEqual([
      { type: "active", ...release, mode: "manual" },
      { type: "pending", commit: newer, mode: "automatic" },
      { type: "coalesced", commit: newer, count: 3 },
      { type: "promoted", ...release, mode: "manual" },
    ]);
  });

  it("refuses to run without a workspace or an output file", () => {
    const env = { ...process.env, ...failed, GITHUB_OUTPUT: "" };
    for (const args of [[], ["."]]) {
      const { status, stderr } = spawnSync(process.execPath, [script, ...args], { encoding: "utf8", env });
      expect(status).toBe(1);
      expect(stderr).toContain("Usage:");
    }
  });
});

describe("the terminal release state step", () => {
  let root;
  let workspace;
  let output;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "production-outcome-"));
    workspace = join(root, "workspace");
    output = join(root, "output");
    writeFileSync(output, "");
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it("passes on everything the script reads and always runs", () => {
    expect(Object.keys(step.env).sort()).toEqual([...Object.keys(failed), "AUTOMATIC_RELEASE"].sort());
    expect(step.if).toBe("always()");
    expect(steps.find(({ name }) => name === "Write release health summary").env.RELEASE_STATE_TRANSITIONS).toBe(
      "${{ steps.release_state.outputs.transitions }}",
    );
  });

  // Windows tar reads a drive letter as a remote host.
  it.skipIf(process.platform === "win32")("counts the commits an automatic release left waiting on main", () => {
    const origin = join(root, "origin");
    const git = (cwd, ...args) =>
      execFileSync("git", ["-c", "user.name=test", "-c", "user.email=test@example.com", ...args], {
        cwd,
        encoding: "utf8",
      }).trim();
    const save = (message) => {
      git(origin, "add", "--all");
      git(origin, "commit", "--quiet", "--allow-empty", "--no-gpg-sign", "-m", message);
      return git(origin, "rev-parse", "HEAD");
    };
    mkdirSync(join(origin, "scripts"), { recursive: true });
    git(origin, "init", "--quiet", "--initial-branch=main");
    const older = save("release without the script");
    cpSync(resolve(script), join(origin, script));
    const workflowCommit = save("workflow");
    git(root, "clone", "--quiet", origin, workspace);
    // Tags may share the branch's name; only the branch is main.
    git(origin, "tag", "main", older);
    git(workspace, "tag", "origin/main", older);
    git(workspace, "checkout", "--quiet", "--detach", older);
    expect(existsSync(join(workspace, script))).toBe(false);

    const run = (env) => {
      writeFileSync(output, "");
      const result = spawnSync("bash", ["-e", "-c", step.run], {
        cwd: workspace,
        encoding: "utf8",
        env: {
          PATH: process.env.PATH,
          GITHUB_SHA: workflowCommit,
          GITHUB_WORKSPACE: workspace,
          GITHUB_OUTPUT: output,
          RUNNER_TEMP: root,
          ...failed,
          RELEASE_COMMIT: older,
          AUTOMATIC_RELEASE: "true",
          ...env,
        },
      });
      return { ...result, output: readFileSync(output, "utf8") };
    };
    const transitions = ({ status, stderr, output: written }) => {
      expect(status, stderr).toBe(0);
      expect(written).toMatch(/^transitions=\[.*\]\n$/);
      return JSON.parse(written.slice("transitions=".length));
    };

    // The workspace has not seen this commit yet, so the step has to fetch it.
    const latest = save("newer work");
    const waiting = run();
    expect(transitions(waiting).slice(1, -1)).toEqual([
      { type: "pending", commit: latest, mode },
      { type: "coalesced", commit: latest, count: 2 },
    ]);
    expect(waiting.stdout).toContain(
      `Terminal release outcome: failed; pending latest: ${latest}; coalesced commits: 2.`,
    );
    expect(transitions(run({ RELEASE_COMMIT: latest }))).toHaveLength(2);

    // A dispatched release does not look at main at all.
    git(workspace, "remote", "set-url", "origin", join(root, "missing"));
    const dispatched = run({ AUTOMATIC_RELEASE: "false", RELEASE_STATE_MODE: "manual" });
    expect(transitions(dispatched)).toHaveLength(2);
    expect(dispatched.stdout).toContain("pending latest: none; coalesced commits: 0.");

    // An automatic release that cannot read main fails the step and records nothing.
    const unreadable = run();
    expect(unreadable.status).not.toBe(0);
    expect(unreadable.output).toBe("");
  });
});
