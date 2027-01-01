import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { parse } from "yaml";
import { activateStagingRelease } from "./activate-staging-release.mjs";
import { gitListingOptions } from "./lib/git-listing.mjs";

const script = "scripts/activate-staging-release.mjs";
const stepName = "Activate immutable release before staging mutation";
const job = parse(readFileSync(".github/workflows/platform-production.yml", "utf8")).jobs["deploy-staging"];
const step = job.steps.find(({ name }) => name === stepName);
const digest = (digit) => `sha256:${digit.repeat(64)}`;
const prefix = "registry.digitalocean.com/chase-sets/chase-sets-corten";

let directory;
let workspace;
// main moved on after `release`; `removed` is a commit that main does not contain; `tip` holds the script.
const commits = {};

const git = (cwd, ...args) =>
  execFileSync("git", ["-c", "user.name=test", "-c", "user.email=test@example.com", ...args], {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  }).trim();

function commit(cwd, message) {
  git(cwd, "add", "--all");
  git(cwd, "commit", "--allow-empty", "--no-gpg-sign", "-m", message);
  return git(cwd, "rev-parse", "HEAD");
}

beforeAll(() => {
  directory = mkdtempSync(join(tmpdir(), "staging-activation-"));
  const origin = join(directory, "origin");
  workspace = join(directory, "workspace");
  mkdirSync(join(origin, "scripts"), { recursive: true });
  git(origin, "init", "--quiet", "--initial-branch=main");
  commits.release = commit(origin, "release");
  git(directory, "clone", "--quiet", "origin", "workspace");
  git(workspace, "checkout", "--quiet", "-b", "removed");
  commits.removed = commit(workspace, "removed");
  copyFileSync(script, join(origin, script));
  commits.tip = commit(origin, "tip");
  // Tags may share the branch's name; only the branch is main.
  git(origin, "tag", "main", commits.release);
  git(workspace, "tag", "origin/main", commits.release);
});

afterAll(() => rmSync(directory, { recursive: true, force: true }));

const candidate = (overrides = {}) => {
  const release = overrides.RELEASE_COMMIT ?? commits.release;
  return {
    RELEASE_COMMIT: release,
    RELEASE_IMAGE_DIGEST: digest("a"),
    CORTEN_ADMIN_IMAGE: `${prefix}-admin:${release}@${digest("b")}`,
    CORTEN_MARKETPLACE_IMAGE: `${prefix}-marketplace:${release}@${digest("c")}`,
    CORTEN_PUBLIC_IMAGE: `${prefix}-public:${release}@${digest("d")}`,
    RECOVERY_PLATFORM_DIGEST: "",
    RECOVERY_ADMIN_DIGEST: "",
    RECOVERY_MARKETPLACE_DIGEST: "",
    RECOVERY_PUBLIC_DIGEST: "",
    STAGING_RECOVERY_ONLY: "false",
    AUTOMATIC_RELEASE: "true",
    AGENT_GRANT_REVOCATION_ACTIVATION: "none",
    ...overrides,
  };
};
const activate = (overrides, options) => activateStagingRelease(candidate(overrides), { root: workspace, ...options });
const noGit = () => {
  throw new Error("must not ask Git");
};

