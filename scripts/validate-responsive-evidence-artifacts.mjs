import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { copyFile, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { validateResponsiveEvidenceSourceManifest } from "./check-structure/responsive-evidence-guard.mjs";
import { e2eSuiteById } from "./e2e-suites.mjs";
import { collectFiles, defaultSkippedDirectories } from "./lib/files.mjs";

const sourceManifestPath = "infrastructure/playwright-evidence/responsive-evidence-manifest.json";
// The titles playwright.config.ts drops when it runs against a deployed target, so no report names them.
export const deployedTargetExcludedTitles = /@browser-e2e-(?:seed|dev-source)/;
const defaultArtifactRoot = "artifacts/playwright/test-results";
const defaultHostedArtifactRoot = "artifacts/hosted-responsive-evidence";
const shaPattern = /^[0-9a-f]{40}$/;

export function responsiveEvidenceGrepsForSuiteBatch(suiteBatch) {
  return suiteBatch
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean)
    .map((suiteId) => {
      const suite = e2eSuiteById(suiteId);
      if (!suite) throw new Error(`Unknown E2E suite '${suiteId}'.`);
      return suite.grep;
    });
}

export async function validateResponsiveEvidenceArtifacts({
  repoRoot,
  selectedGreps = [],
  expectedClaimIds = [],
  skippedClaimIds = [],
  artifactRoot = defaultArtifactRoot,
}) {
  const violations = [];
  const source = JSON.parse(await readFile(path.join(repoRoot, sourceManifestPath), "utf8"));
  const sourceViolations = validateResponsiveEvidenceSourceManifest(source);
  if (sourceViolations.length > 0) {
    return { violations: sourceViolations.map((entry) => `${sourceManifestPath}: ${entry}`), manifests: [] };
  }

  const expected = source.claims.filter((claim) => {
    if (claim.kind !== "claim" || skippedClaimIds.includes(claim.id)) return false;
    if (expectedClaimIds.length > 0) return expectedClaimIds.includes(claim.id);
    if (selectedGreps.length > 0) return selectedGreps.some((grep) => claim.testTitle.includes(grep));
    return true;
  });
  // Playwright empties its output directory when a run starts, so runs that share a job each keep their own.
  const artifactRoots = [artifactRoot].flat();
  const collectedFiles = [];
  const runtimeFiles = [];
  for (const root of artifactRoots) {
    const outputRoot = path.resolve(repoRoot, root);
    const files = (
      await collectFiles(outputRoot, {
        extensions: new Set([".json"]),
        skippedDirectories: defaultSkippedDirectories,
      })
    ).filter((file) => file.endsWith(".manifest.json"));
    collectedFiles.push(...files);
    runtimeFiles.push(...(await finalAttemptFiles(outputRoot, files)));
  }
  const manifests = [];

  for (const runtimeFile of runtimeFiles) {
    const relativeFile = relative(repoRoot, runtimeFile);
    let runtime;
    try {
      runtime = JSON.parse(await readFile(runtimeFile, "utf8"));
    } catch (error) {
      violations.push(
        `${relativeFile}: runtime manifest is unreadable: ${error instanceof Error ? error.message : error}`,
      );
      continue;
    }
    const runtimeViolations = validateRuntimeShape(runtime);
    violations.push(...runtimeViolations.map((entry) => `${relativeFile}: ${entry}`));
    if (runtimeViolations.length > 0) continue;
    manifests.push({ file: runtimeFile, relativeFile, runtime });
  }

  const expectedIds = new Set(expected.map((claim) => claim.id));
  const seenClaimIds = new Set();
  const seenAssociations = new Set();
  const seenArtifactPaths = new Set();
  const configPath = path.join(repoRoot, "playwright.config.ts");
  const configSha256 = await fileSha256(configPath);

  for (const entry of manifests) {
    const { runtime, relativeFile } = entry;
    const claim = source.claims.find((candidate) => candidate.id === runtime.claimId);
    if (!claim || claim.kind !== "claim") {
      violations.push(
        `${relativeFile}: runtime manifest references unknown or non-success claim '${runtime.claimId}'.`,
      );
      continue;
    }
    if (!expectedIds.has(claim.id)) {
      violations.push(`${relativeFile}: stale or cross-run artifact for unselected claim '${claim.id}'.`);
    }
    if (seenClaimIds.has(claim.id)) {
      violations.push(`${relativeFile}: duplicate runtime manifest for claim '${claim.id}'.`);
    }
    seenClaimIds.add(claim.id);

    const association = JSON.stringify([
      runtime.route.observed,
      runtime.fixture.identity,
      runtime.viewport.width,
      runtime.viewport.height,
      runtime.target.identity,
    ]);
    if (seenAssociations.has(association)) {
      violations.push(`${relativeFile}: duplicate cross-claim route+fixture+viewport+target association.`);
    }
    seenAssociations.add(association);

    requireEqual(runtime.route.name, claim.route.name, relativeFile, "route.name", violations);
    if (runtime.route.path !== runtime.route.observed) {
      violations.push(
        `${relativeFile}: route.path must equal route.observed (expected ${JSON.stringify(runtime.route.path)}, got ${JSON.stringify(runtime.route.observed)}).`,
      );
    }
    if (runtime.route.path !== claim.route.path && !runtime.route.path.startsWith(`${claim.route.path}?`)) {
      violations.push(
        `${relativeFile}: route.path is stale or substituted (expected ${JSON.stringify(claim.route.path)} or its query, got ${JSON.stringify(runtime.route.path)}).`,
      );
    }
    requireEqual(runtime.fixture.identity, claim.fixture.identity, relativeFile, "fixture.identity", violations);
    requireEqual(runtime.viewport.width, claim.viewport.width, relativeFile, "viewport.width", violations);
    requireEqual(runtime.viewport.height, claim.viewport.height, relativeFile, "viewport.height", violations);
    requireEqual(runtime.target.identity, claim.target.identity, relativeFile, "target.identity", violations);
    requireEqual(runtime.target.selector, claim.target.selector, relativeFile, "target.selector", violations);
    requireEqual(
      runtime.target.populatedSelector,
      claim.target.populatedSelector,
      relativeFile,
      "target.populatedSelector",
      violations,
    );
    requireEqual(runtime.assertions.length, claim.measurements.length, relativeFile, "assertions.length", violations);
    const assertionIds = new Set();
    for (const assertion of runtime.assertions) {
      if (assertionIds.has(assertion.identity)) {
        violations.push(`${relativeFile}: duplicate runtime assertion '${assertion.identity}'.`);
      }
      assertionIds.add(assertion.identity);
      const measurement = claim.measurements.find((candidate) => candidate.identity === assertion.identity);
      if (!measurement) {
        violations.push(`${relativeFile}: runtime assertion '${assertion.identity}' is not bound to the source claim.`);
        continue;
      }
      requireEqual(
        assertion.property,
        measurement.property,
        relativeFile,
        `${assertion.identity}.property`,
        violations,
      );
      requireEqual(
        JSON.stringify(assertion.expected),
        JSON.stringify(measurement.assertion),
        relativeFile,
        `${assertion.identity}.expected`,
        violations,
      );
    }

    const expectedManifestPath = relative(repoRoot, entry.file);
    requireEqual(
      runtime.artifacts.manifest.path,
      expectedManifestPath,
      relativeFile,
      "artifacts.manifest.path",
      violations,
    );
    requireEqual(
      path.basename(runtime.artifacts.screenshot.path),
      `${claim.artifact}.png`,
      relativeFile,
      "artifacts.screenshot.path",
      violations,
    );
    requireEqual(
      path.basename(runtime.artifacts.manifest.path),
      `${claim.artifact}.manifest.json`,
      relativeFile,
      "artifacts.manifest.path",
      violations,
    );
    for (const artifactPath of [runtime.artifacts.screenshot.path, runtime.artifacts.manifest.path]) {
      if (seenArtifactPaths.has(artifactPath)) {
        violations.push(`${relativeFile}: duplicate artifact association '${artifactPath}'.`);
      }
      seenArtifactPaths.add(artifactPath);
    }

    const screenshotPath = path.resolve(repoRoot, runtime.artifacts.screenshot.path);
    if (!isInside(repoRoot, screenshotPath) || !existsSync(screenshotPath)) {
      violations.push(
        `${relativeFile}: required screenshot payload '${runtime.artifacts.screenshot.path}' is missing.`,
      );
    } else {
      requireEqual(
        await fileSha256(screenshotPath),
        runtime.artifacts.screenshot.sha256,
        relativeFile,
        "artifacts.screenshot.sha256",
        violations,
      );
    }
    requireEqual(
      runtime.artifacts.sourceClaimSha256,
      sha256(JSON.stringify(claim)),
      relativeFile,
      "artifacts.sourceClaimSha256",
      violations,
    );
    requireEqual(
      runtime.artifacts.playwrightConfig.path,
      "playwright.config.ts",
      relativeFile,
      "config path",
      violations,
    );
    requireEqual(
      runtime.artifacts.playwrightConfig.sha256,
      configSha256,
      relativeFile,
      "artifacts.playwrightConfig.sha256",
      violations,
    );
  }

  for (const claim of expected) {
    if (!seenClaimIds.has(claim.id)) {
      violations.push(
        `${artifactRoots.join(", ")}: required responsive evidence payload for claim '${claim.id}' is missing after the complete run.`,
      );
    }
  }

  return {
    violations,
    manifests: manifests.map((entry) => entry.relativeFile),
    ignoredManifests: collectedFiles
      .filter((file) => !runtimeFiles.includes(file))
      .map((file) => relative(repoRoot, file)),
    expectedClaimIds: [...expectedIds],
  };
}

