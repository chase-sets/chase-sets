import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import {
  automaticDispatchCreatedAt,
  parseReleaseDispatchContractArgs,
  validateReleaseDispatchContract,
} from "./release-dispatch-contract.mjs";

const releaseCommit = "a".repeat(40);
const dispatchRun = {
  name: "Platform Release Candidate Dispatch",
  event: "push",
  head_branch: "main",
  head_sha: releaseCommit,
  run_attempt: 2,
  created_at: "2026-01-02T03:04:05Z",
};
// What a run looks like when it did not dispatch this release.
const foreignRuns = [
  ["another workflow", { name: "Platform PR" }],
  ["a run a person started", { event: "workflow_dispatch" }],
  ["another branch", { head_branch: "codex/main" }],
  ["another commit", { head_sha: "b".repeat(40) }],
  ["another attempt", { run_attempt: 1 }],
  ["an attempt that is not a number", { run_attempt: "2" }],
];

describe("release dispatch contract", () => {
  it("accepts automatic provenance metadata", () => {
    expect(
      validateReleaseDispatchContract({
        releaseCommit,
        source: "automatic",
        dispatchRunId: "123",
        dispatchAttempt: "2",
      }),
    ).toEqual({
      errors: [],
      contract: {
        releaseCommit,
        source: "automatic",
        dispatchRunId: "123",
        dispatchAttempt: "2",
        reason: null,
      },
    });
  });

  it.each(["manual", "recovery"])("requires an audited reason for %s releases", (source) => {
    expect(validateReleaseDispatchContract({ releaseCommit, source }).errors).toContain(
      "reason is required for manual, recovery, and emergency releases.",
    );
    expect(validateReleaseDispatchContract({ releaseCommit, source, reason: "operator retry" }).errors).toEqual([]);
  });

  it("keeps emergency source, flag, and reference aligned", () => {
    expect(
      validateReleaseDispatchContract({
        releaseCommit,
        source: "emergency",
        reason: "fix forward",
        emergencyRelease: "true",
        emergencyReference: "INC-123",
      }).errors,
    ).toEqual([]);
    expect(
      validateReleaseDispatchContract({ releaseCommit, source: "emergency", reason: "fix forward" }).errors,
    ).toEqual([
      "emergency_release must be true when dispatch_source is emergency.",
      "emergency_reference is required for emergency releases.",
    ]);
  });

  it("rejects malformed or misplaced automatic metadata", () => {
    expect(
      validateReleaseDispatchContract({
        releaseCommit: "main",
        source: "automatic",
        dispatchRunId: "0",
        dispatchAttempt: "nope",
      }).errors,
    ).toEqual([
      "release_commit must resolve to a 40-character Git commit SHA.",
      "dispatch_run_id is required and must be a positive integer for automatic releases.",
      "dispatch_attempt is required and must be a positive integer for automatic releases.",
    ]);
    expect(
      validateReleaseDispatchContract({
        releaseCommit,
        source: "manual",
        reason: "operator request",
        dispatchRunId: "123",
      }).errors,
    ).toContain("dispatch_run_id and dispatch_attempt are only valid for automatic releases.");
  });

  it("parses CLI and workflow environment inputs", () => {
    expect(
      parseReleaseDispatchContractArgs(["--source", "recovery", "--reason", "retry"], {
        RELEASE_COMMIT: releaseCommit,
        DISPATCH_RUN_ID: "",
        DISPATCH_ATTEMPT: "",
        EMERGENCY_RELEASE: "false",
      }),
    ).toMatchObject({ releaseCommit, source: "recovery", reason: "retry", emergencyRelease: "false" });
  });

  it("takes the dispatch time only from the dispatcher's own run for this commit", () => {
    const contract = { releaseCommit, dispatchAttempt: "2" };
    expect(automaticDispatchCreatedAt(dispatchRun, contract)).toBe(dispatchRun.created_at);
    for (const [name, change] of [...foreignRuns, ["no run", null]]) {
      const run = change && { ...dispatchRun, ...change };
      expect(() => automaticDispatchCreatedAt(run, contract), name).toThrow("Automatic dispatch provenance");
    }
  });
});