describe("staging release activation", () => {
  it.each(["none", "staging", "production"])("activates a release main still contains (%s)", (selection) => {
    const now = new Date("2026-12-26T10:11:12.345Z");
    const result = activate({ AGENT_GRANT_REVOCATION_ACTIVATION: selection }, { now });
    expect(result).toEqual({
      outputs: {
        superseded: "false",
        latest_main: commits.tip,
        active_release_commit: commits.release,
        active_image_digest: digest("a"),
        activated_at: "2026-12-26T10:11:12Z",
      },
      environment: {},
      message: expect.stringContaining("Activated immutable release"),
    });
  });

  it("activates the tip of main itself", () => {
    expect(activate({ RELEASE_COMMIT: commits.tip }).outputs.active_release_commit).toBe(commits.tip);
  });

  it("skips the deploy of a commit main no longer contains", () => {
    expect(activate({ RELEASE_COMMIT: commits.removed })).toEqual({
      outputs: { superseded: "true", latest_main: commits.tip },
      environment: { SHOULD_DEPLOY: "false" },
      message: expect.stringContaining("superseded"),
    });
  });

  it.each(["staging", "production", "", undefined])(
    "fails instead of skipping a requested activation (%s)",
    (selection) => {
      expect(() => activate({ RELEASE_COMMIT: commits.removed, AGENT_GRANT_REVOCATION_ACTIVATION: selection })).toThrow(
        /^revocation_activation_not_deployed$/,
      );
    },
  );

  it("does not ask main about a release an operator started", () => {
    const result = activate({ AUTOMATIC_RELEASE: "false", RELEASE_COMMIT: commits.removed }, { git: noGit });
    expect(result.outputs).toMatchObject({ superseded: "false", latest_main: commits.removed });
    expect(result.environment).toEqual({});
  });

  it("refuses when main or the commit cannot be read", () => {
    const refusal = /^Cannot verify candidate/;
    expect(() => activate({ RELEASE_COMMIT: "f".repeat(40) })).toThrow(refusal);
    for (const failing of ["fetch", "rev-parse", "merge-base"]) {
      for (const exit of [128, "ENOENT", "SIGTERM"]) {
        const answers = ([command]) =>
          command === failing ? { exit, stdout: "" } : { exit: 0, stdout: `${commits.tip}\n` };
        expect(() => activate({}, { git: answers }), `${failing} ${exit}`).toThrow(refusal);
      }
    }
  });

  it.each([
    ["RELEASE_IMAGE_DIGEST", "mutable-tag", /no immutable release image digest/],
    ["RELEASE_IMAGE_DIGEST", undefined, /no immutable release image digest/],
    ["RELEASE_COMMIT", "main", /full commit/],
    ["CORTEN_ADMIN_IMAGE", "", /no immutable CORTEN_ADMIN_IMAGE reference/],
    ["CORTEN_MARKETPLACE_IMAGE", `${prefix}-marketplace:latest`, /no immutable CORTEN_MARKETPLACE_IMAGE reference/],
    ["CORTEN_PUBLIC_IMAGE", undefined, /no immutable CORTEN_PUBLIC_IMAGE reference/],
    ["STAGING_RECOVERY_ONLY", undefined, /STAGING_RECOVERY_ONLY must be true or false/],
    ["AUTOMATIC_RELEASE", "", /AUTOMATIC_RELEASE must be true or false/],
  ])("refuses %s=%s before asking Git", (name, value, message) => {
    expect(() => activate({ [name]: value }, { git: noGit })).toThrow(message);
  });

  it("recovers staging only onto the four images of the earlier release", () => {
    const recovery = {
      STAGING_RECOVERY_ONLY: "true",
      AUTOMATIC_RELEASE: "false",
      RECOVERY_PLATFORM_DIGEST: digest("a"),
      RECOVERY_ADMIN_DIGEST: digest("b"),
      RECOVERY_MARKETPLACE_DIGEST: digest("c"),
      RECOVERY_PUBLIC_DIGEST: digest("d"),
    };
    expect(activate(recovery).outputs.active_image_digest).toBe(digest("a"));
    for (const override of [
      { RELEASE_IMAGE_DIGEST: digest("e") },
      { CORTEN_ADMIN_IMAGE: "" },
      { CORTEN_MARKETPLACE_IMAGE: candidate().CORTEN_PUBLIC_IMAGE },
      { CORTEN_PUBLIC_IMAGE: candidate().CORTEN_PUBLIC_IMAGE.replace(commits.release, "f".repeat(40)) },
      { RECOVERY_PLATFORM_DIGEST: "" },
      { RECOVERY_ADMIN_DIGEST: "" },
      { RECOVERY_MARKETPLACE_DIGEST: "" },
      { RECOVERY_PUBLIC_DIGEST: "" },
    ])
      expect(() => activate({ ...recovery, ...override }), JSON.stringify(override)).toThrow(
        /all four prior immutable/,
      );
  });
});

