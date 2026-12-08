import { readFileSync } from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { parseDocument } from "yaml";
import { pinned, planClusterAddons } from "../../doks-cluster-addons.mjs";
import { ingressManifestReceipt } from "../../staging-ingress-controller-template.mjs";
import {
  reconcileStagingIngressReadback,
  rollbackTarget,
  verifyReconciledRestoration,
  verifyRestoration,
} from "../../staging-ingress-rollback-evidence.mjs";
import { createDoksLocalChartReader } from "./chart-content.mjs";
import { deploymentReadback, helmOwns, verifyDoksDirectAddons } from "./direct-health.mjs";
import { decodeDoksValuesRender, planDoksValuesRender, readDoksHelmUpgrade } from "./expected-values.mjs";
import { verifyDoksHelmRelease } from "./helm-release.mjs";

const markerKey = "chasesets.com/ingress-apply-id";
const applyId = /^staging-ingress-[1-9][0-9]{0,19}-[1-9][0-9]{0,19}$/u;
const uid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u;
const certManagerArchiveSha256 = "0fa89dcaf2878a18a9aabd3c43d36394cc672e13c526dbd72f65a73c36b58cef";
const certManagerAppVersion = "v1.16.2";
const maxOutputBytes = 2 * 1024 * 1024;
const maxLocalChartOutputBytes = 8 * 1024 * 1024;
const ingressName = "ingress-nginx-controller";
const deploymentKind = "deployment.apps";
const certManagerDeployments = [
  ["cert-manager", "cert-manager-controller"],
  ["cert-manager-cainjector", "cert-manager-cainjector"],
  ["cert-manager-webhook", "cert-manager-webhook"],
];

function unavailable(check, reason) {
  return { status: "unknown", check, reason };
}

// Source provenance and the fresh, fenced capture come from the protected caller.
// Reuse the incident path's exact readback rules, not its restore submitter.
function stagingExpectation(input, kubeContext, clusterUID) {
  const { binding, artifacts, applied, restored, reviewedBaseline, reconciled = false } = input;
  if (
    binding?.context !== kubeContext ||
    binding?.clusterUID !== clusterUID ||
    artifacts?.evidence?.kubeSystemUID !== clusterUID ||
    artifacts.evidence.ingressNginxOnly !== true ||
    typeof reconciled !== "boolean"
  ) {
    throw new Error();
  }
  const source = { runId: binding.runId, attempt: binding.runAttempt, commit: binding.commit };
  if (restored === undefined) {
    // A reconciled failure is admissible to restore only, not as a successful apply.
    if (reconciled || reviewedBaseline !== undefined) throw new Error();
    const target = rollbackTarget(binding, artifacts, applied);
    if (!applyId.test(target.applyId)) throw new Error();
    return {
      transition: {
        kind: "apply",
        source,
        revision: target.currentRevision,
        applyId: target.applyId,
        payloadDigest: applied.currentPayloadDigest,
        manifestDigest: applied.controller.manifestComparableDigest,
      },
      image: pinned.ingressNginx.controllerImage,
      controller: applied.controller,
    };
  }

  const proof = reconciled
    ? verifyReconciledRestoration(binding, artifacts, applied, restored)
    : verifyRestoration(binding, artifacts, applied, restored);
  const marker = artifacts.beforePod.applyId;
  const { version, appVersion, values } = reviewedBaseline ?? {};
  const { chart, app_version: baselineAppVersion } = proof.expectedRestoredRelease;
  const annotations = values?.controller?.annotations;
  if (
    !(marker === null || (typeof marker === "string" && applyId.test(marker))) ||
    restored.controller.applyId !== marker ||
    typeof version !== "string" ||
    !version ||
    chart !== `ingress-nginx-${version}` ||
    appVersion !== baselineAppVersion ||
    !values ||
    Object.getPrototypeOf(values) !== Object.prototype ||
    (marker === null ? Object.hasOwn(annotations ?? {}, markerKey) : annotations?.[markerKey] !== marker)
  ) {
    throw new Error();
  }
  return {
    transition: {
      kind: "restore",
      source,
      revision: proof.restoredRevision,
      baselineRevision: proof.targetRevision,
      applyId: marker,
      payloadDigest: restored.currentPayloadDigest,
      manifestDigest: restored.controller.manifestComparableDigest,
    },
    baseline: { version, appVersion, values },
    image: restored.controller.declaredImage,
    controller: restored.controller,
  };
}

