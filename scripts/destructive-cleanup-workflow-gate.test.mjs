import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";

const registryWorkflowPath = resolve(".github/workflows/platform-registry-cleanup.yml");
const restoreWorkflowPath = resolve(".github/workflows/platform-production-restore-point-cleanup.yml");
const registrySource = readFileSync(registryWorkflowPath, "utf8");
const restoreSource = readFileSync(restoreWorkflowPath, "utf8");
const registryWorkflow = parseYaml(registrySource);
const restoreWorkflow = parseYaml(restoreSource);
const bashLauncher = process.platform === "win32" ? "C:\\Program Files\\Git\\usr\\bin\\bash.exe" : "bash";
const registryConfirmation = "delete registry cleanup candidates";
const restoreConfirmation = "delete production restore points";
const restoreResolvedName = "PRODUCTION_DB_RESTORE_POINT_CLEANUP_RESOLVED_APPLY";
const temporaryDirectories = [];
const ambientPath = process.env.PATH ?? process.env.Path ?? "";
const shellPath = process.platform === "win32" ? `${dirname(bashLauncher)}${delimiter}${ambientPath}` : ambientPath;

function workflowRunBlocks(source) {
  return Object.entries(parseYaml(source).jobs).flatMap(([jobId, job]) =>
    (job.steps ?? []).flatMap((step, index) =>
      typeof step.run === "string"
        ? [{ name: step.name ?? `${jobId} unnamed step ${index}`, text: step.run, step, steps: job.steps, index }]
        : [],
    ),
  );
}

const gateCommand = "digitalocean-registry-gc-gate.mjs assert-writable";
// These ask the gate themselves; each script's own test proves that a refusal stops its write.
const releaseImageCommand = 'node scripts/build-release-image.mjs "$GITHUB_WORKSPACE"';
const previewImageCommand = "node ./scripts/build-preview-image.mjs";

function assertStrictGate(lines, gateIndex, writerIndex) {
  const gate = lines[gateIndex];
  expect(gate).toMatch(/^\s*node\s/);
  expect(lines.slice(gateIndex, writerIndex).join("\n")).toContain("--registry=");
  expect(lines.slice(gateIndex, writerIndex).join("\n")).not.toMatch(/assert-writable[\s\S]*\|\|\s*(?:true|:)/);
}

function assertRequiredStep(step) {
  if (Object.hasOwn(step, "continue-on-error")) {
    expect(step["continue-on-error"], `${step.name} must not continue on error`).toBe(false);
  }
}

function assertSeparatelyGatedWriter(block, gateStepId) {
  expect(block.step.if, `${block.name} must run only after its gate step succeeded`).toBe(
    `steps.${gateStepId}.outcome == 'success'`,
  );
  const gateIndex = block.steps.findIndex((step) => step.id === gateStepId);
  expect(gateIndex).toBeGreaterThanOrEqual(0);
  expect(gateIndex).toBeLessThan(block.index);
  const gateStep = block.steps[gateIndex];
  expect(gateStep.if).toBeUndefined();
  assertRequiredStep(gateStep);
  assertRequiredStep(block.step);
  expect(gateStep.run).toMatch(/\bset\s+-euo\s+pipefail\b/);
  expect(gateStep.run).not.toMatch(/\bset\s+\+e\b/);
  const lines = gateStep.run.split(/\r?\n/);
  const gateLines = lines.map((line, index) => ({ line, index })).filter(({ line }) => line.includes(gateCommand));
  expect(gateLines, `missing gate step before ${block.name}`).toHaveLength(1);
  assertStrictGate(lines, gateLines[0].index, lines.length);
  expect(writerBlock({ text: gateStep.run })).toBe(false);
  assertCortenAdmissionRefuses(gateStep.run);
}

function assertWriterGates(source, writers) {
  const blocks = workflowRunBlocks(source);
  for (const { name, writer, gateStep, scriptCommand } of writers) {
    const block = blocks.find((entry) => entry.name === name);
    expect(block, `missing writer step ${name}`).toBeDefined();
    const lines = block.text.split(/\r?\n/);
    const writerIndex = writer(lines);
    expect(writerIndex, `missing writer in ${name}`).toBeGreaterThanOrEqual(0);
    expect(block.text).not.toMatch(/\bset\s+\+e\b/);
    if (scriptCommand) {
      assertRequiredStep(block.step);
      if (writerIndex > 0) expect(block.text).toMatch(/\bset\s+-euo\s+pipefail\b/);
      expect(lines.slice(writerIndex).join("\n").trim(), `${name} must end with its script`).toBe(scriptCommand);
      continue;
    }
    if (gateStep) {
      expect(lines.slice(0, writerIndex).some((line) => line.includes(gateCommand))).toBe(false);
      assertSeparatelyGatedWriter(block, gateStep);
      continue;
    }
    expect(block.step["continue-on-error"]).not.toBe(true);
    const gateIndices = lines
      .map((line, index) => ({ line, index }))
      .filter(
        ({ line, index }) => index < writerIndex && line.includes("digitalocean-registry-gc-gate.mjs assert-writable"),
      );
    expect(gateIndices, `missing gate before ${name}`).not.toHaveLength(0);
    const gate = gateIndices.at(-1);
    expect(gate.line).toMatch(/^\s*node\s/);
    expect(lines.slice(gate.index, writerIndex).join("\n")).toContain("--registry=");
    expect(lines.slice(gate.index, writerIndex).join("\n")).not.toMatch(/assert-writable[\s\S]*\|\|\s*(?:true|:)/);
  }
}

