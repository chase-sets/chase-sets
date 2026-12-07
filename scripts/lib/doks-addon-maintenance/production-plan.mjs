import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { pinned, planClusterAddons, readDoksIngressChartVersion } from "../../doks-cluster-addons.mjs";
import { planDoksValuesRender, readDoksHelmUpgrade } from "./expected-values.mjs";

export const productionCertManager = Object.freeze({
  version: "v1.16.2",
  path: fileURLToPath(
    new URL("../../../infrastructure/helm/vendor/cert-manager/cert-manager-v1.16.2.tgz", import.meta.url),
  ),
  sha256: "0fa89dcaf2878a18a9aabd3c43d36394cc672e13c526dbd72f65a73c36b58cef",
});

export const productionKeda = Object.freeze({
  url: "https://github.com/kedacore/keda/releases/download/v2.17.2/keda-2.17.2.yaml",
  sha256: "1912c29059e41e80b6abe8b29a566e07337f85fc4bf4fd5698c637fe63ecbf35",
});

export const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

// Reuse the incumbent's values and precedence, but never its repo steps or
// install fallback. Validate the entire plan before returning any commands.
export function planProductionMaintenance(steps = planClusterAddons({ environment: "production" })) {
  const { ingressNginx, certManager, argoRollouts, clusterIssuers } = pinned;
  const pins = [ingressNginx, certManager, argoRollouts, clusterIssuers];
  const unsupported = () => {
    throw new Error("Unsupported production add-on upgrade plan.");
  };
  if (
    steps.length !== pins.length + 2 ||
    !isDeepStrictEqual(steps[0].command, [
      "helm",
      "repo",
      "add",
      certManager.repoName,
      certManager.repoUrl,
      "--force-update",
    ]) ||
    !isDeepStrictEqual(steps[1].command, ["helm", "repo", "update", certManager.repoName]) ||
    certManager.version !== productionCertManager.version
  )
    unsupported();

  for (const [file, digest] of [
    [ingressNginx.chartPath, ingressNginx.sha256],
    [productionCertManager.path, productionCertManager.sha256],
    [argoRollouts.chartPath, argoRollouts.sha256],
  ]) {
    if (sha256(readFileSync(file)) !== digest) throw new Error("Production chart archive digest mismatch.");
  }

  return pins.map((pin, i) => {
    const { command } = steps[i + 2];
    const { release, reference, optionStart } = readDoksHelmUpgrade(command);
    const flags = (name) =>
      command.slice(optionStart).flatMap((arg, index) => (arg === name ? [command[optionStart + index + 1]] : []));
    const [namespace] = flags("--namespace");
    const versions = flags("--version");
    if (
      release !== pin.releaseName ||
      reference !== (pin.chartPath ?? pin.chart) ||
      namespace !== pin.namespace ||
      flags("--namespace").length !== 1 ||
      !isDeepStrictEqual(versions, pin.version ? [pin.version] : []) ||
      !isDeepStrictEqual(flags("--values"), pin.valuesFile ? [pin.valuesFile] : []) ||
      !isDeepStrictEqual(
        flags("--set"),
        pin === ingressNginx
          ? ["defaultBackend.enabled=true"]
          : pin === clusterIssuers
            ? ["clusterIssuers.production.dns01.enabled=true"]
            : [],
      ) ||
      !isDeepStrictEqual(
        flags("--set-string"),
        pin === ingressNginx
          ? [
              "controller.service.annotations.service\\.beta\\.kubernetes\\.io/do-loadbalancer-name=chase-sets-production-doks-ingress",
            ]
          : pin === clusterIssuers
            ? ["clusterIssuers.production.dns01.dnsZones[0]=chasesets.com"]
            : [],
      )
    )
      unsupported();
    // Reject unknown flags and nonlocal values.
    const renderArgs = planDoksValuesRender(command, clusterIssuers.chartPath);
    return {
      release,
      namespace,
      version: pin.version ?? readDoksIngressChartVersion(),
      renderArgs,
      args: [
        "upgrade",
        release,
        pin === certManager ? productionCertManager.path : reference,
        ...command.slice(optionStart).filter((arg) => arg !== "--create-namespace"),
        "--reset-values",
      ],
    };
  });
}