// Playwright retries only a failed attempt and gives each retry its own output
// directory, the test's directory plus `-retry<N>`, as the retried-capture probe
// in validate-responsive-evidence-artifacts.test.mjs observes. A test's highest
// attempt directory is its final attempt, whether or not that attempt captured,
// and only manifests inside it are evidence: a failed attempt's capture never
// counts. Distinct tests, and manifests within one attempt, are never merged.
async function finalAttemptFiles(outputRoot, files) {
  const finalRetry = new Map();
  const entries = existsSync(outputRoot) ? await readdir(outputRoot, { withFileTypes: true }) : [];
  for (const entry of entries.filter((candidate) => candidate.isDirectory())) {
    const { testDirectory, retry } = playwrightAttempt(entry.name);
    finalRetry.set(testDirectory, Math.max(finalRetry.get(testDirectory) ?? 0, retry));
  }
  return files.filter((file) => {
    const { testDirectory, retry } = playwrightAttempt(path.relative(outputRoot, file).split(path.sep)[0]);
    return retry === (finalRetry.get(testDirectory) ?? retry);
  });
}

function playwrightAttempt(directory) {
  const match = /^(.+)-retry([1-9]\d*)$/.exec(directory);
  return match ? { testDirectory: match[1], retry: Number(match[2]) } : { testDirectory: directory, retry: 0 };
}

