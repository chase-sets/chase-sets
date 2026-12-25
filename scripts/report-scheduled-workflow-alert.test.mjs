import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { parse } from "yaml";
import { describe, expect, it, vi } from "vitest";

const actionPath = resolve(".github", "actions", "report-scheduled-workflow-alert", "action.yml");
const action = parse(readFileSync(actionPath, "utf8"));
const step = action.runs.steps[0];
const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;

function actionHarness(options = {}) {
  const runAttempt = Object.hasOwn(options, "runAttempt") ? options.runAttempt : "7";
  const status = options.status ?? "failure";
  const dryRun = options.dryRun ?? "true";
  const createType = Object.hasOwn(options, "createType") ? options.createType : { name: "Bug", is_enabled: true };
  const openIssue = options.openIssue ?? null;
  const notices = [];
  const failures = [];
  const calls = [];
  const markerComments = [];
  const env = {
    ALERT_WORKFLOW_NAME: "Synthetic issue 6497 workflow",
    ALERT_STATUS: status,
    ALERT_SUMMARY: "Synthetic summary",
    ALERT_DETAILS: "Synthetic details",
    ALERT_ISSUE_TITLE: "[ops-alert] Synthetic issue 6497 workflow failing",
    ALERT_LABELS: "kind:ops,area:ops",
    ALERT_DRY_RUN: dryRun,
  };
  if (runAttempt !== undefined) {
    env.ALERT_RUN_ATTEMPT = runAttempt;
  }
  for (const [name, expression] of Object.entries(step.env)) {
    const input = /^\$\{\{ inputs\.([\w-]+) \}\}$/.exec(expression)?.[1];
    if (input && Object.hasOwn(options.inputs ?? {}, input)) {
      env[name] = options.inputs[input];
    }
  }
  const github = {
    rest: {
      search: {
        issuesAndPullRequests: vi.fn(async (input) => {
          calls.push(["search", input]);
          return { data: { items: openIssue ? [openIssue] : [] } };
        }),
      },
      issues: {
        listComments: vi.fn(),
        create: vi.fn(async (input) => {
          calls.push(["create", input]);
          return { data: { number: 6497, type: createType } };
        }),
        createComment: vi.fn(async (input) => calls.push(["comment", input])),
        update: vi.fn(async (input) => calls.push(["update", input])),
      },
    },
    paginate: vi.fn(async () => markerComments),
  };
  const context = {
    repo: { owner: "synthetic-owner", repo: "synthetic-repo" },
    serverUrl: "https://github.synthetic.invalid",
    runId: 30807236942,
    eventName: "schedule",
    ref: "refs/heads/main",
    sha: "a".repeat(40),
  };
  const core = {
    setFailed: (message) => failures.push(message),
    notice: (message) => notices.push(message),
    info: vi.fn(),
  };
  return {
    calls,
    core,
    env,
    failures,
    github,
    markerComments,
    notices,
    run: async () => {
      const script = new AsyncFunction("github", "context", "core", "process", step.with.script);
      await script(github, context, core, { env });
    },
  };
}