function writerBlock(block) {
  return block.text
    .replace(/\\\r?\n/g, " ")
    .split(/\r?\n/)
    .some(
      (command) =>
        /\bnode\s+(?:\.\/)?scripts\/build-(?:release|preview)-image\.mjs\b/.test(command) ||
        /docker\s+push\b/.test(command) ||
        /docker\s+buildx\s+imagetools\s+create\b/.test(command) ||
        (/docker\s+buildx\s+build\b/.test(command) && /--push\b/.test(command)),
    );
}

function writerStepNames(source) {
  return workflowRunBlocks(source)
    .filter(writerBlock)
    .map(({ name }) => name)
    .sort();
}

function assertWriterSet(source, expected) {
  expect(writerStepNames(source)).toEqual([...expected].sort());
}

function gateInvocations(source) {
  const lines = source.split(/\r?\n/);
  const invocations = [];
  for (let index = 0; index < lines.length; index += 1) {
    if (!lines[index].includes("digitalocean-registry-gc-gate.mjs assert-writable")) continue;
    const command = [lines[index]];
    while (command.at(-1).trim().endsWith("\\") && index + 1 < lines.length) {
      index += 1;
      command.push(lines[index]);
    }
    invocations.push(command.join("\n"));
  }
  return invocations;
}

function assertGateOutputs(source) {
  const invocations = gateInvocations(source);
  expect(invocations.length).toBeGreaterThan(0);
  for (const invocation of invocations) {
    expect(invocation).toMatch(/--out=\S+/);
    expect(invocation).not.toMatch(/--out\s/);
  }
}

function assertProbeDiagnostics(source, stepName, probePath) {
  const block = workflowRunBlocks(source).find(({ name }) => name === stepName);
  expect(block).toBeDefined();
  expect(block.text).toContain(`--out=${probePath} || true`);
  expect(block.text).not.toContain("--out=artifacts/release-health/registry-gc-gate.json");
  expect(block.text).toContain("--diagnostics artifacts/release-health/registry-gc-gate.json");
  expect(block.text).toContain(`--diagnostics ${probePath}`);
}

const lineContaining = (pattern) => (lines) => lines.findIndex((line) => pattern.test(line));
const buildPushWriter = (lines) => {
  const start = lines.findIndex((line) => /docker buildx build/.test(line));
  return start >= 0 && lines.slice(start).some((line) => /--push/.test(line)) ? start : -1;
};
const cortenPilotWriter = {
  name: "Build and push Corten pilot image",
  writer: buildPushWriter,
  gateStep: "corten_pilot_gate",
};
const cortenPilotGateName = "Admit the Corten pilot image write";

