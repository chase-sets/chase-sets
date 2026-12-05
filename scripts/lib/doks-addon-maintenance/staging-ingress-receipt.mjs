import { createDoksAddonMaintenanceReadback } from "./readback.mjs";

const maxReceiptBytes = 2048;
const commitSha = /^[a-f0-9]{40}$/u;

function unavailable(reason) {
  return { status: "unknown", check: "maintenance", reason };
}

// The protected caller supplies the independently reviewed checkout and a
// bounded, fenced capture. This helper neither authenticates that caller nor
// accepts a serialized receipt or snapshot as a substitute for fresh readback.
export function createDoksStagingIngressReceipt(connection, reviewedSourceSha) {
  if (typeof reviewedSourceSha !== "string" || !commitSha.test(reviewedSourceSha)) {
    throw new Error("Invalid reviewed DOKS maintenance source.");
  }
  const readback = createDoksAddonMaintenanceReadback(connection);

  return async (input) => {
    if (input?.environment !== "staging") return unavailable("staging-receipt-target-invalid");
    const request = { ...input };
    if (request.stagingIngress?.binding?.commit !== reviewedSourceSha) {
      return unavailable("staging-receipt-source-mismatch");
    }
    if (request.stagingIngress.restored !== undefined) return unavailable("staging-receipt-apply-required");

    const observed = await readback(request);
    if (observed.status !== "verified") return observed;
    const { kind, source, revision, applyId, payloadDigest, manifestDigest } = observed.stagingIngress;
    if (kind !== "apply" || source.commit !== reviewedSourceSha) {
      return unavailable("staging-receipt-apply-mismatch");
    }

    const receipt = {
      schema: "doks-staging-ingress-receipt-candidate/v1",
      environment: "staging",
      kubeContext: request.kubeContext,
      clusterUID: observed.clusterUID,
      argoRolloutsEnabled: request.argoRolloutsEnabled,
      source: { commit: source.commit, runId: source.runId, attempt: source.attempt },
      ingress: { kind, revision, applyId, payloadDigest, manifestDigest },
      helmDeployments: observed.releases.map(({ release, namespace, revision, deployedAt }) => ({
        release,
        namespace,
        revision,
        deployedAt: new Date(deployedAt).toISOString(),
      })),
    };
    if (Buffer.byteLength(JSON.stringify(receipt)) > maxReceiptBytes) {
      return unavailable("staging-receipt-size-exceeded");
    }
    return { status: "candidate", receipt };
  };
}