describe("report scheduled workflow alert action", () => {
  it("does not create, comment on, or update an issue during dry run", async () => {
    const harness = actionHarness();

    await harness.run();

    expect(harness.calls.map(([operation]) => operation)).toEqual(["search"]);
    expect(harness.calls.filter(([operation]) => ["create", "comment", "update"].includes(operation))).toEqual([]);
  });

  it("passes github.run_attempt explicitly and emits synthetic attempt 7 in both marker and body during dry run", async () => {
    expect(step.env.ALERT_RUN_ATTEMPT).toBe("${{ github.run_attempt }}");
    const harness = actionHarness();

    await harness.run();

    expect(harness.failures).toEqual([]);
    expect(harness.notices).toHaveLength(1);
    const notice = JSON.parse(harness.notices[0]);
    expect(notice.marker).toBe("<!-- scheduled-workflow-alert:Synthetic issue 6497 workflow:30807236942:7:failure -->");
    expect(notice.commentBody).toContain("- Run attempt: 7");
  });

  it.each([undefined, "", "0", "-1", "1.5", "seven"])(
    "fails closed for invalid run attempt %s before any GitHub request",
    async (runAttempt) => {
      const harness = actionHarness({ runAttempt });

      await harness.run();

      expect(harness.failures).toEqual(["github.run_attempt must be a positive integer."]);
      expect(harness.calls).toEqual([]);
      expect(harness.notices).toEqual([]);
    },
  );

  it("preserves one-open-issue creation and includes the attempt marker in the issue body", async () => {
    const harness = actionHarness({ dryRun: "false" });

    await harness.run();

    expect(harness.calls.map(([operation]) => operation)).toEqual(["search", "create"]);
    expect(harness.failures).toEqual([]);
    expect(harness.calls[1][1].type).toBe("Bug");
    expect(harness.calls[1][1].body).toContain(
      "<!-- scheduled-workflow-alert:Synthetic issue 6497 workflow:30807236942:7:failure -->",
    );
  });

  it("preserves idempotent failure comments and recovery closure", async () => {
    const openIssue = {
      number: 6497,
      title: "[ops-alert] Synthetic issue 6497 workflow failing",
    };
    const failureHarness = actionHarness({ dryRun: "false", openIssue });
    failureHarness.markerComments.push({
      body: "<!-- scheduled-workflow-alert:Synthetic issue 6497 workflow:30807236942:7:failure -->",
    });

    await failureHarness.run();

    expect(failureHarness.calls.map(([operation]) => operation)).toEqual(["search"]);

    const recoveryHarness = actionHarness({ dryRun: "false", openIssue, status: "success" });
    await recoveryHarness.run();

    expect(recoveryHarness.calls.map(([operation]) => operation)).toEqual(["search", "comment", "update"]);
    expect(recoveryHarness.calls.at(-1)[1]).toMatchObject({
      issue_number: 6497,
      state: "closed",
      state_reason: "completed",
    });
  });
});

const reporterAction = "./.github/actions/report-scheduled-workflow-alert";
const callerCases = [
  { file: "platform-ci-flake-digest.yml", producers: ["digest"], schedules: ["0 15 * * 1"] },
  {
    file: "platform-coverage.yml",
    producers: ["coverage-fast", "coverage-db", "coverage-summary"],
    schedules: ["41 9 * * *"],
    advisory: true,
  },
  { file: "platform-db-duration-drift.yml", producers: ["digest"], schedules: ["0 16 * * *"] },
  { file: "platform-delivery-health.yml", producers: ["publish"], schedules: ["17 * * * *", "43 8 * * *"] },
  { file: "platform-merge-group-failure-signatures.yml", producers: ["evaluate"], schedules: ["37 12 * * *"] },
  { file: "platform-merge-queue-posture.yml", producers: ["posture"], schedules: ["17 11 * * *"] },
  {
    file: "platform-preview-cleanup.yml",
    prerequisite: "validate-cleanup-ref",
    producers: [
      "discover-preview-cleanup",
      "discover-stale-verification",
      "destroy-preview",
      "destroy-stale-verification",
      "discover-stale-verification-webhooks",
      "delete-stale-verification-webhooks",
      "discover-stale-gate",
      "destroy-stale-gate",
      "report-stale-gate-sweep",
      "retire-idle-draft-previews",
    ],
    schedules: ["17 10 * * *", "47 */3 * * *"],
  },
];

function dependencies(job) {
  return Array.isArray(job.needs) ? job.needs : job.needs ? [job.needs] : [];
}

// Evaluate the callers' small expression vocabulary, including Actions' implicit
// success gate. Unknown syntax fails the test rather than silently approximating it.
function condition(expression, { needs = {}, status = "success", success = status === "success", github = {} } = {}) {
  if (expression === undefined) return success;
  const source = expression.replace(/^\$\{\{\s*|\s*\}\}$/g, "");
  function atom(value) {
    if (value === "always()") return true;
    if (value === "success()") return success;
    if (value === "failure()") return status === "failure";
    if (value === "cancelled()") return status === "cancelled";
    if (value.startsWith("!")) return !atom(value.slice(1));
    if (value === "github.run_attempt == 1") return github.runAttempt === 1;
    const trigger = /^github\.(event_name|event\.schedule) == '([^']+)'$/.exec(value);
    if (trigger) return github[trigger[1]] === trigger[2];
    const dependency = /^needs\.([\w-]+)\.result == '([^']+)'$/.exec(value);
    if (dependency) return needs[dependency[1]]?.result === dependency[2];
    const output = /^needs\.([\w-]+)\.outputs\.(\w+) != '([^']+)'$/.exec(value);
    if (output) return needs[output[1]]?.outputs?.[output[2]] !== output[3];
    const contains = /^contains\(needs\.\*\.(result|outputs\.alert_status), '([^']+)'\)$/.exec(value);
    if (contains) {
      return Object.values(needs).some(
        (need) => (contains[1] === "result" ? need.result : need.outputs?.alert_status) === contains[2],
      );
    }
    throw new Error(`Unsupported caller condition: ${value}`);
  }
  const result = source
    .split(/\s+\|\|\s+/)
    .map((part) =>
      part
        .split(/\s+&&\s+/)
        .map(atom)
        .every(Boolean),
    )
    .some(Boolean);
  return (/\b(always|success|failure|cancelled)\(\)/.test(source) || success) && result;
}

