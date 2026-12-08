import { isDeepStrictEqual } from "node:util";

const namespace = "ingress-nginx";
const clusterIdentity = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u;
const decimalId = "[1-9][0-9]{0,19}";
const runIdentity = new RegExp(`^staging-ingress-(${decimalId})-(${decimalId})$`, "u");
const schema = "chase-sets/staging-ingress-restore-attempt/v1";

function receiptMatches(record, expected) {
  return (
    record?.apiVersion === "v1" &&
    record.kind === "ConfigMap" &&
    record.metadata?.name === expected.metadata.name &&
    record.metadata.namespace === namespace &&
    typeof record.metadata.uid === "string" &&
    clusterIdentity.test(record.metadata.uid) &&
    record.metadata.deletionTimestamp == null &&
    typeof record.metadata.resourceVersion === "string" &&
    record.metadata.resourceVersion.length > 0 &&
    record.immutable === true &&
    isDeepStrictEqual(record.data, expected.data)
  );
}

// run is the protected staging job's bounded process port, pinned to its
// explicitly bound kubeconfig. It must refuse nonzero or unconfirmed exits.
export function stagingIngressRollbackSubmitter({ context, clusterUID, applyId, run }) {
  const attemptIds = typeof applyId === "string" ? runIdentity.exec(applyId) : null;
  if (
    !attemptIds ||
    typeof clusterUID !== "string" ||
    !clusterIdentity.test(clusterUID) ||
    typeof context !== "string" ||
    context.length > 253 ||
    !/^[a-z0-9][a-z0-9._-]*$/iu.test(context) ||
    !context.includes("chase-sets-staging") ||
    /production/iu.test(context)
  ) {
    throw new Error("staging-ingress-submitter-scope-invalid");
  }
  const name = `ingress-restore-${attemptIds[1]}-${attemptIds[2]}`;

  function kubectl(args, input) {
    return run("kubectl", [...args, "--context", context, "--request-timeout=15s", "-o", "json"], input);
  }

  async function assertCluster() {
    const sample = JSON.parse(await kubectl(["get", "namespace", "kube-system"]));
    if (
      sample?.apiVersion !== "v1" ||
      sample.kind !== "Namespace" ||
      sample.metadata?.name !== "kube-system" ||
      sample.metadata.uid !== clusterUID ||
      sample.metadata.deletionTimestamp != null ||
      sample.status?.phase !== "Active"
    ) {
      throw new Error("staging-ingress-cluster-identity-mismatch");
    }
  }

  return async function submitOnce(plan) {
    const target = Array.isArray(plan?.args) ? plan.args[2] : undefined;
    const args = [
      "rollback",
      namespace,
      target,
      "--namespace",
      namespace,
      "--kube-context",
      context,
      "--wait",
      "--timeout",
      "5m",
    ];
    if (
      plan?.tool !== "helm" ||
      typeof target !== "string" ||
      !/^[1-9][0-9]{0,9}$/u.test(target) ||
      Number(target) >= 2_147_483_645 ||
      !isDeepStrictEqual(plan.attempt, { clusterUID, applyId }) ||
      !isDeepStrictEqual(plan.args, args)
    ) {
      return "refused-before-reservation";
    }
    const record = {
      apiVersion: "v1",
      kind: "ConfigMap",
      metadata: { name, namespace },
      immutable: true,
      data: { schema, applyId, clusterUID, release: namespace, targetRevision: target },
    };
    try {
      await assertCluster();
    } catch {
      return "refused-before-reservation";
    }
    try {
      // Create only: never apply, replace, delete or read a prior receipt as
      // launch authority. An uncertain Create result also spends this route.
      const created = JSON.parse(
        await kubectl(["create", "--namespace", namespace, "-f", "-"], JSON.stringify(record)),
      );
      if (!receiptMatches(created, record)) return "reservation-not-acknowledged";
    } catch {
      return "reservation-not-acknowledged";
    }
    try {
      await assertCluster();
      await run("helm", args);
      return "acknowledged";
    } catch {
      return "reserved-outcome-unconfirmed";
    }
  };
}