function requiredReleases(environment, ingress) {
  const { ingressNginx, certManager, clusterIssuers, argoRollouts } = pinned;
  const pins = [ingressNginx, certManager, clusterIssuers, ...(environment === "production" ? [argoRollouts] : [])];
  const commands = planClusterAddons({ environment })
    .map(({ command }) => command)
    .filter(([tool, verb]) => tool === "helm" && verb === "upgrade")
    .map((command) => ({ command, ...readDoksHelmUpgrade(command) }));
  if (commands.length !== Object.keys(pinned).length) throw new Error();
  const transition = ingress?.transition;
  return pins.map((pin) => {
    const { releaseName: release, namespace } = pin;
    const chart = release;
    const common = { release, namespace, chart };
    if (pin === ingressNginx && ingress?.baseline) {
      return { ...common, ...ingress.baseline, revision: transition.revision, transition };
    }

    const matches = commands.filter((upgrade) => upgrade.release === release);
    const [{ command, reference } = {}] = matches;
    if (matches.length !== 1 || reference !== (pin.chartPath ?? pin.chart)) throw new Error();
    const flagValues = (flag) => command.flatMap((arg, i) => (arg === flag ? [command[i + 1]] : []));
    const ns = flagValues("--namespace");
    const versions = flagValues("--version");
    if (
      ns.length !== 1 ||
      ns[0] !== namespace ||
      (pin.version ? versions.length !== 1 || versions[0] !== pin.version : versions.length !== 0)
    ) {
      throw new Error();
    }
    let { version, appVersion, sha256: expectedArtifactSha256 } = pin;
    if (pin === certManager) {
      if (version !== certManagerAppVersion) throw new Error();
      appVersion = certManagerAppVersion;
      expectedArtifactSha256 = certManagerArchiveSha256;
    } else if (pin === clusterIssuers) {
      const metadata = parseDocument(readFileSync(path.join(pin.chartPath, "Chart.yaml"), "utf8"));
      if (metadata.errors.length || metadata.get("name") !== chart) throw new Error();
      version = metadata.get("version");
      appVersion = metadata.get("appVersion");
    }
    const ingressApply = pin === ingressNginx && ingress;
    const material = ingressApply
      ? [
          ...command,
          "--set-string",
          `controller.annotations.chasesets\\.com/ingress-apply-id=${ingress.transition.applyId}`,
        ]
      : command;
    return {
      ...common,
      version,
      appVersion,
      localChart: { reference, release, namespace, archiveSha256: expectedArtifactSha256 },
      ...(ingressApply && { revision: transition.revision, transition }),
      renderArgs: planDoksValuesRender(material, clusterIssuers.chartPath),
    };
  });
}

function objectArgs(kubeContext, kind, name, namespace) {
  return [
    "get",
    kind,
    name,
    `--context=${kubeContext}`,
    "--request-timeout=15s",
    "--output=json",
    ...(namespace ? ["--namespace", namespace] : []),
  ];
}

async function readObject(readKubectl, kubeContext, kind, name, namespace) {
  try {
    const raw = await readKubectl(objectArgs(kubeContext, kind, name, namespace));
    const resource = typeof raw === "string" ? JSON.parse(raw) : null;
    if (resource && typeof resource === "object" && !Array.isArray(resource)) return resource;
  } catch {
    // Provider errors can contain values that do not belong in evidence.
  }
  return null;
}

async function readCluster(options) {
  const target = await readObject(options.readKubectl, options.kubeContext, "namespace", "kube-system");
  if (!target) return unavailable("target", "cluster-identity-unavailable");
  if (
    target.apiVersion !== "v1" ||
    target.kind !== "Namespace" ||
    target.metadata?.name !== "kube-system" ||
    target.metadata.uid !== options.clusterUID ||
    target.metadata.deletionTimestamp != null ||
    target.status?.phase !== "Active"
  )
    return unavailable("target", "cluster-identity-mismatch");
  return null;
}