function producerResult(job, { result = "success", failedStep = 0, error = "", outputs: reported = {} } = {}) {
  const outputs = { ...reported };
  if (job.outputs?.alert_status) {
    const binding = /^\$\{\{ steps\.([\w-]+)\.outputs\.status \}\}$/.exec(job.outputs.alert_status);
    if (!binding) throw new Error("Unsupported alert status output binding");
    const captureIndex = job.steps.findIndex((candidate) => candidate.id === binding[1]);
    const capture = job.steps[captureIndex];
    if (capture && result !== "skipped") {
      const status = result === "failure" && failedStep >= captureIndex ? "success" : result;
      if (condition(capture.if, { status })) {
        expect(capture.run).toBe('echo "status=${{ job.status }}" >> "$GITHUB_OUTPUT"');
        outputs.alert_status = status;
      }
    }
  }
  return { result: job["continue-on-error"] && result === "failure" ? "success" : result, outputs, error };
}

function reporterSteps(workflow, states = {}, github = {}) {
  const reporter = workflow.jobs.reporter;
  const needs = Object.fromEntries(
    dependencies(reporter).map((id) => [id, producerResult(workflow.jobs[id], states[id])]),
  );
  if (!condition(reporter.if, { needs, success: Object.values(needs).every((need) => need.result === "success") })) {
    return [];
  }
  return reporter.steps.filter((candidate) => condition(candidate.if, { needs, github }));
}

function reachedAlerts(workflow, states = {}) {
  return reporterSteps(workflow, states).filter((candidate) => candidate.uses === reporterAction);
}

function assertFailureObserved(workflow, producer, failedStep = 0) {
  expect(reachedAlerts(workflow, { [producer]: { result: "failure", failedStep } })).toHaveLength(1);
}

function assertReporterBoundary(workflow, { producers, prerequisite, advisory }) {
  const reporter = workflow.jobs.reporter;
  const expectedNeeds = prerequisite ? [prerequisite, ...producers] : [...producers];
  expect(Object.keys(workflow.jobs).sort()).toEqual([...expectedNeeds, "reporter"].sort());
  expect(dependencies(reporter).sort()).toEqual(expectedNeeds.sort());
  expect(reporter.permissions).toEqual({ contents: "read", issues: "write" });
  expect(reporter.environment).toBeUndefined();
  expect(reporter.env).toBeUndefined();
  const alertIndex = reporter.steps.findIndex((candidate) => candidate.uses === reporterAction);
  expect(alertIndex).toBeGreaterThan(0);
  const checkout = reporter.steps
    .slice(0, alertIndex)
    .find((candidate) => candidate.uses?.startsWith("actions/checkout@"));
  expect(checkout?.uses).toMatch(/^actions\/checkout@[a-f0-9]{40}$/);
  expect(checkout?.if).toBeUndefined();
  expect(checkout?.with).toBeUndefined();
  const alert = reporter.steps[alertIndex];
  expect(alert["continue-on-error"]).toBeUndefined();
  expect(alert.with["github-token"]).toBe("${{ github.token }}");
  expect(alert.with["workflow-name"]).toBe(workflow.name);
  expect(alert.with["alert-status"]).toBe("failure");
  for (const key of ["alert-summary", "alert-details"]) {
    expect(alert.with[key] ?? "").not.toContain("${{");
    expect((alert.with[key] ?? "").length).toBeLessThan(256);
  }
  if (advisory) {
    for (const id of producers) expect(workflow.jobs[id]["continue-on-error"]).toBe(true);
  }
  expect(reporter["continue-on-error"]).not.toBe(true);
}

