import { readFile } from "node:fs/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parse } from "yaml";
import {
  DELIVERY_FAILURE_SIGNATURE_VERSION,
  advanceCircuitRecovery,
  buildDeliveryFailureSignature,
  collectMergeGroupFailureSignatures,
  extractFailureSignatures,
  laneForJob,
  mergeCircuitRecord,
  normalizeFailureFingerprint,
  nothingToRecord,
  repeatedFailureEjectionCandidates,
  parseCircuitMarker,
  parseMergeGroupFailureSignaturesArgs,
  renderCircuitMarker,
  renderCircuitSummary,
  thresholdForObservations,
  DEPLOY_STAGE_LIMIT_MINUTES,
  failedDeployJobs,
  unsettledDeployRuns,
  main,
} from "./release-health-merge-group-failure-signatures.mjs";

const FIXTURE_ROOT = new URL("./fixtures/release-health-merge-group-failure-signatures/", import.meta.url);
const FAILED_STEP_CONTEXT = Object.freeze({
  failedStepStartedAt: "2026-07-17T12:00:00Z",
  failedStepCompletedAt: "2026-07-17T12:00:00Z",
});
// An empty issue list refuses, as GitHub always has some workflow-created issue to return.
const unrelatedIssue = Object.freeze({
  number: 1,
  state: "closed",
  title: "Unrelated workflow issue",
  body: "",
  labels: [],
  user: { login: "github-actions[bot]" },
});

// Answers the run list with no runs, so a pass reports the circuits it read.
const withoutRuns = (fetchImpl) => async (url, request) =>
  new URL(url).pathname.endsWith("/actions/runs") ? Response.json({ workflow_runs: [] }) : fetchImpl(url, request);

async function readFixture(name) {
  return JSON.parse(await readFile(new URL(name, FIXTURE_ROOT), "utf8"));
}

function completeFailedStepLog(output) {
  const outputLines = String(output)
    .split(/\r?\n/)
    .map((line, index) => `2026-07-17T12:00:00.${String(200 + index).padStart(3, "0")}0000Z ${line}`);
  return [
    "2026-07-17T11:59:59.9000000Z ##[group]Run prepare environment",
    "2026-07-17T11:59:59.9100000Z   TF_VAR_ucp_ap2_verifier_timeout_ms: 5000",
    "2026-07-17T11:59:59.9200000Z ##[endgroup]",
    "2026-07-17T12:00:00.1000000Z ##[group]Run pnpm test",
    "2026-07-17T12:00:00.1100000Z \u001b[36;1mpnpm test\u001b[0m",
    "2026-07-17T12:00:00.1200000Z   TF_VAR_ucp_ap2_verifier_timeout_ms: 5000",
    "2026-07-17T12:00:00.1300000Z ##[endgroup]",
    ...outputLines,
    "2026-07-17T12:00:00.9000000Z ##[error]Process completed with exit code 1.",
    "2026-07-17T12:00:01.1000000Z ##[group]Run post-failure diagnostics",
  ].join("\n");
}

function predecessorSemanticFailureLine(log) {
  return (
    String(log ?? "")
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find((line) => /(?:error|fail|timeout|refused|missing|invalid|collision|mismatch)/i.test(line)) ??
    "unknown failure"
  );
}

function occurrence(overrides = {}) {
  return {
    runId: 100,
    runAttempt: 1,
    observedAt: "2026-07-17T12:00:00.000Z",
    url: "https://github.com/chase-sets/chase-sets/actions/runs/100",
    candidateSha: "b".repeat(40),
    jobId: 200,
    ...overrides,
  };
}

function signature(overrides = {}) {
  return buildDeliveryFailureSignature({
    lane: "merge-group",
    workflow: "Platform PR",
    job: "Unit Tests",
    step: "Run unit tests",
    testFile: "bounded-contexts/catalog/unit.test.ts",
    testTitle: "projects a listing",
    errorText: "AssertionError: expected 2 to equal 3",
    ...overrides,
  });
}

function circuit(overrides = {}) {
  return {
    ...mergeCircuitRecord(null, signature(), [occurrence()], "2026-07-17T12:00:00.000Z"),
    state: "holding",
    canonicalIssueNumber: 5500,
    ...overrides,
  };
}

describe("delivery failure fingerprint normalization", () => {
  it("keeps semantic identity stable while removing dynamic values", async () => {
    const cases = await readFixture("normalization-cases.json");
    for (const fixture of cases.equivalent) {
      expect(normalizeFailureFingerprint(fixture.left)).toBe(normalizeFailureFingerprint(fixture.right));
    }
  });

  it("redacts credentials, tokens, cookies, temporary paths, and namespace ids", async () => {
    const cases = await readFixture("normalization-cases.json");
    const normalized = normalizeFailureFingerprint(cases.redaction.input);
    for (const secret of cases.redaction.mustNotContain) expect(normalized).not.toContain(secret.toLowerCase());
    expect(normalized).toContain("[redacted");
  });

  it("does not collapse different tests or deployment root-cause codes", () => {
    const baseline = signature();
    expect(signature({ testTitle: "projects a different listing" }).signature).not.toBe(baseline.signature);
    expect(
      signature({
        testFile: null,
        testTitle: null,
        rootCauseCode: "staging-dns",
        errorText: "DomainZoneInvalid",
      }).signature,
    ).not.toBe(
      signature({
        testFile: null,
        testTitle: null,
        rootCauseCode: "terraform-provider-or-state",
        errorText: "DomainZoneInvalid",
      }).signature,
    );
  });

  it("includes the normalized provider root cause in signature identity", () => {
    const shared = {
      testFile: null,
      testTitle: null,
      rootCauseCode: "unknown",
      errorText: "Error: provider request failed",
    };
    const quota = signature({
      ...shared,
      providerReason: "  Provider quota   EXHAUSTED ",
      rootCauseSignature: "quota-signature",
    });
    const normalizedQuota = signature({
      ...shared,
      providerReason: "provider quota exhausted",
      rootCauseSignature: "QUOTA-SIGNATURE",
    });
    const permission = signature({
      ...shared,
      providerReason: "Provider permission denied",
      rootCauseSignature: "permission-signature",
    });

    expect(normalizedQuota.signature).toBe(quota.signature);
    expect(permission.signature).not.toBe(quota.signature);
  });

  it("records the predecessor collapse onto the timeout environment assignment", async () => {
    const fixture = await readFixture("production-failed-step-errors.json");
    const predecessorShapes = fixture.cases.map((entry) =>
      normalizeFailureFingerprint(predecessorSemanticFailureLine(entry.log.join("\n"))),
    );

    expect(new Set(predecessorShapes)).toEqual(new Set(["<timestamp> tf_var_ucp_ap2_verifier_timeout_ms: 5000"]));
  });

  it("binds production fingerprints to three distinct terminal failed-step errors", async () => {
    const fixture = await readFixture("production-failed-step-errors.json");
    const failures = fixture.cases.map((entry) => {
      const [failure] = extractFailureSignatures(entry.log.join("\n"), entry.context);
      expect(failure.errorShape).toBe(entry.expectedErrorShape);
      expect(failure.errorFingerprint).toBe(entry.expectedErrorFingerprint);
      expect(failure.signature).toBe(entry.expectedSignature);
      expect(failure.errorShape).not.toContain("tf_var_ucp_ap2_verifier_timeout_ms");
      return failure;
    });

    expect(new Set(failures.map((failure) => failure.errorShape)).size).toBe(3);
    expect(new Set(failures.map((failure) => failure.errorFingerprint)).size).toBe(3);
  });

  it("reconciles keyword-free failed-step retries across mutable run and revision digits", () => {
    const messages = [
      "PRODUCTION_RESTORE_POINT_QUOTA_EXCEEDED: snapshot quota of 4 exhausted for droplet pool. run_id=111 revision 12",
      "PRODUCTION_RESTORE_POINT_QUOTA_EXCEEDED: snapshot quota of 4 exhausted for droplet pool. run_id=999 revision 87",
    ];
    const failures = messages.map((message) => {
      const [failure] = extractFailureSignatures(completeFailedStepLog(message), {
        lane: "production",
        workflow: "Platform Deploy",
        jobName: "Deploy Production",
        stepName: "Create production database restore point",
        ...FAILED_STEP_CONTEXT,
      });
      return failure;
    });
    const expectedErrorShape = normalizeFailureFingerprint(messages[0]);

    expect(normalizeFailureFingerprint(messages[1])).toBe(expectedErrorShape);
    expect(expectedErrorShape).toContain(
      "production_restore_point_quota_exceeded: snapshot quota of 4 exhausted for droplet pool.",
    );
    expect(expectedErrorShape).not.toMatch(/\b(?:111|999|12|87)\b/);
    expect(failures.map((failure) => failure.errorShape)).toEqual([expectedErrorShape, expectedErrorShape]);
    expect(failures[0].errorShape).not.toBe("unknown failure");
    expect(failures[0].rootCauseSignature).toBe(failures[1].rootCauseSignature);
    expect(failures[0].signature).toBe(failures[1].signature);
  });

  it("ignores workflow-command and ANSI tails after a keyword-free semantic line", () => {
    const message = "PRODUCTION_RESTORE_POINT_QUOTA_EXCEEDED: snapshot capacity is exhausted";
    const [failure] = extractFailureSignatures(
      completeFailedStepLog(`${message}\n::notice::runner annotation\n\u001b[33;1mrunner command echo\u001b[0m`),
      {
        lane: "production",
        workflow: "Platform Deploy",
        jobName: "Deploy Production",
        stepName: "Create production database restore point",
        ...FAILED_STEP_CONTEXT,
      },
    );

    expect(failure.errorShape).toBe(normalizeFailureFingerprint(message));
  });

  it.each([
    ["missing failed-step timestamps", {}, completeFailedStepLog("Error: actual failure")],
    [
      "truncated runner error boundary",
      FAILED_STEP_CONTEXT,
      completeFailedStepLog("Error: actual failure").replace(
        "2026-07-17T12:00:00.9000000Z ##[error]Process completed with exit code 1.",
        "",
      ),
    ],
    [
      "ambiguous duplicate failed-step boundaries",
      FAILED_STEP_CONTEXT,
      `${completeFailedStepLog("Error: first failure")}\n${completeFailedStepLog("Error: second failure")}`,
    ],
  ])("fails closed when the %s prevents complete segment identification", (_name, boundary, log) => {
    const [failure] = extractFailureSignatures(log, {
      lane: "production",
      workflow: "Platform Deploy",
      jobName: "Deploy Production",
      stepName: "Run production operation",
      ...boundary,
    });

    expect(failure).toMatchObject({
      rootCauseCode: "unknown",
      errorShape: "unknown failure",
    });
  });

  it.each([
    [
      "Playwright",
      "1) [chromium] › playwright/tests/checkout.spec.ts:42:7 › checkout completes",
      "checkout completes",
      null,
    ],
    ["unit", "bounded-contexts/catalog/unit.test.ts > projects a listing", "projects a listing", null],
    ["typecheck", "TypeError: Type 'string' is not assignable to type 'number'", null, "unknown"],
    ["staging DNS", "DomainZoneInvalid: staging domain already exists", null, "staging-dns"],
    ["bootstrap", "Schema bootstrap command timed out after 600000 ms", null, "doks-bootstrap-or-migration"],
    [
      "image missing",
      "promoted image does not exist: sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      null,
      "unknown",
    ],
    ["unknown", "ProviderFailure: unexpected opaque response", null, "unknown"],
  ])("creates a bounded %s signature", (_name, log, expectedTitle, expectedRootCause) => {
    const [failure] = extractFailureSignatures(completeFailedStepLog(log), {
      lane: "merge-group",
      workflow: "Platform PR",
      jobName: "Full Battery",
      stepName: "Run checks",
      jobId: 42,
      ...FAILED_STEP_CONTEXT,
    });
    expect(failure.schemaVersion).toBe(DELIVERY_FAILURE_SIGNATURE_VERSION);
    expect(failure.signature).toHaveLength(24);
    expect(failure.testTitle).toBe(expectedTitle);
    expect(failure.rootCauseCode).toBe(expectedRootCause);
    expect(failure.blocking).toBe(true);
  });

  it("keeps timeout semantics when the timeout is the failed-step terminal error", () => {
    const [failure] = extractFailureSignatures(
      completeFailedStepLog("Schema bootstrap command timed out after 600000 ms"),
      {
        lane: "production",
        workflow: "Platform Deploy",
        jobName: "Deploy Production",
        stepName: "Run schema bootstrap",
        ...FAILED_STEP_CONTEXT,
      },
    );

    expect(failure).toMatchObject({
      rootCauseCode: "doks-bootstrap-or-migration",
      errorShape: "schema bootstrap command timed out after <number> ms",
    });
  });
  describe("native crate failures", () => {
    // Each entry is a crate path and its failed tests, laid out as the workflow step prints them.
    const failures = (...crates) =>
      extractFailureSignatures(
        completeFailedStepLog(
          [
            ...crates.flatMap(([path, ...tests]) => [
              `##[group]${path}`,
              "test tests::a_neighbour ... ok",
              ...tests.map((name) => `test ${name} ... FAILED`),
              "##[endgroup]",
            ]),
            ...crates.map(([path]) => `Native crate tests failed in ${path}`),
          ].join("\n"),
        ),
        { ...FAILED_STEP_CONTEXT, jobName: "Native Crate Tests", stepName: "Test the selected native crates" },
      );
    const pin = "incumbent_tests::the_typescript_is_the_one_this_follows";
    const [drift] = failures(["bounded-contexts/ordering/api/ordering-api", pin]);

    it("shares one signature between crates whose copies fell behind", () => {
      const others = [
        failures(["bounded-contexts/identity/api/identity-api", "tests::every_read_is_here_or_left_on_purpose"]),
        failures(["bounded-contexts/catalog/integration-jobs-runner", "tests::text::the_rules_are_the_incumbent_text"]),
      ];
      expect(drift).toMatchObject({
        rootCauseCode: "native-mirror-drift",
        failureClass: "test",
        blocking: true,
        detail: "ordering-api: the_typescript_is_the_one_this_follows",
      });
      for (const signatures of others) {
        expect(signatures.map(({ signature }) => signature)).toEqual([drift.signature]);
      }
    });

    it("shares one signature between both halves of a run when a crate does not compile", () => {
      const [first, second] = ["1/2", "2/2"].map((part) =>
        extractFailureSignatures(completeFailedStepLog("error: could not compile `broken-crate`"), {
          ...FAILED_STEP_CONTEXT,
          jobName: `Native Crate Tests (${part})`,
          stepName: "Test the selected native crates",
        }),
      );
      expect(first).toMatchObject([{ job: "Native Crate Tests" }]);
      expect(second).toEqual(first);
    });

    it("keeps ordinary failures and crates without a failed test visible beside a drift", () => {
      const refund = ["bounded-contexts/ordering/api/ordering-api", "tests::a_late_refund_is_kept - should panic"];
      const [alone, ...rest] = failures(refund);
      expect(rest).toEqual([]);
      expect(alone).toMatchObject({
        rootCauseCode: null,
        errorShape: "native tests failed: a_late_refund_is_kept",
        failureClass: "test",
      });

      const sameCrate = failures([...refund, pin]);
      expect(sameCrate.map(({ signature }) => signature)).toEqual([drift.signature, alone.signature]);
      expect(sameCrate.map(({ detail }) => detail)).toEqual([
        "ordering-api: the_typescript_is_the_one_this_follows",
        "ordering-api: a_late_refund_is_kept",
      ]);

      const uncompiled = failures(["bounded-contexts/ordering/api/ordering-api", pin], ["infrastructure/broken-crate"]);
      expect(uncompiled.map(({ detail }) => detail)).toEqual([
        "ordering-api: the_typescript_is_the_one_this_follows",
        "broken-crate: no failed test",
      ]);
      expect(uncompiled[1].signature).not.toBe(alone.signature);
    });

    it("reads a log without any failed test like every other job's", () => {
      const signatures = failures(["infrastructure/broken-crate"]);
      expect(signatures).toMatchObject([{ rootCauseCode: "unknown", failureClass: "infrastructure" }]);
    });

    it("keeps the detail short enough for a full circuit issue", () => {
      const crates = Array.from({ length: 20 }, (_, index) => [`bounded-contexts/crate-number-${index}`, pin]);
      const [{ detail }] = failures(...crates);
      expect(detail).toHaveLength(120);

      const observations = Array.from({ length: 100 }, (_, index) => ({
        ...occurrence({ runId: 50_000_000_000 + index, jobId: 150_000_000_000 + index }),
        candidateSha: String(index).padStart(40, "a"),
        detail,
      }));
      const record = mergeCircuitRecord(null, drift, observations, "2026-07-17T12:00:00.000Z");
      expect(record.observations).toHaveLength(100);
      expect(renderCircuitSummary(record).length).toBeLessThan(60_000);
    });
  });
});

