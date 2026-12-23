import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import {
  DEPLOY_INCIDENT_JOBS,
  DEPLOY_ROOT_CAUSE_CODES,
  STAGING_VERIFICATION_STEPS,
  buildDeployIncidentBody,
  buildSupersededNoOpResolutionComment,
  classifyDeploymentRootCause,
  classifyPlatformDeployRun,
  classifySupersededNoOpIncident,
  firstFailedDeployStep,
  parsePlatformDeployIncidentOptions,
  readDeployDiagnostics,
  redactDeployDiagnosticText,
  renderDeployRootCauseSummary,
} from "./platform-deploy-incident.mjs";
import * as platformDeployIncident from "./platform-deploy-incident.mjs";

const fixtureDirectory = resolve("scripts/fixtures/platform-deploy-incidents");
const rootCauseFixtures = readdirSync(fixtureDirectory)
  .filter((name) => name.endsWith(".json"))
  .map((name) => JSON.parse(readFileSync(resolve(fixtureDirectory, name), "utf8")));

describe("platform deploy incident classification", () => {
  it("closes a superseded production run with successful dependencies", () => {
    expect(
      classifyPlatformDeployRun({
        resolveReleaseResult: "success",
        buildImageResult: "success",
        deployStagingResult: "success",
        deployProductionResult: "success",
        productionSuperseded: "true",
        recordStagingHealthResult: "success",
      }),
    ).toMatchObject({ action: "close", kind: "superseded-no-op", noOp: true });
  });

  it("closes an explicitly superseded staging run that was never applied", () => {
    expect(
      classifyPlatformDeployRun({
        resolveReleaseResult: "success",
        buildImageResult: "success",
        deployStagingResult: "success",
        stagingApplied: "false",
        stagingSuperseded: "true",
        deployProductionResult: "skipped",
        recordStagingHealthResult: "success",
      }),
    ).toMatchObject({ action: "close", reason: "superseded-pre-mutation", noOp: true });
  });

  it.each([undefined, "false"])("does not infer supersession from an unapplied staging run (%s)", (stagingApplied) => {
    expect(
      classifyPlatformDeployRun({
        resolveReleaseResult: "success",
        buildImageResult: "success",
        deployStagingResult: "success",
        stagingApplied,
        deployProductionResult: "skipped",
        recordStagingHealthResult: "success",
      }).noOp,
    ).toBe(false);
  });

  it("leaves a real staging failure open even when production was skipped", () => {
    expect(
      classifyPlatformDeployRun({
        resolveReleaseResult: "success",
        buildImageResult: "success",
        deployStagingResult: "failure",
        stagingApplied: "false",
        stagingSuperseded: "true",
        deployProductionResult: "skipped",
        recordStagingHealthResult: "success",
      }),
    ).toMatchObject({ action: "create-or-update", kind: "deploy-failure", noOp: false });
  });

  it("maps legacy staging bootstrap classifications into the stable public taxonomy", () => {
    expect(
      classifyPlatformDeployRun({
        resolveReleaseResult: "success",
        buildImageResult: "success",
        deployStagingResult: "failure",
        deployProductionResult: "skipped",
        recordStagingHealthResult: "success",
        stagingRootCauseCode: "staging-bootstrap-schema-lock-timeout",
      }),
    ).toMatchObject({
      action: "create-or-update",
      reason: "doks-bootstrap-or-migration",
      rootCauseCode: "doks-bootstrap-or-migration",
    });
  });

  it("leaves an applied successful run open only when another dependency failed", () => {
    expect(
      classifyPlatformDeployRun({
        resolveReleaseResult: "success",
        buildImageResult: "success",
        deployStagingResult: "success",
        stagingApplied: "true",
        stagingSuperseded: "true",
        deployProductionResult: "failure",
        productionSuperseded: "false",
        recordStagingHealthResult: "success",
      }).action,
    ).toBe("create-or-update");
  });

  it("recognizes historical superseded no-op incident issues", () => {
    expect(
      classifySupersededNoOpIncident({
        title: "Incident: Platform Deploy superseded before production for 54219d973a71",
        body: [
          "Automated production deploy incident signal.",
          "- Kind: production-superseded",
          "- Deploy Staging: success",
          "- Deploy Production: success",
          "- Superseded by commit: f0690eb170721742a7244d150318b2c411f201ef",
        ].join("\n"),
      }),
    ).toMatchObject({ action: "close", noOp: true });
  });

  it("does not classify a failed incident as a superseded no-op", () => {
    expect(
      classifySupersededNoOpIncident({
        title: "Incident: Platform Deploy failed for b7a7d831c859",
        body: "- Kind: production-deploy-failure\n- Deploy Staging: failure\n- Deploy Production: skipped",
      }),
    ).toMatchObject({ action: "leave-open", noOp: false });
  });

  it("builds an evidence-bearing resolution comment", () => {
    expect(
      buildSupersededNoOpResolutionComment({
        runUrl: "https://github.com/chase-sets/chase-sets/actions/runs/123",
        releaseCommit: "a".repeat(40),
        supersededByCommit: "b".repeat(40),
        reason: "staging-superseded-before-apply",
      }),
    ).toContain("This is not evidence that the newer release deployed");
    expect(
      buildSupersededNoOpResolutionComment({
        runUrl: "run",
        releaseCommit: "release",
        supersededByCommit: "replacement",
        reason: "reason",
      }),
    ).toMatch(/run[\s\S]*release[\s\S]*replacement[\s\S]*reason/);
  });

  it("reads classifier inputs from the workflow environment", () => {
    expect(
      parsePlatformDeployIncidentOptions([], {
        RESOLVE_RELEASE_RESULT: "success",
        DEPLOY_STAGING_RESULT: "success",
        STAGING_APPLIED: "false",
        STAGING_SUPERSEDED: "true",
        STAGING_FAILURE_CLASSIFICATION: "staging-bootstrap-timeout",
      }),
    ).toMatchObject({
      command: "classify-run",
      resolveReleaseResult: "success",
      deployStagingResult: "success",
      stagingApplied: "false",
      stagingSuperseded: "true",
      stagingRootCauseCode: "staging-bootstrap-timeout",
    });
  });
});

