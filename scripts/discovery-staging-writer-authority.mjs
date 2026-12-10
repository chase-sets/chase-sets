import { selectStagingDeployGeneration } from "./staging-deploy-generation.mjs";
import { runGit } from "./staging-executed-bytes.mjs";

// First known successful staging release with the rebuild lifecycle protocol.
const compatibleWriter = "3a338b32687a8c9cd1c999ceaaaaa07d89582579";
const writerPaths = [
  "bounded-contexts/discovery/features/search/read-model/projection.ts",
  "bounded-contexts/discovery/features/search/read-model/suggestion-reader-view.ts",
  "bounded-contexts/discovery/support/runtime-support/search-identity-terms-population.ts",
];

/**
 * Bind a reviewed writer to the current applied staging deployment before
 * requesting database authority. This does not inspect running Kubernetes pods.
 */
export async function proveDiscoveryStagingWriter(
  { head, runId, runAttempt, token, now, cwd },
  { selectDeployment = selectStagingDeployGeneration, git = runGit } = {},
) {
  if (
    typeof head !== "string" ||
    !/^[0-9a-f]{40}$/.test(head) ||
    typeof runId !== "string" ||
    !/^[1-9][0-9]{0,19}$/.test(runId) ||
    !Number.isInteger(runAttempt) ||
    runAttempt < 1 ||
    runAttempt > 100
  ) {
    throw new Error("discovery-staging-writer-input-invalid");
  }

  let selection;
  try {
    selection = await selectDeployment({ token, now, maxAgeSeconds: 86_400, requestTimeoutMs: 20_000 });
  } catch {
    throw new Error("discovery-staging-deploy-not-proven");
  }
  const deployed = selection?.deployment;
  if (selection?.stop !== null || !deployed) throw new Error("discovery-staging-deploy-not-proven");
  if (
    deployed.deployedHead !== head ||
    deployed.runId !== runId ||
    deployed.runAttempt !== runAttempt ||
    !/^sha256:[0-9a-f]{64}$/.test(deployed.imageDigest)
  ) {
    throw new Error("discovery-staging-writer-release-mismatch");
  }

  let comparison;
  try {
    comparison = await git(["--no-optional-locks", "diff", "--quiet", compatibleWriter, head, "--", ...writerPaths], {
      cwd,
    });
  } catch {
    throw new Error("discovery-staging-writer-source-unavailable");
  }
  if (comparison?.exitCode === 1) throw new Error("discovery-staging-writer-source-changed");
  if (comparison?.exitCode !== 0) throw new Error("discovery-staging-writer-source-unavailable");

  return { head, runId, runAttempt, imageDigest: deployed.imageDigest };
}