async function readHelmController({ readKubectl, kubeContext }, expected) {
  const { name, namespace, release } = expected;
  const object = await readObject(readKubectl, kubeContext, deploymentKind, name, namespace);
  if (!object) return unavailable(name, "deployment-read-unavailable");
  let reason;
  if (!helmOwns(object, release, namespace)) reason = "deployment-ownership-mismatch";
  else if (expected.capture && object.metadata.uid !== expected.capture.deploymentUID) {
    reason = "deployment-identity-mismatch";
  } else if (
    expected.marker !== undefined &&
    (expected.marker === null
      ? Object.hasOwn(object.metadata.annotations, markerKey)
      : object.metadata.annotations[markerKey] !== expected.marker)
  )
    reason = "deployment-apply-mismatch";
  else reason = deploymentReadback(object, expected);
  if (!reason && expected.capture) {
    if (object.metadata.annotations["deployment.kubernetes.io/revision"] !== String(expected.capture.revision)) {
      reason = "deployment-rollout-mismatch";
    } else {
      try {
        // A policy-only change can keep the same rollout revision and Pod template.
        const { digest, rolloutPolicy } = ingressManifestReceipt(
          JSON.stringify({
            apiVersion: object.apiVersion,
            kind: object.kind,
            metadata: { name, namespace },
            spec: object.spec,
          }),
          undefined,
          true,
        );
        if (digest !== expected.capture.manifestComparableDigest) reason = "deployment-template-mismatch";
        else if (!isDeepStrictEqual(rolloutPolicy, expected.capture.rolloutPolicy))
          reason = "deployment-rollout-policy-mismatch";
      } catch {
        reason = "deployment-template-mismatch";
      }
    }
  }
  if (reason) return { status: "drift", check: name, reason };
  return null;
}

// Construct once from independently established connection material, not the
// request. The host owns the immutable kubeconfig snapshot and an isolated
// runner (no ambient kube target or Helm storage overrides). Both tools get
// exactly the same explicit snapshot. They cannot be combined per request.
export function createDoksAddonMaintenanceReadback({
  kubeContext,
  clusterUID,
  kubeconfig,
  run,
  renderHelm,
  certManagerArchive,
  readLocalChart = createDoksLocalChartReader({ certManagerArchive, renderHelm }),
}) {
  if (
    typeof kubeContext !== "string" ||
    !/^[a-z0-9][a-z0-9._:-]{0,252}$/iu.test(kubeContext ?? "") ||
    typeof clusterUID !== "string" ||
    !uid.test(clusterUID ?? "") ||
    typeof kubeconfig !== "string" ||
    !path.isAbsolute(kubeconfig) ||
    /^[\\/]{2}/u.test(kubeconfig) ||
    ![run, renderHelm, readLocalChart].every((read) => typeof read === "function")
  )
    throw new Error("Invalid DOKS maintenance read connection.");
  const connection = Object.freeze({ kubeContext, clusterUID, kubeconfig });
  return (input) => verifyDoksAddonMaintenanceReadback(input, connection, run, renderHelm, readLocalChart);
}