describe("the Deploy Staging step", () => {
  const bash =
    process.platform === "win32"
      ? resolve(execFileSync("git", ["--exec-path"], { encoding: "utf8" }).trim(), "../../../bin/bash.exe")
      : "bash";

  // The workspace is checked out at the release, which is older than the script; the workflow's commit has it.
  function runStep(overrides = {}) {
    // Git Bash's tar needs forward slashes.
    const runner = mkdtempSync(join(directory, "runner-")).replaceAll("\\", "/");
    git(workspace, "fetch", "--quiet", "origin");
    git(workspace, "checkout", "--quiet", "--detach", commits.release);
    expect(existsSync(join(workspace, script))).toBe(false);
    writeFileSync(join(runner, "step.sh"), step.run);
    const result = spawnSync(bash, [join(runner, "step.sh")], {
      cwd: workspace,
      encoding: "utf8",
      env: {
        ...process.env,
        ...candidate(),
        GITHUB_SHA: commits.tip,
        GITHUB_WORKSPACE: workspace,
        GITHUB_OUTPUT: join(runner, "output"),
        GITHUB_ENV: join(runner, "env"),
        RUNNER_TEMP: runner,
        ...overrides,
      },
    });
    const read = (name) => (existsSync(join(runner, name)) ? readFileSync(join(runner, name), "utf8") : "");
    return { status: result.status, stderr: result.stderr, output: read("output"), env: read("env") };
  }

  it("activates an older release with the workflow's own script", () => {
    const result = runStep();
    expect(result.status, result.stderr).toBe(0);
    expect(result.output).toMatch(
      new RegExp(
        `^superseded=false\nlatest_main=${commits.tip}\nactive_release_commit=${commits.release}\n` +
          `active_image_digest=${digest("a")}\nactivated_at=\\d{4}-\\d\\d-\\d\\dT\\d\\d:\\d\\d:\\d\\dZ\n$`,
      ),
    );
    expect(result.env).toBe("");
  });

  it("turns the rest of the job off for a superseded release", () => {
    const result = runStep({ RELEASE_COMMIT: commits.removed });
    expect(result.status, result.stderr).toBe(0);
    expect(result.output).toBe(`superseded=true\nlatest_main=${commits.tip}\n`);
    expect(result.env).toBe("SHOULD_DEPLOY=false\n");
  });

  it.each([
    { RELEASE_IMAGE_DIGEST: "mutable-tag" },
    { RELEASE_COMMIT: "f".repeat(40) },
    // The workflow's commit cannot be read, so there is no script to run.
    { GITHUB_SHA: "f".repeat(40) },
  ])("fails without a decision for %o", (overrides) => {
    const result = runStep(overrides);
    expect(result.status).not.toBe(0);
    expect(result.output + result.env).toBe("");
  });

  it("passes a requested activation and recovery mode on to the script", () => {
    for (const [overrides, refusal] of [
      [
        { RELEASE_COMMIT: commits.removed, AGENT_GRANT_REVOCATION_ACTIVATION: "staging" },
        "revocation_activation_not_deployed",
      ],
      [{ STAGING_RECOVERY_ONLY: "true", AUTOMATIC_RELEASE: "false" }, "all four prior immutable image identities"],
    ]) {
      const result = runStep(overrides);
      expect(result.status, refusal).not.toBe(0);
      expect(result.stderr).toContain(refusal);
      expect(result.output + result.env).toBe("");
    }
  });

  it("gives the script every value it decides on", () => {
    expect(step).toMatchObject({ id: "activate_release", if: "env.SHOULD_DEPLOY != 'false'" });
    expect(job.env.STAGING_RECOVERY_ONLY).toBe("${{ inputs.staging_recovery_only == true && 'true' || 'false' }}");
    expect(step.env).toMatchObject({
      RELEASE_COMMIT: "${{ needs.resolve-release.outputs.release_commit }}",
      RELEASE_IMAGE_DIGEST: "${{ needs.build-image.outputs.platform_image_digest }}",
      RECOVERY_PLATFORM_DIGEST: "${{ needs.resolve-release.outputs.recovery_platform_digest }}",
      AUTOMATIC_RELEASE: "${{ inputs.dispatch_source == 'automatic' && 'true' || 'false' }}",
      AGENT_GRANT_REVOCATION_ACTIVATION: "${{ inputs.agent_grant_revocation_activation }}",
    });
    for (const app of ["admin", "marketplace", "public"]) {
      expect(step.env[`RECOVERY_${app.toUpperCase()}_DIGEST`]).toBe(
        `\${{ needs.resolve-release.outputs.recovery_${app}_digest }}`,
      );
      expect(step.env[`CORTEN_${app.toUpperCase()}_IMAGE`]).toBe(
        `\${{ needs.build-corten-pilot-images.outputs.corten_${app}_image }}`,
      );
    }
  });
});

