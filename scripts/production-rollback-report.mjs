#!/usr/bin/env node
// Reports how the automated production rollback ended: the outputs the release record and the incident read, and the
// run summary. A rollback that stopped before it wrote its record gets a failed one, which the release's diagnostics
// read. It imports only Node built-ins because Platform Deploy extracts this one file from the workflow's commit; the
// release in the workspace can be older.
import { appendFileSync, existsSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const RECORD = "artifacts/release-health/production-rollback.json";

export function describeProductionRollback(record, env) {
  const result = record.result || "unknown";
  const reference = `github-${env.GITHUB_RUN_ID}-${env.GITHUB_RUN_ATTEMPT}-automated-production-rollback`;
  const identity = record.rollbackIdentity ?? {};
  const [title, explanation, details] =
    result === "success"
      ? [
          "Automated production rollback",
          "A post-cutover production verification step failed. Helm restored the captured successful production revision and every application workload matched its image identity.",
          {
            "Target commit": env.ROLLBACK_TARGET_COMMIT,
            "Source Helm revision": identity.sourceRevision,
            "Resulting Helm revision": identity.resultingRevision,
            "Release tag": env.ROLLBACK_RELEASE_TAG,
            "Observed image tag": identity.observedTag,
            "Observed image digest": identity.observedDigest,
            Workloads: env.ROLLBACK_COMPONENTS,
          },
        ]
      : [
          "Automated production rollback failed",
          "A production verification step failed and the automated Helm rollback did not restore the target revision.",
          { Result: result, Reason: record.reason || "unknown", "Target commit": env.ROLLBACK_TARGET_COMMIT },
        ];
  const lines = Object.entries({ ...details, Reference: reference }).map(
    ([name, value]) => `- ${name}: ${value ?? ""}`,
  );
  return {
    outputs: { result, rollback_reference: reference, rollback_target_commit: env.ROLLBACK_TARGET_COMMIT },
    summary: [`## ${title}`, "", explanation, "", ...lines, ""].join("\n"),
  };
}

function main(env, workspace, commandExit) {
  if (!workspace || !commandExit || !env.ROLLBACK_TARGET_COMMIT) {
    console.error("Usage: production-rollback-report.mjs <workspace> <exit code of the rollback>, in Platform Deploy");
    return 1;
  }
  const path = join(workspace, RECORD);
  if (!existsSync(path)) {
    const record = {
      schemaVersion: "platform-kubernetes-deployment/v1",
      action: "rollback",
      release: env.CHASE_SETS_HELM_RELEASE,
      namespace: env.CHASE_SETS_KUBERNETES_NAMESPACE,
      result: "failure",
      reason: `rollback command exited with code ${commandExit}`,
    };
    writeFileSync(path, `${JSON.stringify(record, null, 2)}\n`);
  }
  const { outputs, summary } = describeProductionRollback(JSON.parse(readFileSync(path, "utf8")), env);
  const lines = Object.entries(outputs).map(([name, value]) => `${name}=${value}\n`);
  appendFileSync(env.GITHUB_OUTPUT, lines.join(""));
  appendFileSync(env.GITHUB_STEP_SUMMARY, summary);
  return 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === realpathSync(process.argv[1])) {
  process.exitCode = main(process.env, ...process.argv.slice(2));
}