// Success is a redacted snapshot candidate, never a release or apply approval.
async function verifyDoksAddonMaintenanceReadback(input = {}, connection, run, renderHelm, readLocalChart) {
  const { environment, argoRolloutsEnabled, stagingIngress } = input;
  const { kubeContext, clusterUID, kubeconfig } = connection;
  if (
    !["staging", "production"].includes(environment) ||
    typeof argoRolloutsEnabled !== "boolean" ||
    input.kubeContext !== kubeContext ||
    input.clusterUID !== clusterUID ||
    ["readHelm", "readKubectl", "kubeconfig", "run", "renderHelm", "readLocalChart"].some((key) =>
      Object.hasOwn(input, key),
    ) ||
    (environment === "production" && stagingIngress !== undefined)
  )
    return unavailable("target", "invalid-maintenance-target");
  let ingress;
  if (environment === "staging") {
    try {
      ingress = stagingExpectation(structuredClone(stagingIngress), kubeContext, clusterUID);
    } catch {
      return unavailable("ingress-nginx", "staging-transition-unverified");
    }
  }
  let required;
  try {
    required = requiredReleases(environment, ingress);
  } catch {
    return unavailable("helm", "unsupported-maintenance-values-plan");
  }

  const signal = AbortSignal.timeout(120_000);
  const bounded =
    (read, maxBuffer = maxOutputBytes) =>
    async (args) => {
      signal.throwIfAborted();
      const commandSignal = AbortSignal.any([signal, AbortSignal.timeout(20_000)]);
      const output = await read(args, { signal: commandSignal, maxBuffer });
      commandSignal.throwIfAborted();
      return output;
    };
  const output = (read) =>
    bounded(async (args, limits) => {
      const result = await read(args, limits);
      if (typeof result !== "string" || Buffer.byteLength(result) > limits.maxBuffer) throw new Error();
      return result;
    });
  const remote = (tool) => output((args, limits) => run(tool, [...args, `--kubeconfig=${kubeconfig}`], limits));
  const options = { environment, argoRolloutsEnabled, kubeContext, clusterUID, readKubectl: remote("kubectl") };
  const helmRead = remote("helm");
  const readSecret = (name, namespace) => options.readKubectl(objectArgs(kubeContext, "secret", name, namespace));
  const render = output(renderHelm);
  const chartDigest = bounded(readLocalChart, maxLocalChartOutputBytes);
  const clusterFailure = await readCluster(options);
  if (clusterFailure) return clusterFailure;
  const releases = [];
  let ingressReplicas = ingress?.controller.replicas;
  for (const { renderArgs, localChart, ...expected } of required) {
    const { release, namespace } = expected;
    if (renderArgs) {
      try {
        expected.values = decodeDoksValuesRender(await render(renderArgs));
      } catch {
        return unavailable(release, "expected-values-unavailable");
      }
    }
    if (localChart) {
      try {
        expected.chartDigest = await chartDigest(localChart);
        if (typeof expected.chartDigest !== "string" || !/^[0-9a-f]{64}$/u.test(expected.chartDigest))
          throw new Error();
      } catch {
        return unavailable(release, "reviewed-chart-unavailable");
      }
    }
    if (release === "ingress-nginx" && ingressReplicas === undefined) {
      ingressReplicas = expected.values?.controller?.replicaCount;
      if (!Number.isSafeInteger(ingressReplicas) || ingressReplicas < 1) {
        return unavailable(release, "expected-replica-count-unavailable");
      }
    }
    const result = await verifyDoksHelmRelease({ kubeContext, expected, readHelm: helmRead, readSecret });
    if (result.status !== "verified") return { ...result, check: release };
    releases.push({
      release,
      namespace,
      revision: result.revision,
      deployedAt: result.deployedAt,
      ...(localChart?.archiveSha256 && { expectedArtifactSha256: localChart.archiveSha256 }),
    });
  }
  const controllers = [
    {
      name: ingressName,
      namespace: "ingress-nginx",
      release: "ingress-nginx",
      container: "controller",
      image: ingress?.image ?? pinned.ingressNginx.controllerImage,
      marker: ingress ? ingress.transition.applyId : null,
      replicas: ingressReplicas,
      capture: ingress?.controller,
    },
    ...certManagerDeployments.map(([name, container]) => ({
      name,
      container,
      namespace: "cert-manager",
      release: "cert-manager",
      replicas: 1,
      image: `quay.io/jetstack/${container}:${certManagerAppVersion}`,
    })),
    ...(environment === "production"
      ? [
          {
            name: "argo-rollouts",
            namespace: "argo-rollouts",
            release: "argo-rollouts",
            container: "argo-rollouts",
            replicas: 2,
            image: `quay.io/argoproj/argo-rollouts:${pinned.argoRollouts.appVersion}`,
          },
        ]
      : []),
  ];
  for (const controller of controllers) {
    const failed = await readHelmController(options, controller);
    if (failed) return failed;
  }
  const direct = await verifyDoksDirectAddons(options);
  if (!["verified", "not-required"].includes(direct.status)) return { ...direct, check: "direct-controller" };
  const closingClusterFailure = await readCluster(options);
  if (closingClusterFailure) return closingClusterFailure;

  return {
    status: "verified",
    environment,
    clusterUID,
    releases,
    direct,
    ...(ingress && { stagingIngress: ingress.transition }),
  };
}
