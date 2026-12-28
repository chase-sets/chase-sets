import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parse } from "yaml";
import { validateStagingAdvisorySummary } from "./release-health-github-metadata.mjs";

const script = "scripts/staging-advisory-summary.mjs";
const step = parse(readFileSync(".github/workflows/platform-staging-advisory-evidence.yml", "utf8")).jobs[
  "staging-advisory-evidence"
].steps.find(({ id }) => id === "summarize");

const identity = {
  releaseCommit: "a".repeat(40),
  platformImage: `registry.digitalocean.com/chase-sets/chase-sets-platform:${"a".repeat(40)}`,
  platformImageDigest: `sha256:${"b".repeat(64)}`,
};
const inputs = {
  release_commit: identity.releaseCommit,
  platform_image: identity.platformImage,
  platform_image_digest: identity.platformImageDigest,
};
const census = {
  admissionAt: "2026-10-27T00:00:00.000Z",
  publicationAt: "2026-10-27T01:00:00.000Z",
  overlaps: [],
};
const freshReason = "complete staging evidence window contained no staging mutation";
// What the earlier steps leave behind when everything passed.
const passed = {
  advisory_preflight: { outcome: "success", outputs: { admission_outcome: "admitted", error: "" } },
  scenario_seed: { outcome: "success" },
  marketplace_e2e: { outcome: "success" },
  post_window: {
    outcome: "success",
    outputs: {
      freshness_status: "fresh",
      freshness_reason: freshReason,
      error: "",
      window_census: JSON.stringify(census),
      observed_release_commit: identity.releaseCommit,
      observed_platform_image: identity.platformImage,
      observed_platform_image_digest: identity.platformImageDigest,
      observed_superseding_identity: "false",
      publication_at: census.publicationAt,
    },
  },
};
const skipped = { outcome: "skipped", outputs: {} };

// The step's own env, evaluated as GitHub does for its "a || 'default'" expressions.
function stepEnv(steps, dispatched = inputs) {
  const read = (term) => {
    if (/^'[^']*'$/u.test(term)) return term.slice(1, -1);
    const value = term.split(".").reduce((scope, key) => scope?.[key], { inputs: dispatched, steps });
    return value ?? "";
  };
  return Object.fromEntries(
    Object.entries(step.env).map(([name, value]) => {
      const [, expression] = value.match(/^\$\{\{ (.+) \}\}$/u);
      return [name, expression.split(" || ").map(read).find(Boolean) ?? ""];
    }),
  );
}

let root;
let workspace;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "advisory-summary-"));
  workspace = join(root, "workspace");
  mkdirSync(workspace);
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

function seedRecord(text) {
  mkdirSync(join(workspace, "artifacts/staging-advisory-evidence"), { recursive: true });
  writeFileSync(join(workspace, "artifacts/staging-advisory-evidence/scenario-seed.json"), text);
}

const read = (path) => (existsSync(path) ? readFileSync(path, "utf8") : "");

function summarize(steps = passed, { env = {}, command = [process.execPath, script, workspace], cwd } = {}) {
  const [executable, ...args] = command;
  const result = spawnSync(executable, args, {
    cwd,
    encoding: "utf8",
    env: {
      PATH: process.env.PATH,
      SystemRoot: process.env.SystemRoot,
      GITHUB_OUTPUT: join(root, "output"),
      GITHUB_STEP_SUMMARY: join(root, "step-summary"),
      ...stepEnv(steps),
      ...env,
    },
  });
  const evidence = read(join(workspace, "artifacts/staging-advisory-evidence/summary.json"));
  return {
    status: result.status,
    stderr: result.stderr,
    output: read(join(root, "output")),
    report: read(join(root, "step-summary")),
    evidence: evidence && JSON.parse(evidence),
  };
}

const seedOutput = (error) => `scenario_seed_error<<SCENARIO_SEED_ERROR_EOF\n${error}\nSCENARIO_SEED_ERROR_EOF\n`;