it("census enumerates every DOCR writer and kills the m4 sibling-writer mutant", () => {
  const production = readFileSync(resolve(".github/workflows/platform-production.yml"), "utf8");
  const pullRequest = readFileSync(resolve(".github/workflows/platform-pr.yml"), "utf8");
  const marker = readFileSync(resolve("scripts/production-release-marker.mjs"), "utf8");
  assertWriterSet(production, ["Build release image", "Push release image", "Build and push Corten pilot image"]);
  assertWriterSet(pullRequest, ["Build and push platform image"]);
  for (const source of [production, pullRequest]) {
    const blocks = workflowRunBlocks(source);
    const createBlocks = blocks.filter(({ text }) => /doctl\s+registry\s+create\b/.test(text));
    const inspectBlocks = blocks.filter(({ text }) => /docker\s+buildx\s+imagetools\s+inspect\b/.test(text));
    // The release and preview image scripts have the only others.
    expect(createBlocks).toEqual([]);
    expect(inspectBlocks.length > 0).toBe(source === production);
    for (const block of inspectBlocks) {
      const nonWriterCommands = block.text
        .replace(/\\\r?\n/g, " ")
        .split(/\r?\n/)
        .filter((command) => /docker\s+buildx\s+imagetools\s+inspect\b/.test(command));
      for (const text of nonWriterCommands) expect(writerBlock({ text })).toBe(false);
      if (!writerBlock(block)) expect(writerStepNames(source)).not.toContain(block.name);
    }
  }
  const productionWriters = [
    {
      name: "Build release image",
      writer: (lines) => lines.indexOf(releaseImageCommand),
      scriptCommand: releaseImageCommand,
    },
    { name: "Push release image", writer: lineContaining(/docker push "\$RELEASE_IMAGE"/) },
    cortenPilotWriter,
  ];
  const pullRequestWriters = [
    {
      name: "Build and push platform image",
      writer: (lines) => lines.indexOf(previewImageCommand),
      scriptCommand: previewImageCommand,
    },
  ];
  for (const [source, writers] of [
    [production, productionWriters],
    [pullRequest, pullRequestWriters],
  ]) {
    const discovered = writerStepNames(source);
    assertWriterGates(
      source,
      discovered.map((name) => writers.find((writer) => writer.name === name)),
    );
  }
  // Scripts that write images themselves: each one asks the gate first.
  const scriptWriters = readdirSync("scripts")
    .filter((name) => /\.(?:mjs|sh)$/.test(name) && !name.endsWith(".test.mjs"))
    .filter((name) =>
      /"imagetools",\s*"create"|"docker",\s*\[\s*"push"|"--push"|docker\s+push\b|imagetools\s+create\b/.test(
        readFileSync(join("scripts", name), "utf8"),
      ),
    );
  expect(scriptWriters).toEqual([
    "build-preview-image.mjs",
    "build-release-image.mjs",
    "production-release-marker.mjs",
  ]);
  expect(marker).toContain("assertRegistryWritable");
  expect(marker).toContain("registry-gc-read-only");

  const syntheticNonWriters = `jobs:\n  synthetic:\n    steps:\n      - run: |\n          doctl registry create "$registry"\n      - run: |\n          docker buildx imagetools inspect "$image"\n`;
  expect(writerStepNames(syntheticNonWriters)).toEqual([]);
  for (const source of [production, pullRequest]) {
    for (const command of ['docker push "$OTHER_IMAGE"', "docker buildx build \\\n            --push ."]) {
      const mutant = `${source}\n  synthetic-sibling:\n    steps:\n      - run: |\n          ${command}\n`;
      expect(() => assertWriterSet(mutant, writerStepNames(source))).toThrow();
    }
  }
});

it("requires the Corten push and its separately gated admission to fail closed", () => {
  const production = readFileSync(resolve(".github/workflows/platform-production.yml"), "utf8");
  const pilotWriter = [cortenPilotWriter];
  assertWriterGates(production, pilotWriter);
  const explicitlyRequired = parseYaml(production);
  const pilot = requireJob(explicitlyRequired, "build-corten-pilot-images");
  for (const name of [cortenPilotGateName, cortenPilotWriter.name]) {
    requireNamedStep(pilot, name)["continue-on-error"] = false;
  }
  assertWriterGates(stringifyYaml(explicitlyRequired), pilotWriter);
  for (const mutant of [
    production.replace("        if: steps.corten_pilot_gate.outcome == 'success'\n", ""),
    production.replace("if: steps.corten_pilot_gate.outcome == 'success'", "if: always()"),
    // Under continue-on-error a refused gate's conclusion is success; only its outcome records the refusal.
    production.replace(
      "if: steps.corten_pilot_gate.outcome == 'success'",
      "if: steps.corten_pilot_gate.conclusion == 'success'",
    ),
    production.replace(
      "      - name: Admit the Corten pilot image write\n        id: corten_pilot_gate\n",
      "      - name: Admit the Corten pilot image write\n        id: corten_pilot_gate\n        if: always()\n",
    ),
    production.replace('            --out="$diagnostics"\n', '            --out="$diagnostics" || true\n'),
    ...["corten_pilot_gate", "corten_pilot_push"].map((id) =>
      production.replace(`        id: ${id}\n`, `        id: ${id}\n        continue-on-error: true\n`),
    ),
  ]) {
    expect(mutant).not.toBe(production);
    expect(() => assertWriterGates(mutant, pilotWriter)).toThrow();
  }
});

const softenCortenStep = (step) => {
  step["continue-on-error"] = "${{ true }}";
};

it.each([
  ["an expression on admission", cortenPilotGateName, softenCortenStep, /must not continue on error/],
  ["an expression on push", cortenPilotWriter.name, softenCortenStep, /must not continue on error/],
  [
    "a different registry",
    cortenPilotGateName,
    (step) => {
      step.run = step.run.replace('--registry="$registry_name"', '--registry="synthetic-other-registry"');
    },
    /must query the intended synthetic registry exactly once/,
  ],
  [
    "a swallowed refusal",
    cortenPilotGateName,
    (step) => {
      const command = [
        `node ./scripts/${gateCommand} \\`,
        '  --registry="$registry_name" \\',
        '  --out="$diagnostics"',
      ].join("\n");
      step.run = step.run.replace(command, `if\n${command}\nthen :; else echo "ignored refusal"; fi`);
    },
    /must propagate the synthetic registry refusal/,
  ],
])("rejects a Corten writer bypass with %s", (_variant, stepName, mutate, reason) => {
  const production = parseYaml(readFileSync(resolve(".github/workflows/platform-production.yml"), "utf8"));
  const step = requireNamedStep(requireJob(production, "build-corten-pilot-images"), stepName);
  const original = structuredClone(step);
  mutate(step);
  expect(step).not.toEqual(original);
  expect(() => assertWriterGates(stringifyYaml(production), [cortenPilotWriter])).toThrow(reason);
});

it("rejects the F1 split-out mutant and binds a separate deploy-production probe as extra diagnostics", () => {
  const production = readFileSync(resolve(".github/workflows/platform-production.yml"), "utf8");
  assertGateOutputs(production);
  const splitOutMutant = production.replace(
    "--out=artifacts/release-health/registry-gc-probe.json",
    "--out artifacts/release-health/registry-gc-probe.json",
  );
  expect(() => assertGateOutputs(splitOutMutant)).toThrow();
  assertProbeDiagnostics(
    production,
    "Classify production deployment failure",
    "artifacts/release-health/registry-gc-probe.json",
  );
});

it("rejects the N4 overwrite mutant and preserves W1/W2 refusal diagnostics beside the build-image probe", () => {
  const production = readFileSync(resolve(".github/workflows/platform-production.yml"), "utf8");
  const overwriteMutant = production.replace(
    "--out=artifacts/release-health/registry-gc-build-image-probe.json",
    "--out=artifacts/release-health/registry-gc-gate.json",
  );
  expect(() =>
    assertProbeDiagnostics(
      overwriteMutant,
      "Classify build-image failure",
      "artifacts/release-health/registry-gc-build-image-probe.json",
    ),
  ).toThrow();
  assertProbeDiagnostics(
    production,
    "Classify build-image failure",
    "artifacts/release-health/registry-gc-build-image-probe.json",
  );
});

it("rejects a synthetic ungated writer as the negative census control", () => {
  expect(() =>
    assertWriterGates(
      'jobs:\n  synthetic:\n    steps:\n      - name: Synthetic writer\n        run: |\n          docker push "$image"\n',
      [{ name: "Synthetic writer", writer: lineContaining(/docker push/) }],
    ),
  ).toThrow();
});

afterEach(() => {
  while (temporaryDirectories.length > 0) {
    rmSync(temporaryDirectories.pop(), { recursive: true, force: true });
  }
});

function temporaryDirectory(label) {
  const directory = mkdtempSync(join(tmpdir(), `${label}-`));
  temporaryDirectories.push(directory);
  return directory;
}

function scrubbedAmbientEnvironment(extra = {}, omitted = []) {
  const environment = { ...process.env, ...extra };
  for (const name of Object.keys(environment)) {
    if (name.toLowerCase() === "path") delete environment[name];
  }
  environment.PATH = extra.PATH ?? shellPath;
  for (const name of Object.keys(environment)) {
    if (
      /(?:DIGITALOCEAN|GH|GITHUB|TOKEN|SECRET|PASSWORD|CREDENTIAL|API_KEY)/i.test(name) &&
      !Object.hasOwn(extra, name)
    ) {
      delete environment[name];
    }
  }
  for (const name of omitted) delete environment[name];
  return environment;
}

function executeBash(
  block,
  { env = {}, omitted = [], args = [], cwd = process.cwd(), launcher = bashLauncher, isolated = false } = {},
) {
  const result = spawnSync(launcher, ["-c", block, "workflow-test", ...args], {
    cwd,
    env: isolated ? env : scrubbedAmbientEnvironment(env, omitted),
    encoding: "utf8",
    windowsHide: true,
  });
  if (result.error) throw result.error;
  return {
    status: result.status,
    stdout: result.stdout.trim(),
    stderr: result.stderr.trim(),
  };
}

function assertCortenAdmissionRefuses(block) {
  const scratch = temporaryDirectory("corten-writer-admission");
  const callsPath = join(scratch, "calls");
  const registry = "synthetic-registry";
  writeFileSync(callsPath, "");
  // Use a missing image and no ambient commands or credentials. Only the intended registry refuses the write.
  const stubs = String.raw`PATH=
doctl() {
  case "$1 $2" in
    'registry get') printf '%s\n' "$SYNTHETIC_REGISTRY";;
    'registry login') :;;
    *) exit 90;;
  esac
}
tr() { local name; IFS= read -r name; printf '%s' "$name"; }
mktemp() { printf '%s\n' "$RUNNER_TEMP/synthetic-gc"; }
docker() {
  [[ "$1 $2 $3" == 'buildx imagetools inspect' ]] || exit 91
  return 1
}
node() {
  [[ "$1 $2" == './scripts/${gateCommand}' ]] || exit 92
  printf '%s\n' "$@" >> "$ADMISSION_CALLS"
  for arg; do
    if [[ "$arg" == "--registry=$SYNTHETIC_REGISTRY" ]]; then return 1; fi
  done
  return 0
}`;
  const result = executeBash(`${stubs}\n${block}`, {
    isolated: true,
    cwd: scratch,
    env: {
      ADMISSION_CALLS: callsPath,
      GITHUB_OUTPUT: join(scratch, "output"),
      PILOT: "admin",
      RELEASE_COMMIT: "a".repeat(40),
      RUNNER_TEMP: scratch,
      STAGING_RECOVERY_ONLY: "false",
      SYNTHETIC_REGISTRY: registry,
    },
  });
  const gateArguments = readFileSync(callsPath, "utf8")
    .split(/\r?\n/)
    .filter((arg) => arg === "assert-writable" || arg.startsWith("--registry="));
  expect(gateArguments, "Corten admission must query the intended synthetic registry exactly once").toEqual([
    "assert-writable",
    `--registry=${registry}`,
  ]);
  expect(result.status, "Corten admission must propagate the synthetic registry refusal").toBeGreaterThan(0);
}

function requireJob(workflow, jobId) {
  const job = workflow.jobs?.[jobId];
  if (!job) throw new Error(`Missing workflow job ${jobId}.`);
  return job;
}

function requireNamedStep(job, stepName) {
  const matches = (job.steps ?? []).filter((step) => step.name === stepName);
  if (matches.length !== 1)
    throw new Error(`Expected exactly one workflow step named ${stepName}; found ${matches.length}.`);
  if (typeof matches[0].run !== "string") throw new Error(`Workflow step ${stepName} has no executable run block.`);
  return matches[0];
}

function workflowContracts(workflow, confirmation) {
  const dispatch = workflow.on?.workflow_dispatch;
  const confirm = dispatch?.inputs?.confirm;
  expect(confirm).toEqual({
    description: `Type "${confirmation}" to apply cleanup.`,
    required: false,
    type: "string",
  });
  expect(Object.hasOwn(confirm, "default")).toBe(false);

  const refusal = requireJob(workflow, "refuse-unconfirmed-apply");
  expect(refusal.if).toBe("github.event_name == 'workflow_dispatch'");
  expect(refusal.env).toEqual({
    MODE: "${{ github.event.inputs.dry_run }}",
    CONFIRM: "${{ github.event.inputs.confirm }}",
  });
  expect(refusal["continue-on-error"]).toBeUndefined();
  expect(refusal.steps).toHaveLength(1);
  for (const step of refusal.steps) {
    expect(step.if).toBeUndefined();
    expect(step["continue-on-error"]).toBeUndefined();
  }

  const cleanup = requireJob(workflow, "cleanup");
  expect(cleanup["continue-on-error"]).toBeUndefined();
  expect(cleanup.needs).toBe("refuse-unconfirmed-apply");
  expect(cleanup.if).toBe(
    "${{ !cancelled() && (needs.refuse-unconfirmed-apply.result == 'skipped' || needs.refuse-unconfirmed-apply.result == 'success') }}",
  );
  expect(cleanup.if).not.toContain("always()");
  return { refusal, cleanup };
}

function cleanupConditionAllows(jobCondition, { cancelled, refusalResult }) {
  expect(jobCondition).toBe(
    "${{ !cancelled() && (needs.refuse-unconfirmed-apply.result == 'skipped' || needs.refuse-unconfirmed-apply.result == 'success') }}",
  );
  return !cancelled && (refusalResult === "skipped" || refusalResult === "success");
}

function refusalRows(confirmation) {
  const modes = ["true", "false", "", undefined, "maybe", "TRUE"];
  const confirmations = [
    confirmation,
    confirmation.replace(/^./, (character) => character.toUpperCase()),
    "",
    "wrong text",
  ];
  return modes.flatMap((mode) =>
    confirmations.map((confirm) => ({
      mode,
      confirm,
      accepted: mode === "true" || (mode === "false" && confirm === confirmation),
    })),
  );
}

function executeRefusalMatrix(block, confirmation) {
  return refusalRows(confirmation).map((row) => {
    const result = executeBash(block, {
      env: {
        ...(row.mode === undefined ? {} : { MODE: row.mode }),
        CONFIRM: row.confirm,
      },
      omitted: row.mode === undefined ? ["MODE"] : [],
    });
    return { ...row, status: result.status };
  });
}

function assertRefusalMatrix(block, confirmation) {
  const rows = executeRefusalMatrix(block, confirmation);
  expect(rows).toHaveLength(24);
  for (const row of rows) {
    if (row.accepted) expect(row.status, JSON.stringify(row)).toBe(0);
    else expect(row.status, JSON.stringify(row)).not.toBe(0);
  }
  return rows;
}

function refusalComparisonMutant(block, confirmation) {
  const comparison = `if [ "$CONFIRM" != "${confirmation}" ]; then`;
  expect(block).toContain(comparison);
  return block.replace(comparison, "if false; then");
}

function parseEnvironmentFile(path) {
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8")
    .trim()
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => {
      const separator = line.indexOf("=");
      return [line.slice(0, separator), line.slice(separator + 1)];
    });
}