async function executedReporterResult(workflow, producer, createType) {
  const [alert] = reachedAlerts(workflow, { [producer]: { result: "failure" } });
  if (!alert) throw new Error("Failed producer did not reach the reporter");
  const harness = actionHarness({ dryRun: "false", createType, inputs: alert.with });
  await harness.run();
  const failed = harness.failures.length > 0 && !alert["continue-on-error"];
  return producerResult(workflow.jobs.reporter, { result: failed ? "failure" : "success" }).result;
}

const scheduled = (schedule, runAttempt = 1) => ({ event_name: "schedule", "event.schedule": schedule, runAttempt });
const manual = { event_name: "workflow_dispatch", runAttempt: 1 };
const recoveryCases = [
  { file: "platform-db-duration-drift.yml", job: "digest", cron: "0 16 * * *" },
  { file: "platform-ci-flake-digest.yml", job: "digest", cron: "0 15 * * 1" },
  { file: "platform-merge-group-failure-signatures.yml", job: "evaluate", cron: "37 12 * * *" },
  { file: "platform-preview-cleanup.yml", job: "reporter", cron: "17 10 * * *" },
];

describe.each(recoveryCases)("scheduled workflow recovery $file", ({ file, job: jobId, cron }) => {
  const workflow = parse(readFileSync(resolve(".github/workflows", file), "utf8"));
  const job = workflow.jobs[jobId];
  const closers = job.steps.filter((step) => step.uses === reporterAction && step.with["alert-status"] === "success");

  it("closes the workflow's own open alert after a clean scheduled run", async () => {
    expect(closers).toHaveLength(1);
    const [closer] = closers;
    // Last, so no later step can fail after the alert has been closed.
    expect(job.steps.at(-1)).toBe(closer);
    expect(job.steps[0].uses).toMatch(/^actions\/checkout@[a-f0-9]{40}$/);
    expect((job.permissions ?? workflow.permissions).issues).toBe("write");
    expect(closer["continue-on-error"]).toBeUndefined();
    expect(closer.with["workflow-name"]).toBe(workflow.name);
    expect(condition(closer.if, { github: scheduled(cron) })).toBe(true);

    const title = `[ops-alert] ${workflow.name} failing`;
    const harness = actionHarness({
      dryRun: "false",
      openIssue: { number: 6497, title },
      inputs: { ...closer.with, "issue-title": title },
    });
    await harness.run();
    expect(harness.calls.map(([operation]) => operation)).toEqual(["search", "comment", "update"]);
    expect(harness.calls.at(-1)[1]).toMatchObject({ state: "closed", state_reason: "completed" });
  });

  it("does not close it after a failure, a re-run or a manual run", () => {
    const [closer] = closers;
    expect(condition(closer.if, { status: "failure", github: scheduled(cron) })).toBe(false);
    expect(condition(closer.if, { github: scheduled(cron, 2) })).toBe(false);
    expect(condition(closer.if, { github: manual })).toBe(false);
  });
});

describe("preview cleanup recovery", () => {
  const workflow = parse(readFileSync(resolve(".github/workflows/platform-preview-cleanup.yml"), "utf8"));
  const daily = scheduled("17 10 * * *");
  const statuses = (states, github) =>
    reporterSteps(workflow, states, github)
      .filter((candidate) => candidate.uses === reporterAction)
      .map((candidate) => candidate.with["alert-status"]);

  it("waits for the daily sweep, because the 3-hourly run skips some cleanup jobs", () => {
    expect(statuses({}, daily)).toEqual(["success"]);
    expect(statuses({}, scheduled("47 */3 * * *"))).toEqual([]);
  });

  it.each(dependencies(workflow.jobs.reporter).filter((id) => id !== "validate-cleanup-ref"))(
    "keeps the alert open when %s failed or was cancelled",
    (producer) => {
      expect(statuses({ [producer]: { result: "failure" } }, daily)).toEqual(["failure"]);
      expect(statuses({ [producer]: { result: "cancelled" } }, daily)).toEqual([]);
    },
  );

  // The sweep exits 0 when it could not list every kind of leftover, and says so only in its result output.
  it("keeps the alert open when the sweep succeeded but was incomplete", () => {
    const sweep = "discover-preview-cleanup";
    expect(workflow.jobs[sweep].outputs.result).toBe("${{ steps.targets.outputs.result }}");
    expect(statuses({ [sweep]: { outputs: { result: "warning" } } }, daily)).toEqual([]);
    expect(statuses({ [sweep]: { outputs: { result: "success" } } }, daily)).toEqual(["success"]);
    expect(statuses({ [sweep]: { outputs: { result: "empty" } } }, daily)).toEqual(["success"]);
  });
});