describe("staging advisory summary", () => {
  it("records fresh evidence that delivery health accepts", () => {
    const { status, stderr, evidence, output, report } = summarize();
    expect(status, stderr).toBe(0);
    expect(evidence).toEqual({
      schemaVersion: "staging-advisory-evidence/v2",
      checkedAt: expect.stringMatching(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/u),
      ...identity,
      admission: { outcome: "admitted", error: "none captured" },
      freshness: {
        status: "fresh",
        reason: freshReason,
        requested: identity,
        observed: { ...identity, supersedingIdentity: false },
        publicationAt: census.publicationAt,
        windowCensus: census,
      },
      postWindow: { outcome: "success", error: "none captured" },
      scenarioSeed: { outcome: "success" },
      marketplaceE2e: { outcome: "success" },
      failedPhases: [],
    });
    expect(validateStagingAdvisorySummary(evidence)).toEqual([]);
    expect(output).toBe(seedOutput(""));
    expect(report).toBe(`## Staging advisory evidence

| Evidence | Outcome | Promotion impact |
| --- | --- | --- |
| Scenario seed | success | Advisory |
| Marketplace deployed E2E | success | Advisory |

Admission: admitted — none captured
Scenario seed bootstrap error: none captured
Post-window freshness: fresh — ${freshReason}
Observed release: ${identity.releaseCommit}@${identity.platformImageDigest}
Published at (UTC): ${census.publicationAt}

Release: ${identity.releaseCommit}@${identity.platformImageDigest}

Failures remain visible here and through the deduplicated advisory incident; they do not govern production promotion.
`);
  });

  // The evaluator lists the day-after CA reconciliation it found unchanged and still calls the evidence fresh.
  it.each([
    ["accepts fresh evidence that lists a job which changed nothing", [{ unchanged: true }], []],
    ["rejects fresh evidence that lists any other job", [{}], ["staging-summary-invalid"]],
    ["rejects fresh evidence that lists both kinds", [{ unchanged: true }, {}], ["staging-summary-invalid"]],
    ["rejects a job marked with anything but true", [{ unchanged: false }], ["staging-summary-invalid"]],
    [
      "rejects a failed job marked as unchanged",
      [{ unchanged: true, conclusion: "failure" }],
      ["staging-summary-invalid"],
    ],
    [
      "rejects a running job marked as unchanged",
      [{ unchanged: true, status: "in_progress" }],
      ["staging-summary-invalid"],
    ],
  ])("delivery health %s", (_name, marks, problems) => {
    const job = "Reconcile Managed Postgres CA (staging)";
    const entry = { workflow: "platform-production.yml", runId: 2001, job, conclusion: "success", status: "completed" };
    const windowCensus = { ...census, overlaps: marks.map((mark) => ({ ...entry, ...mark })) };
    const { evidence } = summarize(passed, { env: { WINDOW_CENSUS: JSON.stringify(windowCensus) } });
    expect(evidence.freshness.windowCensus).toEqual(windowCensus);
    expect(validateStagingAdvisorySummary(evidence)).toEqual(problems);
  });

  it("still records a run that was refused before it collected anything", () => {
    const { status, stderr, evidence, report } = summarize({
      advisory_preflight: {
        outcome: "failure",
        // What admission saw says nothing about the evidence window, so none of it may appear as the window's result.
        outputs: {
          admission_outcome: "refused",
          error: "staging is busy",
          freshness_status: "stale",
          freshness_reason: "staging is busy",
          observed_release_commit: "c".repeat(40),
          observed_platform_image: "admission-image",
          observed_platform_image_digest: `sha256:${"d".repeat(64)}`,
        },
      },
      scenario_seed: skipped,
      marketplace_e2e: skipped,
      post_window: skipped,
    });
    expect(status, stderr).toBe(0);
    expect(evidence).toMatchObject({
      admission: { outcome: "refused", error: "staging is busy" },
      freshness: {
        status: "unknown",
        reason: "post-window did not complete",
        observed: { releaseCommit: "", platformImage: "", platformImageDigest: "", supersedingIdentity: null },
        publicationAt: "",
        windowCensus: {},
      },
      postWindow: { outcome: "skipped", error: "none captured" },
      failedPhases: ["advisory-preflight", "scenario-seed", "marketplace-e2e"],
    });
    expect(validateStagingAdvisorySummary(evidence)).toEqual([]);
    expect(report).toContain("Admission: refused — staging is busy\n");
    expect(report).toContain("Observed release: unknown@unknown\nPublished at (UTC): unknown\n");
  });

  it("records stale evidence of a superseded release", () => {
    const post = passed.post_window;
    const { evidence } = summarize({
      ...passed,
      marketplace_e2e: { outcome: "failure" },
      post_window: {
        outcome: "failure",
        outputs: {
          ...post.outputs,
          freshness_status: "stale",
          freshness_reason: "superseded",
          error: "superseded",
          observed_superseding_identity: "true",
        },
      },
    });
    expect(evidence).toMatchObject({
      freshness: { status: "stale", reason: "superseded", observed: { supersedingIdentity: true } },
      postWindow: { outcome: "failure", error: "superseded" },
      failedPhases: ["marketplace-e2e"],
    });
    expect(validateStagingAdvisorySummary(evidence)).toEqual([]);
  });

  it("passes the seed's bootstrap error on, but keeps it out of the evidence record", () => {
    const bootstrapError = 'relation "events" does not exist $(id)';
    seedRecord(JSON.stringify({ result: "failure", bootstrapError }));
    const { evidence, output, report } = summarize({ ...passed, scenario_seed: { outcome: "failure" } });
    expect(output).toBe(seedOutput(bootstrapError));
    expect(report).toContain(`Scenario seed bootstrap error: ${bootstrapError}\n`);
    expect(JSON.stringify(evidence)).not.toContain("does not exist");
  });

  it.each([
    ["a seed without an error", '{"result":"success"}'],
    ["a seed whose error could not be read", '{"bootstrapError":null}'],
    ["an empty record", ""],
  ])("reports no seed error for %s", (_name, text) => {
    seedRecord(text);
    const { status, output, report } = summarize();
    expect(status).toBe(0);
    expect(output).toBe(seedOutput(""));
    expect(report).toContain("Scenario seed bootstrap error: none captured\n");
  });

  it.each(["", "--help", "a".repeat(39), `${"a".repeat(40)}\n-e`, `${"a".repeat(40)} `])(
    "writes nothing for the release commit %j",
    (commit) => {
      expect(summarize(passed, { env: { RELEASE_COMMIT: commit } })).toEqual({
        status: 1,
        stderr: "Advisory evidence requires a full release commit SHA.\n",
        output: "",
        report: "",
        evidence: "",
      });
    },
  );

  it("fails without a record when the window census is not readable", () => {
    const { status, evidence, report } = summarize(passed, { env: { WINDOW_CENSUS: "{" } });
    expect({ status, evidence, report }).toEqual({ status: 1, evidence: "", report: "" });
  });

  it("refuses to run without a workspace", () => {
    const { status, stderr } = summarize(passed, { command: [process.execPath, script] });
    expect(status).toBe(1);
    expect(stderr).toContain("Usage:");
  });
});