function runRestoreResolver(block, eventName, mode) {
  const directory = temporaryDirectory("restore-resolver");
  const githubEnvironment = join(directory, "github-env");
  const result = executeBash(block, {
    env: {
      GITHUB_EVENT_NAME: eventName,
      ...(mode === undefined ? {} : { MODE: mode }),
      GITHUB_ENV: githubEnvironment,
    },
    omitted: mode === undefined ? ["MODE"] : [],
    cwd: directory,
  });
  return { ...result, publications: parseEnvironmentFile(githubEnvironment) };
}

function executeRestoreInvocation(block, resolvedApply) {
  const directory = temporaryDirectory("restore-invocation");
  const argvPath = join(directory, "node-argv");
  const recorder = `node() { printf '%s\\n' "$@" > "$ARGV_FILE"; }\n`;
  const result = executeBash(`${recorder}${block}`, {
    env: {
      ...(resolvedApply === undefined ? {} : { [restoreResolvedName]: resolvedApply }),
      MIN_AGE_HOURS: "6",
      ARGV_FILE: argvPath,
    },
    omitted: resolvedApply === undefined ? [restoreResolvedName] : [],
    cwd: directory,
  });
  return {
    ...result,
    invoked: existsSync(argvPath),
    argv: existsSync(argvPath) ? readFileSync(argvPath, "utf8").trim().split(/\r?\n/) : [],
  };
}