// SHOULD_DEPLOY turns the rest of Deploy Staging off for a release that has left main. Steps that cannot see it
// set carry no condition on it: every step of Deploy Production, which is another job, and every staging step
// before the one that decides. These are the rules that keep that safe.
function deploySwitchViolations(document) {
  const violations = [];
  const named = (value) => JSON.stringify(value ?? "").includes("SHOULD_DEPLOY");
  const decides = ({ run = "" }) => run.includes(script);
  for (const [jobId, { steps = [], ...settings }] of Object.entries(document.jobs)) {
    const decision = jobId === "deploy-staging" ? steps.findIndex(decides) : -1;
    if (named(settings)) violations.push(`${jobId} names the switch outside its steps`);
    steps.forEach(({ if: condition, ...step }, index) => {
      const label = `${jobId}: ${step.name ?? step.uses}`;
      // Only the deciding script writes it, and only that one step runs the script.
      if (named(step) || (decides(step) && index !== decision)) violations.push(`${label} can write the switch`);
      if (named(condition) && (decision < 0 || index < decision))
        violations.push(`${label} reads a switch nothing set`);
    });
  }
  if (named({ ...document, jobs: undefined })) violations.push("the workflow names the switch outside its jobs");
  return violations;
}

describe("the switch that turns a staging deploy off", () => {
  const workflow = () => parse(readFileSync(".github/workflows/platform-production.yml", "utf8"));

  it("is written by the deciding step alone and read only after it", () => {
    expect(deploySwitchViolations(workflow())).toEqual([]);
    // Scripts and local actions a step could call: none but the deciding script names it.
    const sources = execFileSync(
      "git",
      ["grep", "-l", "SHOULD_DEPLOY", "--", "scripts", ".github/actions", ":!scripts/*.test.mjs"],
      gitListingOptions({ encoding: "utf8" }),
    );
    expect(sources.trim().split("\n")).toEqual([script]);
  });

  it.each([
    [
      "a production step that writes it",
      (jobs) =>
        jobs["deploy-production"].steps.unshift({ name: "Skip", run: 'echo "SHOULD_DEPLOY=false" >> "$GITHUB_ENV"' }),
      ["deploy-production: Skip can write the switch"],
    ],
    [
      "a production step that runs the deciding script",
      (jobs) => jobs["deploy-production"].steps.unshift({ name: "Decide", run: `node ${script}` }),
      ["deploy-production: Decide can write the switch"],
    ],
    [
      "a staging step that writes it before the decision",
      (jobs) => jobs["deploy-staging"].steps.unshift({ name: "Skip", env: { SHOULD_DEPLOY: "false" }, run: "true" }),
      ["deploy-staging: Skip can write the switch"],
    ],
    [
      "a job that sets it for all of its steps",
      (jobs) => (jobs["deploy-production"].env = { ...jobs["deploy-production"].env, SHOULD_DEPLOY: "false" }),
      ["deploy-production names the switch outside its steps"],
    ],
    [
      "a production step that reads it",
      (jobs) => (jobs["deploy-production"].steps[0].if = "env.SHOULD_DEPLOY != 'false'"),
      ["deploy-production: Configure Git defaults reads a switch nothing set"],
    ],
    [
      "a staging step that reads it before the decision",
      (jobs) => (jobs["deploy-staging"].steps[0].if = "env.SHOULD_DEPLOY != 'false'"),
      [`deploy-staging: ${job.steps[0].name ?? job.steps[0].uses} reads a switch nothing set`],
    ],
  ])("refuses %s", (_, change, violations) => {
    const changed = workflow();
    change(changed.jobs);
    expect(deploySwitchViolations(changed)).toEqual(violations);
  });
});
