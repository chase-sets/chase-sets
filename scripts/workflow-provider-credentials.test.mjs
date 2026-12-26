import { existsSync, readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

import {
  checkWorkflowIdleTerraformCredentials,
  checkWorkflowProviderCredentials,
  checkWorkflowSpacesEvidenceCredentials,
  nodeScriptInvocations,
  spacesCredentialEnvNames,
} from "./workflow-provider-credentials.mjs";

const workflowFile = ".github/workflows/platform-staging-reset.yml";
const workflow = readFileSync(resolve(workflowFile), "utf8");
const seedPacksWorkflowFile = ".github/workflows/platform-seed-packs-apply.yml";
const seedPacksWorkflow = readFileSync(resolve(seedPacksWorkflowFile), "utf8");
const registryCleanupWorkflowFile = ".github/workflows/platform-registry-cleanup.yml";
const registryCleanupWorkflow = readFileSync(resolve(registryCleanupWorkflowFile), "utf8");
const previewCleanupWorkflowFile = ".github/workflows/platform-preview-cleanup-worker.yml";
const previewCleanupWorkflow = readFileSync(resolve(previewCleanupWorkflowFile), "utf8");

describe("production release lock monitor provider isolation", () => {
  const workflowFile = ".github/workflows/platform-production-lock-monitor.yml";
  const source = readFileSync(resolve(workflowFile), "utf8");
  it("registers a credential-free monitor with no provider execution", () => {
    expect(checkWorkflowProviderCredentials(source, { workflowFile })).toMatchObject({
      passed: true,
      checkedSteps: [],
      violations: [],
    });
  });
  it("refuses provider credentials or operations even when fully wired", () => {
    expect(
      checkWorkflowProviderCredentials(source + "\n# ${{ secrets.PROVIDER_TOKEN }}\n", { workflowFile }).passed,
    ).toBe(false);
    expect(
      checkWorkflowProviderCredentials(source.replace("node ./scripts/release-lock-monitor.mjs", "terraform plan"), {
        workflowFile,
      }).passed,
    ).toBe(false);
  });
});

function stripStepEnvKey(source, stepName, envKey) {
  const stepStart = source.indexOf(`      - name: ${stepName}`);
  expect(stepStart, `expected workflow step '${stepName}'`).toBeGreaterThanOrEqual(0);
  const nextStep = source.indexOf("\n      - ", stepStart + 1);
  const stepEnd = nextStep >= 0 ? nextStep : source.length;
  const step = source.slice(stepStart, stepEnd);
  const strippedStep = step.replace(new RegExp(`^ {10}${envKey}:.*\\r?\\n`, "m"), "");
  expect(strippedStep, `expected '${envKey}' in workflow step '${stepName}'`).not.toBe(step);
  return source.slice(0, stepStart) + strippedStep + source.slice(stepEnd);
}

function workflowAndActionFiles() {
  const files = readdirSync(resolve(".github/workflows"))
    .filter((name) => name.endsWith(".yml") || name.endsWith(".yaml"))
    .map((name) => `.github/workflows/${name}`);
  for (const entry of readdirSync(resolve(".github/actions"), { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    for (const manifest of ["action.yml", "action.yaml"]) {
      const file = `.github/actions/${entry.name}/${manifest}`;
      if (existsSync(resolve(file))) files.push(file);
    }
  }
  return files;
}

describe("Terraform provider credentials in steps that never use them", () => {
  const step = (lines) => `jobs:
  test:
    steps:
      - name: Example
        env:
          TF_VAR_digitalocean_token: test-token
          TF_VAR_spaces_secret_key: test-key
${lines}
`;
  const idle = (lines, options) => checkWorkflowIdleTerraformCredentials(step(lines), options).violations;

  it("finds none in any workflow or composite action", () => {
    const results = workflowAndActionFiles().map((file) =>
      checkWorkflowIdleTerraformCredentials(readFileSync(resolve(file), "utf8"), { workflowFile: file }),
    );
    expect(results.flatMap(({ violations }) => violations)).toEqual([]);
    expect(results.flatMap(({ checkedSteps }) => checkedSteps).length).toBeGreaterThan(0);
  });

  it("refuses them where Terraform configures no provider, and where no command runs at all", () => {
    const refusal = "step 'Example' never uses step env: TF_VAR_digitalocean_token, TF_VAR_spaces_secret_key";
    for (const lines of [
      "        run: terraform -chdir=infrastructure init",
      "        run: terraform output -raw cluster_id",
      "        run: terraform state pull",
      "        run: node scripts/report.mjs",
      "        uses: actions/checkout@v6",
    ]) {
      expect(idle(lines, { readScript: () => 'terraform(["state", "pull"])' }), lines).toEqual([
        expect.stringContaining(refusal),
      ]);
    }
    const envFirst = step("        run: terraform fmt").replace("- name: Example\n        env:", "- env:");
    expect(checkWorkflowIdleTerraformCredentials(envFirst).violations).toHaveLength(1);
  });

  it("reads only the step's own commands, not its later keys or the next job", () => {
    const workflow = `jobs:
  test:
    steps:
      - name: Example
        run: |
          terraform init
        env:
          TF_VAR_digitalocean_token: test-token
  # The next job runs terraform apply.
  next:
`;
    expect(checkWorkflowIdleTerraformCredentials(workflow).violations).toEqual([
      expect.stringContaining("step 'Example' never uses step env: TF_VAR_digitalocean_token"),
    ]);
  });

  it("allows them where Terraform plans, applies or imports, directly or inside a script", () => {
    for (const command of ["plan", "apply -auto-approve", "import a.b id", "destroy", "refresh"]) {
      expect(idle(`        run: terraform -chdir=infrastructure ${command}`), command).toEqual([]);
    }
    const readScript = (path) => (path === "scripts/destroy.mjs" ? 'await terraform(["plan", "-destroy"])' : null);
    expect(idle("        run: node scripts/destroy.mjs", { readScript })).toEqual([]);
  });

  it("allows only the credentials a step's own commands name", () => {
    expect(idle('        run: test -n "$TF_VAR_digitalocean_token"')).toEqual([
      expect.stringMatching(/never uses step env: TF_VAR_spaces_secret_key$/),
    ]);
  });
});

function workflowStepSource(source, stepName) {
  const stepStart = source.indexOf(`      - name: ${stepName}`);
  expect(stepStart, `expected workflow step '${stepName}'`).toBeGreaterThanOrEqual(0);
  const nextStep = source.indexOf("\n      - ", stepStart + 1);
  return source.slice(stepStart, nextStep >= 0 ? nextStep : source.length);
}

describe("platform staging reset provider credential contract", () => {
  it("threads provider credentials into every Terraform, doctl, and AWS-style tool step", () => {
    const result = checkWorkflowProviderCredentials(workflow, { workflowFile });

    expect(result.violations).toEqual([]);
    expect(result.passed).toBe(true);
    expect(result.checkedSteps).toHaveLength(17);
  });

  it("negative control: catches the credentials-not-threaded class when a provider step loses one key", () => {
    const strippedWorkflow = stripStepEnvKey(workflow, "Verify staging catalog asset CDN", "AWS_ACCESS_KEY_ID");
    const result = checkWorkflowProviderCredentials(strippedWorkflow, { workflowFile });

    expect(result.passed).toBe(false);
    expect(result.violations).toEqual([
      expect.stringContaining(
        "provider-touching step 'Verify staging catalog asset CDN' invokes terraform/doctl but does not declare step env: AWS_ACCESS_KEY_ID",
      ),
    ]);
  });

  it("guards unnamed inline tool steps instead of relying on step names", () => {
    const inlineWorkflow = `jobs:
  test:
    steps:
      - run: aws s3 ls
`;

    expect(checkWorkflowProviderCredentials(inlineWorkflow).violations).toEqual([
      expect.stringContaining("provider-touching step 'unnamed step' invokes aws but does not declare step env"),
    ]);
  });

  it("discovers aws calls through the shared command helper in an invoked script", () => {
    const inlineWorkflow = `jobs:
  test:
    steps:
      - name: Run cleanup script
        env:
          AWS_ACCESS_KEY_ID: test-access
          AWS_SECRET_ACCESS_KEY: test-secret
        run: node scripts/cleanup.mjs
`;
    const result = checkWorkflowProviderCredentials(inlineWorkflow, {
      readScript: (scriptPath) => (scriptPath === "scripts/cleanup.mjs" ? 'output("aws", ["s3api", "ls"])' : null),
    });

    expect(result.passed).toBe(true);
    expect(result.checkedSteps).toEqual([expect.objectContaining({ name: "Run cleanup script", tools: ["aws"] })]);
  });
});

describe("preview state retirement provider credential contract", () => {
  it("requires both Spaces credentials and the DigitalOcean token on the retirement step", () => {
    const result = checkWorkflowProviderCredentials(previewCleanupWorkflow, {
      workflowFile: previewCleanupWorkflowFile,
    });
    expect(result.violations.filter((violation) => violation.includes("Retire empty preview Terraform state"))).toEqual(
      [],
    );
    expect(result.checkedSteps).toContainEqual(
      expect.objectContaining({
        name: "Retire empty preview Terraform state",
        requiredEnv: ["DIGITALOCEAN_ACCESS_TOKEN", "AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY"],
      }),
    );
  });

  it.each(["AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "DIGITALOCEAN_ACCESS_TOKEN"])(
    "withheld %s fails closed on the retirement step",
    (credential) => {
      const stripped = stripStepEnvKey(previewCleanupWorkflow, "Retire empty preview Terraform state", credential);
      const result = checkWorkflowProviderCredentials(stripped, { workflowFile: previewCleanupWorkflowFile });
      expect(
        result.violations.filter((violation) => violation.includes("Retire empty preview Terraform state")),
      ).toEqual([expect.stringContaining(`provider-touching step 'Retire empty preview Terraform state' invokes`)]);
    },
  );
});

describe("preview state retirement provider credential contract", () => {
  it("requires both Spaces credentials and the DigitalOcean token on the retirement step", () => {
    const result = checkWorkflowProviderCredentials(previewCleanupWorkflow, {
      workflowFile: previewCleanupWorkflowFile,
    });
    expect(result.violations.filter((violation) => violation.includes("Retire empty preview Terraform state"))).toEqual(
      [],
    );
    expect(result.checkedSteps).toContainEqual(
      expect.objectContaining({
        name: "Retire empty preview Terraform state",
        requiredEnv: ["DIGITALOCEAN_ACCESS_TOKEN", "AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY"],
      }),
    );
  });

  it.each(["AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "DIGITALOCEAN_ACCESS_TOKEN"])(
    "withheld %s fails closed on the retirement step",
    (credential) => {
      const stripped = stripStepEnvKey(previewCleanupWorkflow, "Retire empty preview Terraform state", credential);
      const result = checkWorkflowProviderCredentials(stripped, { workflowFile: previewCleanupWorkflowFile });
      expect(
        result.violations.filter((violation) => violation.includes("Retire empty preview Terraform state")),
      ).toEqual([expect.stringContaining(`provider-touching step 'Retire empty preview Terraform state' invokes`)]);
    },
  );
});

describe("registry cleanup provider credential contract (#5952)", () => {
  it("discovers the provider call through the invoked script and narrows the credential to that step", () => {
    const result = checkWorkflowProviderCredentials(registryCleanupWorkflow, {
      workflowFile: registryCleanupWorkflowFile,
    });

    expect(result.violations).toEqual([]);
    expect(result.checkedSteps).toEqual([
      expect.objectContaining({
        name: "Resolve registry identity",
        tools: ["doctl"],
        requiredEnv: ["DIGITALOCEAN_ACCESS_TOKEN"],
      }),
      expect.objectContaining({
        name: "Cleanup registry tags",
        tools: ["doctl"],
        requiredEnv: ["DIGITALOCEAN_ACCESS_TOKEN"],
        scripts: ["scripts/digitalocean-registry-cleanup.mjs"],
      }),
    ]);
    expect(workflowStepSource(registryCleanupWorkflow, "Cleanup registry tags")).toContain(
      "DIGITALOCEAN_ACCESS_TOKEN: ${{ secrets.DIGITALOCEAN_REGISTRY_TOKEN }}",
    );
    expect(workflowStepSource(registryCleanupWorkflow, "Validate canonical registry cleanup record")).not.toContain(
      "DIGITALOCEAN_ACCESS_TOKEN",
    );
    expect(registryCleanupWorkflow).not.toMatch(/^ {6}DIGITALOCEAN_ACCESS_TOKEN:/m);
  });

  it("withheld-credential negative names the one true provider-touching step and fails safely", () => {
    const stripped = stripStepEnvKey(registryCleanupWorkflow, "Cleanup registry tags", "DIGITALOCEAN_ACCESS_TOKEN");
    const result = checkWorkflowProviderCredentials(stripped, { workflowFile: registryCleanupWorkflowFile });

    expect(result.passed).toBe(false);
    expect(result.checkedSteps).toEqual([
      expect.objectContaining({
        name: "Resolve registry identity",
        tools: ["doctl"],
        requiredEnv: ["DIGITALOCEAN_ACCESS_TOKEN"],
      }),
      expect.objectContaining({
        name: "Cleanup registry tags",
        tools: ["doctl"],
        requiredEnv: ["DIGITALOCEAN_ACCESS_TOKEN"],
      }),
    ]);
    expect(result.violations).toEqual([
      expect.stringContaining(
        "provider-touching step 'Cleanup registry tags' invokes doctl but does not declare step env: DIGITALOCEAN_ACCESS_TOKEN",
      ),
    ]);
    expect(result.violations.join("\n")).not.toContain("DIGITALOCEAN_REGISTRY_TOKEN");
    expect(result.violations.join("\n")).not.toContain("Validate canonical registry cleanup record");
  });
});

describe("seed-pack plan/apply provider credential contract (issue #5874)", () => {
  const candidateFiles = [
    [workflowFile, workflow],
    [seedPacksWorkflowFile, seedPacksWorkflow],
  ];

  it("selects provider-touching steps by command shape and scans every contract candidate file", () => {
    let scanned = 0;
    for (const [file, source] of candidateFiles) {
      const result = checkWorkflowProviderCredentials(source, { workflowFile: file });
      expect(result.checkedSteps.length, `${file} must contain provider-tool steps`).toBeGreaterThan(0);
      expect(result.violations, file).toEqual([]);
      scanned += 1;
    }
    // eslint-disable-next-line no-console
    console.log(`provider credential contract: scanned ${scanned}/${candidateFiles.length} candidate files`);
    expect(scanned).toBe(candidateFiles.length);
  });

  it("requires backend and DigitalOcean provider inputs on both plan and apply", () => {
    const result = checkWorkflowProviderCredentials(seedPacksWorkflow, { workflowFile: seedPacksWorkflowFile });
    const providerSteps = result.checkedSteps.filter((checked) =>
      ["Terraform plan and seal seed packs", "Verify and apply exact reviewed seed-packs payload"].includes(
        checked.name,
      ),
    );

    expect(providerSteps).toHaveLength(2);
    for (const checked of providerSteps) {
      expect(checked.requiredEnv).toEqual([
        "AWS_ACCESS_KEY_ID",
        "AWS_SECRET_ACCESS_KEY",
        "PLAN_ENCRYPTION_SECRET",
        "TF_VAR_digitalocean_token",
        "TF_VAR_spaces_access_id",
        "TF_VAR_spaces_secret_key",
      ]);
    }
  });

  it.each([
    "AWS_ACCESS_KEY_ID",
    "AWS_SECRET_ACCESS_KEY",
    "PLAN_ENCRYPTION_SECRET",
    "TF_VAR_digitalocean_token",
    "TF_VAR_spaces_access_id",
    "TF_VAR_spaces_secret_key",
  ])("negative control: plan fails with the withheld credential named: %s", (credential) => {
    const step = "Terraform plan and seal seed packs";
    const stripped = stripStepEnvKey(seedPacksWorkflow, step, credential);
    const result = checkWorkflowProviderCredentials(stripped, { workflowFile: seedPacksWorkflowFile });

    expect(result.passed).toBe(false);
    expect(result.violations).toHaveLength(1);
    expect(result.violations[0]).toContain(`provider-touching step '${step}' invokes terraform/reviewed-plan`);
    expect(result.violations[0]).toContain(`does not declare step env: ${credential}`);
  });

  it.each([
    "AWS_ACCESS_KEY_ID",
    "AWS_SECRET_ACCESS_KEY",
    "PLAN_ENCRYPTION_SECRET",
    "TF_VAR_digitalocean_token",
    "TF_VAR_spaces_access_id",
    "TF_VAR_spaces_secret_key",
  ])("negative control: apply fails with the withheld credential named: %s", (credential) => {
    const step = "Verify and apply exact reviewed seed-packs payload";
    const stripped = stripStepEnvKey(seedPacksWorkflow, step, credential);
    const result = checkWorkflowProviderCredentials(stripped, { workflowFile: seedPacksWorkflowFile });

    expect(result.passed).toBe(false);
    expect(result.violations).toHaveLength(1);
    expect(result.violations[0]).toContain(`provider-touching step '${step}' invokes terraform/reviewed-plan`);
    expect(result.violations[0]).toContain(`does not declare step env: ${credential}`);
  });
});

describe("dedicated Spaces evidence credential contract (release qualification, #5836)", () => {
  const mergeGateStep = (envLines) => `jobs:
  qualify:
    steps:
      - name: Persist release qualification record
${envLines}        run: |
          node scripts/release-qualification-record.mjs write --record "$RUNNER_TEMP/record.json"
`;
  const bothEnv = `        env:
          RELEASE_EVIDENCE_SPACES_ACCESS_ID: \${{ secrets.RELEASE_EVIDENCE_SPACES_ACCESS_ID }}
          RELEASE_EVIDENCE_SPACES_SECRET_KEY: \${{ secrets.RELEASE_EVIDENCE_SPACES_SECRET_KEY }}
`;

  it("selects its surface by code shape: node-script invocations and credential-shaped env names", () => {
    expect(
      nodeScriptInvocations('node scripts/release-qualification-record.mjs write\nnode "./scripts/other tool.mjs"'),
    ).toEqual(["scripts/other tool.mjs", "scripts/release-qualification-record.mjs"]);
    expect(
      nodeScriptInvocations(
        'node "$GITHUB_WORKSPACE/scripts/release-qualification-record.mjs" write\nnode ${GITHUB_WORKSPACE}/scripts/terraform-plan-inspection.mjs',
      ),
    ).toEqual(["scripts/release-qualification-record.mjs", "scripts/terraform-plan-inspection.mjs"]);
    expect(spacesCredentialEnvNames(readFileSync(resolve("scripts/release-qualification-record.mjs"), "utf8"))).toEqual(
      ["RELEASE_EVIDENCE_SPACES_ACCESS_ID", "RELEASE_EVIDENCE_SPACES_SECRET_KEY"],
    );
  });

  it("every real workflow and composite action threads the dedicated evidence credentials wherever they are used", () => {
    const candidateFiles = workflowAndActionFiles();
    expect(candidateFiles.length).toBeGreaterThan(20);
    expect(candidateFiles).toContain(".github/actions/setup-pnpm-workspace/action.yml");

    for (const file of candidateFiles) {
      const result = checkWorkflowSpacesEvidenceCredentials(readFileSync(resolve(file), "utf8"), {
        workflowFile: file,
      });
      expect(result.violations, file).toEqual([]);
    }
  });

  it("parses composite-action run steps at their shallower indent (real discovery, not path keywords)", () => {
    const composite = `name: Example composite
runs:
  using: composite
  steps:
    - name: Persist qualification record
      shell: bash
      run: |
        node scripts/release-qualification-record.mjs write --record record.json
`;
    const result = checkWorkflowSpacesEvidenceCredentials(composite, {
      workflowFile: ".github/actions/example/action.yml",
    });

    expect(result.passed).toBe(false);
    expect(result.violations).toEqual([
      expect.stringContaining(
        "step 'Persist qualification record' uses dedicated Spaces evidence credentials but does not declare step env: RELEASE_EVIDENCE_SPACES_ACCESS_ID, RELEASE_EVIDENCE_SPACES_SECRET_KEY",
      ),
    ]);
  });

  it("negative control: the $GITHUB_WORKSPACE invocation idiom is resolved, not skipped", () => {
    const workspaceIdiom = `jobs:
  qualify:
    steps:
      - name: Persist release qualification record
        run: |
          (
            cd "$tmp"
            node "$GITHUB_WORKSPACE/scripts/release-qualification-record.mjs" write --record record.json
          )
`;
    const result = checkWorkflowSpacesEvidenceCredentials(workspaceIdiom, {
      workflowFile: ".github/workflows/platform-merge-gate.yml",
    });

    expect(result.passed).toBe(false);
    expect(result.violations).toEqual([
      expect.stringContaining(
        "does not declare step env: RELEASE_EVIDENCE_SPACES_ACCESS_ID, RELEASE_EVIDENCE_SPACES_SECRET_KEY",
      ),
    ]);
  });

  it("fails closed on a node script invocation the guard cannot resolve and inspect", () => {
    const unresolvable = `jobs:
  qualify:
    steps:
      - name: Run generated helper
        run: node "$RUNNER_TEMP/generated-helper.mjs"
`;
    const result = checkWorkflowSpacesEvidenceCredentials(unresolvable, {
      workflowFile: ".github/workflows/platform-merge-gate.yml",
    });

    expect(result.passed).toBe(false);
    expect(result.violations).toEqual([
      expect.stringContaining(
        "invokes node script '$RUNNER_TEMP/generated-helper.mjs' that does not resolve in the repository",
      ),
    ]);
  });

  it("negative control: a realistic merge-gate step invoking the real record script without env is rejected", () => {
    const result = checkWorkflowSpacesEvidenceCredentials(mergeGateStep(""), {
      workflowFile: ".github/workflows/platform-merge-gate.yml",
    });

    expect(result.passed).toBe(false);
    expect(result.violations).toEqual([
      expect.stringContaining(
        "step 'Persist release qualification record' uses dedicated Spaces evidence credentials but does not declare step env: RELEASE_EVIDENCE_SPACES_ACCESS_ID, RELEASE_EVIDENCE_SPACES_SECRET_KEY",
      ),
    ]);
  });

  it("negative control: withholding one of the two credentials flags exactly the missing one", () => {
    const oneEnv = `        env:
          RELEASE_EVIDENCE_SPACES_ACCESS_ID: \${{ secrets.RELEASE_EVIDENCE_SPACES_ACCESS_ID }}
`;
    const result = checkWorkflowSpacesEvidenceCredentials(mergeGateStep(oneEnv), {
      workflowFile: ".github/workflows/platform-merge-gate.yml",
    });

    expect(result.passed).toBe(false);
    expect(result.violations).toEqual([
      expect.stringContaining("does not declare step env: RELEASE_EVIDENCE_SPACES_SECRET_KEY"),
    ]);
  });

  it("accepts the step once both dedicated credentials are threaded", () => {
    const result = checkWorkflowSpacesEvidenceCredentials(mergeGateStep(bothEnv), {
      workflowFile: ".github/workflows/platform-merge-gate.yml",
    });

    expect(result.violations).toEqual([]);
    expect(result.passed).toBe(true);
    expect(result.checkedSteps).toEqual([
      expect.objectContaining({
        name: "Persist release qualification record",
        requiredEnv: ["RELEASE_EVIDENCE_SPACES_ACCESS_ID", "RELEASE_EVIDENCE_SPACES_SECRET_KEY"],
      }),
    ]);
  });

  it("negative control: an inline shell reference to a dedicated credential requires step env too", () => {
    const inline = `jobs:
  qualify:
    steps:
      - name: Inline credential use
        run: |
          curl -H "auth: $RELEASE_EVIDENCE_SPACES_SECRET_KEY" https://example.invalid
`;
    const result = checkWorkflowSpacesEvidenceCredentials(inline, {
      workflowFile: ".github/workflows/platform-merge-gate.yml",
    });

    expect(result.violations).toEqual([
      expect.stringContaining("does not declare step env: RELEASE_EVIDENCE_SPACES_SECRET_KEY"),
    ]);
  });

  it("does not burden steps invoking scripts that read no Spaces evidence credentials", () => {
    const benign = `jobs:
  release:
    steps:
      - name: Validate promoted release record
        run: node scripts/promoted-release.mjs validate --record record.json
`;
    const result = checkWorkflowSpacesEvidenceCredentials(benign, {
      workflowFile: ".github/workflows/platform-production.yml",
    });

    expect(result.checkedSteps).toEqual([]);
    expect(result.passed).toBe(true);
  });
});