function assertRestoreInvocation(block, resolvedApply, expectedApplyCount) {
  const result = executeRestoreInvocation(block, resolvedApply);
  expect(result.status, result.stderr).toBe(0);
  expect(result.invoked).toBe(true);
  expect(result.argv).toEqual([
    "./scripts/production-db-restore-point-cleanup.mjs",
    "--min-age-hours",
    "6",
    "--out",
    "artifacts/release-health/production-db-restore-point-cleanup.json",
    ...Array.from({ length: expectedApplyCount }, () => "--apply"),
  ]);
  return result;
}

function environmentOwners(workflow, name) {
  const owners = [];
  for (const [jobId, job] of Object.entries(workflow.jobs ?? {})) {
    if (Object.hasOwn(job.env ?? {}, name)) owners.push(`jobs.${jobId}.env`);
    for (const [index, step] of (job.steps ?? []).entries()) {
      if (Object.hasOwn(step.env ?? {}, name)) owners.push(`jobs.${jobId}.steps.${index}.env`);
    }
  }
  return owners;
}

describe("destructive cleanup workflow shell authority", () => {
  it("executes the selected Git Bash or POSIX launcher with exact environment and argv channels", () => {
    const result = executeBash('set -euo pipefail\nprintf "env=%s|argv=%s" "$ROUND_TRIP_ENV" "$1"', {
      env: { ROUND_TRIP_ENV: "env value" },
      args: ["argv value"],
    });
    expect({ launcher: bashLauncher, ...result }).toEqual({
      launcher: bashLauncher,
      status: 0,
      stdout: "env=env value|argv=argv value",
      stderr: "",
    });

    expect(() => executeBash("exit 0", { launcher: join(temporaryDirectory("missing-launcher"), "bash") })).toThrow();
  });

  it("executes the real registry refusal truth table and makes the exact-comparison mutant red", () => {
    const { refusal, cleanup } = workflowContracts(registryWorkflow, registryConfirmation);
    const block = requireNamedStep(refusal, "Validate manual registry cleanup mode").run;
    const rows = assertRefusalMatrix(block, registryConfirmation);
    expect(rows.filter((row) => row.status === 0)).toHaveLength(5);
    const candidateNegative = rows.find((row) => row.mode === "false" && row.confirm === "wrong text");
    const mutantNegative = executeBash(refusalComparisonMutant(block, registryConfirmation), {
      env: { MODE: "false", CONFIRM: "wrong text" },
    });
    expect({ candidate: candidateNegative.status, mutant: mutantNegative.status }).toEqual({ candidate: 1, mutant: 0 });

    expect([
      cleanupConditionAllows(cleanup.if, { cancelled: false, refusalResult: "skipped" }),
      cleanupConditionAllows(cleanup.if, { cancelled: false, refusalResult: "success" }),
      cleanupConditionAllows(cleanup.if, { cancelled: false, refusalResult: "failure" }),
      cleanupConditionAllows(cleanup.if, { cancelled: true, refusalResult: "success" }),
    ]).toEqual([true, true, false, false]);

    const renamed = structuredClone(registryWorkflow);
    renamed.jobs["renamed-refusal"] = renamed.jobs["refuse-unconfirmed-apply"];
    delete renamed.jobs["refuse-unconfirmed-apply"];
    expect(() => workflowContracts(renamed, registryConfirmation)).toThrow();
    expect(() => expect(rows.slice(1)).toHaveLength(24)).toThrow();
  });

  it("executes the real restore refusal truth table and makes the exact-comparison mutant red", () => {
    const { refusal, cleanup } = workflowContracts(restoreWorkflow, restoreConfirmation);
    const block = requireNamedStep(refusal, "Validate manual restore-point cleanup mode").run;
    const rows = assertRefusalMatrix(block, restoreConfirmation);
    expect(rows.filter((row) => row.status === 0)).toHaveLength(5);
    const candidateNegative = rows.find((row) => row.mode === "false" && row.confirm === "wrong text");
    const mutantNegative = executeBash(refusalComparisonMutant(block, restoreConfirmation), {
      env: { MODE: "false", CONFIRM: "wrong text" },
    });
    expect({ candidate: candidateNegative.status, mutant: mutantNegative.status }).toEqual({ candidate: 1, mutant: 0 });
    expect(cleanupConditionAllows(cleanup.if, { cancelled: false, refusalResult: "failure" })).toBe(false);
  });
});