export async function prepareHostedResponsiveEvidenceArtifact({
  repoRoot,
  selectedGreps,
  producer,
  producerLogPath,
  producerReportPath,
  producerReportPaths,
  // Staging runs kept specs that skip themselves on a deployed target. A claim whose test reported only
  // skips there, or whose test the deployed Playwright config filters out, owes no payload; one whose test
  // ran, or is missing from the reports for any other reason, still does.
  excuseReportedSkips = false,
  gitIdentity,
  artifactRoot = defaultArtifactRoot,
  outputRoot = defaultHostedArtifactRoot,
}) {
  const destination = path.resolve(repoRoot, outputRoot);
  if (!isInside(repoRoot, destination)) {
    throw new Error(`Hosted responsive evidence output root must resolve inside the repository: ${outputRoot}`);
  }
  await rm(destination, { recursive: true, force: true });

  const violations = validateProducerIdentity(producer, gitIdentity);
  if (producer?.outcome !== "success") {
    violations.push(`responsive evidence producer outcome must be 'success', got '${producer?.outcome ?? "missing"}'.`);
  }
  if (violations.length > 0) {
    return { publish: false, violations, expectedClaimIds: [], files: [] };
  }

  const source = JSON.parse(await readFile(path.join(repoRoot, sourceManifestPath), "utf8"));
  const reportPaths = producerReportPaths ?? (producerReportPath ? [producerReportPath] : []);
  const producerReports = producerLogPath
    ? []
    : await Promise.all(reportPaths.map(async (file) => JSON.parse(await readFile(file, "utf8"))));
  const skippedClaimIds = excuseReportedSkips
    ? source.claims
        .filter((claim) => claim.kind === "claim" && didNotRunOnTarget(producerReports, claim))
        .map(({ id }) => id)
    : [];
  const validation = await validateResponsiveEvidenceArtifacts({
    repoRoot,
    selectedGreps,
    skippedClaimIds,
    artifactRoot,
  });
  if (validation.violations.length > 0) {
    return {
      publish: false,
      violations: validation.violations,
      expectedClaimIds: validation.expectedClaimIds,
      skippedClaimIds,
      files: [],
    };
  }
  if (validation.expectedClaimIds.length === 0) {
    return { publish: false, violations: [], expectedClaimIds: [], skippedClaimIds, files: [] };
  }

  const producerArtifactPaths = producerLogPath ? [producerLogPath] : reportPaths;
  if (producerArtifactPaths.length === 0) {
    violations.push("responsive evidence producer log or report path is required.");
    await rm(destination, { recursive: true, force: true });
    return { publish: false, violations, expectedClaimIds: validation.expectedClaimIds, files: [] };
  }
  const producerLog = producerLogPath ? stripAnsi(await readFile(producerLogPath, "utf8")) : "";
  const manifestEntries = [];
  for (const runtimeRelativePath of validation.manifests) {
    const runtimeSource = path.join(repoRoot, runtimeRelativePath);
    const runtime = JSON.parse(await readFile(runtimeSource, "utf8"));
    const claim = source.claims.find((candidate) => candidate.id === runtime.claimId);
    const successLines = producerLogPath
      ? producerLog
          .split(/\r?\n/)
          .filter((line) => (line.includes("✓") || line.includes("±")) && line.includes(claim.testTitle))
      : successfulReportLines(producerReports, claim);
    if (successLines.length !== 1) {
      violations.push(
        `${runtimeRelativePath}: expected exactly one successful producer line for '${claim.testTitle}', found ${successLines.length}.`,
      );
      continue;
    }

    const screenshotSource = path.resolve(repoRoot, runtime.artifacts.screenshot.path);
    const captureDirectory = path.join(destination, "captures", runtime.claimId);
    const runtimeDestination = path.join(captureDirectory, `${runtime.claimId}.manifest.json`);
    const screenshotDestination = path.join(captureDirectory, `${runtime.claimId}.png`);
    await mkdir(captureDirectory, { recursive: true });
    await copyFile(runtimeSource, runtimeDestination);
    await copyFile(screenshotSource, screenshotDestination);
    manifestEntries.push({
      claimId: runtime.claimId,
      testTitle: claim.testTitle,
      producerSuccessLine: successLines[0].trim(),
      sourceClaimSha256: runtime.artifacts.sourceClaimSha256,
      runtimeManifest: await fileRecord(destination, runtimeDestination),
      screenshot: await fileRecord(destination, screenshotDestination),
    });
  }

  if (violations.length > 0 || manifestEntries.length !== validation.expectedClaimIds.length) {
    await rm(destination, { recursive: true, force: true });
    return { publish: false, violations, expectedClaimIds: validation.expectedClaimIds, files: [] };
  }

  const styleEvidencePath = path.join(destination, "style-evidence.log");
  await writeFile(styleEvidencePath, extractBoundedStyleEvidence(producerLog), "utf8");
  const provenance = {
    schemaVersion: "hosted-responsive-evidence/v2",
    producer,
    git: gitIdentity,
    source: {
      manifest: { path: sourceManifestPath, sha256: await fileSha256(path.join(repoRoot, sourceManifestPath)) },
      playwrightConfig: {
        path: "playwright.config.ts",
        sha256: await fileSha256(path.join(repoRoot, "playwright.config.ts")),
      },
      producerLogSha256: producerLogPath
        ? await fileSha256(producerLogPath)
        : sha256(JSON.stringify(await Promise.all(producerArtifactPaths.map((file) => fileSha256(file))))),
    },
    claims: manifestEntries.sort((left, right) => left.claimId.localeCompare(right.claimId, "en")),
    styleEvidence: await fileRecord(destination, styleEvidencePath),
  };
  const provenancePath = path.join(destination, "provenance.json");
  await writeFile(provenancePath, `${JSON.stringify(provenance, null, 2)}\n`, "utf8");
  const files = [
    provenancePath,
    styleEvidencePath,
    ...manifestEntries.flatMap((entry) => [entry.runtimeManifest.path, entry.screenshot.path]),
  ];
  return {
    publish: true,
    violations: [],
    expectedClaimIds: validation.expectedClaimIds,
    skippedClaimIds,
    files: files.map((file) => (path.isAbsolute(file) ? relative(destination, file) : file)).sort(),
    outputRoot: relative(repoRoot, destination),
  };
}

