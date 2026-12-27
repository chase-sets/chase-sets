#!/usr/bin/env node
// Records what a staging advisory run found: the evidence summary that delivery health reads, the step summary, and the
// seed's own error for the incident comment. After the checkout it runs whatever else failed. It imports only Node
// built-ins because the workflow extracts this one file from its own commit; the evidence belongs to the workspace.
import { appendFileSync, existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

function summarizeStagingAdvisory(env, { seedError, checkedAt }) {
  const requested = {
    releaseCommit: env.RELEASE_COMMIT,
    platformImage: env.PLATFORM_IMAGE,
    platformImageDigest: env.PLATFORM_IMAGE_DIGEST,
  };
  const phases = {
    "advisory-preflight": env.ADVISORY_PREFLIGHT_OUTCOME,
    "scenario-seed": env.SCENARIO_SEED_OUTCOME,
    "marketplace-e2e": env.MARKETPLACE_E2E_OUTCOME,
  };
  const superseding = env.OBSERVED_SUPERSEDING_IDENTITY;
  const evidence = {
    schemaVersion: "staging-advisory-evidence/v2",
    checkedAt,
    ...requested,
    admission: { outcome: env.ADMISSION_OUTCOME, error: env.ADVISORY_PREFLIGHT_ERROR },
    freshness: {
      status: env.FRESHNESS_STATUS,
      reason: env.FRESHNESS_REASON,
      requested,
      observed: {
        releaseCommit: env.OBSERVED_RELEASE_COMMIT,
        platformImage: env.OBSERVED_PLATFORM_IMAGE,
        platformImageDigest: env.OBSERVED_PLATFORM_IMAGE_DIGEST,
        // Unknown when the post-window evaluator never read staging.
        supersedingIdentity: superseding === "true" || superseding === "false" ? superseding === "true" : null,
      },
      publicationAt: env.POST_WINDOW_PUBLICATION_AT,
      windowCensus: JSON.parse(env.WINDOW_CENSUS),
    },
    postWindow: { outcome: env.POST_WINDOW_OUTCOME, error: env.POST_WINDOW_ERROR },
    scenarioSeed: { outcome: env.SCENARIO_SEED_OUTCOME },
    marketplaceE2e: { outcome: env.MARKETPLACE_E2E_OUTCOME },
    failedPhases: Object.keys(phases).filter((phase) => phases[phase] !== "success"),
  };
  const report = `## Staging advisory evidence

| Evidence | Outcome | Promotion impact |
| --- | --- | --- |
| Scenario seed | ${env.SCENARIO_SEED_OUTCOME} | Advisory |
| Marketplace deployed E2E | ${env.MARKETPLACE_E2E_OUTCOME} | Advisory |

Admission: ${env.ADMISSION_OUTCOME} — ${env.ADVISORY_PREFLIGHT_ERROR}
Scenario seed bootstrap error: ${seedError || "none captured"}
Post-window freshness: ${env.FRESHNESS_STATUS} — ${env.FRESHNESS_REASON}
Observed release: ${env.OBSERVED_RELEASE_COMMIT || "unknown"}@${env.OBSERVED_PLATFORM_IMAGE_DIGEST || "unknown"}
Published at (UTC): ${env.POST_WINDOW_PUBLICATION_AT || "unknown"}

Release: ${env.RELEASE_COMMIT}@${env.PLATFORM_IMAGE_DIGEST}

Failures remain visible here and through the deduplicated advisory incident; they do not govern production promotion.
`;
  return { evidence, report };
}

function main(env, workspace) {
  if (!workspace) throw new Error("Usage: staging-advisory-summary.mjs <workspace>, in an advisory run");
  if (!/^[0-9a-f]{40}$/.test(env.RELEASE_COMMIT)) {
    throw new Error("Advisory evidence requires a full release commit SHA.");
  }
  const directory = join(workspace, "artifacts/staging-advisory-evidence");
  mkdirSync(directory, { recursive: true });
  // The seed command writes this record on failure too, so the pod's bootstrap error survives its continue-on-error step.
  const seedRecord = join(directory, "scenario-seed.json");
  const seedText = existsSync(seedRecord) ? readFileSync(seedRecord, "utf8").trim() : "";
  const seedError = seedText ? (JSON.parse(seedText).bootstrapError ?? "") : "";
  const delimiter = "SCENARIO_SEED_ERROR_EOF";
  appendFileSync(env.GITHUB_OUTPUT, `scenario_seed_error<<${delimiter}\n${seedError}\n${delimiter}\n`);

  const checkedAt = new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
  const { evidence, report } = summarizeStagingAdvisory(env, { seedError, checkedAt });
  writeFileSync(join(directory, "summary.json"), `${JSON.stringify(evidence, null, 2)}\n`);
  appendFileSync(env.GITHUB_STEP_SUMMARY, report);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === realpathSync(process.argv[1])) {
  try {
    main(process.env, process.argv[2]);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