describe("restore cleanup resolved authority and closed argv", () => {
  it("executes the real resolver and destructive block across the complete event matrix", () => {
    const cleanup = requireJob(restoreWorkflow, "cleanup");
    const resolverStep = requireNamedStep(cleanup, "Resolve cleanup mode");
    const destructiveStep = requireNamedStep(cleanup, "Cleanup restore-point forks");
    const names = cleanup.steps.map((step) => step.name ?? step.uses);
    expect({
      resolver: names.indexOf("Resolve cleanup mode"),
      destructive: names.indexOf("Cleanup restore-point forks"),
      summary: names.indexOf("Summarize cleanup"),
    }).toEqual({ resolver: 2, destructive: 3, summary: 4 });

    const rows = [
      { eventName: "schedule", mode: undefined, resolvedApply: "true", applyCount: 1 },
      { eventName: "workflow_dispatch", mode: "false", resolvedApply: "true", applyCount: 1 },
      { eventName: "workflow_dispatch", mode: "true", resolvedApply: "false", applyCount: 0 },
    ];
    for (const row of rows) {
      const resolution = runRestoreResolver(resolverStep.run, row.eventName, row.mode);
      expect(resolution.status, JSON.stringify(row)).toBe(0);
      expect(resolution.publications).toEqual([[restoreResolvedName, row.resolvedApply]]);
      assertRestoreInvocation(destructiveStep.run, row.resolvedApply, row.applyCount);
    }

    for (const mode of ["", undefined, "maybe", "TRUE"]) {
      const resolution = runRestoreResolver(resolverStep.run, "workflow_dispatch", mode);
      expect(resolution.status).not.toBe(0);
      expect(resolution.publications).toEqual([]);
    }
    const unknownEvent = runRestoreResolver(resolverStep.run, "push", "false");
    expect(unknownEvent.status).not.toBe(0);
    expect(unknownEvent.publications).toEqual([]);

    for (const resolved of ["", undefined, "maybe", "TRUE"]) {
      const invocation = executeRestoreInvocation(destructiveStep.run, resolved);
      expect(invocation.status).not.toBe(0);
      expect(invocation.invoked).toBe(false);
    }
  });

  it("rejects restore argv and environment-channel mutants while preserving bounded selection semantics", () => {
    const cleanup = requireJob(restoreWorkflow, "cleanup");
    const destructive = requireNamedStep(cleanup, "Cleanup restore-point forks").run;
    expect(environmentOwners(restoreWorkflow, restoreResolvedName)).toEqual([]);
    expect(restoreSource.match(new RegExp(`${restoreResolvedName}=`, "g"))).toHaveLength(1);
    expect(restoreSource).not.toContain("PRODUCTION_DB_RESTORE_POINT_CLEANUP_APPLY");
    expect(restoreSource).not.toContain("--dry-run");
    expect(restoreWorkflow.on.schedule).toEqual([{ cron: "17 3,9,15,21 * * *" }]);
    expect(Object.keys(restoreWorkflow.on).sort()).toEqual(["schedule", "workflow_dispatch"]);
    expect(restoreWorkflow.on.workflow_dispatch.inputs.min_age_hours.default).toBe("6");
    expect(restoreWorkflow.on.workflow_dispatch.inputs.hold_names.default).toBe("");
    expect(restoreWorkflow.concurrency).toEqual({
      group: "platform-production-restore-point-cleanup",
      "cancel-in-progress": false,
    });
    expect(cleanup.permissions).toEqual({ contents: "read", issues: "write" });
    expect(cleanup.env).toEqual({
      PRODUCTION_DB_RESTORE_POINT_CLEANUP_PREFIX: "cs-prod-rp-",
      PRODUCTION_DB_RESTORE_POINT_CLEANUP_HOLD_NAMES:
        "${{ github.event.inputs.hold_names || vars.PRODUCTION_DB_RESTORE_POINT_CLEANUP_HOLD_NAMES || '' }}",
    });
    expect(requireNamedStep(cleanup, "Cleanup restore-point forks").env.MIN_AGE_HOURS).toBe(
      "${{ github.event.inputs.min_age_hours || '6' }}",
    );

    const removedApply = destructive.replace('apply_args=("--apply")', "apply_args=()");
    expect(() => assertRestoreInvocation(removedApply, "true", 1)).toThrow();
    const duplicatedApply = destructive.replace('apply_args=("--apply")', 'apply_args=("--apply" "--apply")');
    expect(() => assertRestoreInvocation(duplicatedApply, "true", 1)).toThrow();
    expect(destructive).toContain('"${apply_args[@]}"');
    const unconditionalApply = destructive.replace('"${apply_args[@]}"', '--apply \\\n  "${apply_args[@]}"');
    expect(() => assertRestoreInvocation(unconditionalApply, "false", 0)).toThrow();

    const environmentChannelMutant = structuredClone(restoreWorkflow);
    environmentChannelMutant.jobs.cleanup.env.PRODUCTION_DB_RESTORE_POINT_CLEANUP_APPLY = "false";
    expect(environmentOwners(environmentChannelMutant, "PRODUCTION_DB_RESTORE_POINT_CLEANUP_APPLY")).not.toEqual([]);
  });
});