describe("delivery circuit state", () => {
  it("detects two consecutive identical failures for one attributed PR", () => {
    const result = repeatedFailureEjectionCandidates([
      { pullRequestNumbers: [42], signature: "same", runId: 1, observedAt: "2026-07-17T12:00:00Z" },
      { pullRequestNumbers: [42], signature: "same", runId: 2, observedAt: "2026-07-17T12:01:00Z" },
    ]);
    expect(result).toHaveLength(1);
    expect(result[0]).toMatchObject({ pullRequestNumber: 42, signature: "same", threshold: 2 });
    expect(result[0].occurrences.map(({ runId }) => runId)).toEqual([1, 2]);
  });

  it("does not blame batched, unattributed, or different-signature failures", () => {
    expect(
      repeatedFailureEjectionCandidates([
        { pullRequestNumbers: [42, 43], signature: "same", runId: 1 },
        { pullRequestNumbers: [42], signature: "different", runId: 2 },
        { pullRequestNumbers: [], signature: "same", runId: 3 },
        { pullRequestNumbers: [42], signature: "same", runId: 4 },
      ]),
    ).toEqual([]);
  });

  it("requires distinct runs and normalizes an invalid threshold to two", () => {
    const observation = { pullRequestNumbers: [42], signature: "same", runId: 1, runAttempt: 2 };
    expect(repeatedFailureEjectionCandidates([observation, observation], { threshold: 1 })).toEqual([]);
    expect(
      repeatedFailureEjectionCandidates([observation, { ...observation, runId: 2, runAttempt: 1 }], {
        threshold: 1,
      })[0],
    ).toMatchObject({ threshold: 2 });
  });

  it("holds after two distinct candidates within 30 minutes", () => {
    const entries = [
      occurrence({ runId: 1, candidateSha: "1".repeat(40), observedAt: "2026-07-17T12:00:00.000Z" }),
      occurrence({ runId: 2, candidateSha: "2".repeat(40), observedAt: "2026-07-17T12:20:00.000Z" }),
    ];
    expect(thresholdForObservations(entries, "2026-07-17T12:25:00.000Z")).toMatchObject({
      crossed: true,
      observedAt: "2026-07-17T12:20:00.000Z",
    });
    expect(mergeCircuitRecord(null, signature(), entries, "2026-07-17T12:20:00.000Z")).toMatchObject({
      state: "holding",
      occurrenceCount: 2,
      distinctCandidateCount: 2,
    });
  });

  it("holds after three occurrences in six hours on one candidate", () => {
    const entries = [0, 1, 2].map((index) =>
      occurrence({ runId: index + 1, observedAt: `2026-07-17T1${index}:00:00.000Z` }),
    );
    expect(thresholdForObservations(entries, "2026-07-17T12:00:00.000Z")).toMatchObject({
      crossed: true,
      reason: expect.stringContaining("3 times"),
      observedAt: "2026-07-17T12:00:00.000Z",
    });
  });

  it("records when a repeated failure was first noticed, once per window", () => {
    const at = (minutes) => `2026-07-17T12:${String(minutes).padStart(2, "0")}:00.000Z`;
    const failure = (runId, minutes) =>
      occurrence({ runId, candidateSha: String(runId).repeat(40), observedAt: at(minutes) });
    const first = mergeCircuitRecord(null, signature(), [failure(1, 0)], at(1));
    expect(first.thresholdCrossing).toBeNull();

    const crossed = mergeCircuitRecord(first, signature(), [failure(2, 10)], at(17));
    expect(crossed.thresholdCrossing).toEqual({ observedAt: at(10), detectedAt: at(17) });
    const again = mergeCircuitRecord(crossed, signature(), [failure(3, 20)], at(21));
    expect(again.thresholdCrossing).toEqual(crossed.thresholdCrossing);

    // A marker written before the field existed crossed at an unknown time.
    const { thresholdCrossing: _unknown, ...older } = crossed;
    expect(mergeCircuitRecord(older, signature(), [failure(3, 20)], at(21)).thresholdCrossing).toBeNull();

    // One failure after a recovery is not a repeat yet, so the earlier measurement still stands.
    const recovered = { ...again, state: "recovered", recoveredAt: at(25) };
    const returned = mergeCircuitRecord(recovered, signature(), [failure(4, 30)], at(31));
    expect(returned.thresholdCrossing).toEqual(crossed.thresholdCrossing);
    expect(mergeCircuitRecord(returned, signature(), [failure(5, 40)], at(42)).thresholdCrossing).toEqual({
      observedAt: at(40),
      detectedAt: at(42),
    });
  });

  it("counts a repeat from its real start when an earlier failure is recorded late", () => {
    const at = (minutes) => `2026-07-17T12:${String(minutes).padStart(2, "0")}:00.000Z`;
    const failure = (runId, minutes) =>
      occurrence({ runId, candidateSha: String(runId).repeat(40), observedAt: at(minutes) });
    const crossed = mergeCircuitRecord(null, signature(), [failure(1, 0), failure(3, 20)], at(21));
    expect(crossed.thresholdCrossing).toEqual({ observedAt: at(20), detectedAt: at(21) });

    const late = mergeCircuitRecord(crossed, signature(), [failure(2, 10)], at(26));
    expect(late.thresholdCrossing).toEqual({ observedAt: at(10), detectedAt: at(21) });

    // Only the last 100 failures are kept, so losing the oldest ones must not move the start forward.
    const trimmed = { ...late, observations: [failure(3, 20)] };
    expect(mergeCircuitRecord(trimmed, signature(), [failure(4, 30)], at(31)).thresholdCrossing).toEqual(
      late.thresholdCrossing,
    );
  });

  it("does not double count event delivery during reconciliation", () => {
    const first = mergeCircuitRecord(null, signature(), [occurrence()], "2026-07-17T12:00:00.000Z");
    const replayed = mergeCircuitRecord(first, signature(), [occurrence()], "2026-07-17T12:05:00.000Z");
    expect(replayed.occurrenceCount).toBe(1);
  });

  it("keeps event-driven and daily reconciliation output equal for the seven-day fixture", async () => {
    const fixture = await readFixture("seven-day-events.json");
    let eventRecord = null;
    for (const entry of fixture.observations) {
      eventRecord = mergeCircuitRecord(eventRecord, fixture.signature, [entry], entry.observedAt);
    }
    const checkedAt = fixture.observations.at(-1).observedAt;
    const reconciled = mergeCircuitRecord(null, fixture.signature, fixture.observations, checkedAt);
    // Both find the same repeat. Only the daily pass is late to it.
    const { observedAt } = fixture.observations[1];
    expect(eventRecord.thresholdCrossing).toEqual({ observedAt, detectedAt: observedAt });
    expect(reconciled.thresholdCrossing).toEqual({ observedAt, detectedAt: checkedAt });
    expect({ ...eventRecord, thresholdCrossing: null }).toEqual({ ...reconciled, thresholdCrossing: null });
  });

  it("round-trips nested machine state through the hidden marker", () => {
    const record = circuit({ testIdentity: { file: "tests/a.test.ts", title: "a nested test" } });
    expect(parseCircuitMarker(`human text\n${renderCircuitMarker(record)}`)).toEqual(record);
  });

  it.each([{ lanes: ["merge-group"] }, { lanes: [] }])(
    "recovers Platform PR retry-pass flakes with lanes $lanes",
    ({ lanes }) => {
      const held = circuit({ observations: [occurrence({ runId: 77, runAttempt: 1 })] });
      expect(
        advanceCircuitRecovery(
          held,
          { runId: 77, runAttempt: 2, workflow: "Platform PR", lanes },
          "2026-07-17T13:00:00.000Z",
        ),
      ).toMatchObject({
        record: { state: "recovered", recoveryReason: expect.stringContaining("retry-pass") },
        flake: true,
      });
    },
  );

  it("recovers after three consecutive affected-lane successes", () => {
    let record = circuit({ state: "holding", consecutiveSuccesses: 0 });
    for (let runId = 1; runId <= 3; runId += 1) {
      record = advanceCircuitRecovery(
        record,
        { runId, runAttempt: 1, workflow: "Platform PR", lanes: ["merge-group"] },
        `2026-07-17T1${runId}:00:00.000Z`,
      ).record;
    }
    expect(record).toMatchObject({ state: "recovered", consecutiveSuccesses: 3 });
  });

  it("keeps reconciliation replay from double-counting success or resetting its streak", () => {
    const held = circuit({ state: "holding", consecutiveSuccesses: 0 });
    const success = { runId: 9, runAttempt: 1, workflow: "Platform PR", lanes: ["merge-group"] };
    const advanced = advanceCircuitRecovery(held, success, "2026-07-17T13:00:00.000Z").record;
    expect(advanceCircuitRecovery(advanced, success, "2026-07-17T13:05:00.000Z")).toBeNull();
    const replayedFailure = mergeCircuitRecord(advanced, signature(), [occurrence()], "2026-07-17T13:05:00.000Z");
    expect(replayedFailure.consecutiveSuccesses).toBe(1);
  });

  it("starts a fresh occurrence window after recovery", () => {
    const recovered = circuit({
      state: "recovered",
      recoveredAt: "2026-07-10T12:00:00.000Z",
      observations: [
        occurrence({ runId: 1, candidateSha: "1".repeat(40), observedAt: "2026-07-10T10:00:00.000Z" }),
        occurrence({ runId: 2, candidateSha: "2".repeat(40), observedAt: "2026-07-10T10:20:00.000Z" }),
      ],
      occurrenceCount: 2,
      candidateShas: ["1".repeat(40), "2".repeat(40)],
    });
    const recurrence = occurrence({
      runId: 3,
      candidateSha: "3".repeat(40),
      observedAt: "2026-07-17T12:00:00.000Z",
    });

    expect(mergeCircuitRecord(recovered, signature(), [recurrence], recurrence.observedAt)).toMatchObject({
      state: "observed",
      occurrenceCount: 1,
      distinctCandidateCount: 1,
      observations: [recurrence],
      lastRecoveredAt: "2026-07-10T12:00:00.000Z",
    });
  });

  it("ignores a success that is not newer than the circuit's last failure", () => {
    const held = circuit({ lastObservedAt: "2026-07-17T12:00:00.000Z" });
    const success = { runId: 9, runAttempt: 1, workflow: "Platform PR", lanes: ["merge-group"] };
    const advance = (observedAt) =>
      advanceCircuitRecovery(held, { ...success, observedAt }, "2026-07-17T13:00:00.000Z");
    expect(advance("2026-07-17T11:59:00.000Z")).toBeNull();
    expect(advance("2026-07-17T12:00:00.000Z")).toBeNull();
    expect(advance("2026-07-17T12:01:00.000Z")).toMatchObject({ record: { consecutiveSuccesses: 1 } });
  });

  it("lets a retry clear only failures older than itself", () => {
    const held = circuit({
      lastObservedAt: "2026-07-17T12:00:00.000Z",
      observations: [
        occurrence({ runId: 77, runAttempt: 1, observedAt: "2026-07-17T11:00:00.000Z" }),
        occurrence({ runId: 78, runAttempt: 1, observedAt: "2026-07-17T12:00:00.000Z" }),
      ],
    });
    const retry = { runId: 77, runAttempt: 2, workflow: "Platform PR", lanes: ["merge-group"] };
    const advance = (observedAt) => advanceCircuitRecovery(held, { ...retry, observedAt }, "2026-07-17T13:00:00.000Z");
    expect(advance("2026-07-17T11:30:00.000Z")).toBeNull();
    expect(advance("2026-07-17T12:30:00.000Z")).toMatchObject({ record: { state: "recovered" }, flake: true });
  });
});