function validateProducerIdentity(producer, gitIdentity) {
  const violations = [];
  for (const field of ["repository", "workflow", "workflowRef", "eventName", "job", "suiteBatch"]) {
    if (!text(producer?.[field])) violations.push(`responsive evidence producer.${field} is required.`);
  }
  if (!new Set(["pull_request", "merge_group", "workflow_dispatch"]).has(producer?.eventName)) {
    violations.push("responsive evidence producer.eventName must be pull_request, merge_group or workflow_dispatch.");
  }
  for (const field of ["runId", "runAttempt"]) {
    if (!Number.isSafeInteger(producer?.[field]) || producer[field] < 1) {
      violations.push(`responsive evidence producer.${field} must be a positive integer.`);
    }
  }
  if (!Number.isSafeInteger(producer?.jobIndex) || producer.jobIndex < 0) {
    violations.push("responsive evidence producer.jobIndex must be a non-negative integer.");
  }
  for (const field of [
    "workflowSha",
    "checkoutSha",
    "checkoutTreeSha",
    "executedBaseSha",
    "executedBaseTreeSha",
    "sourceHeadSha",
    "sourceHeadTreeSha",
    "eventBaseSha",
  ]) {
    if (!shaPattern.test(producer?.[field] ?? "")) violations.push(`responsive evidence producer.${field} is invalid.`);
  }
  if (
    !Array.isArray(producer?.checkoutParentShas) ||
    producer.checkoutParentShas.some((value) => !shaPattern.test(value))
  ) {
    violations.push("responsive evidence producer.checkoutParentShas is invalid.");
  }
  for (const field of ["checkoutCommit", "checkoutTree", "executedBase", "executedBaseTree", "sourceHead"]) {
    if (!shaPattern.test(gitIdentity?.[field] ?? "")) violations.push(`responsive evidence git.${field} is invalid.`);
  }
  if (gitIdentity?.sourceHeadTree !== null && !shaPattern.test(gitIdentity?.sourceHeadTree ?? "")) {
    violations.push("responsive evidence git.sourceHeadTree is invalid.");
  }
  if (
    !Array.isArray(gitIdentity?.checkoutParents) ||
    gitIdentity.checkoutParents.some((value) => !shaPattern.test(value))
  ) {
    violations.push("responsive evidence git.checkoutParents is invalid.");
  }
  if (typeof gitIdentity?.shallow !== "boolean") {
    violations.push("responsive evidence git.shallow must be boolean.");
  }
  if (producer?.checkoutSha !== gitIdentity?.checkoutCommit) {
    violations.push("responsive evidence producer checkout SHA does not match the observed checkout commit.");
  }
  if (producer?.checkoutTreeSha !== gitIdentity?.checkoutTree) {
    violations.push("responsive evidence producer checkout tree does not match the observed checkout tree.");
  }
  if (JSON.stringify(producer?.checkoutParentShas) !== JSON.stringify(gitIdentity?.checkoutParents)) {
    violations.push(
      "responsive evidence producer checkout parents do not match the observed ordered checkout parents.",
    );
  }
  if (producer?.executedBaseSha !== gitIdentity?.executedBase) {
    violations.push("responsive evidence producer executed base does not match the observed first checkout parent.");
  }
  if (producer?.executedBaseTreeSha !== gitIdentity?.executedBaseTree) {
    violations.push("responsive evidence producer executed base tree does not match the observed first-parent tree.");
  }
  if (producer?.sourceHeadSha !== gitIdentity?.sourceHead) {
    violations.push("responsive evidence producer source head does not match the observed source head.");
  }
  if (producer?.sourceHeadTreeSha !== gitIdentity?.sourceHeadTree) {
    violations.push("responsive evidence producer source head tree does not match the observed source tree.");
  }
  if (producer?.eventName === "workflow_dispatch") {
    const parents = Array.isArray(gitIdentity?.checkoutParents) ? gitIdentity.checkoutParents : [];
    if (parents.length < 1 || parents[0] !== producer.executedBaseSha) {
      violations.push("workflow-dispatch evidence must expose the checked-out release parent.");
    }
    if (producer.checkoutSha !== producer.sourceHeadSha || producer.checkoutTreeSha !== producer.sourceHeadTreeSha) {
      violations.push("workflow-dispatch evidence source must be the exact checked-out release and tree.");
    }
    if (producer.eventBaseSha !== producer.executedBaseSha) {
      violations.push("workflow-dispatch evidence event base does not match the checked-out release parent.");
    }
  } else if (producer?.eventName === "pull_request") {
    const parents = Array.isArray(gitIdentity?.checkoutParents) ? gitIdentity.checkoutParents : [];
    if (parents.length !== 2) {
      violations.push("pull-request evidence checkout must expose exactly two ordered parents.");
    }
    if (parents[0] !== producer.executedBaseSha) {
      violations.push("pull-request evidence executed base is not the first checkout parent.");
    }
    if (parents[1] !== producer.sourceHeadSha) {
      violations.push("pull-request evidence source head is not the second checkout parent.");
    }
    if (!shaPattern.test(gitIdentity?.sourceHeadTree ?? "")) {
      violations.push("pull-request evidence requires an observed source head tree.");
    }
  } else if (producer?.eventName === "merge_group") {
    const parents = Array.isArray(gitIdentity?.checkoutParents) ? gitIdentity.checkoutParents : [];
    if (parents.length !== 1 || parents[0] !== producer.executedBaseSha) {
      violations.push("merge-group evidence must expose exactly one executed-base parent.");
    }
    if (producer.checkoutSha !== producer.sourceHeadSha || producer.checkoutTreeSha !== producer.sourceHeadTreeSha) {
      violations.push("merge-group evidence source must be the exact executed checkout and tree.");
    }
    if (producer.eventBaseSha !== producer.executedBaseSha) {
      violations.push("merge-group evidence event base does not match the executed first parent.");
    }
  }
  return violations;
}