describe("deployment root-cause taxonomy", () => {
  it("keeps the initial stable taxonomy in order", () => {
    const initial = [
      "doks-bootstrap-or-migration",
      "terraform-provider-or-state",
      "staging-dns",
      "staging-database-writability",
      "staging-advisory-seed-or-e2e",
      "blocking-staging-verification",
      "production-verification",
      "superseded-pre-mutation",
      "unknown",
    ];
    expect(DEPLOY_ROOT_CAUSE_CODES.filter((code) => initial.includes(code))).toEqual(initial);
  });

  for (const fixture of rootCauseFixtures) {
    it(`classifies fixture: ${fixture.name}`, () => {
      expect(classifyDeploymentRootCause(fixture.input)).toMatchObject(fixture.expected);
    });
  }

  it("renders the same concise root cause into the artifact, summary, and incident body", () => {
    const fixture = rootCauseFixtures.find(({ expected }) => expected.rootCauseCode === "doks-bootstrap-or-migration");
    const artifact = classifyDeploymentRootCause(fixture.input);
    const summary = renderDeployRootCauseSummary(artifact);
    const body = buildDeployIncidentBody({
      ...artifact,
      rootCausePhase: artifact.phase,
      runUrl: "https://github.com/chase-sets/chase-sets/actions/runs/29333994354",
      releaseCommit: "a".repeat(40),
      artifactsUrl: "https://github.com/chase-sets/chase-sets/actions/runs/29333994354/artifacts",
    });

    expect(artifact).toMatchObject({
      schemaVersion: "platform-deploy-root-cause/v1",
      rootCauseCode: "doks-bootstrap-or-migration",
      affectedComponent: "platform-bootstrap",
      blocking: true,
    });
    for (const output of [summary, body]) {
      expect(output).toContain("doks-bootstrap-or-migration");
      expect(output).toContain(artifact.rootCauseSummary);
      expect(output).toContain(artifact.remediation);
    }
    expect(body).toContain("29333994354");
    expect(body).toContain(artifact.rootCauseSignature);
    expect(body).not.toContain("fixture-secret");
  });

  it("classifies only explicit active-GC gate evidence, not a bare unauthorized message", () => {
    expect(
      classifyDeploymentRootCause({
        phase: "build-image",
        message: "unauthorized:",
        diagnostics: [{ rootCauseCode: "registry-gc-read-only", active: true, status: "deleting unreferenced blobs" }],
      }),
    ).toMatchObject({ rootCauseCode: "registry-gc-read-only", affectedComponent: "digitalocean-container-registry" });
    expect(classifyDeploymentRootCause({ phase: "build-image", message: "unauthorized:" })).toMatchObject({
      rootCauseCode: "unknown",
    });
  });

  it("classifies the exact production marker and rollback identity mismatch", () => {
    const result = classifyDeploymentRootCause({
      phase: "production-deploy",
      diagnostics: [
        'Helm revision 1576 tag "served-image" does not match captured rollback identity "captured-image".',
      ],
    });

    expect(result).toMatchObject({
      rootCauseCode: "production-marker-identity-mismatch",
      affectedComponent: "production-marker",
      phase: "production-marker",
      blocking: true,
    });
    expect(result.providerReason).toContain("does not match captured rollback identity");
  });

  it("classifies explicit staging worker eviction evidence", () => {
    const result = classifyDeploymentRootCause({
      phase: "staging-deploy",
      diagnostics: [
        {
          command: "kubectl get pods",
          stdout: "platform-worker-abc 0/1 Evicted runtime-3wv4mi",
        },
        {
          command: "kubectl get pods",
          stdout: "platform-worker-def 0/1 ContainerStatusUnknown runtime-3wv4mi",
        },
      ],
    });

    expect(result).toMatchObject({
      rootCauseCode: "staging-worker-capacity-or-eviction",
      affectedComponent: "staging-platform-worker",
      phase: "staging-worker-capacity",
      blocking: true,
    });
  });

  it("does not infer worker capacity from unrelated scheduling text", () => {
    expect(
      classifyDeploymentRootCause({
        phase: "staging-deploy",
        diagnostics: ["platform-worker scheduled successfully on runtime-xl"],
      }),
    ).toMatchObject({ rootCauseCode: "unknown" });
  });

  it("does not classify production worker eviction as staging capacity", () => {
    expect(
      classifyDeploymentRootCause({
        phase: "production-verification",
        diagnostics: ["platform-worker-abc 0/1 OOMKilled on runtime-3wv4mi"],
      }),
    ).toMatchObject({ rootCauseCode: "production-verification" });
  });

  it("classifies the bounded rollback-target failure receipt without needing raw logs", () => {
    const result = classifyDeploymentRootCause({
      phase: "production-deploy",
      diagnostics: [
        {
          schemaVersion: "platform-deploy-step-failure/v1",
          phase: "production-marker",
          message: "rollback identity mismatch",
        },
      ],
    });

    expect(result).toMatchObject({
      rootCauseCode: "production-marker-identity-mismatch",
      affectedComponent: "production-marker",
      phase: "production-marker",
      blocking: true,
    });
  });

  it("classifies a missing production marker release tag", () => {
    const result = classifyDeploymentRootCause({
      phase: "production-deploy",
      diagnostics: [
        {
          schemaVersion: "platform-deploy-step-failure/v1",
          phase: "production-marker",
          message: "production marker has no release tag",
        },
      ],
    });

    expect(result).toMatchObject({
      rootCauseCode: "production-marker-identity-mismatch",
      affectedComponent: "production-marker",
      phase: "production-marker",
      providerReason: "production marker has no release tag",
      blocking: true,
    });
  });
  it("does not classify a generic production identity failure as marker drift", () => {
    expect(
      classifyDeploymentRootCause({
        phase: "production-deploy",
        diagnostics: ["production readiness identity check failed"],
      }),
    ).toMatchObject({ rootCauseCode: "unknown" });
  });

  it("does not classify marker wording from a staging diagnostic as production drift", () => {
    expect(
      classifyDeploymentRootCause({
        phase: "staging-deploy",
        diagnostics: ["rollback identity does not match captured identity"],
      }),
    ).toMatchObject({ rootCauseCode: "unknown" });
  });

  it("maps bounded Playwright install diagnostics to staging-browser-install", () => {
    expect(
      classifyDeploymentRootCause({
        phase: "staging-deploy",
        diagnostics: [
          'Playwright Chromium install failed {"site":"platform-production-deploy-staging","attempt":"1","reason":"timeout","cache":"incomplete"}',
        ],
      }),
    ).toMatchObject({
      rootCauseCode: "staging-browser-install",
      affectedComponent: "staging-browser-install",
      phase: "staging-browser-install",
      blocking: true,
    });
  });

  it("carries a build-image registry refusal through classify-run", () => {
    expect(
      classifyPlatformDeployRun({
        resolveReleaseResult: "success",
        buildImageResult: "failure",
        buildRootCauseCode: "registry-gc-read-only",
        deployStagingResult: "skipped",
        deployProductionResult: "skipped",
        recordStagingHealthResult: "success",
      }),
    ).toMatchObject({
      action: "create-or-update",
      reason: "registry-gc-read-only",
      rootCauseCode: "registry-gc-read-only",
    });
  });

  it.each([
    ["running", "registry-gc-read-only", "registry-gc", "digitalocean-container-registry"],
    ["", "unknown", "corten-image-build", "corten-images"],
  ])("reports a Corten image failure with admission evidence %j", (refusal, code, phase, component) => {
    const options = parsePlatformDeployIncidentOptions([], {
      RESOLVE_RELEASE_RESULT: "success",
      BUILD_IMAGE_RESULT: "success",
      CORTEN_IMAGE_RESULT: "failure",
      CORTEN_GC_REFUSAL: refusal,
      DEPLOY_STAGING_RESULT: "skipped",
      DEPLOY_PRODUCTION_RESULT: "skipped",
      RECORD_STAGING_HEALTH_RESULT: "success",
    });
    expect(classifyPlatformDeployRun(options)).toMatchObject({
      action: "create-or-update",
      rootCauseCode: code,
      phase,
      affectedComponent: component,
      providerReason: refusal || "No provider reason was captured.",
    });
  });

  it("redacts tokens, connection strings, cookies, authorization headers, JSON secrets, and private keys", () => {
    const redacted = redactDeployDiagnosticText(
      [
        "Authorization: Bearer bearer-secret",
        "proxy-authorization: Basic basic-secret",
        "postgresql://user:password@db.example/marketplace",
        "redis://default:password@cache.example/0",
        "cookie=session-cookie",
        "Set-Cookie: auth=cookie-value",
        "Cookie: session=first-cookie-secret; refresh=second-cookie-secret",
        "https://deploy-user:generic-url-password@provider.example/path",
        "Pwd=connection-password",
        "DATABASE_URL_MARKETPLACE=opaque-environment-secret",
        '{"token":"json-secret","database_url":"postgres://hidden"}',
        'escaped={\\"token\\":\\"escaped-json-secret\\"}',
        "dop_v1_provider_token",
        "-----BEGIN PRIVATE KEY-----\nprivate-material\n-----END PRIVATE KEY-----",
        "Missing DATABASE_URL_MARKETPLACE",
      ].join("\n"),
    );

    for (const secret of [
      "bearer-secret",
      "basic-secret",
      "user:password",
      "default:password",
      "session-cookie",
      "cookie-value",
      "first-cookie-secret",
      "second-cookie-secret",
      "deploy-user",
      "generic-url-password",
      "connection-password",
      "opaque-environment-secret",
      "json-secret",
      "escaped-json-secret",
      "provider_token",
      "private-material",
    ]) {
      expect(redacted).not.toContain(secret);
    }
    expect(redacted).toContain("Missing DATABASE_URL_MARKETPLACE");
  });

  it("reads raw Terraform stderr diagnostics and lets text evidence outrank a production phase", () => {
    const directory = mkdtempSync(join(tmpdir(), "platform-deploy-diagnostics-"));
    const diagnosticsPath = join(directory, "terraform-stderr.txt");
    try {
      writeFileSync(diagnosticsPath, "Error acquiring the state lock: conditional request failed\n");
      const diagnostics = readDeployDiagnostics([diagnosticsPath]);

      expect(classifyDeploymentRootCause({ phase: "production-verification", diagnostics })).toMatchObject({
        rootCauseCode: "terraform-provider-or-state",
        providerReason: "Error acquiring the state lock: conditional request failed",
      });
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("matches staging DNS failure text without case sensitivity", () => {
    expect(
      classifyDeploymentRootCause({
        phase: "staging-deploy",
        steps: [
          {
            name: "domain-attachment",
            phase: "ERROR",
            reasonCode: "ProviderFailure",
            message: "Domain name already exists on another app",
          },
        ],
      }),
    ).toMatchObject({ rootCauseCode: "staging-dns" });
  });

  it("classifies the bounded staging PostgreSQL writability diagnostic", () => {
    expect(
      classifyDeploymentRootCause({
        phase: "staging-deploy",
        diagnostics: [
          "Staging PostgreSQL writability is not verified (reason=read-only-transaction); refusing application deployment.",
        ],
      }),
    ).toMatchObject({
      rootCauseCode: "staging-database-writability",
      affectedComponent: "staging-postgres",
      phase: "staging-database-writability",
      providerReason: expect.stringContaining("read-only-transaction"),
    });
  });

  it("keeps an explicit staging writability phase when the failed step artifact is absent", () => {
    expect(
      classifyDeploymentRootCause({
        phase: "staging-database-writability",
        diagnostics: [],
      }),
    ).toMatchObject({
      rootCauseCode: "staging-database-writability",
      phase: "staging-database-writability",
      affectedComponent: "staging-postgres",
      providerReason: "staging-postgres-writability-preflight-failed",
    });
  });

  it("uses normalized provider reasons to distinguish unknown-failure signatures", () => {
    const classifyUnknown = (message) =>
      classifyDeploymentRootCause({
        phase: "staging-deploy",
        steps: [{ name: "provider", phase: "ERROR", reasonCode: "ProviderFailure", message }],
      });

    const first = classifyUnknown("Unexpected upstream response");
    const equivalent = classifyUnknown("  unexpected   UPSTREAM response  ");
    const unrelated = classifyUnknown("Provider quota was exhausted");

    expect(first.rootCauseSignature).toBe(equivalent.rootCauseSignature);
    expect(unrelated.rootCauseSignature).not.toBe(first.rootCauseSignature);
  });

  it("takes providerReason from the step that drove a multi-failure classification", () => {
    const result = classifyDeploymentRootCause({
      phase: "staging-deploy",
      steps: [
        {
          name: "terraform",
          componentName: "terraform",
          phase: "ERROR",
          reasonCode: "StateLockFailure",
          message: "Error acquiring the state lock",
        },
        {
          name: "platform-bootstrap",
          componentName: "platform-bootstrap",
          phase: "ERROR",
          reasonCode: "DeployContainerExitNonZero",
          message: "Bootstrap process exited unsuccessfully",
        },
      ],
    });

    expect(result).toMatchObject({
      rootCauseCode: "terraform-provider-or-state",
      affectedComponent: "terraform",
    });
    expect(result.providerReason).toContain("state lock");
  });
});

describe("incident named by the failed step", () => {
  const succeeded = (name) => ({ name, conclusion: "success" });
  const failed = (name) => ({ name, conclusion: "failure" });
  // Platform Deploy run 51447237091, reduced to the steps around its failure.
  const convergenceFailure = [
    { name: "Resolve Production Release", conclusion: "success", steps: [succeeded("Set up job")] },
    {
      name: "Deploy Staging",
      conclusion: "failure",
      steps: [
        succeeded("Smoke check"),
        failed("Await staging projection convergence"),
        { name: "Staging Buy Now freshness probes", conclusion: "skipped" },
        failed("Upload staging Buy Now probe evidence"),
      ],
    },
    { name: "Deploy Production", conclusion: "skipped", steps: [] },
  ];
  const stagingFailure = {
    resolveReleaseResult: "success",
    buildImageResult: "success",
    deployStagingResult: "failure",
    deployProductionResult: "skipped",
    recordStagingHealthResult: "success",
    stagingRootCauseCode: "unknown",
    // What the staging classifier made of the first diagnostics line in that run.
    providerReason: "Staging PostgreSQL writability verified.",
    rootCauseSummary: "The deployment failed without a known safe classification.",
    affectedComponent: "unknown",
    rootCausePhase: "unknown",
    rootCauseSignature: "1d7b712fd2f3",
  };

  it("names the step that failed first, not the evidence upload that failed after it", () => {
    expect(firstFailedDeployStep(convergenceFailure)).toEqual({
      job: "Deploy Staging",
      step: "Await staging projection convergence",
    });
  });

  it("prefers a failed job over one cancelled because of it, and reads a cancelled run", () => {
    const cancelled = {
      name: "Build Release Image",
      conclusion: "cancelled",
      steps: [succeeded("Set up job"), { name: "Build and push", conclusion: "cancelled" }],
    };
    expect(firstFailedDeployStep([cancelled, ...convergenceFailure])?.job).toBe("Deploy Staging");
    expect(firstFailedDeployStep([cancelled])).toEqual({ job: "Build Release Image", step: "Build and push" });
  });

  it("names the job the incident is attributed to when several failed, whatever their order", () => {
    const multiline = [{ name: "Deploy Staging", conclusion: "failure", steps: [failed("Smoke check\naction=close")] }];
    expect(firstFailedDeployStep(multiline)?.step).toBe("Smoke check action=close");

    const other = (name) => ({ name, conclusion: "failure", steps: [failed(`${name} step`)] });
    const jobs = [
      other("Notify Staging Advisory Dispatch Failure"),
      other("Record Staging Release Health"),
      ...convergenceFailure,
    ];
    expect(firstFailedDeployStep(jobs)?.job).toBe("Deploy Staging");
    expect(firstFailedDeployStep([...jobs].reverse())?.job).toBe("Deploy Staging");
    expect(firstFailedDeployStep([other("Notify Staging Advisory Dispatch Failure")])).toBeNull();
    const buildFailed = [{ ...convergenceFailure[1], conclusion: "cancelled" }, other("Build Release Image")];
    expect(firstFailedDeployStep(buildFailed)?.job).toBe("Build Release Image");
  });

  it.each([[[]], [undefined], [[{ name: "Deploy Staging", conclusion: "failure" }]], [[{ conclusion: "failure" }]]])(
    "names nothing when the jobs do not show a failed step (%j)",
    (jobs) => {
      expect(firstFailedDeployStep(jobs)).toBeNull();
    },
  );

  it("reports a refused staging verification with a stable signature in place of an unrelated success line", () => {
    const failedStep = firstFailedDeployStep(convergenceFailure);
    const incident = classifyPlatformDeployRun({ ...stagingFailure, failedStep });
    expect(incident).toMatchObject({
      action: "create-or-update",
      reason: "blocking-staging-verification",
      rootCauseSummary: 'Deploy Staging failed at "Await staging projection convergence".',
      affectedComponent: "Deploy Staging",
      phase: "Await staging projection convergence",
      providerReason: 'Deploy Staging failed at "Await staging projection convergence".',
      blocking: true,
    });
    expect(incident.rootCauseSignature).not.toBe("1d7b712fd2f3");
    expect(
      classifyPlatformDeployRun({
        ...stagingFailure,
        providerReason: '{"capturedAt":"2026-12-23T21:41:07Z"}',
        rootCauseSignature: "aaaaaaaaaaaa",
        failedStep,
      }).rootCauseSignature,
    ).toBe(incident.rootCauseSignature);
  });

  it("gives another failed step its own incident without claiming a cause", () => {
    const at = (step) => classifyPlatformDeployRun({ ...stagingFailure, failedStep: { job: "Deploy Staging", step } });
    expect(at("Terraform apply")).toMatchObject({ reason: "unknown", phase: "Terraform apply" });
    expect(at("Terraform apply").rootCauseSignature).not.toBe(at("Terraform plan").rootCauseSignature);
  });

  it("keeps a known root cause and the Corten image reports as they are", () => {
    const failedStep = { job: "Deploy Staging", step: "Terraform apply" };
    const known = { ...stagingFailure, stagingRootCauseCode: "staging-dns", rootCausePhase: "staging-dns" };
    expect(classifyPlatformDeployRun({ ...known, failedStep })).toEqual(classifyPlatformDeployRun(known));
    const corten = { resolveReleaseResult: "success", buildImageResult: "success", cortenImageResult: "failure" };
    expect(classifyPlatformDeployRun({ ...corten, failedStep })).toEqual(classifyPlatformDeployRun(corten));
    expect(classifyPlatformDeployRun({ ...stagingFailure, failedStep: null })).toEqual(
      classifyPlatformDeployRun(stagingFailure),
    );
  });

  it("lists only steps that Deploy Staging runs under that name", () => {
    const { jobs } = parse(readFileSync(resolve(".github/workflows/platform-production.yml"), "utf8"));
    expect(jobs["deploy-staging"].name).toBe("Deploy Staging");
    const names = jobs["deploy-staging"].steps.map(({ name }) => name);
    expect(STAGING_VERIFICATION_STEPS.filter((name) => !names.includes(name))).toEqual([]);
  });

  describe("in the notifier's own step", () => {
    const { jobs } = parse(readFileSync(resolve(".github/workflows/platform-production.yml"), "utf8"));
    const notifier = jobs["notify-production-deploy-incident"];

    it("watches every job that files an incident except the Corten image jobs", () => {
      const names = notifier.needs.flatMap((id) => {
        const { name, strategy } = jobs[id];
        const environments = strategy?.matrix?.environment ?? [];
        return environments.length === 0
          ? [name]
          : environments.map((environment) => name.replace("${{ matrix.environment }}", environment));
      });
      expect(names.filter((name) => !name.includes("Corten")).sort()).toEqual([...DEPLOY_INCIDENT_JOBS].sort());
    });

    const { run } = notifier.steps.find(({ id }) => id === "classify_deploy_outcome");
    const runStep = (gh) => {
      const directory = mkdtempSync(join(tmpdir(), "deploy-incident-step-"));
      try {
        const output = join(directory, "output").replaceAll("\\", "/");
        writeFileSync(join(directory, "jobs.jsonl"), convergenceFailure.map((job) => JSON.stringify(job)).join("\n"));
        const script = join(directory, "step.sh");
        writeFileSync(script, `gh() { ${gh}; }\n${run}`);
        const bash = process.platform === "win32" ? join(process.env.ProgramFiles, "Git", "bin", "bash.exe") : "bash";
        const result = spawnSync(bash, [script], {
          encoding: "utf8",
          env: {
            ...process.env,
            RUNNER_TEMP: directory.replaceAll("\\", "/"),
            GITHUB_OUTPUT: output,
            GITHUB_REPOSITORY: "chase-sets/chase-sets",
            GITHUB_RUN_ID: "51447237091",
            GITHUB_RUN_ATTEMPT: "1",
            RESOLVE_RELEASE_RESULT: "success",
            BUILD_IMAGE_RESULT: "success",
            DEPLOY_STAGING_RESULT: "failure",
            STAGING_ROOT_CAUSE_CODE: "unknown",
            ROOT_CAUSE_PROVIDER_REASON: "Staging PostgreSQL writability verified.",
          },
        });
        return { ...result, output: readFileSync(output, "utf8") };
      } finally {
        rmSync(directory, { recursive: true, force: true });
      }
    };

    it("reads this attempt's jobs with read-only access and reports the failed step", () => {
      expect(notifier.permissions).toEqual({ actions: "read", contents: "read", issues: "write" });
      expect(run).toContain("actions/runs/${GITHUB_RUN_ID}/attempts/${GITHUB_RUN_ATTEMPT}/jobs?per_page=100");
      const { status, stderr, output } = runStep('cat "$RUNNER_TEMP/jobs.jsonl"');
      expect(status, stderr).toBe(0);
      expect(output).toContain("root_cause_code=blocking-staging-verification\n");
      expect(output).toContain('provider_reason=Deploy Staging failed at "Await staging projection convergence".\n');
    });

    it.each([
      ["nothing usable", "echo '{\"message\":'; return 1"],
      ["a complete first page", 'cat "$RUNNER_TEMP/jobs.jsonl"; return 1'],
    ])("still files the incident without a step when reading the jobs fails after %s", (_case, gh) => {
      const { status, stdout, stderr, output } = runStep(gh);
      expect(status, stderr).toBe(0);
      expect(stdout).toContain("::warning title=Failed step not read::");
      expect(output).toContain("action=create-or-update\n");
      expect(output).toContain("root_cause_code=unknown\n");
      expect(output).toContain("provider_reason=Staging PostgreSQL writability verified.\n");
    });
  });
});

// Helm's stderr line 248 of Platform Deploy run 38672454609, job "Deploy Production" (2026-10-15).
const admissionNoAgentCall =
  'cannot patch "chase-sets-platform-doks-tls" with kind Certificate: Internal error occurred: failed calling webhook "webhook.cert-manager.io": failed to call webhook: Post "https://cert-manager-webhook.cert-manager.svc:443/validate?timeout=30s": No agent available';
const productionAdmissionTransientLine = `Error: UPGRADE FAILED: an error occurred while rolling back the release. original upgrade error: ${admissionNoAgentCall}: ${admissionNoAgentCall}`;
// Synthetic: the same original upgrade error after Helm's atomic rollback succeeded.
const syntheticRolledBackAdmissionTransientLine = `Error: UPGRADE FAILED: release chase-sets-platform failed, and has been rolled back due to atomic being set: ${admissionNoAgentCall}`;

describe("admission transient matcher", () => {
  it("returns the bounded redacted helm line for the verbatim production failure", () => {
    const line = platformDeployIncident.classifyAdmissionWebhookTransient(
      `Release "chase-sets-platform" has been upgraded.\n${productionAdmissionTransientLine}\n`,
    );
    expect(line).toBe(productionAdmissionTransientLine.slice("Error: ".length, "Error: ".length + 500));
    expect(line.length).toBeLessThanOrEqual(500);
    expect(line).toContain("No agent available");
    // The same line as GitHub's job log renders it, behind the step and timestamp columns.
    expect(
      platformDeployIncident.classifyAdmissionWebhookTransient(
        `Deploy Production\tDeploy production Kubernetes release\t2026-10-15T02:58:16.8734535Z ${productionAdmissionTransientLine}`,
      ),
    ).toBe(line);
  });

  it("matches the synthetic successful-rollback rendition and redacts what it returns", () => {
    expect(platformDeployIncident.classifyAdmissionWebhookTransient(syntheticRolledBackAdmissionTransientLine)).toBe(
      syntheticRolledBackAdmissionTransientLine.slice("Error: ".length),
    );
    const withCredential = syntheticRolledBackAdmissionTransientLine.replace(
      "?timeout=30s",
      "?timeout=30s&token=planted-admission-credential",
    );
    const redacted = platformDeployIncident.classifyAdmissionWebhookTransient(withCredential);
    expect(redacted).toContain("No agent available");
    expect(redacted).not.toContain("planted-admission-credential");
  });

  it.each([
    [
      "kubectl logs no-agent",
      'Error from server: Get "https://10.108.0.4:10250/containerLogs/chase-sets-platform/api-0/api": No agent available',
    ],
    [
      "webhook connection refused",
      productionAdmissionTransientLine.replaceAll(
        "No agent available",
        "dial tcp 10.108.83.28:443: connect: connection refused",
      ),
    ],
    [
      "webhook context deadline exceeded",
      syntheticRolledBackAdmissionTransientLine.replace("No agent available", "context deadline exceeded"),
    ],
    [
      "timed out waiting for the condition",
      "Error: UPGRADE FAILED: release chase-sets-platform failed, and has been rolled back due to atomic being set: timed out waiting for the condition",
    ],
    [
      "pre-upgrade hook failure",
      `Error: UPGRADE FAILED: release chase-sets-platform failed, and has been rolled back due to atomic being set: pre-upgrade hooks failed: 1 error occurred:\n\t* ${admissionNoAgentCall}`,
    ],
    [
      "post-upgrade hook failure carrying the admission call",
      `Error: UPGRADE FAILED: an error occurred while rolling back the release. original upgrade error: post-upgrade hooks failed: ${admissionNoAgentCall}: ${admissionNoAgentCall}`,
    ],
    [
      "no-agent rollback error behind a different original upgrade error",
      `Error: UPGRADE FAILED: an error occurred while rolling back the release. original upgrade error: timed out waiting for the condition: ${admissionNoAgentCall}`,
    ],
    ["admission call outside helm UPGRADE FAILED", `Error: ${admissionNoAgentCall}`],
    ["empty stderr", ""],
  ])("returns null for %s", (_name, text) => {
    expect(platformDeployIncident.classifyAdmissionWebhookTransient(text)).toBeNull();
  });
});

function deployAttemptsRecord(attempts) {
  const performed = attempts.length === 2;
  return {
    schemaVersion: "platform-kubernetes-deploy-attempts/v1",
    release: "chase-sets-platform",
    namespace: "chase-sets-platform",
    result: attempts.at(-1).result,
    retry: performed ? "performed" : "refused",
    refusal: performed ? null : "probe-deadline",
    attempts,
    probeSamples: [
      { outcome: "success", elapsedMs: 900 },
      { outcome: performed ? "success" : "failure", elapsedMs: 10_900 },
    ],
    recovery: performed ? { sourceRevision: 692, resultingRevision: 695, rolledBack: true } : null,
    preRetryHistory: performed
      ? [
          {
            revision: 695,
            status: "deployed",
            // SHA-256 of "Rollback to 692": the record never carries a Helm description itself.
            descriptionSha256: "sha256:4c8dd2a754b6178a1e0b18fd3ccbda4b144635b3da140b76dffd50586950f3d4",
          },
        ]
      : null,
  };
}

describe("admission webhook root cause", () => {
  // The record carries the matcher's bounded line, asserted against the same text above.
  const transientLine = productionAdmissionTransientLine.slice("Error: ".length, "Error: ".length + 500);
  const transient = (attempt) => ({
    attempt,
    result: "failure",
    admissionWebhookTransient: transientLine,
    admissionWebhookTransientCode: "doks-admission-webhook-unreachable",
  });
  const untagged = (attempt, result = "failure") => ({
    attempt,
    result,
    admissionWebhookTransient: null,
    admissionWebhookTransientCode: null,
  });

  it("places doks-admission-webhook-unreachable immediately before unknown", () => {
    expect(DEPLOY_ROOT_CAUSE_CODES.indexOf("doks-admission-webhook-unreachable")).toBe(
      DEPLOY_ROOT_CAUSE_CODES.indexOf("unknown") - 1,
    );
  });

  it.each([
    ["a refused retry", [transient(1)]],
    ["a failed retry", [transient(1), transient(2)]],
  ])("maps the attempts record of %s whose last attempt is transient", (_name, attempts) => {
    const result = classifyDeploymentRootCause({
      phase: "production-deploy",
      diagnostics: [
        { schemaVersion: "platform-kubernetes-diagnostics/v1", commands: [] },
        deployAttemptsRecord(attempts),
      ],
    });
    expect(result).toMatchObject({
      rootCauseCode: "doks-admission-webhook-unreachable",
      affectedComponent: "doks-control-plane",
      phase: "production-deploy",
      providerReason: transientLine,
      blocking: true,
    });
    expect(
      classifyPlatformDeployRun({ deployProductionResult: "failure", productionRootCauseCode: result.rootCauseCode }),
    ).toMatchObject({ reason: "doks-admission-webhook-unreachable", action: "create-or-update" });
  });

  it("trusts the recorded code for a bounded line cut before `No agent available`", () => {
    // Synthetic: a webhook path long enough that the 500-character bound drops the suffix.
    const longLine = platformDeployIncident.classifyAdmissionWebhookTransient(
      productionAdmissionTransientLine.replaceAll("/validate", `/synthetic-${"x".repeat(250)}`),
    );
    expect(longLine).toHaveLength(500);
    expect(longLine).not.toContain("No agent available");
    expect(platformDeployIncident.classifyAdmissionWebhookTransient(longLine)).toBeNull();
    const attempts = [1, 2].map((attempt) => ({ ...transient(attempt), admissionWebhookTransient: longLine }));
    expect(
      classifyDeploymentRootCause({ phase: "production-deploy", diagnostics: [deployAttemptsRecord(attempts)] }),
    ).toMatchObject({ rootCauseCode: "doks-admission-webhook-unreachable", providerReason: longLine });
  });

  // The existing invalid line: neither its text nor an unknown code is recognition.
  const invalidLine = "UPGRADE FAILED: timed out waiting for the condition";
  const longInvalidLine = `${invalidLine}: ${"synthetic-".repeat(60)}`.slice(0, 500);

  it.each([
    ["a non-transient last attempt", [untagged(1)]],
    ["a transient first attempt followed by a non-transient retry failure", [transient(1), untagged(2)]],
    ["a recovered retry", [transient(1), untagged(2, "success")]],
    ["an invalid line without a code", [{ ...untagged(1), admissionWebhookTransient: invalidLine }]],
    ["a long invalid line without a code", [{ ...untagged(1), admissionWebhookTransient: longInvalidLine }]],
    [
      "an untagged attempt carrying a transient line",
      [{ attempt: 1, result: "failure", admissionWebhookTransient: transientLine }],
    ],
    ["an unknown code", [{ ...transient(1), admissionWebhookTransientCode: "unknown" }]],
    ["another root-cause code", [{ ...transient(1), admissionWebhookTransientCode: "production-verification" }]],
    ["a code without its line", [{ ...transient(1), admissionWebhookTransient: null }]],
    ["a code with an empty line", [{ ...transient(1), admissionWebhookTransient: "" }]],
    ["a code with an unbounded line", [{ ...transient(1), admissionWebhookTransient: "x".repeat(501) }]],
    ["a code on a successful last attempt", [transient(1), { ...transient(2), result: "success" }]],
    ["an unknown attempt field", [{ ...transient(1), message: transientLine }]],
  ])("leaves %s to the existing classification", (_name, attempts) => {
    expect(
      classifyDeploymentRootCause({ phase: "production-deploy", diagnostics: [deployAttemptsRecord(attempts)] })
        .rootCauseCode,
    ).toBe("unknown");
  });

  it.each([
    ["a terminal result that is not its last attempt's", (record) => Object.assign(record, { result: "success" })],
    ["a third attempt", (record) => record.attempts.push(transient(3))],
    ["a misnumbered attempt", (record) => Object.assign(record.attempts[0], { attempt: 2 })],
    [
      "another schema version",
      (record) => Object.assign(record, { schemaVersion: "platform-kubernetes-deploy-attempts/v2" }),
    ],
  ])("rejects a record with %s", (_name, mutate) => {
    const record = deployAttemptsRecord([transient(1), transient(2)]);
    mutate(record);
    expect(classifyDeploymentRootCause({ phase: "production-deploy", diagnostics: [record] }).rootCauseCode).toBe(
      "unknown",
    );
  });

  it("reads the attempts record file the production classify step passes", () => {
    const directory = mkdtempSync(join(tmpdir(), "platform-deploy-attempts-"));
    const attemptsPath = join(directory, "production-kubernetes-deploy-attempts.json");
    try {
      writeFileSync(attemptsPath, `${JSON.stringify(deployAttemptsRecord([transient(1)]))}\n`);
      expect(
        classifyDeploymentRootCause({
          phase: "production-deploy",
          diagnostics: readDeployDiagnostics([join(directory, "absent-terraform.txt"), attemptsPath]),
        }).rootCauseCode,
      ).toBe("doks-admission-webhook-unreachable");
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
});

describe("Agent Grant revocation activation root cause", () => {
  const status = (refusal) => ({ schemaVersion: "agent-grant-revocation-status/v1", result: "refused", refusal });

  it("classifies an activation refusal ahead of unrelated diagnostic text, carrying only its bounded code", () => {
    const result = classifyDeploymentRootCause({
      phase: "agent-grant-revocation-activation",
      diagnostics: ["lock_timeout during migration failed", status("revocation_membership_changed")],
    });
    expect(result).toMatchObject({
      rootCauseCode: "agent-grant-revocation-activation-refused",
      affectedComponent: "agent-grant-revocation",
      phase: "agent-grant-revocation-activation",
      providerReason: "revocation_membership_changed",
      blocking: true,
    });
    expect(result.remediation).toContain("do not retry a non-transient refusal");
  });

  it("falls back to a fixed code when no bounded refusal was recorded", () => {
    for (const diagnostics of [[], [status("synthetic raw failure postgres://user:secret@db")], [status(null)]])
      expect(
        classifyDeploymentRootCause({ phase: "agent-grant-revocation-activation", diagnostics }).providerReason,
      ).toBe("revocation_release_refused");
  });

  it("never classifies an ordinary deploy failure as an activation refusal", () => {
    for (const phase of ["production-deploy", "staging-deploy"])
      expect(
        classifyDeploymentRootCause({ phase, diagnostics: [status("revocation_membership_changed")] }).rootCauseCode,
      ).not.toBe("agent-grant-revocation-activation-refused");
  });

  it("keeps the code stable through the run-level incident classification", () => {
    expect(
      classifyPlatformDeployRun({
        resolveReleaseResult: "success",
        buildImageResult: "success",
        deployStagingResult: "failure",
        stagingRootCauseCode: "agent-grant-revocation-activation-refused",
      }),
    ).toMatchObject({ action: "create-or-update", reason: "agent-grant-revocation-activation-refused" });
  });
});