describe("GitHub event evaluation", () => {
  it("streams a bounded failed-step window and creates then canonicalizes one machine-readable issue", async () => {
    const calls = [];
    let issueBody = "";
    let logReadCancelled = false;
    const response = (body, extra = {}) => ({
      ok: true,
      status: 200,
      headers: { get: () => null },
      json: async () => body,
      arrayBuffer: async () => Buffer.from(String(body)),
      ...extra,
    });
    const fetchImpl = async (url, request) => {
      calls.push({ url: String(url), request });
      const parsed = new URL(url);
      if (parsed.pathname.endsWith("/issues") && request.method === "GET") return response([unrelatedIssue]);
      if (parsed.pathname.endsWith("/actions/runs/123")) {
        return response({
          id: 123,
          name: "Platform PR",
          path: ".github/workflows/platform-pr.yml",
          event: "merge_group",
          head_repository: { full_name: "chase-sets/chase-sets" },
          conclusion: "failure",
          head_sha: "b".repeat(40),
          run_attempt: 1,
          updated_at: "2026-07-17T12:00:00.000Z",
          html_url: "https://github.com/chase-sets/chase-sets/actions/runs/123",
        });
      }
      if (parsed.pathname.endsWith("/actions/runs/123/jobs")) {
        return response({
          jobs: [
            {
              id: 456,
              name: "Unit Tests",
              conclusion: "failure",
              steps: [
                {
                  name: "Run unit tests",
                  conclusion: "failure",
                  started_at: FAILED_STEP_CONTEXT.failedStepStartedAt,
                  completed_at: FAILED_STEP_CONTEXT.failedStepCompletedAt,
                },
              ],
            },
          ],
        });
      }
      if (parsed.pathname.endsWith("/actions/jobs/456/logs")) {
        const bytes = new TextEncoder().encode(
          [
            ...Array.from(
              { length: 200 },
              (_, index) => `2026-07-17T11:59:58.${String(index).padStart(7, "0")}Z setup noise`,
            ),
            completeFailedStepLog("FAIL tests/a.test.ts > a\nAssertionError: expected 1 to be 2"),
          ].join("\n"),
        );
        let read = false;
        return response("", {
          body: {
            getReader: () => ({
              read: async () => {
                if (read) return { done: true };
                read = true;
                return { done: false, value: bytes };
              },
              cancel: async () => {
                logReadCancelled = true;
              },
              releaseLock: () => {},
            }),
          },
        });
      }
      if (parsed.pathname.endsWith("/issues") && request.method === "POST") {
        issueBody = JSON.parse(request.body).body;
        return response({
          number: 6000,
          state: "open",
          title: "created",
          body: issueBody,
          user: { login: "github-actions[bot]" },
          type: { name: "Bug", is_enabled: true },
        });
      }
      if (parsed.pathname.endsWith("/issues/6000") && request.method === "PATCH") {
        issueBody = JSON.parse(request.body).body;
        return response({ number: 6000, state: "open", title: "created", body: issueBody });
      }
      throw new Error(`Unexpected request: ${request.method} ${url}`);
    };

    const result = await collectMergeGroupFailureSignatures({
      repository: "chase-sets/chase-sets",
      token: "token",
      checkedAt: "2026-07-17T12:00:00.000Z",
      sourceRunId: "123",
      maxRuns: 1,
      maxJobs: 10,
      maxLogBytes: 1024,
      mutate: true,
      fetchImpl,
      apiBaseUrl: "https://api.github.test",
    });

    expect(result.record.counts).toMatchObject({ evaluatedRuns: 1, activeSignatures: 1 });
    expect(parseCircuitMarker(issueBody)).toMatchObject({
      canonicalIssueNumber: 6000,
      lane: "merge-group",
      errorShape: "to be <number>",
    });
    expect(calls.filter((call) => call.url.endsWith("/issues") && call.request.method === "POST")).toHaveLength(1);
    expect(calls.find((call) => call.url.endsWith("/actions/jobs/456/logs")).request.headers.Range).toBeUndefined();
    expect(logReadCancelled).toBe(true);
  });

  it.each([
    { label: "staging-only success", conclusion: "success", full: false, stageRecovered: true },
    { label: "staging-only failure", conclusion: "failure", full: false, stageFailed: true },
    { label: "current failure with a stale resolver", conclusion: "failure", resolveAttempt: 1, stageFailed: true },
    { label: "current failure with no resolver", conclusion: "failure", noResolver: true, stageFailed: true },
    { label: "staging failure of an earlier attempt", conclusion: "failure", stageAttempt: 1, stageFailed: true },
    { label: "current staging success with a stale resolver", conclusion: "success", resolveAttempt: 1 },
    { label: "current staging success with no resolver", conclusion: "success", noResolver: true },
    { label: "cancelled before staging", conclusion: "cancelled", full: false, stage: "skipped" },
    { label: "failed before staging", conclusion: "failure", full: false, stage: "skipped", resolve: "failure" },
    { label: "build failure before staging", conclusion: "failure", full: false, stage: "skipped", build: "failure" },
    { label: "cancelled before GitHub lists jobs", conclusion: "cancelled", full: false, noJobs: true },
    { label: "conflicting title and validation", conclusion: "success", title: "Platform Deploy", full: false },
    { label: "missing title", conclusion: "success", title: "", full: false },
    { label: "unbound title", conclusion: "success", path: ".github/workflows/other.yml", full: false },
    { label: "disallowed production execution", conclusion: "success", production: "success", full: false },
    { label: "different attempt's staging result", conclusion: "success", stageAttempt: 1, full: false },
    {
      label: "ordinary default-off success",
      conclusion: "success",
      full: true,
      production: "success",
      recovered: true,
      stageRecovered: true,
      productionRecovered: true,
    },
    {
      label: "ordinary off-main retry",
      conclusion: "success",
      full: true,
      branch: "synthetic-untrusted",
      production: "success",
    },
    { label: "ordinary retry missing branch", conclusion: "success", full: true, branch: null, production: "success" },
    { label: "ordinary retry without jobs", conclusion: "success", full: true, noJobs: true },
    {
      label: "ordinary retry with stale jobs",
      conclusion: "success",
      full: true,
      jobsAttempt: 1,
      production: "success",
    },
    {
      label: "ordinary retry with only current staging success",
      conclusion: "success",
      full: true,
      jobsAttempt: 1,
      stageAttempt: 2,
      stageRecovered: true,
    },
    {
      label: "ordinary failure with production skipped",
      conclusion: "failure",
      full: true,
      recovered: true,
      stageFailed: true,
    },
  ])("scopes circuit observations and retry evidence: $label", async (control) => {
    const { conclusion, full } = control;
    const repository = "synthetic/release";
    const candidateSha = "a".repeat(40);
    const signature = buildDeliveryFailureSignature({ lane: "release-dispatch", workflow: "Platform Deploy" });
    const stagingSignature = buildDeliveryFailureSignature({ lane: "staging", workflow: "Platform Deploy" });
    const productionSignature = buildDeliveryFailureSignature({ lane: "production", workflow: "Platform Deploy" });
    const record = {
      ...signature,
      state: "holding",
      consecutiveSuccesses: 2,
      canonicalIssueNumber: 1,
      observations: [{ runId: 100, runAttempt: 1 }],
    };
    const stageRecord = { ...record, ...stagingSignature, canonicalIssueNumber: 2, observations: [] };
    const productionRecord = { ...record, ...productionSignature, canonicalIssueNumber: 4 };
    const [buildSignature] = extractFailureSignatures("", {
      lane: "release-dispatch",
      workflow: "Platform Deploy",
      jobName: "Build Release Image",
    });
    const holdingRecord = {
      ...record,
      ...buildSignature,
      canonicalIssueNumber: 3,
      observations: [],
    };
    const run = {
      id: 100,
      name: "Platform Deploy",
      path: control.path ?? ".github/workflows/platform-production.yml",
      display_title: control.title ?? (full ? "Platform Deploy" : "Platform Deploy (staging recovery only)"),
      event: "workflow_dispatch",
      head_repository: { full_name: repository },
      head_branch: control.branch === null ? undefined : (control.branch ?? "main"),
      head_sha: "b".repeat(40),
      run_attempt: 2,
      conclusion,
    };
    const stage = control.stage ?? conclusion;
    const jobs = control.noJobs
      ? []
      : [
          {
            id: 10,
            name: "Resolve Release",
            conclusion: control.resolve ?? "success",
            run_attempt: control.resolveAttempt ?? control.jobsAttempt ?? 2,
            steps: [
              {
                name: "Validate staging-only recovery request",
                conclusion: full ? "skipped" : (control.resolve ?? "success"),
              },
            ],
          },
          { id: 11, name: "Build Release Image", conclusion: control.build ?? "success" },
          {
            id: 12,
            name: "Deploy Staging",
            conclusion: stage,
            run_attempt: control.stageAttempt ?? control.jobsAttempt ?? 2,
            steps: [{ name: "Mark staging applied", conclusion: stage === "success" ? "success" : "skipped" }],
          },
          { id: 13, name: "Deploy Production", conclusion: control.production ?? "skipped" },
        ]
          .filter((job) => !control.noResolver || job.name !== "Resolve Release")
          .map((job) => ({ run_id: 100, run_attempt: control.jobsAttempt ?? 2, ...job }));
    const result = await collectMergeGroupFailureSignatures({
      repository,
      checkedAt: "2026-07-17T12:00:00.000Z",
      sourceRunId: String(run.id),
      mutate: false,
      apiBaseUrl: "https://api.github.test",
      fetchImpl: async (url, request) => {
        expect(request.method).toBe("GET");
        switch (new URL(url).pathname) {
          case `/repos/${repository}/issues`:
            return Response.json(
              [record, stageRecord, holdingRecord, productionRecord].map((entry) => ({
                number: entry.canonicalIssueNumber,
                state: "open",
                title: "[Delivery circuit] synthetic",
                body: renderCircuitMarker(entry),
                user: { login: "github-actions[bot]" },
              })),
            );
          case `/repos/${repository}/actions/runs/100`:
            return Response.json(run);
          case `/repos/${repository}/actions/runs/100/jobs`:
            return Response.json({ jobs });
          case `/repos/${repository}/actions/jobs/10/logs`:
            expect(!full && (control.resolveAttempt === 1 || control.noResolver)).toBeFalsy();
            return new Response(`Resolved release commit ${candidateSha}.`);
          default:
            throw new Error(`Unexpected request: ${url}`);
        }
      },
    });
    const bySignature = (entry) => result.record.circuits.find(({ signature }) => signature === entry.signature);
    expect(bySignature(record)?.state).toBe(control.recovered ? "recovered" : "holding");
    expect(bySignature(holdingRecord)).toMatchObject(
      control.recovered
        ? { state: "recovered", consecutiveSuccesses: 3 }
        : { state: "holding", consecutiveSuccesses: 2 },
    );
    expect(bySignature(stageRecord)?.state).toBe(control.stageRecovered ? "recovered" : "holding");
    expect(bySignature(productionRecord)?.state).toBe(control.productionRecovered ? "recovered" : "holding");
    const stagingIncident = result.record.circuits.find((entry) => entry.job === "Deploy Staging");
    expect(Boolean(stagingIncident)).toBe(Boolean(control.stageFailed));
    if (stagingIncident) {
      expect(stagingIncident.observations).toEqual([
        expect.objectContaining({
          runAttempt: control.stageAttempt ?? 2,
          jobId: 12,
          candidateSha:
            control.resolveAttempt === 1 || control.stageAttempt === 1 || control.noResolver ? null : candidateSha,
        }),
      ]);
    }
  });

  it("reconciles the three production controls into separate open incident records", async () => {
    const fixture = await readFixture("production-failed-step-errors.json");
    const repository = "synthetic/release";
    // Replay the captured errors under synthetic run, job and issue identities.
    const cases = fixture.cases.map((entry, index) => ({ ...entry, runId: 100 + index, jobId: 200 + index }));
    const incidentNumbers = [1, 2, 3];
    const incidents = cases.map((entry, index) => ({
      number: incidentNumbers[index],
      state: "open",
      title: `Incident: Platform Deploy fixture ${entry.runId}`,
      body: `Deployment evidence: https://github.com/${repository}/actions/runs/${entry.runId}`,
      user: { login: "github-actions[bot]" },
    }));
    const response = (body) => ({
      ok: true,
      status: 200,
      headers: { get: () => null },
      json: async () => body,
      arrayBuffer: async () => Buffer.from(String(body)),
    });
    const fetchImpl = async (url, request) => {
      const parsed = new URL(url);
      if (parsed.pathname.endsWith("/issues") && request.method === "GET") return response(incidents);
      if (parsed.pathname.endsWith("/actions/runs")) {
        return response({
          workflow_runs: cases.map((entry, index) => ({
            id: entry.runId,
            name: "Platform Deploy",
            path: ".github/workflows/platform-production.yml",
            display_title: "Platform Deploy",
            event: "workflow_dispatch",
            head_repository: { full_name: repository },
            head_branch: "main",
            conclusion: "failure",
            head_sha: String(index + 1).repeat(40),
            run_attempt: 1,
            updated_at: entry.context.failedStepCompletedAt,
          })),
        });
      }
      const runMatch = parsed.pathname.match(/\/actions\/runs\/(\d+)\/jobs$/);
      if (runMatch) {
        const entry = cases.find((candidate) => candidate.runId === Number(runMatch[1]));
        return response({
          jobs: [
            {
              id: entry.jobId,
              name: entry.context.jobName,
              conclusion: "failure",
              steps: [
                {
                  name: entry.context.stepName,
                  conclusion: "failure",
                  started_at: entry.context.failedStepStartedAt,
                  completed_at: entry.context.failedStepCompletedAt,
                },
              ],
            },
          ],
        });
      }
      const jobMatch = parsed.pathname.match(/\/actions\/jobs\/(\d+)\/logs$/);
      if (jobMatch) {
        const entry = cases.find((candidate) => candidate.jobId === Number(jobMatch[1]));
        return response(entry.log.join("\n"));
      }
      throw new Error(`Unexpected request: ${request.method} ${url}`);
    };

    const result = await collectMergeGroupFailureSignatures({
      repository,
      checkedAt: "2026-07-29T03:00:00.000Z",
      windowDays: 1,
      maxRuns: 3,
      maxJobs: 10,
      maxLogBytes: 8192,
      mutate: false,
      fetchImpl,
      apiBaseUrl: "https://api.github.test",
    });

    expect(result.record.circuits).toHaveLength(3);
    expect(new Set(result.record.circuits.map((record) => record.errorFingerprint)).size).toBe(3);
    expect(result.record.circuits.map((record) => record.canonicalIssueNumber).sort()).toEqual(incidentNumbers);
    expect(incidents.every((incident) => incident.state === "open")).toBe(true);
  });

  it("does not let two deploy signatures overwrite one imported incident marker", async () => {
    const repository = "synthetic/release";
    const issueBodies = new Map([[5309, `Deployment evidence: https://github.com/${repository}/actions/runs/123`]]);
    const response = (body, extra = {}) => ({
      ok: true,
      status: 200,
      headers: { get: () => null },
      json: async () => body,
      arrayBuffer: async () => Buffer.from(String(body)),
      ...extra,
    });
    const fetchImpl = async (url, request) => {
      const parsed = new URL(url);
      if (parsed.pathname.endsWith("/issues") && request.method === "GET") {
        return response([
          {
            number: 5309,
            state: "open",
            title: "Incident: Platform Deploy 123",
            body: issueBodies.get(5309),
            user: { login: "github-actions[bot]" },
          },
        ]);
      }
      if (parsed.pathname.endsWith("/actions/runs/123")) {
        return response({
          id: 123,
          name: "Platform Deploy",
          path: ".github/workflows/platform-production.yml",
          display_title: "Platform Deploy",
          event: "workflow_dispatch",
          head_repository: { full_name: repository },
          head_branch: "main",
          conclusion: "failure",
          head_sha: "b".repeat(40),
          run_attempt: 1,
          updated_at: "2026-07-17T12:00:00.000Z",
        });
      }
      if (parsed.pathname.endsWith("/actions/runs/123/jobs")) {
        return response({
          jobs: [
            {
              id: 451,
              name: "Deploy Staging",
              conclusion: "failure",
              steps: [{ name: "Apply staging", conclusion: "failure" }],
            },
            {
              id: 452,
              name: "Deploy Production",
              conclusion: "failure",
              steps: [{ name: "Verify production", conclusion: "failure" }],
            },
          ],
        });
      }
      if (parsed.pathname.endsWith("/actions/jobs/451/logs")) return response("DomainZoneInvalid: staging collision");
      if (parsed.pathname.endsWith("/actions/jobs/452/logs")) return response("Provider quota exhausted");
      if (parsed.pathname.endsWith("/issues") && request.method === "POST") {
        const body = JSON.parse(request.body).body;
        issueBodies.set(6001, body);
        return response({
          number: 6001,
          state: "open",
          title: "created",
          body,
          user: { login: "github-actions[bot]" },
          type: { name: "Bug", is_enabled: true },
        });
      }
      const issueMatch = parsed.pathname.match(/\/issues\/(5309|6001)$/);
      if (issueMatch && request.method === "PATCH") {
        const number = Number(issueMatch[1]);
        const body = JSON.parse(request.body).body;
        issueBodies.set(number, body);
        return response({
          number,
          state: "open",
          title: number === 5309 ? "Incident: Platform Deploy 123" : "created",
          body,
        });
      }
      throw new Error(`Unexpected request: ${request.method} ${url}`);
    };

    const result = await collectMergeGroupFailureSignatures({
      repository,
      checkedAt: "2026-07-17T12:00:00.000Z",
      sourceRunId: "123",
      maxRuns: 1,
      maxJobs: 10,
      maxLogBytes: 1024,
      mutate: true,
      fetchImpl,
      apiBaseUrl: "https://api.github.test",
    });

    const imported = parseCircuitMarker(issueBodies.get(5309));
    const separate = parseCircuitMarker(issueBodies.get(6001));
    expect(result.record.circuits).toHaveLength(2);
    expect(imported.canonicalIssueNumber).toBe(5309);
    expect(separate.canonicalIssueNumber).toBe(6001);
    expect(separate.signature).not.toBe(imported.signature);
  });

  it("reads every page of circuit issues, past pull requests and hundreds of recovered circuits", async () => {
    const active = circuit({ canonicalIssueNumber: 5309, signature: "still-active" });
    const user = { login: "github-actions[bot]" };
    const fetchImpl = async (url) => {
      const parsed = new URL(url);
      const page = Number(parsed.searchParams.get("page") ?? 1);
      const body =
        page <= 4
          ? Array.from({ length: 100 }, (_, index) => ({
              number: page * 1000 + index,
              user,
              ...(index % 10 === 0
                ? { pull_request: {}, title: `PR ${page}-${index}`, body: "" }
                : { title: "circuit", body: renderCircuitMarker(circuit({ state: "recovered" })) }),
            }))
          : [{ number: 5309, state: "open", title: "circuit", body: renderCircuitMarker(active), user }];
      return {
        ok: true,
        status: 200,
        headers: {
          get: (name) =>
            name === "link" && page < 5
              ? `<https://api.github.test/repos/chase-sets/chase-sets/issues?state=all&per_page=100&page=${page + 1}>; rel="next"`
              : null,
        },
        json: async () => body,
      };
    };

    const result = await collectMergeGroupFailureSignatures({
      repository: "chase-sets/chase-sets",
      checkedAt: "2026-07-17T12:00:00.000Z",
      mutate: false,
      fetchImpl: withoutRuns(fetchImpl),
      apiBaseUrl: "https://api.github.test",
    });

    expect(result.record.counts).toMatchObject({ activeSignatures: 1, holding: 1 });
    expect(result.record.circuits.at(-1)).toMatchObject({ canonicalIssueNumber: 5309, state: "holding" });
  });

  describe("circuit issue lookup", () => {
    // Answers the issue list as GitHub does: every filter applies, and an unknown creator matches nothing.
    const issueApi = (issues) => {
      const queries = [];
      return {
        queries,
        fetchImpl: async (url) => {
          const query = Object.fromEntries(new URL(url).searchParams);
          queries.push(query);
          const labels = query.labels?.split(",") ?? [];
          return Response.json(
            issues.filter(
              (issue) =>
                (query.state === "all" || issue.state === (query.state ?? "open")) &&
                (!query.creator || issue.user.login === query.creator) &&
                labels.every((name) => issue.labels.some((label) => label.name === name)),
            ),
          );
        },
      };
    };
    const holdIssue = (overrides = {}) => ({
      number: 5309,
      state: "open",
      title: "[Delivery circuit] merge-group: E2E Tests",
      body: renderCircuitMarker(circuit({ canonicalIssueNumber: 5309 })),
      user: { login: "github-actions[bot]" },
      labels: [{ name: "kind:ops" }, { name: "area:infrastructure" }],
      ...overrides,
    });
    const reconcile = (fetchImpl) =>
      collectMergeGroupFailureSignatures({
        repository: "chase-sets/chase-sets",
        checkedAt: "2026-07-17T12:00:00.000Z",
        mutate: false,
        fetchImpl: withoutRuns(fetchImpl),
        apiBaseUrl: "https://api.github.test",
      });

    it.each([
      ["with its original labels", {}],
      ["after someone removes one label", { labels: [{ name: "kind:ops" }] }],
      ["after someone relabels it", { labels: [{ name: "kind:product" }, { name: "area:discovery" }] }],
      ["after someone removes every label", { labels: [] }],
      ["after someone closes it by hand", { state: "closed" }],
      ["after someone renames it", { title: "Renamed" }],
    ])("keeps an active circuit %s", async (_label, overrides) => {
      const api = issueApi([holdIssue(overrides)]);
      expect((await reconcile(api.fetchImpl)).record.circuits).toMatchObject([{ canonicalIssueNumber: 5309 }]);
      expect(api.queries).toEqual([
        { state: "all", sort: "created", direction: "asc", per_page: "100", creator: "github-actions[bot]" },
      ]);
    });

    it("refuses when the creator filter matches nothing, so an active circuit cannot disappear with it", async () => {
      const api = issueApi([holdIssue({ user: { login: "renamed-actions[bot]" } })]);
      await expect(reconcile(api.fetchImpl)).rejects.toThrow("circuits are unknown");
    });

    it.each([
      ["filters by creator", (issues) => issueApi(issues).fetchImpl],
      ["ignores the filter", (issues) => async () => Response.json(issues)],
    ])("counts only a workflow's issue when GitHub %s", async (_label, api) => {
      const byHand = holdIssue({ user: { login: "someone" } });
      const byApp = holdIssue({ number: 5310, user: { login: "synthetic-app[bot]" } });
      expect((await reconcile(api([byHand, byApp, unrelatedIssue]))).record.circuits).toEqual([]);
      const counted = holdIssue({ number: 5311, body: renderCircuitMarker(circuit({ canonicalIssueNumber: 5311 })) });
      expect((await reconcile(api([byHand, byApp, counted]))).record.circuits).toMatchObject([
        { canonicalIssueNumber: 5311 },
      ]);
    });

    const next = '<https://api.github.test/repos/chase-sets/chase-sets/issues?after=x>; rel="next"';
    const full = Array.from({ length: 100 }, () => unrelatedIssue);
    it.each([
      ["is an object", { message: "partial" }, null, "malformed page"],
      ["is null", null, null, "malformed page"],
      ["is short but names a next page", full.slice(1), next, "contradicts its Link header"],
      ["is empty but names a next page", [], next, "contradicts its Link header"],
      ["is full without any Link header", full, null, "contradicts its Link header"],
      ["has a next page link without an address", full, 'rel="next"', "unreadable next page link"],
    ])("refuses a page that %s", async (_label, body, link, reason) => {
      const page = () => Response.json(body, { headers: link ? { link } : {} });
      await expect(reconcile(async () => page())).rejects.toThrow(reason);
      let reads = 0;
      const second = async () => (++reads === 1 ? Response.json(full, { headers: { link: next } }) : page());
      await expect(reconcile(second)).rejects.toThrow(reason);
    });

    it("reads a full last page and 50 pages, and refuses to decide from the first 50 of more", async () => {
      const pages = (total) => {
        let reads = 0;
        return async () =>
          Response.json(++reads === total ? [...full.slice(1), holdIssue()] : full, {
            headers: { link: reads === total ? next.replace("next", "prev") : next },
          });
      };
      expect((await reconcile(pages(50))).record.circuits).toMatchObject([{ canonicalIssueNumber: 5309 }]);
      await expect(reconcile(pages(51))).rejects.toThrow("exceed 50 pages");
    });

    afterEach(() => vi.unstubAllGlobals());

    // A failed staging deploy without a circuit, so the command creates one; `receipt` answers that request.
    const deployWithoutCircuit = (receipt) => {
      const requests = [];
      const deployIncident = {
        ...unrelatedIssue,
        number: 5400,
        title: "Incident: Platform Deploy fixture 123",
        body: "Deployment evidence: https://github.com/chase-sets/chase-sets/actions/runs/123",
        user: { login: "synthetic-app[bot]" },
      };
      const run = {
        id: 123,
        name: "Platform Deploy",
        path: ".github/workflows/platform-production.yml",
        display_title: "Platform Deploy",
        event: "workflow_dispatch",
        head_repository: { full_name: "chase-sets/chase-sets" },
        head_branch: "main",
        conclusion: "failure",
        head_sha: "b".repeat(40),
        run_attempt: 1,
        updated_at: "2026-07-17T12:00:00.000Z",
      };
      const step = { name: "Terraform apply", conclusion: "failure" };
      const fetchImpl = async (url, request) => {
        const { pathname } = new URL(url);
        if (request.method !== "GET") requests.push({ method: request.method, pathname, ...JSON.parse(request.body) });
        if (pathname.endsWith("/runs/123")) return Response.json(run);
        if (pathname.endsWith("/platform-production.yml/runs")) return Response.json({ workflow_runs: [] });
        if (pathname.endsWith("/runs/123/jobs"))
          return Response.json({ jobs: [{ id: 1, name: "Deploy Staging", conclusion: "failure", steps: [step] }] });
        if (pathname.endsWith("/logs")) return new Response("");
        if (pathname.endsWith("/issues") && request.method === "GET")
          return Response.json([deployIncident, unrelatedIssue]);
        if (pathname.endsWith("/issues")) return receipt(requests.at(-1));
        throw new Error(`Unexpected request: ${request.method} ${url}`);
      };
      return { fetchImpl, requests };
    };

    it.each([
      ["no type", () => Response.json({ number: 6001, state: "open" })],
      ["another type", () => Response.json({ number: 6001, type: { name: "Slice", is_enabled: true } })],
      ["a disabled type", () => Response.json({ number: 6001, type: { name: "Bug", is_enabled: false } })],
      ["a refusal", () => Response.json({ message: "type is invalid" }, { status: 422 })],
    ])("fails the advisory command when creating a circuit answers with %s", async (_label, receipt) => {
      const { fetchImpl, requests } = deployWithoutCircuit(receipt);
      vi.stubGlobal("fetch", fetchImpl);
      const errors = vi.spyOn(console, "error").mockImplementation(() => {});
      const args = ["--repository", "chase-sets/chase-sets", "--source-run-id", "123"];
      try {
        expect(await main([...args, "--checked-at", "2026-07-17T12:00:00.000Z"], {})).toBe(2);
        expect(errors.mock.calls.flat().join()).toMatch(/ISSUE_CREATION_(?:TYPE_MISMATCH|FAILED)/);
      } finally {
        errors.mockRestore();
      }
      expect(requests).toMatchObject([{ method: "POST", type: "Bug" }]);
    });

    // Every way to open or change a circuit goes through this command, whatever token starts it.
    it("fails when another identity opens a circuit, before the circuit repeats", async () => {
      const { fetchImpl, requests } = deployWithoutCircuit(({ body }) =>
        Response.json({
          number: 6001,
          state: "open",
          body,
          user: { login: "synthetic-app[bot]" },
          type: { name: "Bug", is_enabled: true },
        }),
      );
      await expect(
        collectMergeGroupFailureSignatures({
          repository: "chase-sets/chase-sets",
          checkedAt: "2026-07-17T12:00:00.000Z",
          sourceRunId: "123",
          mutate: true,
          fetchImpl,
          apiBaseUrl: "https://api.github.test",
        }),
      ).rejects.toThrow("Circuit issue 6001 was not created by github-actions[bot]");
      // The other identity's incident is not adopted, and the refused circuit has not reached a hold.
      expect(requests.map(({ method, pathname }) => [method, pathname])).toEqual([
        ["POST", "/repos/chase-sets/chase-sets/issues"],
      ]);
      expect(parseCircuitMarker(requests[0].body).state).toBe("observed");
    });
  });

  it("reconciles a non-deploy circuit by title when its marker is malformed", async () => {
    const log = "FAIL tests/a.test.ts > a\nAssertionError: expected 1 to be 2";
    const [expected] = extractFailureSignatures(log, {
      lane: "merge-group",
      workflow: "Platform PR",
      jobName: "Unit Tests",
      stepName: "Run unit tests",
      jobId: 456,
    });
    let patchedBody = "";
    let created = false;
    const response = (body, extra = {}) => ({
      ok: true,
      status: 200,
      headers: { get: () => null },
      json: async () => body,
      arrayBuffer: async () => Buffer.from(String(body)),
      ...extra,
    });
    const fetchImpl = async (url, request) => {
      const parsed = new URL(url);
      if (parsed.pathname.endsWith("/issues") && request.method === "GET") {
        return response([
          {
            number: 5309,
            state: "open",
            title: `[Delivery circuit] merge-group: Unit Tests / Run unit tests [${expected.signature.slice(0, 12)}]`,
            body: "<!-- delivery-failure-signature/v1 {malformed} -->",
            user: { login: "github-actions[bot]" },
          },
        ]);
      }
      if (parsed.pathname.endsWith("/actions/runs/123")) {
        return response({
          id: 123,
          name: "Platform PR",
          path: ".github/workflows/platform-pr.yml",
          event: "merge_group",
          head_repository: { full_name: "chase-sets/chase-sets" },
          conclusion: "failure",
          head_sha: "b".repeat(40),
          run_attempt: 1,
          updated_at: "2026-07-17T12:00:00.000Z",
        });
      }
      if (parsed.pathname.endsWith("/actions/runs/123/jobs")) {
        return response({
          jobs: [
            {
              id: 456,
              name: "Unit Tests",
              conclusion: "failure",
              steps: [{ name: "Run unit tests", conclusion: "failure" }],
            },
          ],
        });
      }
      if (parsed.pathname.endsWith("/actions/jobs/456/logs")) return response(log);
      if (parsed.pathname.endsWith("/issues") && request.method === "POST") {
        created = true;
        return response({
          number: 6000,
          state: "open",
          body: JSON.parse(request.body).body,
          type: { name: "Bug", is_enabled: true },
        });
      }
      if (parsed.pathname.endsWith("/issues/5309") && request.method === "PATCH") {
        patchedBody = JSON.parse(request.body).body;
        return response({ number: 5309, state: "open", title: "existing", body: patchedBody });
      }
      throw new Error(`Unexpected request: ${request.method} ${url}`);
    };

    await collectMergeGroupFailureSignatures({
      repository: "chase-sets/chase-sets",
      checkedAt: "2026-07-17T12:00:00.000Z",
      sourceRunId: "123",
      maxRuns: 1,
      maxJobs: 10,
      maxLogBytes: 1024,
      mutate: true,
      fetchImpl,
      apiBaseUrl: "https://api.github.test",
    });

    expect(created).toBe(false);
    expect(parseCircuitMarker(patchedBody)).toMatchObject({
      signature: expected.signature,
      canonicalIssueNumber: 5309,
    });
  });

  it("surfaces API unavailable and rate-limited state", async () => {
    await expect(
      collectMergeGroupFailureSignatures({
        repository: "chase-sets/chase-sets",
        checkedAt: "2026-07-17T12:00:00.000Z",
        fetchImpl: async () => ({ ok: false, status: 503, headers: { get: () => null } }),
        apiBaseUrl: "https://api.github.test",
      }),
    ).rejects.toThrow("503");
    await expect(
      collectMergeGroupFailureSignatures({
        repository: "chase-sets/chase-sets",
        checkedAt: "2026-07-17T12:00:00.000Z",
        fetchImpl: async () => ({
          ok: true,
          status: 200,
          headers: { get: (name) => (name === "x-ratelimit-remaining" ? "19" : null) },
          json: async () => [],
        }),
        apiBaseUrl: "https://api.github.test",
      }),
    ).rejects.toThrow("rate limit");
  });

  it("records a native failure from a large log once, and PR Required only when it fails alone", async () => {
    const step = (name) => ({
      name,
      conclusion: "failure",
      started_at: FAILED_STEP_CONTEXT.failedStepStartedAt,
      completed_at: FAILED_STEP_CONTEXT.failedStepCompletedAt,
    });
    const native = {
      id: 1,
      name: "Native Crate Tests (2/2)",
      conclusion: "failure",
      steps: [step("Test the selected native crates")],
    };
    const required = {
      id: 2,
      name: "PR Required",
      conclusion: "failure",
      steps: [step("Verify native crate tests")],
    };
    const passed = Array.from({ length: 40 }, (_, index) => ({
      id: 100 + index,
      name: `Passed ${index}`,
      conclusion: "success",
    }));
    const timedOut = { id: 3, name: "Unit Tests (1/2)", conclusion: "cancelled" };
    const nativeLog = completeFailedStepLog(
      [
        "test tests::noise ... ok\n".repeat(20_000),
        "##[group]bounded-contexts/ordering/features/orders/api/ordering-api",
        "test incumbent_tests::the_typescript_is_the_one_this_follows ... FAILED",
        "Native crate tests failed in bounded-contexts/ordering/features/orders/api/ordering-api",
      ].join("\n"),
    );
    const circuits = async (jobs) => {
      const created = [];
      const { record } = await collectMergeGroupFailureSignatures({
        ...parseMergeGroupFailureSignaturesArgs([], {}),
        repository: "chase-sets/chase-sets",
        checkedAt: "2026-07-17T12:00:00.000Z",
        now: () => "2026-07-17T12:00:00.000Z",
        sourceRunId: "123",
        recentDeploys: 0,
        apiBaseUrl: "https://api.github.test",
        fetchImpl: async (url, request) => {
          const { pathname } = new URL(url);
          if (pathname.endsWith("/jobs/1/logs")) return new Response(nativeLog);
          if (pathname.endsWith("/jobs/2/logs")) {
            return new Response(completeFailedStepLog("Native Crate Tests was required but finished with 'failure'."));
          }
          if (pathname.endsWith("/actions/runs/123/jobs")) return Response.json({ jobs });
          if (pathname.endsWith("/actions/runs/123")) {
            return Response.json({
              id: 123,
              name: "Platform PR",
              path: ".github/workflows/platform-pr.yml",
              event: "merge_group",
              head_repository: { full_name: "chase-sets/chase-sets" },
              conclusion: "failure",
              head_sha: "b".repeat(40),
              run_attempt: 1,
              updated_at: "2026-07-17T12:00:00.000Z",
            });
          }
          if (request.method === "GET") return Response.json([unrelatedIssue]);
          const issue = {
            number: 6000,
            state: "open",
            user: { login: "github-actions[bot]" },
            type: { name: "Bug", is_enabled: true },
          };
          const body = JSON.parse(request.body);
          if (request.method === "POST") created.push(body.body);
          return Response.json({ ...issue, ...body, type: issue.type });
        },
      });
      expect(created).toHaveLength(record.circuits.length);
      return { circuits: record.circuits, body: created[0] };
    };

    const both = await circuits([...passed, native, required]);
    expect(both.circuits).toMatchObject([{ job: "Native Crate Tests", rootCauseCode: "native-mirror-drift" }]);
    expect(both.body).toContain("`ordering-api: the_typescript_is_the_one_this_follows`");
    expect((await circuits([...passed, required])).circuits).toMatchObject([{ job: "PR Required" }]);
    // GitHub shows a job that ran out of time as cancelled, so only PR Required tells of it.
    const beside = await circuits([...passed, native, timedOut, required]);
    expect(beside.circuits.map(({ job }) => job)).toEqual(["Native Crate Tests", "PR Required"]);
  });

  describe("run identity", () => {
    const repository = "chase-sets/chase-sets";
    const workflows = [
      ["Platform PR", ".github/workflows/platform-pr.yml", "merge_group"],
      ["Platform Deploy", ".github/workflows/platform-production.yml", "workflow_dispatch"],
      ["Platform Ephemeral Verification", ".github/workflows/platform-ephemeral-verification.yml", "workflow_dispatch"],
    ];
    const evaluatedRuns = async (run, selection, jobs = []) => {
      const fetchImpl = async (url) => {
        const { pathname } = new URL(url);
        if (pathname.endsWith("/issues")) return Response.json([unrelatedIssue]);
        if (pathname.endsWith("/actions/runs/123")) return Response.json(run);
        if (pathname.endsWith("/actions/runs")) return Response.json({ workflow_runs: [run] });
        if (pathname.endsWith("/actions/runs/123/jobs")) return Response.json({ jobs });
        if (pathname.endsWith("/actions/jobs/1/logs")) return new Response("");
        throw new Error(`Unexpected request: ${url}`);
      };
      const { record } = await collectMergeGroupFailureSignatures({
        repository,
        checkedAt: "2026-07-17T12:00:00.000Z",
        mutate: false,
        fetchImpl,
        apiBaseUrl: "https://api.github.test",
        ...selection,
      });
      return record.counts.evaluatedRuns;
    };

    it.each(
      workflows.flatMap(([name, path, event]) => [
        { name, selection: { sourceRunId: "123" }, by: "event", path, event },
        { name, selection: { maxRuns: 10 }, by: "reconciliation", path, event },
      ]),
    )("reads $name by $by only from this repository, its own file and its own event", async (control) => {
      const run = {
        id: 123,
        name: control.name,
        path: control.path,
        event: control.event,
        head_repository: { full_name: repository },
        conclusion: "success",
        run_attempt: 1,
      };
      expect(await evaluatedRuns(run, control.selection)).toBe(1);
      for (const change of [
        { head_repository: { full_name: "synthetic/fork" } },
        { head_repository: null },
        { path: ".github/workflows/other.yml" },
        { path: undefined },
        { event: "pull_request" },
        { name: "Another Workflow" },
      ]) {
        expect(await evaluatedRuns({ ...run, ...change }, control.selection), JSON.stringify(change)).toBe(0);
      }
    });

    it.each(["success", "failure"])("leaves out a run of the API without Node that ends in %s", async (conclusion) => {
      const [name, path, event] = workflows[2];
      const run = {
        id: 123,
        name,
        path,
        event,
        head_repository: { full_name: repository },
        conclusion,
        run_attempt: 1,
      };
      for (const selection of [{ sourceRunId: "123" }, { maxRuns: 10 }]) {
        const alone = [{ id: 1, name: "Native API Alone", conclusion, steps: [] }];
        expect(await evaluatedRuns(run, selection, alone)).toBe(0);
        const verified = [{ id: 1, name: "Verify Release in Ephemeral Namespace", conclusion: "skipped", steps: [] }];
        expect(await evaluatedRuns({ ...run, conclusion: "success" }, selection, verified)).toBe(1);
      }
    });
  });
});