// A test that passed on a retry is reported "flaky"; as in the console log, its final attempt decides.
function successfulReportLines(report, claim) {
  return reportedTests(report, claim)
    .filter(({ status, final }) => (status === "expected" || status === "flaky") && final === "passed")
    .map(() => `${claim.testTitle} (reported successful)`);
}

function didNotRunOnTarget(report, claim) {
  const tests = reportedTests(report, claim);
  if (tests.length === 0) return deployedTargetExcludedTitles.test(claim.testTitle);
  return tests.every(({ status }) => status === "skipped");
}

function reportedTests(report, claim) {
  const matches = [];
  const walk = (suite, titles = []) => {
    for (const spec of suite?.specs ?? []) {
      for (const test of spec.tests ?? []) {
        const titlePath = Array.isArray(test.titlePath)
          ? test.titlePath
          : [...titles, spec.title, test.title].filter((value) => typeof value === "string");
        const title = titlePath.join(" > ");
        const results = Array.isArray(test.results) ? test.results : [];
        if (title.includes(claim.testTitle)) matches.push({ status: test.status, final: results.at(-1)?.status });
      }
    }
    const childTitles = suite?.title ? [...titles, suite.title] : titles;
    for (const child of suite?.suites ?? []) walk(child, childTitles);
  };
  for (const entry of Array.isArray(report) ? report : [report]) {
    for (const suite of entry?.suites ?? []) walk(suite);
  }
  return matches;
}