describe.each(callerCases)("scheduled workflow caller $file", (entry) => {
  const workflow = parse(readFileSync(resolve(".github/workflows", entry.file), "utf8"));

  it("preserves the schedule and uses a trusted, narrowly permitted reporter boundary", () => {
    expect(workflow.on.schedule.map(({ cron }) => cron)).toEqual(entry.schedules);
    assertReporterBoundary(workflow, entry);
  });

  for (const producer of entry.producers) {
    const producerJob = workflow.jobs[producer];
    if (producerJob.uses) {
      it(`observes the aggregate failure from reusable job ${producer}`, () => {
        assertFailureObserved(workflow, producer);
      });
    } else {
      it.each(["setup", "command", "late"])(
        `observes ${producer} %s failure even when the summary succeeds`,
        (phase) => {
          const steps = producerJob.steps;
          const failedStep =
            phase === "setup"
              ? 0
              : phase === "command"
                ? steps.findIndex((candidate) => candidate.run)
                : steps.length - (entry.advisory ? 2 : 1);
          expect(failedStep).toBeGreaterThanOrEqual(0);
          assertFailureObserved(workflow, producer, failedStep);
        },
      );
    }

    it.each(["success", "skipped", "cancelled"])(`does not classify ${producer} %s as failure`, (result) => {
      const states = { [producer]: { result } };
      expect(reachedAlerts(workflow, states)).toEqual([]);
      if (entry.producers.length === 1) expect(reporterSteps(workflow, states)).toEqual([]);
    });

    it(`rejects a missing ${producer} dependency edge`, () => {
      const mutant = structuredClone(workflow);
      mutant.jobs.reporter.needs = dependencies(mutant.jobs.reporter).filter((id) => id !== producer);
      expect(() => assertFailureObserved(mutant, producer)).toThrow();
    });
  }

  if (entry.prerequisite) {
    it.each(["failure", "skipped", "cancelled"])("does not report from an untrusted (%s) ref", (result) => {
      expect(
        reachedAlerts(workflow, { [entry.prerequisite]: { result }, [entry.producers[0]]: { result: "failure" } }),
      ).toEqual([]);
    });
  }

  it("keeps an executed failure visible alongside skipped and cancelled producers", () => {
    const states = Object.fromEntries(
      entry.producers.map((id, index) => [id, { result: index % 2 ? "skipped" : "cancelled" }]),
    );
    states[entry.producers[0]] = { result: "failure" };
    expect(reachedAlerts(workflow, states)).toHaveLength(1);
  });

  it("rejects a removed alert step", () => {
    const mutant = structuredClone(workflow);
    mutant.jobs.reporter.steps = mutant.jobs.reporter.steps.filter((candidate) => candidate.uses !== reporterAction);
    expect(() => assertFailureObserved(mutant, entry.producers[0])).toThrow();
  });

  it("rejects success() in place of the failure predicate", () => {
    const mutant = structuredClone(workflow);
    const reporter = mutant.jobs.reporter;
    const gate = entry.producers.length === 1 ? reporter : reporter.steps.find((step) => step.uses === reporterAction);
    gate.if = "${{ success() }}";
    expect(reachedAlerts(mutant)).toHaveLength(1);
    expect(() => expect(reachedAlerts(mutant)).toEqual([])).toThrow();
  });

  it.each(["checkout", "token", "permission"])("rejects missing %s at the actual call site", (prerequisite) => {
    const mutant = structuredClone(workflow);
    const reporter = mutant.jobs.reporter;
    if (prerequisite === "checkout")
      reporter.steps = reporter.steps.filter((candidate) => !candidate.uses?.startsWith("actions/checkout@"));
    if (prerequisite === "token")
      delete reporter.steps.find((candidate) => candidate.uses === reporterAction).with["github-token"];
    if (prerequisite === "permission") delete reporter.permissions.issues;
    expect(() => assertReporterBoundary(mutant, entry)).toThrow();
  });

  it("executes the real reporter dry run without forwarding a secret-bearing producer error", async () => {
    const secretMarker = "SYNTHETIC_PROVIDER_SECRET_MUST_NOT_LEAVE_PRODUCER";
    const [alert] = reachedAlerts(workflow, { [entry.producers[0]]: { result: "failure", error: secretMarker } });
    const harness = actionHarness({ inputs: alert.with });
    await harness.run();
    expect(harness.failures).toEqual([]);
    expect(harness.calls.map(([operation]) => operation)).toEqual(["search"]);
    const notice = JSON.parse(harness.notices[0]);
    expect(notice.commentBody).toContain(`- Workflow: ${workflow.name}`);
    expect(notice.commentBody).toContain(alert.with["alert-summary"]);
    expect(JSON.stringify(notice)).not.toContain(secretMarker);
  });

  if (entry.advisory) {
    it.each(entry.producers)("rejects missing failure containment on %s", (producer) => {
      const mutant = structuredClone(workflow);
      delete mutant.jobs[producer]["continue-on-error"];
      expect(() => assertReporterBoundary(mutant, entry)).toThrow();
    });

    it("propagates reporter-service and reporter-checkout failure", () => {
      expect(producerResult(workflow.jobs.reporter, { result: "failure" }).result).toBe("failure");
      const mutant = structuredClone(workflow);
      mutant.jobs.reporter["continue-on-error"] = true;
      expect(() => assertReporterBoundary(mutant, entry)).toThrow();
    });

    it.each([undefined, null, { name: "Slice", is_enabled: true }, { name: "Bug", is_enabled: false }])(
      "fails the reporter when the create response is %j",
      async (createType) => {
        expect(await executedReporterResult(workflow, entry.producers[0], createType)).toBe("failure");
      },
    );

    it("keeps enabled unmilestoned Bug success and rejects reporter suppression mutants", async () => {
      expect(workflow.jobs.reporter.name).toBe("Report Coverage Failure");
      for (const producer of entry.producers) expect(workflow.jobs[producer].name).toContain("(non-blocking)");
      expect(await executedReporterResult(workflow, entry.producers[0], { name: "Bug", is_enabled: true })).toBe(
        "success",
      );
      for (const suppression of ["job", "step"]) {
        const mutant = structuredClone(workflow);
        const boundary =
          suppression === "job"
            ? mutant.jobs.reporter
            : mutant.jobs.reporter.steps.find((candidate) => candidate.uses === reporterAction);
        boundary["continue-on-error"] = true;
        expect(await executedReporterResult(mutant, entry.producers[0], null), suppression).toBe("success");
        expect(() => assertReporterBoundary(mutant, entry), suppression).toThrow();
      }
    });

    it.each(entry.producers)(
      "captures %s failure after the last operational step, before normalization",
      (producer) => {
        const job = workflow.jobs[producer];
        expect(job.steps.at(-1).id).toBe("alert-status");
        expect(producerResult(job, { result: "failure" })).toMatchObject({
          result: "success",
          outputs: { alert_status: "failure" },
        });
        for (const change of ["output", "capture", "predicate"]) {
          const mutant = structuredClone(workflow);
          if (change === "output") delete mutant.jobs[producer].outputs.alert_status;
          if (change === "capture") mutant.jobs[producer].steps.pop();
          if (change === "predicate") mutant.jobs[producer].steps.at(-1).if = "${{ success() }}";
          expect(() => assertFailureObserved(mutant, producer)).toThrow();
        }
      },
    );

    it("leaves captured nonzero coverage-command exits advisory and unalerted", () => {
      for (const producer of ["coverage-fast", "coverage-db"]) {
        const command = workflow.jobs[producer].steps.find((candidate) => candidate.id === "coverage").run;
        expect(command).toContain("set +e");
        expect(command).toContain("status=$?");
        expect(command).not.toMatch(/exit\s+\$/);
      }
      expect(reachedAlerts(workflow)).toEqual([]);
    });
  } else {
    it("rejects removal of the reporter's always() job gate", () => {
      const mutant = structuredClone(workflow);
      delete mutant.jobs.reporter.if;
      expect(() => assertFailureObserved(mutant, entry.producers[0])).toThrow();
    });
  }

  if (entry.file === "platform-preview-cleanup.yml") {
    it.each([
      "destroy-preview",
      "destroy-stale-verification",
      "delete-stale-verification-webhooks",
      "destroy-stale-gate",
    ])("observes a failed %s matrix with a successful gate summary and keeps fail-fast disabled", (producer) => {
      expect(workflow.jobs[producer].strategy["fail-fast"]).toBe(false);
      assertFailureObserved(workflow, producer);
    });
  }
});