describe("the advisory's summary step", () => {
  it("runs whatever happened before it", () => {
    expect(step.if).toBe("always()");
  });

  // Windows tar reads a drive letter as a remote host.
  it.skipIf(process.platform === "win32")("uses its own commit's script when the applied release has none", () => {
    const git = (...args) =>
      execFileSync("git", ["-c", "user.name=test", "-c", "user.email=test@example.com", ...args], {
        cwd: workspace,
        encoding: "utf8",
      }).trim();
    git("init", "--quiet", "--initial-branch=main");
    git("commit", "--quiet", "--allow-empty", "--no-gpg-sign", "-m", "applied release");
    const applied = git("rev-parse", "HEAD");
    mkdirSync(join(workspace, "scripts"));
    cpSync(resolve(script), join(workspace, script));
    git("add", "--all");
    git("commit", "--quiet", "--no-gpg-sign", "-m", "workflow");
    const workflowCommit = git("rev-parse", "HEAD");
    git("checkout", "--quiet", "--detach", applied);
    expect(existsSync(join(workspace, script))).toBe(false);

    const run = (env) =>
      summarize(passed, {
        command: ["bash", "-e", "-c", step.run],
        cwd: workspace,
        env: { GITHUB_SHA: workflowCommit, GITHUB_WORKSPACE: workspace, RUNNER_TEMP: root, ...env },
      });
    expect(run({ RELEASE_COMMIT: "main" })).toMatchObject({ status: 1, output: "", report: "", evidence: "" });
    const { status, stderr, evidence } = run();
    expect(status, stderr).toBe(0);
    expect(validateStagingAdvisorySummary(evidence)).toEqual([]);
  });
});