function extractBoundedStyleEvidence(log) {
  const scalarPrefixes = [
    "palette (",
    "populated CTA (",
    "admin workbench (",
    "brand foil stops (",
    "h1.font-display computed family:",
    ".font-heading computed family:",
  ];
  const retained = log
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => scalarPrefixes.some((prefix) => line.startsWith(prefix)) || /^\d+ passed(?:\s|$)/.test(line));
  return retained.length === 0 ? "" : `${retained.join("\n")}\n`;
}

function stripAnsi(value) {
  return value.replace(/\u001b\[[0-9;]*m/g, "");
}

async function fileRecord(root, file) {
  return { path: relative(root, file), bytes: (await readFile(file)).length, sha256: await fileSha256(file) };
}

export function observeGitIdentity(repoRoot, sourceHead) {
  const git = (...args) => {
    const result = spawnSync("git", args, { cwd: repoRoot, encoding: "utf8" });
    if (result.error || result.status !== 0) {
      throw new Error(`git ${args.join(" ")} failed: ${result.error?.message ?? result.stderr.trim()}`);
    }
    return result.stdout.trim();
  };
  const sourceTree = spawnSync("git", ["show", "-s", "--format=%T", sourceHead], {
    cwd: repoRoot,
    encoding: "utf8",
  });
  const checkoutParents = git("show", "-s", "--diff-merges=off", "--format=%P", "HEAD").split(/\s+/).filter(Boolean);
  const executedBase = checkoutParents[0] ?? "";
  const executedBaseTree = spawnSync("git", ["show", "-s", "--format=%T", executedBase], {
    cwd: repoRoot,
    encoding: "utf8",
  });
  return {
    checkoutCommit: git("rev-parse", "HEAD"),
    checkoutTree: git("show", "-s", "--diff-merges=off", "--format=%T", "HEAD"),
    checkoutParents,
    executedBase,
    executedBaseTree: executedBaseTree.status === 0 ? executedBaseTree.stdout.trim() : null,
    shallow: git("rev-parse", "--is-shallow-repository") === "true",
    sourceHead,
    sourceHeadTree: sourceTree.status === 0 ? sourceTree.stdout.trim() : null,
  };
}

function validateRuntimeShape(runtime) {
  const violations = [];
  if (
    !closed(runtime, [
      "contract",
      "schemaVersion",
      "claimId",
      "route",
      "fixture",
      "viewport",
      "visual",
      "target",
      "assertions",
      "artifacts",
    ])
  ) {
    violations.push("runtime manifest contains missing or unknown top-level fields.");
    return violations;
  }
  if (runtime.contract !== "responsive-evidence-runtime" || runtime.schemaVersion !== 2 || !text(runtime.claimId)) {
    violations.push("runtime manifest contract, schemaVersion, or claimId is invalid.");
  }
  const nested = [
    [runtime.route, ["name", "path", "observed"], "route"],
    [runtime.fixture, ["identity"], "fixture"],
    [runtime.viewport, ["width", "height"], "viewport"],
    [runtime.visual, ["theme", "motion", "forcedColors", "state"], "visual"],
    [runtime.target, ["identity", "selector", "populatedSelector"], "target"],
    [runtime.artifacts, ["screenshot", "manifest", "sourceClaimSha256", "playwrightConfig"], "artifacts"],
    [runtime.artifacts?.screenshot, ["path", "sha256"], "artifacts.screenshot"],
    [runtime.artifacts?.manifest, ["path"], "artifacts.manifest"],
    [runtime.artifacts?.playwrightConfig, ["path", "sha256"], "artifacts.playwrightConfig"],
  ];
  for (const [value, keys, label] of nested) {
    if (!closed(value, keys)) violations.push(`${label} must use the closed nested schema.`);
  }
  if (!Array.isArray(runtime.assertions) || runtime.assertions.length === 0) {
    violations.push("assertions must be a nonempty array.");
  } else {
    for (const assertion of runtime.assertions) {
      if (!closed(assertion, ["identity", "property", "expected", "actual"])) {
        violations.push("every assertion must use the closed schema.");
      }
      if (
        !closedAllowed(assertion?.expected, ["equals", "minimum", "maximum", "tolerance"]) ||
        !["equals", "minimum", "maximum"].some((key) => key in assertion.expected)
      ) {
        violations.push("every assertion.expected object must use the closed schema.");
      }
      if (!text(assertion?.identity) || !text(assertion?.property)) {
        violations.push("every assertion requires identity and property.");
      }
      if (!["number", "string", "boolean"].includes(typeof assertion?.actual)) {
        violations.push("every assertion requires a scalar actual value.");
      }
    }
  }
  for (const value of [
    runtime.route?.name,
    runtime.route?.path,
    runtime.route?.observed,
    runtime.fixture?.identity,
    runtime.target?.identity,
    runtime.target?.selector,
    runtime.target?.populatedSelector,
    runtime.artifacts?.screenshot?.path,
    runtime.artifacts?.manifest?.path,
    runtime.artifacts?.screenshot?.sha256,
    runtime.artifacts?.sourceClaimSha256,
    runtime.artifacts?.playwrightConfig?.path,
    runtime.artifacts?.playwrightConfig?.sha256,
  ]) {
    if (!text(value)) violations.push("runtime manifest contains a missing required text value.");
  }
  if (!new Set(["light", "dark"]).has(runtime.visual?.theme)) {
    violations.push("visual.theme must be light or dark.");
  }
  if (!new Set(["reduce", "no-preference"]).has(runtime.visual?.motion)) {
    violations.push("visual.motion must be reduce or no-preference.");
  }
  if (!new Set(["none", "active"]).has(runtime.visual?.forcedColors)) {
    violations.push("visual.forcedColors must be none or active.");
  }
  if (!new Set(["loading", "ready", "empty", "error"]).has(runtime.visual?.state)) {
    violations.push("visual.state must be loading, ready, empty, or error.");
  }
  return [...new Set(violations)];
}

function requireEqual(actual, expected, file, field, violations) {
  if (actual !== expected) {
    violations.push(
      `${file}: ${field} is stale or substituted (expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}).`,
    );
  }
}

function closed(value, keys) {
  return value !== null && typeof value === "object" && !Array.isArray(value) && sameKeys(Object.keys(value), keys);
}

function closedAllowed(value, keys) {
  return (
    value !== null &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    Object.keys(value).every((key) => keys.includes(key))
  );
}

function sameKeys(actual, expected) {
  return actual.length === expected.length && actual.every((key) => expected.includes(key));
}

function text(value) {
  return typeof value === "string" && value.trim().length > 0;
}

function relative(repoRoot, file) {
  return path.relative(repoRoot, file).replaceAll("\\", "/");
}

function isInside(repoRoot, file) {
  const relativePath = path.relative(repoRoot, file);
  return relativePath !== "" && !relativePath.startsWith("..") && !path.isAbsolute(relativePath);
}

async function fileSha256(file) {
  return sha256(await readFile(file));
}

function sha256(value) {
  return createHash("sha256").update(value).digest("hex");
}

async function main() {
  const repoRoot = path.resolve(fileURLToPath(new URL("../", import.meta.url)));
  const prepareHostedArtifact = process.argv.includes("--prepare-hosted-artifact");
  const suiteBatch = option(process.argv.slice(2), "--suite-batch");
  const selectedGreps = process.argv
    .slice(2)
    .filter((arg) => arg.startsWith("--grep="))
    .map((arg) => arg.slice(7));
  const expectedClaimIds = process.argv
    .slice(2)
    .filter((arg) => arg.startsWith("--claim="))
    .map((arg) => arg.slice(8));
  const artifactRoots = process.argv
    .slice(2)
    .filter((arg) => arg.startsWith("--artifact-root="))
    .map((arg) => arg.slice("--artifact-root=".length));
  const artifactRoot = artifactRoots.length > 0 ? artifactRoots : defaultArtifactRoot;
  if (prepareHostedArtifact) {
    if (!suiteBatch) throw new Error("--suite-batch is required when preparing a hosted artifact.");
    const suiteGreps =
      suiteBatch === "staging-advisory"
        ? [
            "@marketplace-browse",
            "@marketplace-checkout",
            "@marketplace-account",
            "@catalog-admin-integrations",
            "@admin-platform",
            "@admin-support",
          ]
        : responsiveEvidenceGrepsForSuiteBatch(suiteBatch);
    const sourceHeadSha = process.env.RESPONSIVE_EVIDENCE_SOURCE_HEAD_SHA ?? "";
    const producer = {
      outcome: process.env.RESPONSIVE_EVIDENCE_PRODUCER_OUTCOME ?? "",
      repository: process.env.GITHUB_REPOSITORY ?? "",
      workflow: process.env.GITHUB_WORKFLOW ?? "",
      workflowRef: process.env.GITHUB_WORKFLOW_REF ?? "",
      workflowSha: process.env.GITHUB_WORKFLOW_SHA ?? "",
      eventName: process.env.GITHUB_EVENT_NAME ?? "workflow_dispatch",
      runId: Number(process.env.GITHUB_RUN_ID),
      runAttempt: Number(process.env.GITHUB_RUN_ATTEMPT),
      job: process.env.GITHUB_JOB ?? "",
      jobIndex: Number(process.env.RESPONSIVE_EVIDENCE_JOB_INDEX),
      suiteBatch,
      checkoutSha: process.env.RESPONSIVE_EVIDENCE_CHECKOUT_SHA ?? "",
      checkoutTreeSha: process.env.RESPONSIVE_EVIDENCE_CHECKOUT_TREE_SHA ?? "",
      checkoutParentShas: (process.env.RESPONSIVE_EVIDENCE_CHECKOUT_PARENTS ?? "").split(/\s+/).filter(Boolean),
      executedBaseSha: process.env.RESPONSIVE_EVIDENCE_EXECUTED_BASE_SHA ?? "",
      executedBaseTreeSha: process.env.RESPONSIVE_EVIDENCE_EXECUTED_BASE_TREE_SHA ?? "",
      sourceHeadSha,
      sourceHeadTreeSha: process.env.RESPONSIVE_EVIDENCE_SOURCE_HEAD_TREE_SHA ?? "",
      eventBaseSha: process.env.RESPONSIVE_EVIDENCE_EVENT_BASE_SHA ?? "",
    };
    const result = await prepareHostedResponsiveEvidenceArtifact({
      repoRoot,
      selectedGreps: suiteGreps,
      producer,
      producerLogPath: process.env.RESPONSIVE_EVIDENCE_PRODUCER_LOG ?? "",
      producerReportPath: process.env.RESPONSIVE_EVIDENCE_PRODUCER_REPORT ?? "",
      producerReportPaths: (process.env.RESPONSIVE_EVIDENCE_PRODUCER_REPORTS ?? "")
        .split(path.delimiter)
        .map((file) => file.trim())
        .filter(Boolean),
      excuseReportedSkips: suiteBatch === "staging-advisory",
      gitIdentity: observeGitIdentity(repoRoot, sourceHeadSha),
      artifactRoot,
    });
    if (result.violations.length > 0) throw new Error(result.violations.join("\n"));
    if (result.skippedClaimIds?.length > 0) {
      console.log(`Claims whose test was skipped on this target: ${result.skippedClaimIds.join(", ")}.`);
    }
    if (process.env.GITHUB_OUTPUT) {
      await writeFile(
        process.env.GITHUB_OUTPUT,
        `publish=${result.publish}\nclaim-count=${result.expectedClaimIds.length}\n`,
        { encoding: "utf8", flag: "a" },
      );
    }
    console.log(
      result.publish
        ? `Hosted responsive evidence artifact: ${result.expectedClaimIds.length} complete registered claims staged.`
        : "Hosted responsive evidence artifact: no registered claims selected for this suite batch.",
    );
    return;
  }
  const result = await validateResponsiveEvidenceArtifacts({ repoRoot, selectedGreps, expectedClaimIds, artifactRoot });
  if (result.violations.length > 0) {
    console.error(result.violations.join("\n"));
    process.exitCode = 1;
  } else {
    console.log(
      `responsive evidence artifacts: ${result.manifests.length}/${result.expectedClaimIds.length} required runtime manifests and payloads validated.`,
    );
  }
}

function option(argv, name) {
  const prefix = `${name}=`;
  return argv.find((arg) => arg.startsWith(prefix))?.slice(prefix.length) ?? null;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main();
}
