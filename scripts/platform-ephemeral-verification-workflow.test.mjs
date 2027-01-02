import { existsSync, readdirSync, readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import path from "node:path";
import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { repoRoot } from "./lib/repo.mjs";
import { checkWorkflowSpacesEvidenceCredentials } from "./workflow-provider-credentials.mjs";

const verification = readFileSync(path.join(repoRoot, ".github/workflows/platform-ephemeral-verification.yml"), "utf8");
const production = readFileSync(path.join(repoRoot, ".github/workflows/platform-production.yml"), "utf8");
const cleanup = readFileSync(path.join(repoRoot, ".github/workflows/platform-preview-cleanup.yml"), "utf8");

function step(workflow, name) {
  const marker = `      - name: ${name}\n`;
  const start = workflow.indexOf(marker);
  if (start < 0) throw new Error(`Missing step ${name}`);
  const end = workflow.indexOf("\n      - ", start + marker.length);
  return workflow.slice(start, end < 0 ? workflow.length : end);
}

function job(workflow, name) {
  const marker = `  ${name}:\n`;
  const start = workflow.indexOf(marker);
  if (start < 0) throw new Error(`Missing job ${name}`);
  const remainder = workflow.slice(start + marker.length);
  const nextJob = remainder.search(/^  [a-z0-9][a-z0-9-]*:\n/mu);
  const end = nextJob < 0 ? workflow.length : start + marker.length + nextJob;
  return workflow.slice(start, end);
}

function expectStepBefore(workflow, earlier, later) {
  const earlierIndex = workflow.indexOf(`      - name: ${earlier}\n`);
  const laterIndex = workflow.indexOf(`      - name: ${later}\n`);
  if (earlierIndex < 0) throw new Error(`Missing step ${earlier}`);
  if (laterIndex < 0) throw new Error(`Missing step ${later}`);
  if (earlierIndex >= laterIndex) throw new Error(`${earlier} must precede ${later}`);
}

function expectCensusSource(source) {
  const workflow = parse(source);
  const steps = workflow.jobs["verify-release"].steps;
  const index = steps.findIndex((candidate) => candidate.name === "Certify census terminal before namespace deletion");
  expect(index).toBeGreaterThan(0);
  expect(steps[index].if).toBe(
    "always() && inputs.census_terminal_binding != '' && steps.namespace.outcome != 'skipped'",
  );
  expect(steps[index].run).toBe("node scripts/census-terminal-evidence.mjs");
  expect(steps[index]["working-directory"]).toBe("${{ runner.temp }}/census-terminal-source");
  expect(steps[index].env.NAMESPACE_CREATION_PATH).toBe(
    "${{ github.workspace }}/artifacts/ephemeral-verification/namespace-created.json",
  );
  expect(steps[index].env.CENSUS_SEAL_PATH).toBe(
    "${{ github.workspace }}/artifacts/ephemeral-verification/census-terminal-seal.json",
  );
  expect(steps[index + 1].name).toBe("Delete verification Kubernetes namespace");
  expect(steps[index + 1].if).toBe("always() && steps.namespace.outcome != 'skipped'");
  const callers = Object.values(workflow.jobs)
    .flatMap((candidate) => candidate.steps)
    .filter((candidate) => candidate.run?.includes("census-terminal-evidence.mjs"));
  expect(callers).toHaveLength(2);
}

describe("platform ephemeral verification workflow", () => {
  it("runs a selected release only when it is a commit on main", () => {
    const { steps } = parse(verification).jobs["verify-release"];
    const resolveStep = steps.find(({ id }) => id === "release");
    const resolved = resolveStep.run.indexOf('\nrelease_commit="$(git rev-parse HEAD)"\n');
    // The checked-out ref is the only source of the release commit.
    expect(resolveStep.run.match(/^\s*release_commit=/gmu)).toHaveLength(1);
    expect(steps[0].with.ref).toBe("${{ inputs.release_ref || 'main' }}");
    const compared = resolveStep.run.indexOf(
      [
        '\nif ! git merge-base --is-ancestor "$release_commit" refs/remotes/origin/main; then',
        '  echo "The selected release must be a commit on main." >&2',
        "  exit 1",
        "fi\n",
      ].join("\n"),
    );
    expect(resolved).toBeGreaterThan(0);
    expect(compared).toBeGreaterThan(resolved);
    expect(resolveStep.run.indexOf('git checkout --detach "$release_commit"')).toBeGreaterThan(compared);
    const before = steps.slice(0, steps.indexOf(resolveStep));
    expect(before.filter(({ uses }) => uses?.startsWith("./"))).toEqual([]);
    expect(steps.find(({ name }) => name === "Capture verification deploy diagnostics").if).toBe(
      "failure() && steps.namespace.outcome != 'skipped'",
    );
  });

  it("Source mutants: async, bypass, alternate caller, unbound input and W-success cleanup gates reject", () => {
    expectCensusSource(verification);
    const w = step(verification, "Certify census terminal before namespace deletion");
    const d = step(verification, "Delete verification Kubernetes namespace");
    const mutants = [
      verification.replace(
        w,
        w.replace("run: node scripts/census-terminal-evidence.mjs", "run: node scripts/census-terminal-evidence.mjs &"),
      ),
      verification.replace(w, ""),
      verification.replace(w, w.replace(" && inputs.census_terminal_binding != ''", "")),
      verification.replace(d, d.replace("if: always()", "if: success()")),
      verification.replace(w, w.replace("${{ runner.temp }}/census-terminal-source", "${{ github.workspace }}")),
      verification.replace(
        w,
        w.replace(
          "${{ github.workspace }}/artifacts/ephemeral-verification/census-terminal-seal.json",
          "artifacts/ephemeral-verification/census-terminal-seal.json",
        ),
      ),
      verification.replace(
        w,
        w.replace(
          "${{ github.workspace }}/artifacts/ephemeral-verification/namespace-created.json",
          "artifacts/ephemeral-verification/namespace-created.json",
        ),
      ),
      `${verification}\n  synthetic-alternate-caller:\n    steps:\n      - run: node scripts/census-terminal-evidence.mjs\n`,
    ];
    for (const mutant of mutants) expect(() => expectCensusSource(mutant)).toThrow();
  });

  it("Source: only bound W executes the admitted M helper before unconditional eligible deletion", () => {
    const workflow = parse(verification);
    const steps = workflow.jobs["verify-release"].steps;
    const index = steps.findIndex(
      (candidate) => candidate.name === "Certify census terminal before namespace deletion",
    );
    const w = steps[index];
    expect(index).toBeGreaterThan(0);
    expect(steps[index - 1].name).toBe("Hold for preview census");
    expect(steps[index + 1].name).toBe("Delete verification Kubernetes namespace");
    expect(w.if).toBe("always() && inputs.census_terminal_binding != '' && steps.namespace.outcome != 'skipped'");
    expectCensusSource(verification);
    expect(steps[index + 1].if).toBe("always() && steps.namespace.outcome != 'skipped'");
    expect(steps[index + 1].if).not.toContain("census_terminal");
    expect(w.env.FROZEN_WORKFLOW_SHA).toBe("${{ github.workflow_sha }}");
    expect(JSON.stringify(w)).not.toContain("producer_run");
    const release = step(verification, "Resolve release commit");
    expect(release).toContain('git show "${FROZEN_WORKFLOW_SHA}:scripts/census-terminal-evidence.mjs"');
    expect(release).toContain("STOP_HELPER_HASH");
    expect(release).toContain("STOP_WORKFLOW_HASH");
    expect(release).toContain('mkdir -p "$RUNNER_TEMP/census-terminal-source/scripts"');
    expect(release).toContain('helper="$RUNNER_TEMP/census-terminal-source/scripts/census-terminal-evidence.mjs"');
    expect(release).toContain('> "$helper"');
    expect(release.indexOf("STOP_HELPER_HASH")).toBeLessThan(release.indexOf("git checkout --detach"));
    expect(release.indexOf("STOP_WORKFLOW_HASH")).toBeLessThan(release.indexOf("git checkout --detach"));
    expect(release.indexOf("git show")).toBeLessThan(release.indexOf("git checkout --detach"));
    expect(steps.findIndex((candidate) => candidate.id === "runtime_secrets")).toBe(9);
    const helper = readFileSync(path.join(repoRoot, "scripts/census-terminal-evidence.mjs"), "utf8");
    expect(helper).toContain("AbortSignal.timeout(20000)");
    expect(helper).toContain('redirect: "error"');
    expect(helper).toContain("flush: true");
    expect(helper).not.toMatch(/child_process|setInterval|setTimeout\(|Promise\.all|\.kill\(|producer_run/u);
    expect(w).not.toHaveProperty("continue-on-error");
    expect(step(verification, "Reset verification namespace")).toContain("namespace-created.json");
    expect(workflow.permissions).toEqual({ contents: "read", actions: "read" });
  });

  it("Source scanner: unchanged guard reads the real relative snapshot helper and rejects credential-shaped source and unresolved invocations", () => {
    const reads = [];
    const inspect = (source, helperSuffix = "") =>
      checkWorkflowSpacesEvidenceCredentials(source, {
        workflowFile: ".github/workflows/platform-ephemeral-verification.yml",
        readScript: (relative) => {
          reads.push(relative);
          try {
            return (
              readFileSync(path.join(repoRoot, relative), "utf8") +
              (relative === "scripts/census-terminal-evidence.mjs" ? helperSuffix : "")
            );
          } catch {
            return null;
          }
        },
      });
    expect(inspect(verification).violations).toEqual([]);
    expect(reads).toContain("scripts/census-terminal-evidence.mjs");
    const credential = inspect(verification, "\nprocess.env.SYNTHETIC_SPACES_ACCESS_ID;\n");
    expect(
      credential.violations.some(
        (v) =>
          v.includes("Certify census terminal before namespace deletion") && v.includes("SYNTHETIC_SPACES_ACCESS_ID"),
      ),
    ).toBe(true);
    const w = step(verification, "Certify census terminal before namespace deletion");
    const unresolved = inspect(
      verification.replace(
        w,
        w.replace("node scripts/census-terminal-evidence.mjs", 'node "$RUNNER_TEMP/unresolved-synthetic.mjs"'),
      ),
    );
    expect(
      unresolved.violations.some((v) => v.includes("does not resolve") && v.includes("unresolved-synthetic.mjs")),
    ).toBe(true);
  });

  it.each(["M", "R helper", "wrong helper hash", "wrong workflow source", "wrong workflow head"])(
    "Source materialization: actual pre-checkout inline validation accepts only %s admitted frozen bytes",
    (kind) => {
      const release = step(verification, "Resolve release commit");
      const inline = release.split("node --input-type=module <<'NODE'\n")[1].split("          NODE")[0];
      const executable = inline
        .split("\n")
        .filter((line) => !line.trimStart().startsWith("import "))
        .join("\n");
      const helper = readFileSync(path.join(repoRoot, "scripts/census-terminal-evidence.mjs"));
      const workflow = Buffer.from(verification);
      const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
      const head = "2".repeat(40);
      const binding = { helperHash: hash(helper), workflowHash: hash(workflow), workflowHead: head };
      if (kind === "wrong helper hash") binding.helperHash = "0".repeat(64);
      const env = {
        HELPER_PATH: "/synthetic/runner/census-terminal-source/scripts/census-terminal-evidence.mjs",
        RUNNER_TEMP: "/synthetic/runner",
        FROZEN_WORKFLOW_SHA: kind === "wrong workflow head" ? "9".repeat(40) : head,
        CENSUS_TERMINAL_BINDING: JSON.stringify(binding),
      };
      const reads = [];
      const execute = () =>
        runInNewContext(executable, {
          createHash,
          process: { env },
          readFileSync: (location) => {
            reads.push(location);
            if (location === env.HELPER_PATH)
              return kind === "R helper" ? Buffer.from("synthetic:different R helper") : helper;
            expect(location).toBe(`${env.RUNNER_TEMP}/census-terminal-workflow.yml`);
            return kind === "wrong workflow source" ? Buffer.from("synthetic:different workflow source") : workflow;
          },
        });
      if (kind === "M") {
        expect(execute).not.toThrow();
        expect(reads).toEqual([env.HELPER_PATH, `${env.RUNNER_TEMP}/census-terminal-workflow.yml`]);
      } else
        expect(execute).toThrow(
          kind === "R helper" || kind === "wrong helper hash" ? "STOP_HELPER_HASH" : "STOP_WORKFLOW_HASH",
        );
    },
  );

  it("has no automatic mode: one job, manual inputs only, and nothing read from another run", () => {
    const workflow = parse(verification);
    expect(Object.keys(workflow.on)).toEqual(["workflow_dispatch"]);
    expect(Object.keys(workflow.on.workflow_dispatch.inputs)).toEqual([
      "release_ref",
      "dispatch_source",
      "census_terminal_binding",
      "native_api_alone",
    ]);
    expect(workflow.on.workflow_dispatch.inputs.dispatch_source).toMatchObject({
      default: "manual",
      type: "choice",
      options: ["manual"],
    });
    expect(Object.keys(workflow.jobs)).toEqual(["verify-release"]);
    const verify = workflow.jobs["verify-release"];
    // always() keeps the teardown steps running when the run is cancelled.
    expect(verify.if).toBe("always()");
    expect(verify).not.toHaveProperty("needs");
    for (const gone of [
      "inputs.dispatch_source",
      "producer_run",
      "PLATFORM_EPHEMERAL_VERIFICATION_ENABLED",
      "automatic",
      "handoff",
      "download-artifact",
      "workflow_run",
    ]) {
      expect(verification).not.toContain(gone);
    }
    expect(verification).not.toMatch(/promoted-release(?!-image-resolution)/u);
    expect(existsSync(path.join(repoRoot, "scripts/promoted-release.mjs"))).toBe(false);
  });

  it("no workflow starts a verification, and a release publishes nothing for one", () => {
    const workflows = path.join(repoRoot, ".github/workflows");
    for (const name of readdirSync(workflows).filter((entry) => /\.ya?ml$/u.test(entry))) {
      const source = readFileSync(path.join(workflows, name), "utf8");
      expect(source, name).not.toMatch(
        /workflow run platform-ephemeral-verification|platform-ephemeral-verification\.yml\/dispatches/u,
      );
      expect(source, name).not.toContain("PLATFORM_EPHEMERAL_VERIFICATION_ENABLED");
    }
    const release = parse(production);
    expect(Object.keys(release.jobs)).not.toContain("dispatch-ephemeral-verification");
    for (const gone of ["ephemeral", "promoted-release", "producer_run"]) expect(production).not.toContain(gone);
    expect(
      Object.values(release.jobs)
        .flatMap((candidate) => candidate.steps ?? [])
        .filter((candidate) => /handoff/iu.test(candidate.name ?? "")),
    ).toEqual([]);
  });

  it("gives every run its own concurrency group and never cancels one", () => {
    const verify = job(verification, "verify-release");
    const preamble = verification.slice(0, verification.indexOf("jobs:\n"));
    expect(verify).toContain("group: platform-ephemeral-verification-manual-${{ github.run_id }}");
    expect(verify).toContain("cancel-in-progress: false");
    expect(preamble).not.toContain("concurrency:");
    expectStepBefore(verification, "Resolve release commit", "Install release workspace");
  });

  it("writes terminal evidence after teardown with immutable identity and truthful staging retention", () => {
    const evidence = step(verification, "Write ephemeral verification evidence");
    for (const field of [
      "imageRepository",
      "imageDigest",
      "producerRunId",
      "producerRunAttempt",
      "trigger",
      "teardownResult",
      "failurePhase",
      "persistentStagingRetained",
    ]) {
      expect(evidence).toContain(field);
    }
    expect(evidence).toContain("persistentStagingRetained: targetsDisposableNamespace");
    // The record keeps the shape the release health reader accepts for a manual proof.
    expect(evidence).toContain("TRIGGER: manual");
    expect(evidence).toContain("PERSISTENT_STAGING_RESULT: not-applicable");
    expect(evidence).toContain("producerRunId: null");
    expect(evidence).toContain("producerRunAttempt: null");
    expect(evidence).not.toContain("persistentStagingRetained: false");
    const namespaceGuard = evidence.match(/\/(\^chase-sets-verify-[^/]+)\//u)?.[1];
    expect(namespaceGuard).toBe("^chase-sets-verify-[1-9][0-9]*-[1-9][0-9]*$");
    expect(new RegExp(namespaceGuard).test("chase-sets-verify-123-1")).toBe(true);
    expect(new RegExp(namespaceGuard).test("chase-sets-verify-0-1")).toBe(false);
    expect(new RegExp(namespaceGuard).test("chase-sets-verify-123-0")).toBe(false);
    expect(new RegExp(namespaceGuard).test("chase-sets-verify-123x-1")).toBe(false);
    expectStepBefore(verification, "Delete verification provider webhooks", "Write ephemeral verification evidence");
    expectStepBefore(verification, "Delete verification Kubernetes namespace", "Write ephemeral verification evidence");
    expectStepBefore(verification, "Write ephemeral verification evidence", "Upload ephemeral verification evidence");
    expect(step(verification, "Upload ephemeral verification evidence")).toContain("if-no-files-found: error");
  });

  it("uses one numeric gate host label while retaining the verify namespace", () => {
    expect(verification).toContain("VERIFICATION_SLUG: gate-${{ github.run_id }}-${{ github.run_attempt }}");
    expect(verification).toContain("PREVIEW_IDENTIFIER: gate-${{ github.run_id }}-${{ github.run_attempt }}");
    expect(verification).toContain(
      "CHASE_SETS_KUBERNETES_NAMESPACE: chase-sets-verify-${{ github.run_id }}-${{ github.run_attempt }}",
    );
    expect(verification).toContain('--runtime-env "PREVIEW_IDENTIFIER=${VERIFICATION_SLUG}"');
    expect(verification).toContain("https://${VERIFICATION_SLUG}.preview.chasesets.com");
    expect(verification).toContain("https://${VERIFICATION_SLUG}-marketplace.preview.chasesets.com");
    expect(verification).not.toContain("VERIFICATION_SLUG: verify-");
    expect(verification).not.toContain("PREVIEW_IDENTIFIER: verify-");
    expect(step(verification, "Deploy verification Kubernetes release")).not.toContain(
      "PREVIEW_IDENTIFIER=verify-${{ github.run_id }}-${{ github.run_attempt }}",
    );
  });

  it("reuses preview deployment and always tears down attempted mutations", () => {
    expect(step(verification, "Deploy verification Kubernetes release")).toContain(
      "platform:kubernetes-deployment -- deploy",
    );
    expect(step(verification, "Wait for verification ingress URLs")).toContain("platform-ingress-wait.mjs");
    expect(step(verification, "Smoke check")).toContain("pnpm run smoke:platform");
    expect(verification).not.toContain("representative-commerce-state");
    const providers = step(verification, "Delete verification provider webhooks");
    const namespace = step(verification, "Delete verification Kubernetes namespace");
    expect(providers).toContain("if: always() && steps.provider_create.outcome != 'skipped'");
    expect(namespace).toContain("if: always() && steps.namespace.outcome != 'skipped'");
    expect(namespace).toContain("platform:kubernetes-deployment -- teardown");
    expect(namespace).not.toContain("|| true");
    expect(namespace).not.toContain("continue-on-error");
  });

  it("provides every optional UCP secret expected by the Helm runtime contract", () => {
    const runtimeSecrets = step(verification, "Apply verification Kubernetes runtime secrets");
    for (const environmentName of [
      "UCP_BUSINESS_SIGNING_KEY_ID",
      "UCP_BUSINESS_SIGNING_ALG",
      "UCP_BUSINESS_SIGNING_PRIVATE_JWK",
      "UCP_BUSINESS_SIGNING_PREVIOUS_PUBLIC_JWKS",
    ]) {
      expect(runtimeSecrets).toContain(`${environmentName}:`);
    }
  });

  it("threads every required preview provider secret into the runtime apply step", () => {
    const runtimeSecrets = step(verification, "Apply verification Kubernetes runtime secrets");
    for (const environmentName of [
      "SCRYDEX_API_KEY",
      "SCRYDEX_TEAM_ID",
      "SES_AWS_ACCESS_KEY_ID",
      "SES_AWS_SECRET_ACCESS_KEY",
      "SES_SOURCE_ARN",
    ]) {
      expect(runtimeSecrets).toContain(`${environmentName}: \${{ secrets.${environmentName} || '' }}`);
      expect(runtimeSecrets).toContain(`export ${environmentName}="\${${environmentName}:-}"`);
    }
  });

  it("passes an inert historical keyring and keeps the five existing provider secret names", () => {
    const runtimeSecrets = step(verification, "Apply verification Kubernetes runtime secrets");
    expect(runtimeSecrets).toContain('CATALOG_OPERATOR_SESSION_KEYRING_JSON: ""');
    expect(runtimeSecrets).not.toContain("CATALOG_OPERATOR_SESSION_KEYRING_JSON: ${{ secrets.");
    for (const environmentName of [
      "SCRYDEX_API_KEY",
      "SCRYDEX_TEAM_ID",
      "SES_AWS_ACCESS_KEY_ID",
      "SES_AWS_SECRET_ACCESS_KEY",
      "SES_SOURCE_ARN",
    ]) {
      expect(runtimeSecrets).toContain(`${environmentName}: \${{ secrets.${environmentName} || '' }}`);
    }
  });

  it("holds every successful verification run for the bounded census window", () => {
    const hold = step(verification, "Hold for preview census");
    expect(hold).toContain("id: census_hold");
    // Only a run without the Node API, which verifies no release, has nothing to hold for.
    expect(hold.match(/^ *if: .*$/gmu)).toEqual(["        if: ${{ !inputs.native_api_alone }}"]);
    expect(hold).toContain("timeout-minutes: 70");
    expect(hold).toContain("hold_start");
    expect(hold).toContain("idle_end");
    expect(hold).toContain("hold_end");
    expect(hold).toContain("sleep 3900");
    expectStepBefore(verification, "Delete verification provider webhooks", "Hold for preview census");
    expectStepBefore(verification, "Hold for preview census", "Delete verification Kubernetes namespace");
    expect(verification).toContain("timeout-minutes: 150");
    const evidence = step(verification, "Write ephemeral verification evidence");
    expect(evidence).toContain("CENSUS_HOLD_OUTCOME");
    expect(evidence).toContain('["census-hold", process.env.CENSUS_HOLD_OUTCOME]');
    expect(evidence.indexOf('["census-hold", process.env.CENSUS_HOLD_OUTCOME]')).toBeLessThan(
      evidence.indexOf('["namespace-teardown", process.env.NAMESPACE_TEARDOWN_OUTCOME]'),
    );
  });

  it("runs the API without Node only when asked, and then verifies no release and tells no provider of a webhook", () => {
    const { on, jobs } = parse(verification);
    expect(on.workflow_dispatch.inputs.native_api_alone).toMatchObject({ default: false, type: "boolean" });
    const verify = jobs["verify-release"];
    // The health reports know a verification by the job's name and by its record.
    expect(verify.name).toBe(
      "${{ inputs.native_api_alone && 'Native API Alone' || 'Verify Release in Ephemeral Namespace' }}",
    );
    const named = (name) => verify.steps.find((one) => one.name === name);
    const names = verify.steps.map(({ name }) => name);
    for (const name of [
      "Register verification provider webhooks",
      "Hold for preview census",
      "Write ephemeral verification evidence",
      "Upload ephemeral verification evidence",
    ]) {
      expect(named(name).if, name).toContain("!inputs.native_api_alone");
    }
    expect(named("Resolve release commit").run).toContain(
      "native_api_alone and census_terminal_binding can't be used in one run.",
    );

    expect(named("Deploy verification Kubernetes release")).toMatchObject({
      env: { NATIVE_API_ALONE: "${{ inputs.native_api_alone }}" },
      run: expect.stringContaining('--native-api-alone "$NATIVE_API_ALONE"'),
    });
    const proof = named("Prove that the API ran without Node");
    expect(proof.if).toBe("always() && inputs.native_api_alone && steps.deploy.outcome == 'success'");
    expect(proof.run).toContain("native-api-alone-proof.mjs");
    // The money smoke asks the host too, and signs its webhooks with the secrets that were made for this run.
    expect(named("Stripe money smoke")).not.toHaveProperty("if");
    // It pays with a test card there, and nowhere else.
    expect(named("Stripe money smoke").env).toMatchObject({
      STAGING_SMOKE_WALLET_FUNDING_AMOUNT: "${{ inputs.native_api_alone && '10.00' || '' }}",
      SMOKE_CARD_PAYMENT: "${{ inputs.native_api_alone }}",
    });
    expect(named("Apply verification Kubernetes runtime secrets").run).toContain(
      'echo "::add-mask::$secret"\n    export "$name=$secret"\n    echo "$name=$secret" >> "$GITHUB_ENV"',
    );
    expect(names.indexOf(proof.name)).toBeGreaterThan(names.indexOf("Stripe money smoke"));
    expect(names.indexOf(proof.name)).toBeLessThan(names.indexOf("Delete verification Kubernetes namespace"));
    expect(named("Delete verification Kubernetes namespace").if).not.toContain("native_api_alone");
  });

  it("backstops verification namespaces and provider webhooks through independent authorities", () => {
    const namespaceDiscovery = job(cleanup, "discover-stale-verification");
    const namespaceDestroy = job(cleanup, "destroy-stale-verification");
    expect(namespaceDiscovery).toContain('VERIFICATION_NAMESPACE_MAX_AGE_HOURS: "24"');
    expect(namespaceDiscovery).toContain("ephemeral-verification-namespace.mjs");
    expect(namespaceDestroy).toContain("needs: discover-stale-verification");

    const webhookDiscovery = job(cleanup, "discover-stale-verification-webhooks");
    const webhookDelete = job(cleanup, "delete-stale-verification-webhooks");
    expect(webhookDiscovery).toContain("platform-ephemeral-verification.yml/runs?status=completed");
    expect(webhookDiscovery).not.toContain("kubectl");
    expect(webhookDiscovery).toContain('("gate-" + (.id | tostring) + "-" + (.run_attempt | tostring))');
    expect(webhookDiscovery).not.toContain('("verify-" + (.id | tostring) + "-" + (.run_attempt | tostring))');
    expect(webhookDelete).toContain("needs: discover-stale-verification-webhooks");
    expect(webhookDelete).toContain("provider-webhook-lifecycle.mjs delete");
    expect(webhookDelete).not.toContain("discover-stale-verification.outputs");

    const regressed = cleanup.replace(
      "needs: discover-stale-verification-webhooks",
      "needs: discover-stale-verification",
    );
    expect(job(regressed, "delete-stale-verification-webhooks")).not.toContain(
      "needs: discover-stale-verification-webhooks",
    );
  });
});