// GitHub sends no workflow_run event for a deploy that was dispatched with GITHUB_TOKEN.
describe("automatic deploys without a workflow_run event", () => {
  const repository = "synthetic/release";
  const minute = (value) => new Date(Date.parse("2026-07-17T12:00:00.000Z") + value * 60_000).toISOString();
  const user = { login: "github-actions[bot]" };
  // The pass refuses an empty issue list, so a repository without circuits still has another bot issue.
  const unrelated = { number: 40, state: "open", title: "Synthetic digest", body: "", user };
  const incident = (number, runId, overrides = {}) => ({
    number,
    user,
    state: "open",
    closed_at: null,
    title: "Incident: Platform Deploy blocking-staging-verification [c0b44f8a31a2]",
    body: `- Workflow run: https://github.com/${repository}/actions/runs/${runId}/attempts/1`,
    ...overrides,
  });

  function deploy(id, at, conclusion, step = "Apply staging") {
    const stage = conclusion === "success" ? "success" : "failure";
    const job = (offset, name, result, steps = []) => ({
      id: id * 10 + offset,
      name,
      conclusion: result,
      run_id: id,
      run_attempt: 1,
      steps,
    });
    return {
      run: {
        id,
        name: "Platform Deploy",
        path: ".github/workflows/platform-production.yml",
        display_title: "Platform Deploy",
        event: "workflow_dispatch",
        head_repository: { full_name: repository },
        head_branch: "main",
        head_sha: String(id % 10).repeat(40),
        run_attempt: 1,
        conclusion,
        run_started_at: minute(at - 20),
        updated_at: minute(at),
      },
      jobs: [
        job(1, "Deploy Staging", stage, stage === "failure" ? [{ name: step, conclusion: "failure" }] : []),
        job(2, "Deploy Production", stage === "success" ? "success" : "skipped"),
      ],
    };
  }

  // One job per attempt of a deploy that was run again and then cancelled.
  function retried(id, at, stages) {
    const entry = deploy(id, at, "cancelled");
    entry.run.run_attempt = stages.length;
    entry.jobs = stages.map((stage, index) => ({
      id: id * 10 + index,
      name: "Deploy Staging",
      run_id: id,
      run_attempt: index + 1,
      started_at: minute(at - 15 + index),
      completed_at: minute(at - 14 + index),
      steps: [{ name: "Apply staging", conclusion: stage.conclusion }],
      ...stage,
    }));
    return entry;
  }

  // Repairs only the production marker: it succeeds, releases nothing and skips the resolver.
  function markerOnly(id, at) {
    const entry = deploy(id, at, "success");
    entry.jobs = [
      ["Reconcile Production Marker Only", "success"],
      ["Resolve Release", "skipped"],
      ["Build Release Image", "skipped"],
      ["Deploy Staging", "skipped"],
      ["Deploy Production", "skipped"],
    ].map(([name, conclusion], index) => ({ id: id * 10 + index, name, conclusion, run_id: id, run_attempt: 1 }));
    return entry;
  }

  // A failed deploy with a resolver log and a failed step whose log is read.
  function logged(id, at, steps = ["Apply staging"]) {
    const entry = deploy(id, at, "failure");
    entry.jobs[0].steps = steps.map((name, index) => ({
      name,
      conclusion: "failure",
      started_at: minute(at - 5 + index),
      completed_at: minute(at - 5 + index),
    }));
    entry.jobs.push({ id: id * 10 + 3, name: "Resolve Release", conclusion: "success", run_id: id, run_attempt: 1 });
    return entry;
  }

  const stepLog = (at, error) =>
    ["##[group]Run synthetic step", "##[endgroup]", error, "##[error]Process completed with exit code 1."]
      .map((line) => `${minute(at)} ${line}`)
      .join("\n");
  const htmlPage = () => new Response("<!DOCTYPE html>\n<html><p>synthetic error page</p></html>");

  function fakeGitHub({ issues = [], deploys = [], afterDeploysRead = () => {}, answer = () => undefined }) {
    const state = { issues: issues.map((issue) => ({ ...issue })), deploys, writes: [], now: 0 };
    Object.assign(state, { groupJobs: [], receipts: [], requests: [] });
    state.jobReads = 0;
    const mergeGroup = {
      id: 1,
      name: "Platform PR",
      path: ".github/workflows/platform-pr.yml",
      event: "merge_group",
      head_repository: { full_name: repository },
      conclusion: "success",
      run_attempt: 1,
    };
    const fetchImpl = async (url, request) => {
      const { pathname, searchParams } = new URL(url);
      const body = request.body ? JSON.parse(request.body) : null;
      state.requests.push(pathname);
      if (request.method !== "GET") state.writes.push({ method: request.method, pathname, body });
      const answered = answer(pathname, request.method);
      if (answered) return answered;
      if (pathname.endsWith("/issues") && request.method === "GET") {
        const since = Date.parse(searchParams.get("since") ?? minute(-1e6));
        return Response.json(state.issues.filter((issue) => Date.parse(issue.updated_at ?? minute(0)) >= since));
      }
      if (pathname.endsWith("/actions/artifacts")) {
        const name = searchParams.get("name");
        const publisher = { head_branch: "main", head_repository_id: 1, repository_id: 1 };
        const artifacts = state.receipts.includes(name) ? [{ name, expired: false, workflow_run: publisher }] : [];
        return Response.json({ artifacts });
      }
      if (pathname.endsWith("/issues")) {
        const created = { ...body, number: 9000 + state.issues.length, state: "open", closed_at: null, user };
        created.type = { name: "Bug", is_enabled: true };
        created.updated_at = minute(state.now);
        state.issues.push(created);
        return Response.json(created);
      }
      const issueNumber = Number(pathname.match(/\/issues\/(\d+)$/)?.[1]);
      if (issueNumber) {
        const issue = state.issues.find((entry) => entry.number === issueNumber);
        Object.assign(issue, body, { updated_at: minute(state.now) });
        if (body.state) issue.closed_at = body.state === "closed" ? minute(state.now) : null;
        return Response.json(issue);
      }
      if (pathname.endsWith("/workflows/platform-production.yml/runs")) {
        const listed = Response.json({ workflow_runs: state.deploys.map((entry) => entry.run) });
        afterDeploysRead(state);
        return listed;
      }
      if (pathname.endsWith("/logs")) return new Response("");
      if (pathname.endsWith("/actions/runs/1")) return Response.json({ ...mergeGroup, updated_at: minute(state.now) });
      if (pathname.endsWith("/actions/runs/1/jobs")) return Response.json({ jobs: state.groupJobs });
      const runId = Number(pathname.match(/\/actions\/runs\/(\d+)\/jobs$/)?.[1]);
      const found = state.deploys.find((entry) => entry.run.id === runId);
      if (found) {
        state.jobReads += 1;
        expect(new URL(url).searchParams.get("filter")).toBe("all");
        return Response.json({ jobs: found.jobs });
      }
      throw new Error(`Unexpected request: ${request.method} ${url}`);
    };
    const pass = async (at, options = {}) => {
      state.now = at;
      state.writes = [];
      const { record } = await collectMergeGroupFailureSignatures({
        repository,
        checkedAt: minute(at),
        sourceRunId: "1",
        recentDeploys: 100,
        mutate: true,
        fetchImpl,
        apiBaseUrl: "https://api.github.test",
        ...options,
      });
      return record;
    };
    const issue = (number) => state.issues.find((entry) => entry.number === number);
    return { state, fetchImpl, pass, issue, marker: (number) => parseCircuitMarker(issue(number).body) };
  }

  describe("after a successful merge group", () => {
    const passed = { sourceWorkflow: "Platform PR", sourceConclusion: "success" };
    const look = (github, at, options = passed) => {
      github.state.writes = [];
      github.state.requests = [];
      return nothingToRecord({
        repository,
        checkedAt: minute(at),
        recentDeploys: 100,
        fetchImpl: github.fetchImpl,
        apiBaseUrl: "https://api.github.test",
        ...options,
      });
    };
    /** The short look's answer. An idle one is proved by a whole pass, which must write nothing. */
    const idleAfter = async (github, at) => {
      const idle = await look(github, at);
      expect(github.state.writes).toEqual([]);
      if (idle) {
        github.state.groupJobs = [{ id: 4, name: "Unit Tests", conclusion: "success" }];
        await github.pass(at);
        expect(github.state.writes).toEqual([]);
      }
      return idle;
    };
    const receiptOf = (id) => `production-marker-recovery-${id}-1`;
    const created = (entry, at) => ({ ...entry, run: { ...entry.run, created_at: minute(at) } });
    const circuit = (number, { lane = "merge-group", observedAt = 0, ...patch } = {}, issue = {}) => {
      const record = mergeCircuitRecord(
        null,
        buildDeliveryFailureSignature({ lane, workflow: "Platform PR", job: "Unit Tests" }),
        [{ runId: 2, runAttempt: 1, jobId: 3, candidateSha: "a".repeat(40), observedAt: minute(observedAt) }],
        minute(observedAt),
      );
      const body = renderCircuitSummary({ ...record, canonicalIssueNumber: number, ...patch });
      return { number, user, state: "open", title: "Synthetic circuit", body, ...issue };
    };
    const idleWith = (issues, at = 5) => idleAfter(fakeGitHub({ issues }), at);

    it("is idle after two requests while every deploy succeeded or gave way to a newer one", async () => {
      const gaveWay = created(deploy(102, 6, "cancelled"), 3);
      gaveWay.jobs = [];
      const deploys = [created(deploy(103, 30, "success"), 6), gaveWay, created(deploy(101, 5, "success"), 0)];
      const github = fakeGitHub({ issues: [unrelated], deploys });
      expect(await look(github, 31)).toBe(true);
      expect(github.state.requests).toHaveLength(2);
      expect(await idleAfter(github, 31)).toBe(true);
    });

    it("finds a failed deploy, and then each of the three successes that recover it", async () => {
      const github = fakeGitHub({ issues: [incident(50, 100)], deploys: [deploy(100, 0, "failure")] });
      expect(await idleAfter(github, 1)).toBe(false);
      await github.pass(1);
      github.state.receipts = [receiptOf(100)];
      expect(await idleAfter(github, 2)).toBe(true);
      for (const [index, at] of [30, 60, 90].entries()) {
        github.state.deploys.unshift(deploy(101 + index, at, "success"));
        expect(await idleAfter(github, at + 1)).toBe(false);
        await github.pass(at + 1);
        expect(await idleAfter(github, at + 2)).toBe(true);
      }
      expect(github.marker(50).state).toBe("recovered");
      // Somebody opens it again by hand.
      github.issue(50).state = "open";
      expect(await idleAfter(github, 95)).toBe(false);
    });

    it("waits for the receipt of a deploy that failed within a day, and reads at most two", async () => {
      const failed = [deploy(102, 60, "failure"), deploy(101, 30, "failure"), deploy(100, 0, "failure")];
      const github = fakeGitHub({ issues: [incident(50, 100)], deploys: failed });
      await github.pass(61);
      github.state.receipts = [receiptOf(102)];
      expect(await idleAfter(github, 62)).toBe(false);
      github.state.receipts = [receiptOf(102), receiptOf(101)];
      expect(await idleAfter(github, 62)).toBe(true);
      await look(github, 62);
      expect(github.state.requests.filter((path) => path.endsWith("/artifacts"))).toHaveLength(2);
      github.state.receipts = [];
      expect(await idleAfter(github, 60 + 24 * 60 + 1)).toBe(true);
    });

    it("reads a deploy that was cancelled for any reason but a newer one, or was started again", async () => {
      const failedStage = { conclusion: "failure" };
      const idleWithDeploys = (...deploys) => idleAfter(fakeGitHub({ issues: [unrelated], deploys }), 90);
      // Cancelled at minute 30. A deploy that queued at that moment explains it, one a minute away does not.
      const cancelled = created(retried(100, 30, [failedStage]), 0);
      expect(await idleWithDeploys(cancelled)).toBe(false);
      for (const at of [1, 29, 31, 60]) {
        expect(await idleWithDeploys(created(deploy(101, 80, "success"), at), cancelled)).toBe(false);
      }
      // Each of these ended as a newer one queued, but it had jobs.
      const newer = created(deploy(101, 80, "success"), 30);
      const again = created(retried(100, 30, [failedStage, { conclusion: "cancelled" }]), 0);
      expect(await idleWithDeploys(newer, again)).toBe(false);
      const failed = fakeGitHub({ issues: [unrelated], deploys: [newer, created(deploy(100, 30, "failure"), 0)] });
      failed.state.receipts = [receiptOf(100)];
      expect(await idleAfter(failed, 90)).toBe(false);
      // An older deploy cannot have pushed it out, however close their times are.
      const older = created(deploy(99, 80, "success"), 29.9);
      expect(await idleWithDeploys(created(retried(100, 30.2, [failedStage]), 30), older)).toBe(false);
      const running = retried(100, 30, [failedStage, { conclusion: null }]);
      running.run.conclusion = null;
      expect(await idleWithDeploys(running)).toBe(false);
    });

    it("counts the success while a merge-group circuit is active, even when its issue was closed by hand", async () => {
      expect(await idleWith([circuit(60)])).toBe(false);
      expect(await idleWith([circuit(60, {}, { state: "closed" })])).toBe(false);
    });

    it("leaves a circuit that has not changed for three days to a whole pass", async () => {
      const github = fakeGitHub({ issues: [circuit(60), { ...unrelated, updated_at: minute(3 * 24 * 60) }] });
      expect(await look(github, 3 * 24 * 60)).toBe(false);
      expect(await look(github, 3 * 24 * 60 + 1)).toBe(true);
    });

    it("leaves a circuit to a whole pass when an older copy is active or its own number is wrong", async () => {
      const staging = { lane: "staging" };
      expect(await idleWith([circuit(60, staging)])).toBe(true);
      expect(await idleWith([circuit(60, { ...staging, canonicalIssueNumber: null })])).toBe(false);
      const newer = { ...staging, observedAt: 1 };
      expect(await idleWith([circuit(60, staging), circuit(61, newer)])).toBe(false);
      const recovered = { state: "recovered", recoveredAt: minute(2) };
      expect(await idleWith([circuit(60, staging), circuit(61, { ...newer, ...recovered }, { state: "closed" })])).toBe(
        false,
      );
      expect(await idleWith([circuit(60, { ...staging, ...recovered }, { state: "closed" }), circuit(61, newer)])).toBe(
        true,
      );
    });

    it("leaves an answer that it cannot trust to a whole pass", async () => {
      vi.spyOn(console, "error").mockReturnValue(undefined);
      const fullPage = Array.from({ length: 100 }, (_, index) => ({ ...unrelated, number: 100 + index }));
      for (const [path, answer] of [
        ["/issues", () => Response.json([])],
        ["/issues", () => Response.json(fullPage)],
        ["/issues", () => new Response("{}", { status: 403 })],
        ["/platform-production.yml/runs", () => Response.json({})],
        ["/actions/artifacts", () => Response.json({})],
        ["/actions/artifacts", () => new Response("{}", { status: 403 })],
      ]) {
        const answers = (pathname) => (pathname.endsWith(path) ? answer() : undefined);
        const settled = [103, 102, 101].map((id) => deploy(id, id - 60, "success"));
        const github = fakeGitHub({ issues: [unrelated], deploys: [...settled, deploy(100, 0, "failure")] });
        github.state.receipts = [receiptOf(100)];
        expect(await look(github, 90)).toBe(true);
        const broken = fakeGitHub({ issues: [unrelated], deploys: github.state.deploys, answer: answers });
        expect(await look(broken, 90)).toBe(false);
      }
    });

    it("never skips another source, a failed group or the daily pass", async () => {
      const github = fakeGitHub({ issues: [unrelated] });
      for (const options of [
        {},
        { ...passed, sourceConclusion: "failure" },
        { ...passed, sourceConclusion: "cancelled" },
        { ...passed, sourceWorkflow: "Platform Deploy" },
        { ...passed, sourceWorkflow: "Platform Ephemeral Verification" },
      ]) {
        expect(await look(github, 5, options)).toBe(false);
      }
    });
  });

  it("marks an open deploy incident on the next pass and leaves it alone after that", async () => {
    const github = fakeGitHub({ issues: [incident(50, 100)], deploys: [deploy(100, 0, "failure")] });
    await github.pass(5);
    expect(github.marker(50)).toMatchObject({
      lane: "staging",
      state: "observed",
      canonicalIssueNumber: 50,
      occurrenceCount: 1,
    });
    await github.pass(10);
    expect(github.state.writes).toEqual([]);
  });

  it("holds on a repeat that ends while the pass is running", async () => {
    const github = fakeGitHub({
      issues: [incident(50, 100)],
      deploys: [deploy(101, 25, "failure"), deploy(100, 0, "failure")],
    });
    await github.pass(24, { now: () => minute(26) });
    expect(github.marker(50)).toMatchObject({
      state: "holding",
      thresholdCrossing: { observedAt: minute(25), detectedAt: minute(26) },
    });
  });

  it("counts a noticed repeat once when its circuit moves to a new incident", async () => {
    const github = fakeGitHub({
      issues: [incident(50, 100)],
      deploys: [deploy(101, 25, "failure"), deploy(100, 0, "failure")],
    });
    await github.pass(26);
    const crossing = { observedAt: minute(25), detectedAt: minute(26) };
    expect(github.marker(50).thresholdCrossing).toEqual(crossing);
    Object.assign(github.issue(50), { state: "closed", closed_at: minute(27) });
    github.state.issues.unshift(incident(51, 102));
    github.state.deploys.unshift(deploy(102, 30, "failure"));
    await github.pass(31);
    expect(github.marker(51).thresholdCrossing).toEqual(crossing);
    expect(github.marker(50)).toMatchObject({ state: "recovered", thresholdCrossing: null });
  });

  it("leaves a recovered repeat's measurement on its own incident when the failure returns in a new one", async () => {
    const github = fakeGitHub({
      issues: [incident(50, 100)],
      deploys: [deploy(101, 25, "failure"), deploy(100, 0, "failure")],
    });
    await github.pass(26);
    const crossing = { observedAt: minute(25), detectedAt: minute(26) };
    github.state.deploys.unshift(...[104, 103, 102].map((id) => deploy(id, 30 + (id - 102) * 5, "success")));
    await github.pass(45);
    expect(github.marker(50)).toMatchObject({ state: "recovered", thresholdCrossing: crossing });

    github.state.issues.unshift(incident(51, 105));
    github.state.deploys.unshift(deploy(105, 200, "failure"));
    await github.pass(201);
    expect(github.marker(51)).toMatchObject({ state: "observed", thresholdCrossing: null });
    expect(github.marker(50)).toMatchObject({ state: "recovered", thresholdCrossing: crossing });

    github.state.deploys.unshift(deploy(106, 210, "failure"));
    await github.pass(212);
    expect(github.marker(51).thresholdCrossing).toEqual({ observedAt: minute(210), detectedAt: minute(212) });
    expect(github.marker(50).thresholdCrossing).toEqual(crossing);
  });

  it("moves the circuit to the new incident when the same failure returns", async () => {
    const github = fakeGitHub({ issues: [incident(50, 100)], deploys: [deploy(100, 0, "failure")] });
    await github.pass(5);
    // The incident was closed by hand, so its circuit is still active when the failure returns.
    Object.assign(github.issue(50), { state: "closed", closed_at: minute(10) });
    github.state.issues.unshift(incident(51, 101));
    github.state.deploys.unshift(deploy(101, 25, "failure"));
    const record = await github.pass(30);

    expect(github.marker(51)).toMatchObject({ state: "holding", occurrenceCount: 2, canonicalIssueNumber: 51 });
    expect(github.issue(51).state).toBe("open");
    expect(github.marker(50)).toMatchObject({ state: "recovered", recoveryReason: "circuit continues in #51" });
    expect(github.issue(50).state).toBe("closed");
    expect(record.counts).toMatchObject({ activeSignatures: 1, holding: 1 });
  });

  it("records a failure from before its incident closed without opening the incident again", async () => {
    const github = fakeGitHub({
      issues: [incident(50, 100, { state: "closed", closed_at: minute(30) })],
      deploys: [deploy(101, 30, "success"), deploy(100, 0, "failure")],
    });
    await github.pass(35);
    expect(github.issue(50).state).toBe("closed");
    expect(github.marker(50)).toMatchObject({ state: "observed", consecutiveSuccesses: 1 });
  });

  it("recovers a hold only on successes after its last failure, and keeps it recovered", async () => {
    const github = fakeGitHub({
      issues: [incident(50, 100)],
      deploys: [
        deploy(104, 25, "failure"),
        deploy(103, -10, "success"),
        deploy(102, -20, "success"),
        deploy(101, -30, "success"),
        deploy(100, 0, "failure"),
      ],
    });
    await github.pass(26);
    expect(github.marker(50)).toMatchObject({ state: "holding", consecutiveSuccesses: 0 });

    for (const [index, at] of [50, 75, 100].entries()) {
      github.state.deploys.unshift(deploy(105 + index, at, "success"));
      await github.pass(at + 1);
    }
    expect(github.marker(50)).toMatchObject({ state: "recovered", recoveredAt: minute(100) });
    expect(github.issue(50).state).toBe("closed");
    await github.pass(110);
    expect(github.state.writes).toEqual([]);
  });

  it("keeps a failure unsettled until three later full deploys succeed", () => {
    const failed = deploy(100, 0, "failure").run;
    const successes = [30, 60, 90].map((at, index) => deploy(101 + index, at, "success").run);
    const recovery = { ...successes[2], display_title: "Platform Deploy (staging recovery only)" };
    const cancelled = deploy(105, 95, "cancelled").run;
    const running = { ...deploy(106, 96, "failure").run, conclusion: null };
    const passedOnRetry = { ...successes[0], run_attempt: 2 };
    expect(unsettledDeployRuns([failed, ...successes.slice(0, 2), recovery])).toEqual([failed]);
    expect(unsettledDeployRuns([failed, ...successes])).toEqual([]);
    expect(unsettledDeployRuns([failed, ...successes], (run) => run.id !== 102)).toEqual([failed]);
    expect(unsettledDeployRuns([cancelled, running, passedOnRetry])).toEqual([cancelled, running, passedOnRetry]);
  });

  it("adopts an incident that is filed while the pass reads GitHub", async () => {
    const deploys = [];
    const github = fakeGitHub({
      deploys,
      issues: [unrelated],
      afterDeploysRead: (state) => {
        if (state.issues.length === 1) state.issues.push(incident(50, 100));
      },
    });
    deploys.push(deploy(100, 0, "failure"));
    await github.pass(5);
    expect(github.marker(50)).toMatchObject({ state: "observed", canonicalIssueNumber: 50 });
    expect(github.state.issues).toHaveLength(2);
  });

  it("records every failed attempt of a deploy whose last attempt was cancelled", async () => {
    const failed = { conclusion: "failure" };
    const github = fakeGitHub({
      issues: [incident(50, 100)],
      deploys: [retried(100, 0, [failed, failed, { conclusion: "cancelled" }])],
    });
    await github.pass(5);
    expect(github.marker(50).observations.map((entry) => [entry.runAttempt, entry.jobId, entry.observedAt])).toEqual([
      [1, 1000, minute(-14)],
      [2, 1001, minute(-13)],
    ]);
    await github.pass(10);
    expect(github.state.writes).toEqual([]);
  });

  it("reads the finished attempts of a deploy that is running again, not the current one", async () => {
    const failed = { conclusion: "failure" };
    const rerunning = retried(100, 0, [failed, failed]);
    rerunning.run.conclusion = null;
    const github = fakeGitHub({ issues: [incident(50, 100)], deploys: [rerunning] });
    await github.pass(5);
    expect(github.marker(50).observations.map((entry) => entry.runAttempt)).toEqual([1]);
    rerunning.run.conclusion = "failure";
    await github.pass(10);
    expect(github.marker(50).observations.map((entry) => entry.runAttempt)).toEqual([1, 2]);
  });

  it("records a stage that ran to its time limit, but not one that was stopped early", async () => {
    const stopped = (minutes) => ({
      conclusion: "cancelled",
      started_at: minute(-minutes),
      completed_at: minute(0),
    });
    const github = fakeGitHub({
      issues: [unrelated],
      deploys: [retried(101, 0, [stopped(180)]), retried(100, 0, [stopped(179)])],
    });
    const record = await github.pass(5);
    expect(record.circuits).toHaveLength(1);
    expect(record.circuits[0]).toMatchObject({ lane: "staging", step: "Apply staging", runId: 101 });
  });

  it("counts a failed job once, and not at all when a later attempt passed it", () => {
    const job = (id, run_attempt, conclusion, started_at) => ({
      id,
      name: "Deploy Staging",
      run_attempt,
      conclusion,
      started_at,
    });
    const first = job(1, 1, "failure", minute(0));
    const kept = job(2, 2, "failure", minute(0));
    const again = job(3, 3, "timed_out", minute(9));
    expect(failedDeployJobs([first, kept, again])).toEqual([first, again]);
    expect(failedDeployJobs([first, kept, job(4, 3, "success", minute(9))])).toEqual([]);
    expect(failedDeployJobs([first, job(5, 2, "skipped", minute(9))])).toEqual([first]);
  });

  it("knows the time limit of each deploy stage", async () => {
    const workflow = parse(
      await readFile(new URL("../.github/workflows/platform-production.yml", import.meta.url), "utf8"),
    );
    const stages = Object.values(workflow.jobs).filter((job) =>
      ["staging", "production"].includes(laneForJob("Platform Deploy", job.name)),
    );
    expect(DEPLOY_STAGE_LIMIT_MINUTES).toEqual(
      Object.fromEntries(stages.map((job) => [job.name, job["timeout-minutes"]])),
    );
  });

  it("keeps the issue of a hold open until the hold is lifted", async () => {
    const github = fakeGitHub({
      issues: [incident(50, 100, { state: "closed", closed_at: minute(30) })],
      deploys: [deploy(101, 20, "failure"), deploy(100, 0, "failure")],
    });
    await github.pass(35);
    expect(github.marker(50)).toMatchObject({ state: "holding" });
    expect(github.issue(50).state).toBe("open");

    // A successful production deploy closes the incident before this pass counts that success.
    Object.assign(github.issue(50), { state: "closed", closed_at: minute(60) });
    github.state.deploys.unshift(deploy(102, 60, "success"));
    await github.pass(61);
    expect(github.marker(50)).toMatchObject({ state: "holding", consecutiveSuccesses: 1 });
    expect(github.issue(50).state).toBe("open");
  });

  it("bounds the job reads of one pass", async () => {
    const deploys = Array.from({ length: 100 }, (_, index) => deploy(200 - index, -index, "cancelled"));
    for (const entry of deploys) entry.jobs = [];
    const github = fakeGitHub({ issues: [unrelated], deploys });
    await github.pass(5);
    expect(github.state.jobReads).toBe(30);
  });

  it("refuses a malformed deploy or job page instead of reading it as no failures", async () => {
    const unreadableJobs = deploy(100, 0, "failure");
    delete unreadableJobs.jobs;
    const jobs = fakeGitHub({ issues: [incident(50, 100)], deploys: [unreadableJobs] });
    await expect(jobs.pass(5)).rejects.toThrow("malformed page");
    expect(jobs.state.writes).toEqual([]);

    const runs = fakeGitHub({ issues: [incident(50, 100)], deploys: { map: () => undefined } });
    await expect(runs.pass(5)).rejects.toThrow("malformed page");
  });

  it("lifts a hold on three real deploys, whatever marker-only runs come between them", async () => {
    const buildHold = circuit({
      ...signature({ lane: "release-dispatch", workflow: "Platform Deploy", job: "Build Release Image" }),
      canonicalIssueNumber: 60,
    });
    const logReads = [];
    const github = fakeGitHub({
      issues: [incident(50, 100), { ...unrelated, number: 60, body: renderCircuitMarker(buildHold) }],
      deploys: [deploy(101, 20, "failure"), deploy(100, 0, "failure")],
      answer: (pathname) => {
        if (!pathname.endsWith("/logs")) return undefined;
        logReads.push(pathname);
        return new Response("BlobNotFound", { status: 404 });
      },
    });
    await github.pass(21);
    expect(github.marker(50)).toMatchObject({ state: "holding" });

    const successes = [];
    const releases = [];
    for (const [index, next] of [deploy, markerOnly, deploy, markerOnly, deploy].entries()) {
      github.state.deploys.unshift(next(102 + index, 30 + index * 10, "success"));
      await github.pass(31 + index * 10);
      successes.push(github.marker(50).consecutiveSuccesses);
      releases.push(github.marker(60).consecutiveSuccesses);
    }
    expect(successes).toEqual([1, 1, 2, 2, 3]);
    expect(github.marker(50).state).toBe("recovered");
    expect(releases).toEqual([0, 0, 0, 0, 0]);
    expect(github.marker(60).state).toBe("holding");
    expect(logReads).toEqual([]);
  });

  it.each([404, 410])("records a failure whose job logs answer %i, from the run's own commit", async (status) => {
    const github = fakeGitHub({
      issues: [incident(50, 107)],
      deploys: [logged(107, 0)],
      answer: (pathname) => (pathname.endsWith("/logs") ? new Response("gone", { status }) : undefined),
    });
    await github.pass(5);
    expect(github.marker(50)).toMatchObject({
      step: "Apply staging",
      errorShape: "unknown failure",
      candidateSha: "7".repeat(40),
    });
  });

  it.each([
    ["resolver log", "/jobs/1003/logs", "503", () => new Response("", { status: 503 })],
    ["failed step log", "/jobs/1001/logs", "503", () => new Response("", { status: 503 })],
    ["resolver log", "/jobs/1003/logs", "HTML page", htmlPage],
    ["failed step log", "/jobs/1001/logs", "HTML page", htmlPage],
    ["job list", "/runs/100/jobs", "JSON", htmlPage],
  ])("reads the %s once more, then stops the pass without writing (%s, %s)", async (_name, path, message, bad) => {
    for (const failures of [1, 2]) {
      let reads = 0;
      const github = fakeGitHub({
        issues: [incident(50, 100)],
        deploys: [logged(100, 0)],
        answer: (pathname) => {
          if (pathname.endsWith(path)) {
            reads += 1;
            if (reads <= failures) return bad();
          }
          if (pathname.endsWith("/jobs/1001/logs")) return new Response(stepLog(-5, "synthetic provider refusal"));
          if (pathname.endsWith("/jobs/1003/logs")) return new Response(`Resolved release commit ${"c".repeat(40)}`);
          return undefined;
        },
      });
      if (failures === 1) {
        await github.pass(5);
        expect(github.marker(50)).toMatchObject({
          errorShape: "synthetic provider refusal",
          candidateSha: "c".repeat(40),
        });
      } else {
        await expect(github.pass(5)).rejects.toThrow(message);
        expect(github.state.writes).toEqual([]);
      }
      expect(reads).toBe(2);
    }
  });

  it("does not repeat a write that GitHub answers with an error", async () => {
    const github = fakeGitHub({
      issues: [incident(50, 100)],
      deploys: [deploy(100, 0, "failure")],
      answer: (_pathname, method) => (method === "GET" ? undefined : new Response("", { status: 502 })),
    });
    await expect(github.pass(5)).rejects.toThrow("502");
    expect(github.state.writes).toHaveLength(1);
  });

  it("names a job by its first failed step, so different faults do not share a circuit", async () => {
    const github = fakeGitHub({
      issues: [unrelated],
      deploys: [
        logged(101, 60, ["Verify staging", "Upload evidence"]),
        logged(100, 0, ["Apply staging", "Upload evidence"]),
      ],
      answer: (pathname) => {
        if (pathname.endsWith("/jobs/1001/logs")) return new Response(stepLog(-5, "synthetic provider refusal"));
        if (pathname.endsWith("/jobs/1011/logs")) return new Response(stepLog(55, "synthetic check refusal"));
        return undefined;
      },
    });
    const { circuits } = await github.pass(65);
    expect(circuits.map(({ step, errorShape, state }) => [step, errorShape, state])).toEqual([
      ["Apply staging", "synthetic provider refusal", "observed"],
      ["Verify staging", "synthetic check refusal", "observed"],
    ]);
  });

  it("reads recent deploys on every command-line pass", () => {
    expect(parseMergeGroupFailureSignaturesArgs(["--source-run-id", "123"], {}).recentDeploys).toBe(100);
  });
});
describe("workflow contracts", () => {
  it("keeps ordinary PR completions out of the serialized delivery writer queue", async () => {
    const workflow = parse(
      await readFile(
        new URL("../.github/workflows/platform-merge-group-failure-signatures.yml", import.meta.url),
        "utf8",
      ),
    );
    expect(workflow.concurrency).toBeUndefined();
    expect(workflow.jobs.evaluate.if).toBe(
      "github.event.workflow_run.name != 'Platform PR' || github.event.workflow_run.event != 'pull_request'",
    );
    expect(workflow.jobs.evaluate.concurrency).toEqual({
      group: "platform-delivery-failure-signatures",
      "cancel-in-progress": false,
      queue: "max",
    });
    expect(workflow.jobs.reporter.concurrency).toEqual({
      group: "platform-delivery-failure-signatures-alert",
      "cancel-in-progress": false,
      queue: "max",
    });
    expect(workflow.on.workflow_dispatch).toEqual({});
    expect(workflow.on.workflow_run).toEqual({
      workflows: ["Platform PR", "Platform Deploy", "Platform Ephemeral Verification"],
      types: ["completed"],
    });
    expect(workflow.jobs.evaluate.permissions.issues).toBe("write");
  });

  it("leaves out the record and the receipts only after an idle pass", async () => {
    const workflow = parse(
      await readFile(
        new URL("../.github/workflows/platform-merge-group-failure-signatures.yml", import.meta.url),
        "utf8",
      ),
    );
    const { evaluate, receipts } = workflow.jobs;
    expect(evaluate.outputs).toEqual({ idle: "${{ steps.evaluate.outputs.idle }}" });
    const evaluation = evaluate.steps.find((step) => step.id === "evaluate");
    expect(evaluation.env.SOURCE_CONCLUSION).toBe("${{ github.event.workflow_run.conclusion || '' }}");
    const conditional = evaluate.steps.filter((step) => step.if?.includes("idle"));
    expect(conditional.map((step) => step.if)).toEqual(
      Array(2).fill("${{ always() && steps.evaluate.outputs.idle != 'true' }}"),
    );
    expect(receipts).toMatchObject({
      needs: "evaluate",
      if: "${{ !cancelled() && needs.evaluate.result != 'skipped' && needs.evaluate.outputs.idle != 'true' }}",
      uses: "./.github/workflows/platform-production-marker-recovery-receipt.yml",
    });
  });

  it("requires one canonical delivery failure signature receipt", async () => {
    const workflow = await readFile(
      new URL("../.github/workflows/platform-merge-group-failure-signatures.yml", import.meta.url),
      "utf8",
    );
    expect(workflow).toContain("Validate canonical delivery failure signature artifact");
    expect(workflow).toContain('test -s \"$record\"');
    // The receipt check must accept what the evaluator writes, not a copied name.
    const { record } = await collectMergeGroupFailureSignatures({
      repository: "chase-sets/chase-sets",
      checkedAt: "2026-07-17T12:00:00.000Z",
      mutate: false,
      fetchImpl: async (url) => ({
        ok: true,
        status: 200,
        headers: { get: () => null },
        json: async () => (new URL(url).pathname.endsWith("/actions/runs") ? { workflow_runs: [] } : [unrelatedIssue]),
      }),
      apiBaseUrl: "https://api.github.test",
    });
    const accepted = [...workflow.matchAll(/record\?\.schemaVersion !== "([^"]+)"/gu)].map((match) => match[1]);
    expect(accepted).toEqual([record.schemaVersion]);
    expect(workflow).toContain("path: artifacts/release-health/delivery-failure-signatures.json");
    expect(workflow).toContain("if-no-files-found: error");
    expect(workflow).not.toContain("delivery-failure-signatures.*");
  });
});
