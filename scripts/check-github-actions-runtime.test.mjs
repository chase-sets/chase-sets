import { copyFileSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { checkGithubActionsRuntime } from "./check-github-actions-runtime.mjs";

const tempDirs = [];
const checkoutSha = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const cacheSha = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const doctlSha = "cccccccccccccccccccccccccccccccccccccccc";
const githubScriptSha = "eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee";
const unknownSha = "dddddddddddddddddddddddddddddddddddddddd";

function workflowRootWith(content, fileName = "test.yml") {
  const rootDir = mkdtempSync(path.join(tmpdir(), "github-actions-runtime-"));
  tempDirs.push(rootDir);
  const workflowDir = path.join(rootDir, "workflows");
  mkdirSync(workflowDir, { recursive: true });
  writeFileSync(path.join(workflowDir, fileName), content, "utf8");
  return rootDir;
}

function previewCleanupWorkflow({
  timeoutLine = "    timeout-minutes: 45",
  extraTrigger = "",
  checkoutRef = "${{ matrix.checkout_ref }}",
  discoveryRef = "${{ github.sha }}",
} = {}) {
  const root = workflowRootWith(
    `
name: Platform Preview Cleanup

on:
  schedule:
    - cron: "17 10 * * *"
  workflow_dispatch:
${extraTrigger}

permissions:
  contents: read

jobs:
  discover-preview-cleanup:
    runs-on: ubuntu-latest
    steps:
      - name: Resolve cleanup targets
        env:
          CHECKOUT_REF: ${discoveryRef}
        run: echo "resolve checkout"
  destroy-preview:
    uses: ./.github/workflows/platform-preview-cleanup-worker.yml
`,
    "platform-preview-cleanup.yml",
  );
  writeFileSync(
    path.join(root, "workflows/platform-preview-cleanup-worker.yml"),
    `
name: Platform Preview Cleanup Worker
on:
  workflow_call:
jobs:
  destroy-preview:
    name: Destroy Preview
    runs-on: ubuntu-latest
${timeoutLine}
    steps:
      - uses: actions/checkout@${checkoutSha} # v6.0.0
        with:
          ref: ${checkoutRef}
`,
  );
  return root;
}

afterEach(() => {
  for (const tempDir of tempDirs.splice(0)) {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

describe("check-github-actions-runtime", () => {
  it("accepts local, Docker, and SHA-pinned allowlisted Node 24 actions", () => {
    const rootDir = workflowRootWith(`
name: Test
jobs:
  test:
    runs-on: ubuntu-latest
    steps:
      - uses: ./.github/actions/setup-pnpm-workspace
      - uses: docker://rhysd/actionlint:1.7.12
      - uses: actions/checkout@${checkoutSha} # v6.0.0
      - uses: actions/github-script@${githubScriptSha} # v8.0.0
      - uses: digitalocean/action-doctl@${doctlSha} # v2.5.2
`);

    expect(checkGithubActionsRuntime({ rootDir })).toEqual({ passed: true, violations: [] });
  });

  it("rejects known actions documented below the Node 24-compatible version", () => {
    const rootDir = workflowRootWith(`
name: Test
jobs:
  test:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/cache@${cacheSha} # v4.2.4
`);

    const result = checkGithubActionsRuntime({ rootDir });

    expect(result.passed).toBe(false);
    expect(result.violations).toEqual([
      expect.stringContaining("is documented as v4.2.4; keep the release comment on v5.0.0 or newer"),
    ]);
  });

  it("rejects unknown external actions until their Node 24 metadata is verified", () => {
    const rootDir = workflowRootWith(`
name: Test
jobs:
  test:
    runs-on: ubuntu-latest
    steps:
      - uses: third-party/example-action@${unknownSha} # v1.0.0
`);

    const result = checkGithubActionsRuntime({ rootDir });

    expect(result.passed).toBe(false);
    expect(result.violations).toEqual([
      expect.stringContaining(
        "external action 'third-party/example-action' is not in the Node 24 compatibility allowlist",
      ),
    ]);
  });

  it("rejects mutable action tags even when they include a version comment", () => {
    const rootDir = workflowRootWith(`
name: Test
jobs:
  test:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v6 # v6.0.0
`);

    const result = checkGithubActionsRuntime({ rootDir });

    expect(result.passed).toBe(false);
    expect(result.violations).toEqual([expect.stringContaining("must be pinned to a full 40-character commit SHA")]);
  });

  it("rejects SHA-pinned actions without an inline version comment", () => {
    const rootDir = workflowRootWith(`
name: Test
jobs:
  test:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@${checkoutSha}
`);

    const result = checkGithubActionsRuntime({ rootDir });

    expect(result.passed).toBe(false);
    expect(result.violations).toEqual([expect.stringContaining("must include an inline '# vX.Y.Z' release comment")]);
  });

  it("rejects actions without an explicit ref", () => {
    const rootDir = workflowRootWith(`
name: Test
jobs:
  test:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout
`);

    const result = checkGithubActionsRuntime({ rootDir });

    expect(result.passed).toBe(false);
    expect(result.violations).toEqual([expect.stringContaining("must be pinned with an explicit @ref")]);
  });

  // #9230: the Compose exact-target receiver runs the composite Docker Hub
  // guard from one immutable trusted main commit. The expected literal is
  // written out here on purpose, never derived from the checker's constant.
  const trustedGuardAction = "chase-sets/chase-sets/.github/actions/block-docker-hub";
  const trustedGuardSha = "9763ba0932d3904493e02ba6cb1df9d5133626d9";
  const workflowUsing = (uses) => `
name: Test
jobs:
  test:
    runs-on: ubuntu-latest
    steps:
      - uses: ${uses}
`;

  const restoreSha = "caa296126883cff596d87d8935842f9db880ef25";

  it("admits the restore-only cache from its first Node 24 release", () => {
    const restoring = (release) =>
      checkGithubActionsRuntime({
        rootDir: workflowRootWith(workflowUsing(`actions/cache/restore@${restoreSha} # ${release}`)),
      });

    expect(restoring("v5.1.0")).toEqual({ passed: true, violations: [] });
    expect(restoring("v4.3.0")).toEqual({
      passed: false,
      violations: [expect.stringContaining("keep the release comment on v5.0.0 or newer")],
    });
  });

  it.each(["actions/cache/save", "actions/cache/restore/extra", "digitalocean/action-doctl/unadmitted"])(
    "rejects unadmitted sub-action %s with the same otherwise-valid SHA and release",
    (actionName) => {
      const rootDir = workflowRootWith(workflowUsing(`${actionName}@${restoreSha} # v5.1.0`));

      expect(checkGithubActionsRuntime({ rootDir })).toEqual({
        passed: false,
        violations: [
          expect.stringContaining(`external action '${actionName}' is not in the Node 24 compatibility allowlist`),
        ],
      });
    },
  );

  it("accepts only the exact trusted composite Docker Hub guard pin without a release comment", () => {
    const rootDir = workflowRootWith(workflowUsing(`${trustedGuardAction}@${trustedGuardSha}`));

    expect(checkGithubActionsRuntime({ rootDir })).toEqual({ passed: true, violations: [] });
  });

  const notAllowlisted = "is not in the Node 24 compatibility allowlist";
  it.each([
    ["another owner", `other-owner/chase-sets/.github/actions/block-docker-hub@${trustedGuardSha}`, notAllowlisted],
    ["another repository", `chase-sets/other-repo/.github/actions/block-docker-hub@${trustedGuardSha}`, notAllowlisted],
    [
      "another same-repository composite action",
      `chase-sets/chase-sets/.github/actions/setup-pnpm-workspace@${trustedGuardSha}`,
      notAllowlisted,
    ],
    [
      "another same-repository Node action",
      `chase-sets/chase-sets/.github/actions/node24-example@${trustedGuardSha}`,
      notAllowlisted,
    ],
    [
      "a traversal to another same-repository action",
      `${trustedGuardAction}/../setup-pnpm-workspace@${trustedGuardSha}`,
      notAllowlisted,
    ],
    [
      "a one-character different full SHA",
      `${trustedGuardAction}@9763ba0932d3904493e02ba6cb1df9d5133626d8`,
      notAllowlisted,
    ],
    ["a short SHA", `${trustedGuardAction}@9763ba0`, notAllowlisted],
    ["an uppercase SHA spelling", `${trustedGuardAction}@${trustedGuardSha.toUpperCase()}`, notAllowlisted],
    ["a suffixed SHA", `${trustedGuardAction}@${trustedGuardSha}0`, notAllowlisted],
    ["a branch", `${trustedGuardAction}@main`, notAllowlisted],
    ["a tag", `${trustedGuardAction}@v1.0.0`, notAllowlisted],
    [
      "an invented release comment on another full SHA",
      `${trustedGuardAction}@${"f".repeat(40)} # v1.0.0`,
      notAllowlisted,
    ],
    ["an expression-derived ref", `${trustedGuardAction}@\${{ inputs.target_sha }}`, notAllowlisted],
    ["a missing ref", trustedGuardAction, "must be pinned with an explicit @ref"],
  ])("rejects %s for the trusted composite guard", (_name, uses, expectedViolation) => {
    const result = checkGithubActionsRuntime({ rootDir: workflowRootWith(workflowUsing(uses)) });

    expect(result.passed).toBe(false);
    expect(result.violations).toEqual([expect.stringContaining(expectedViolation)]);
  });

  it("accepts scheduled and dispatched preview cleanup with a bounded timeout and a pinned discovery ref", () => {
    const rootDir = previewCleanupWorkflow();

    expect(checkGithubActionsRuntime({ rootDir })).toEqual({ passed: true, violations: [] });
  });

  it("checks the real preview deploy, cleanup caller, and cleanup worker workflow runtime contracts", () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), "preview-actions-runtime-"));
    tempDirs.push(rootDir);
    const workflowDir = path.join(rootDir, "workflows");
    mkdirSync(workflowDir);
    for (const name of ["platform-pr.yml", "platform-preview-cleanup.yml", "platform-preview-cleanup-worker.yml"]) {
      copyFileSync(path.join(".github/workflows", name), path.join(workflowDir, name));
    }
    expect(checkGithubActionsRuntime({ rootDir })).toEqual({ passed: true, violations: [] });
  });

  it("rejects preview cleanup without an explicit bounded job timeout", () => {
    const rootDir = previewCleanupWorkflow({ timeoutLine: "" });

    const result = checkGithubActionsRuntime({ rootDir });

    expect(result.passed).toBe(false);
    expect(result.violations).toEqual([
      expect.stringContaining("destroy-preview must have an explicit job timeout of 60 minutes or less"),
    ]);
  });

  it("rejects preview cleanup checkout of untrusted PR head refs", () => {
    const rootDir = previewCleanupWorkflow({ checkoutRef: "${{ github.event.pull_request.head.sha }}" });

    const result = checkGithubActionsRuntime({ rootDir });

    expect(result.passed).toBe(false);
    expect(result.violations).toEqual([
      expect.stringContaining("preview cleanup must not consume pull-request event payloads"),
      expect.stringContaining("preview cleanup checkout must use the trusted discovery matrix ref"),
    ]);
  });

  it.each(["pull_request", "pull_request_target", "workflow_run"])(
    "rejects an extra %s trigger in privileged preview cleanup",
    (event) => {
      const rootDir = previewCleanupWorkflow({ extraTrigger: `  ${event}:` });
      const result = checkGithubActionsRuntime({ rootDir });
      expect(result.passed).toBe(false);
      expect(result.violations).toEqual([
        expect.stringContaining("preview cleanup must be triggered only by schedule and workflow_dispatch"),
      ]);
    },
  );

  it("rejects preview cleanup discovery of a mutable checkout ref", () => {
    const rootDir = previewCleanupWorkflow({ discoveryRef: "${{ github.ref }}" });

    const result = checkGithubActionsRuntime({ rootDir });

    expect(result.passed).toBe(false);
    expect(result.violations).toEqual([
      expect.stringContaining("preview cleanup discovery must pin the workflow commit"),
    ]);
  });

  it("discovers risk-review semantics under an arbitrary workflow filename and accepts the trusted advisory shape", () => {
    const rootDir = workflowRootWith(
      `
name: Risk Review Advisory
on:
  pull_request_target: {}
  pull_request_review: {}
  merge_group: {}
permissions: {}
jobs:
  advisory:
    runs-on: ubuntu-latest
    permissions:
      contents: read
      pull-requests: write
    steps:
      - continue-on-error: true
        uses: actions/github-script@${githubScriptSha} # v8.0.0
        with:
          script: |
            const sourcePaths = ["scripts/platform-risk-review.mjs"];
            const options = { ref: context.payload.repository.default_branch };
      - run: exit 0
`,
      "arbitrary-safety-surface.yml",
    );

    expect(checkGithubActionsRuntime({ rootDir })).toEqual({ passed: true, violations: [] });
  });

  it("discovers an advisory evaluator by code shape alone, with no risk-review name or file reference present", () => {
    const rootDir = workflowRootWith(
      `
name: PR Scope Advisory
on:
  pull_request_target: {}
  pull_request_review: {}
  merge_group: {}
permissions: {}
jobs:
  advisory:
    runs-on: ubuntu-latest
    permissions:
      contents: read
      pull-requests: write
    steps:
      - continue-on-error: true
        uses: actions/github-script@${githubScriptSha} # v8.0.0
        with:
          script: |
            const response = await github.rest.repos.getContent({ ref: context.payload.repository.default_branch });
            execFileSync(process.execPath, [path.join(trustedRoot, "scripts", "platform-pr-scope.mjs")], {});
      - run: exit 0
`,
      "arbitrary-evaluator-surface.yml",
    );

    expect(checkGithubActionsRuntime({ rootDir })).toEqual({ passed: true, violations: [] });
  });

  it("rejects a code-shape-discovered evaluator that executes head code or propagates advisory failure, with no risk-review name or file reference present", () => {
    const rootDir = workflowRootWith(
      `
name: Some Other Advisory Evaluator
on:
  pull_request_target: {}
  pull_request_review: {}
  merge_group: {}
jobs:
  advisory:
    runs-on: ubuntu-latest
    permissions:
      contents: read
      pull-requests: write
    steps:
      - uses: actions/checkout@${checkoutSha} # v6.0.0
        with:
          ref: context.payload.pull_request.head.sha
      - uses: actions/github-script@${githubScriptSha} # v8.0.0
        with:
          script: |
            const response = await github.rest.repos.getContent({ ref: context.payload.repository.default_branch });
            execFileSync(process.execPath, [path.join(trustedRoot, "scripts", "platform-pr-scope.mjs")], {});
`,
      "another-evaluator-name.yml",
    );

    const result = checkGithubActionsRuntime({ rootDir });
    expect(result.passed).toBe(false);
    expect(result.violations).toEqual(
      expect.arrayContaining([
        expect.stringContaining("must not checkout code"),
        expect.stringContaining("without continue-on-error: true"),
      ]),
    );
  });

  it("rejects semantically discovered risk review that executes head code or propagates advisory failure", () => {
    const rootDir = workflowRootWith(
      `
name: Renamed Workflow
on:
  pull_request_target: {}
  pull_request_review: {}
  merge_group: {}
jobs:
  advisory:
    runs-on: ubuntu-latest
    permissions:
      contents: read
      pull-requests: write
    steps:
      - uses: actions/checkout@${checkoutSha} # v6.0.0
        with:
          ref: context.payload.pull_request.head.sha
      - uses: actions/github-script@${githubScriptSha} # v8.0.0
        with:
          script: const source = "scripts/platform-risk-review.mjs";
`,
      "another-name.yml",
    );

    const result = checkGithubActionsRuntime({ rootDir });
    expect(result.passed).toBe(false);
    expect(result.violations).toEqual(
      expect.arrayContaining([
        expect.stringContaining("must not checkout code"),
        expect.stringContaining("trusted base"),
        expect.stringContaining("without continue-on-error: true"),
      ]),
    );
  });

  it("rejects an advisory job whose action step lacks continue-on-error even when the file elsewhere contains both safe-looking substrings", () => {
    // Reproduces the real regression: the file already contains
    // "continue-on-error: true" (on the evaluate step) and "exit 0" (in the
    // boundary step's run body) *somewhere*, which the old whole-file
    // substring check accepted. The upload step is still uncontained.
    const rootDir = workflowRootWith(
      `
name: PR Scope Advisory
on:
  pull_request_target: {}
  pull_request_review: {}
  merge_group: {}
permissions: {}
jobs:
  advisory:
    runs-on: ubuntu-latest
    permissions:
      contents: read
      pull-requests: write
    steps:
      - name: Evaluate
        id: evaluate
        continue-on-error: true
        uses: actions/github-script@${githubScriptSha} # v8.0.0
        with:
          script: |
            const response = await github.rest.repos.getContent({ ref: context.payload.repository.default_branch });
            execFileSync(process.execPath, [path.join(trustedRoot, "scripts", "platform-pr-scope.mjs")], {});
      - name: Preserve advisory workflow boundary
        if: \${{ always() }}
        run: |
          exit 0
      - name: Upload evaluation record
        if: \${{ always() }}
        uses: actions/upload-artifact@${cacheSha} # v5.0.0
`,
      "regression-uncontained-upload.yml",
    );

    const result = checkGithubActionsRuntime({ rootDir });
    expect(result.passed).toBe(false);
    expect(result.violations).toEqual(expect.arrayContaining([expect.stringContaining("Upload evaluation record")]));
  });

  it("accepts an advisory job once every action step is individually contained with continue-on-error: true", () => {
    const rootDir = workflowRootWith(
      `
name: PR Scope Advisory
on:
  pull_request_target: {}
  pull_request_review: {}
  merge_group: {}
permissions: {}
jobs:
  advisory:
    runs-on: ubuntu-latest
    permissions:
      contents: read
      pull-requests: write
    steps:
      - name: Evaluate
        id: evaluate
        continue-on-error: true
        uses: actions/github-script@${githubScriptSha} # v8.0.0
        with:
          script: |
            const response = await github.rest.repos.getContent({ ref: context.payload.repository.default_branch });
            execFileSync(process.execPath, [path.join(trustedRoot, "scripts", "platform-pr-scope.mjs")], {});
      - name: Preserve advisory workflow boundary
        if: \${{ always() }}
        run: |
          exit 0
      - name: Upload evaluation record
        if: \${{ always() }}
        continue-on-error: true
        uses: actions/upload-artifact@${cacheSha} # v7.0.0
`,
      "regression-contained-upload.yml",
    );

    expect(checkGithubActionsRuntime({ rootDir })).toEqual({ passed: true, violations: [] });
  });

  it("rejects a check-only enforcement job whose boundary step is a bare 'exit 0' instead of relaying a computed exit code", () => {
    const rootDir = workflowRootWith(
      `
name: PR Scope Advisory
on:
  pull_request_target: {}
  pull_request_review: {}
  merge_group: {}
permissions: {}
jobs:
  advisory:
    runs-on: ubuntu-latest
    permissions:
      contents: read
      pull-requests: write
    steps:
      - name: Evaluate
        id: evaluate
        continue-on-error: true
        uses: actions/github-script@${githubScriptSha} # v8.0.0
        with:
          script: |
            const response = await github.rest.repos.getContent({ ref: context.payload.repository.default_branch });
            execFileSync(process.execPath, [path.join(trustedRoot, "scripts", "platform-pr-scope.mjs")], {});
      - name: Preserve advisory workflow boundary
        if: \${{ always() }}
        run: |
          exit 0
  scope-policy:
    runs-on: ubuntu-latest
    permissions:
      contents: read
      pull-requests: read
    steps:
      - name: Evaluate
        id: evaluate
        continue-on-error: true
        uses: actions/github-script@${githubScriptSha} # v8.0.0
        env:
          PR_SCOPE_CHECK_ONLY: "true"
        with:
          script: |
            const response = await github.rest.repos.getContent({ ref: context.payload.repository.default_branch });
            execFileSync(process.execPath, [path.join(trustedRoot, "scripts", "platform-pr-scope.mjs")], {});
      - name: Preserve advisory workflow boundary
        if: \${{ always() }}
        run: |
          exit 0
`,
      "regression-swallowed-enforcement.yml",
    );

    const result = checkGithubActionsRuntime({ rootDir });
    expect(result.passed).toBe(false);
    expect(result.violations).toEqual(expect.arrayContaining([expect.stringContaining("check-only enforcement job")]));
  });

  it("accepts a check-only enforcement job whose boundary step relays a normalized computed steps.*.outputs exit code", () => {
    const rootDir = workflowRootWith(
      `
name: PR Scope Advisory
on:
  pull_request_target: {}
  pull_request_review: {}
  merge_group: {}
permissions: {}
jobs:
  advisory:
    runs-on: ubuntu-latest
    permissions:
      contents: read
      pull-requests: write
    steps:
      - name: Evaluate
        id: evaluate
        continue-on-error: true
        uses: actions/github-script@${githubScriptSha} # v8.0.0
        with:
          script: |
            const response = await github.rest.repos.getContent({ ref: context.payload.repository.default_branch });
            execFileSync(process.execPath, [path.join(trustedRoot, "scripts", "platform-pr-scope.mjs")], {});
      - name: Preserve advisory workflow boundary
        if: \${{ always() }}
        run: |
          exit 0
  scope-policy:
    runs-on: ubuntu-latest
    permissions:
      contents: read
      pull-requests: read
    steps:
      - name: Evaluate
        id: evaluate
        continue-on-error: true
        uses: actions/github-script@${githubScriptSha} # v8.0.0
        env:
          PR_SCOPE_CHECK_ONLY: "true"
        with:
          script: |
            const response = await github.rest.repos.getContent({ ref: context.payload.repository.default_branch });
            execFileSync(process.execPath, [path.join(trustedRoot, "scripts", "platform-pr-scope.mjs")], {});
      - name: Preserve advisory workflow boundary
        if: \${{ always() }}
        run: |
          if [ "\${{ steps.evaluate.outputs.bootstrap-failed }}" != "false" ]; then
            exit 0
          fi
          exit $((10#\${{ steps.evaluate.outputs.cli-exit-code || 0 }}))
`,
      "regression-relayed-enforcement.yml",
    );

    expect(checkGithubActionsRuntime({ rootDir })).toEqual({ passed: true, violations: [] });
  });
});