describe("registry cleanup workflow", () => {
  const cleanup = requireJob(registryWorkflow, "cleanup");
  const deletion = requireNamedStep(cleanup, "Delete old registry manifests");

  it("runs by hand, beside releases, with the registry's own token on the deleting step alone", () => {
    expect(Object.keys(registryWorkflow.on)).toEqual(["workflow_dispatch"]);
    expect(registryWorkflow.on.workflow_dispatch.inputs.dry_run.default).toBe("true");
    expect(registryWorkflow.concurrency).toEqual({ group: "platform-registry-cleanup", "cancel-in-progress": false });
    expect(cleanup.permissions).toEqual({ contents: "read", issues: "write", "pull-requests": "read" });
    expect(environmentOwners(registryWorkflow, "DIGITALOCEAN_ACCESS_TOKEN")).toEqual([
      `jobs.cleanup.steps.${cleanup.steps.indexOf(deletion)}.env`,
    ]);
    expect(JSON.stringify(registryWorkflow)).not.toContain("secrets.DIGITALOCEAN_ACCESS_TOKEN");
  });

  it("hands the mode and the limit to the cleanup unchanged, which refuses any other mode", () => {
    expect(cleanup.env).toEqual({
      DRY_RUN: "${{ github.event_name == 'schedule' && 'false' || github.event.inputs.dry_run }}",
    });
    expect(deletion.env.LIMIT).toBe("${{ github.event.inputs.limit }}");
    expect(deletion.env.GH_TOKEN).toBe("${{ github.token }}");
    for (const [DRY_RUN, LIMIT] of [
      ["true", ""],
      ["false", "20"],
      ["", "1 --dry-run=true"],
    ]) {
      const { status, stdout } = executeBash(`node() { printf '%s\\n' "$@"; }\n${deletion.run}`, {
        env: { DRY_RUN, LIMIT },
      });
      expect(status).toBe(0);
      expect(stdout.trim().split(/\r?\n/)).toEqual([
        "./scripts/digitalocean-registry-cleanup.mjs",
        `--dry-run=${DRY_RUN}`,
        `--limit=${LIMIT}`,
        "--out=artifacts/release-health/digitalocean-registry-cleanup.json",
      ]);
    }
  });

  it("closes an earlier alert only after a cleanup that deleted", () => {
    const recovery = cleanup.steps.at(-1);
    expect(recovery.name).toBe("Report registry cleanup recovery");
    expect(recovery.if).toBe("${{ success() && env.DRY_RUN == 'false' }}");
    expect(recovery.with["alert-status"]).toBe("success");
  });
});