// The stand-in gh is a shell script, which Windows cannot start by this name.
describe.skipIf(process.platform === "win32")("Validate release dispatch contract", () => {
  const step = parse(readFileSync(resolve(".github/workflows/platform-production.yml"), "utf8")).jobs[
    "resolve-release"
  ].steps.find(({ id }) => id === "dispatch_contract");
  const automatic = { DISPATCH_SOURCE: "automatic", DISPATCH_RUN_ID: "123", DISPATCH_ATTEMPT: "2" };
  const recovery = {
    DISPATCH_SOURCE: "recovery",
    DISPATCH_REASON: "retry",
    STAGING_RECOVERY_ONLY: "true",
    RELEASE_REF: releaseCommit,
  };

  const run = (inputs, { answer = dispatchRun, ghExit = 0 } = {}) => {
    const directory = mkdtempSync(join(tmpdir(), "release-dispatch-"));
    const read = (name) => (existsSync(join(directory, name)) ? readFileSync(join(directory, name), "utf8") : null);
    try {
      writeFileSync(join(directory, "answer.json"), JSON.stringify(answer));
      writeFileSync(
        join(directory, "gh"),
        `#!/bin/sh\necho "$*" >> "${directory}/calls"\n[ ${ghExit} = 0 ] || exit ${ghExit}\ncat "${directory}/answer.json"\n`,
        { mode: 0o755 },
      );
      const { status, stderr } = spawnSync("bash", ["-c", step.run], {
        encoding: "utf8",
        env: {
          HOME: directory,
          PATH: `${directory}:${process.env.PATH}`,
          ...Object.fromEntries(Object.keys(step.env).map((name) => [name, ""])),
          GITHUB_REPOSITORY: "example/shop",
          GITHUB_OUTPUT: join(directory, "output"),
          RELEASE_COMMIT: releaseCommit,
          EMERGENCY_RELEASE: "false",
          STAGING_RECOVERY_ONLY: "false",
          ...inputs,
        },
      });
      return { status, stderr, calls: read("calls"), output: read("output") };
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  };

  it("reads the named run and passes on when it was created", () => {
    expect(run(automatic)).toEqual({
      status: 0,
      stderr: "",
      calls: "api repos/example/shop/actions/runs/123\n",
      output: `dispatch_created_at=${dispatchRun.created_at}\n`,
    });
  });

  it.each([
    ...foreignRuns.map(([name, change]) => [name, { answer: { ...dispatchRun, ...change } }]),
    ["a run it cannot read", { ghExit: 1 }],
  ])("refuses an automatic release that names %s", (_name, gh) => {
    expect(run(automatic, gh)).toMatchObject({ status: 1, output: null });
  });

  it("refuses incomplete metadata before it asks GitHub", () => {
    expect(run({ ...automatic, DISPATCH_RUN_ID: "123/../456" })).toMatchObject({
      status: 1,
      calls: null,
      output: null,
    });
  });

  it("needs no dispatcher run for a release a person started", () => {
    const manual = { DISPATCH_SOURCE: "manual", DISPATCH_REASON: "operator request" };
    for (const inputs of [manual, recovery, { ...recovery, RELEASE_REF: releaseCommit.toUpperCase() }]) {
      expect(run(inputs)).toEqual({ status: 0, stderr: "", calls: null, output: "dispatch_created_at=\n" });
    }
  });

  it("refuses a staging-only recovery that resolved to another commit", () => {
    for (const RELEASE_REF of ["main", "b".repeat(40), ""]) {
      const { status, stderr, output } = run({ ...recovery, RELEASE_REF });
      expect({ status, output }).toEqual({ status: 1, output: null });
      expect(stderr).toContain("Staging-only recovery must resolve to the requested commit SHA.");
    }
  });
});
