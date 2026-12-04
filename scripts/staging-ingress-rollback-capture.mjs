import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { isDeepStrictEqual as equal } from "node:util";
import { stagingIngressHelmReceipt, stagingIngressHelmSecretName } from "./staging-ingress-helm-payload.mjs";

const namespace = "ingress-nginx";
const deployment = "ingress-nginx-controller";
const labels = {
  "app.kubernetes.io/name": namespace,
  "app.kubernetes.io/instance": namespace,
  "app.kubernetes.io/component": "controller",
};
const selector = "app.kubernetes.io/instance=ingress-nginx,app.kubernetes.io/component=controller";
const uid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u;
const reducerDigests = {
  "staging-ingress-controller-receipt.jq": "57393e2654f070895785a1bb245a7d31c23482bc69ac60806ae03d5bfbd22e69",
  "staging-ingress-controller-template.mjs": "6c8ceefcdc0215a8d5c223e69a53639e92b64e8cc244020dd8c23fe3635f7ab8",
  "staging-ingress-load-balancer-receipt.jq": "6ad68e83e8f49c407f983cdc5b0054500e9c5d5531b039d268900bc6364a003b",
};

function requireMatch(valid) {
  if (!valid) throw new Error("unverified ingress capture");
}

function revision(value) {
  return Number.isSafeInteger(value) && value >= 1 && value <= 2_147_483_647;
}

export function captureIngressRollback({ context, clusterUID, currentRevision, baselineRevision, run, reduce }) {
  requireMatch(
    typeof context === "string" &&
      context.length <= 253 &&
      /^[a-z0-9._-]+$/iu.test(context) &&
      context.includes("chase-sets-staging") &&
      !/production/i.test(context) &&
      typeof clusterUID === "string" &&
      uid.test(clusterUID) &&
      revision(currentRevision) &&
      (baselineRevision === undefined || (revision(baselineRevision) && baselineRevision + 1 === currentRevision)),
  );
  const kube = (kind, name, extra = [], ns = namespace) =>
    run("kubectl", [
      "--context",
      context,
      "--namespace",
      ns,
      "get",
      kind,
      ...(name ? [name] : []),
      ...extra,
      "--request-timeout=15s",
      "--output",
      "json",
    ]);
  const checkCluster = () => {
    const resource = JSON.parse(kube("namespace", "kube-system", [], "kube-system"));
    requireMatch(
      resource.apiVersion === "v1" &&
        resource.kind === "Namespace" &&
        resource.metadata?.name === "kube-system" &&
        resource.metadata.uid === clusterUID &&
        resource.metadata.deletionTimestamp == null &&
        resource.status?.phase === "Active",
    );
  };
  const helm = (args) => run("helm", [...args, "--kube-context", context]);

  checkCluster();
  const version = helm(["version", "--template", "{{.Version}}"]).trim();
  requireMatch(/^v[34]\.[0-9]+\.[0-9]+(?:[+.-][a-z0-9.+-]+)?$/iu.test(version));
  const readHistory = () => {
    const inventory = JSON.parse(
      helm([
        "list",
        "--namespace",
        namespace,
        "--filter",
        "^ingress-nginx$",
        ...(version.startsWith("v3.") ? ["--all"] : []),
        "--output",
        "json",
      ]),
    );
    requireMatch(Array.isArray(inventory) && inventory.length === 1);
    const history = reduce(
      "history",
      helm(["history", namespace, "--namespace", namespace, "--max", "3", "--output", "json"]),
      inventory,
    );
    requireMatch(Array.isArray(history) && history.length >= 1 && history.at(-1).revision === currentRevision);
    return history;
  };
  const history = readHistory();
  const service = reduce("service", kube("service", deployment));
  const readPayload = (expected) =>
    stagingIngressHelmReceipt(kube("secret", stagingIngressHelmSecretName(expected)), expected, undefined, {
      supportsServerSideApply: version.startsWith("v4."),
    });
  const activePayload = readPayload(currentRevision);
  const baselinePayload = baselineRevision === undefined ? undefined : readPayload(baselineRevision);
  const controller = reduce("controller", [
    kube("deployment", deployment),
    kube("replicasets", null, ["--selector", selector]),
    kube("pods", null, ["--selector", selector]),
  ]);
  requireMatch(controller?.manifestComparableDigest === activePayload.digest);
  const closingHistory = readHistory();
  const closingService = reduce("service", kube("service", deployment));
  requireMatch(
    service &&
      equal(service, closingService) &&
      equal(history, closingHistory) &&
      equal(activePayload, readPayload(currentRevision)) &&
      (baselinePayload === undefined || equal(baselinePayload, readPayload(baselineRevision))),
  );
  checkCluster();
  return {
    context,
    clusterUID,
    history,
    controller,
    service,
    currentManifestDigest: activePayload.digest,
    currentPayloadDigest: activePayload.payloadDigest,
    ...(baselinePayload === undefined
      ? {}
      : {
          baselineManifestDigest: baselinePayload.digest,
          baselinePayloadDigest: baselinePayload.payloadDigest,
        }),
  };
}

export function exactReducers(repo, execute) {
  requireMatch(path.isAbsolute(repo));
  const files = Object.fromEntries(
    Object.entries(reducerDigests).map(([file, expected]) => {
      const resolved = path.join(repo, "scripts", file);
      requireMatch(createHash("sha256").update(readFileSync(resolved)).digest("hex") === expected);
      return [file, resolved];
    }),
  );
  const controller = files["staging-ingress-controller-receipt.jq"];
  const template = files["staging-ingress-controller-template.mjs"];
  const jq = (args, input) => JSON.parse(execute("jq", ["-esc", ...args], input));
  const jsonInput = (parts) => parts.join("\n");
  return (mode, input, inventory) => {
    if (mode === "history")
      return jq(
        ["--arg", "mode", "history", "--argjson", "inventory", JSON.stringify([inventory]), "-f", controller],
        input,
      );
    if (mode === "controller") {
      const [sample, replicas, pods] = input;
      const reduced = execute(process.execPath, [template, "live"], sample);
      return jq(
        ["--argjson", "selector", JSON.stringify(labels), "-f", controller],
        jsonInput([reduced, replicas, pods]),
      );
    }
    requireMatch(mode === "service");
    const selected = jq(
      [
        "--argjson",
        "selector",
        JSON.stringify(labels),
        "select(length == 1) | .[0] | select(.spec.selector == $selector)",
      ],
      input,
    );
    return jq(["-f", files["staging-ingress-load-balancer-receipt.jq"]], JSON.stringify(selected));
  };
}
