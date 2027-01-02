#!/usr/bin/env node
import process from "node:process";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const chartDir = path.join(scriptDir, "..", "infrastructure", "helm", "doks-ingress");
const chartYamlPath = path.join(chartDir, "Chart.yaml");

function chartVersionParseError(message) {
  const error = new Error(`DOKS_INGRESS_CHART_VERSION_UNPARSABLE: ${message}`);
  error.code = "DOKS_INGRESS_CHART_VERSION_UNPARSABLE";
  return error;
}

function parseQuotedChartVersion(rawValue) {
  const quote = rawValue[0];
  let closingIndex = -1;
  for (let index = 1; index < rawValue.length; index += 1) {
    if (rawValue[index] !== quote) continue;
    if (quote === "'" && rawValue[index + 1] === "'") {
      index += 1;
      continue;
    }
    if (quote === '"' && rawValue[index - 1] === "\\") continue;
    closingIndex = index;
    break;
  }
  if (closingIndex === -1) {
    throw chartVersionParseError("the top-level version scalar has an unterminated quote.");
  }

  const remainder = rawValue.slice(closingIndex + 1).trim();
  if (remainder && !remainder.startsWith("#")) {
    throw chartVersionParseError("the top-level version scalar has content after its closing quote.");
  }
  return rawValue.slice(1, closingIndex);
}

export function parseDoksIngressChartVersion(source) {
  const matches = String(source)
    .split(/\r?\n/)
    .filter((line) => line.startsWith("version:"));
  if (matches.length !== 1) {
    throw chartVersionParseError(`expected exactly one top-level version key, but found ${matches.length}.`);
  }

  const rawValue = matches[0].slice("version:".length).trim();
  const value =
    rawValue.startsWith("'") || rawValue.startsWith('"')
      ? parseQuotedChartVersion(rawValue)
      : rawValue.split("#", 1)[0].trim();
  if (!value) {
    throw chartVersionParseError("the top-level version scalar is empty.");
  }
  return value;
}

export function readDoksIngressChartVersion(chartPath = chartYamlPath) {
  return parseDoksIngressChartVersion(readFileSync(chartPath, "utf8"));
}

// Pinned upstream releases. Bump deliberately with an operator note; the DOKS
// cutover proves ingress and cert issuance against these exact versions.
const ingressNginxVersion = "4.15.1";
const argoRolloutsVersion = "2.41.0";
export const pinned = {
  ingressNginx: {
    releaseName: "ingress-nginx",
    chartPath: path.join(chartDir, "..", "vendor", "ingress-nginx", `ingress-nginx-${ingressNginxVersion}.tgz`),
    version: ingressNginxVersion,
    appVersion: "1.15.1",
    controllerImage:
      "registry.k8s.io/ingress-nginx/controller:v1.15.1@sha256:594ceea76b01c592858f803f9ff4d2cb40542cae2060410b2c95f75907d659e1",
    sha256: "3eff0bd18151d6e6b1c441463410571443dda1ac78292cb189346628de784f0c",
    namespace: "ingress-nginx",
    valuesFile: path.join(chartDir, "ingress-nginx-values.yaml"),
  },
  certManager: {
    releaseName: "cert-manager",
    repoName: "jetstack",
    repoUrl: "https://charts.jetstack.io",
    chart: "jetstack/cert-manager",
    version: "v1.16.2",
    namespace: "cert-manager",
    valuesFile: path.join(chartDir, "cert-manager-values.yaml"),
  },
  argoRollouts: {
    releaseName: "argo-rollouts",
    chartPath: path.join(chartDir, "..", "vendor", "argo-rollouts", `argo-rollouts-${argoRolloutsVersion}.tgz`),
    version: argoRolloutsVersion,
    sha256: "ff53d617efb369cd07acc595309e7fa73a602576375e0a52a78dab1e2d970df5",
    appVersion: "v1.9.0",
    namespace: "argo-rollouts",
    valuesFile: path.join(chartDir, "argo-rollouts-values.yaml"),
  },
  clusterIssuers: {
    releaseName: "chase-sets-doks-ingress",
    // The ACME account keys and issued certificate Secrets live in cert-manager's
    // namespace, so the ClusterIssuer release rides in the same namespace.
    namespace: "cert-manager",
    chartPath: chartDir,
  },
};

const supportedEnvironments = new Set(["staging", "production"]);
const supportedComponents = new Set(["ingress-nginx"]);
const ingressInstallStep = "install ingress-nginx controller and DigitalOcean load balancer";

// Only staging hosts previews, while production needs DNS-01 for the
// pre-cutover live-host certificate. Both clusters therefore receive the
// namespaced DNS token Secret, but each ClusterIssuer solver is constrained
// to the one zone it owns for this purpose.
const previewEnvironment = "staging";
export const doksDnsTokenSecretName = "digitalocean-dns-token";
export const doksDnsTokenSecretKey = "access-token";
export const doksDnsTokenSecretNamespace = "cert-manager";

export function loadBalancerName(environment) {
  return `chase-sets-${environment}-doks-ingress`;
}

// Pure planner: returns the ordered helm steps so a dry run and the tests can
// assert the exact commands without a live cluster.
export function planClusterAddons(options = {}) {
  const environment = options.environment ?? "staging";
  const component = options.component;
  if (!supportedEnvironments.has(environment)) {
    throw new Error(`environment must be one of ${[...supportedEnvironments].join(", ")}.`);
  }
  if (component !== undefined && !supportedComponents.has(component)) {
    throw new Error(`component must be one of ${[...supportedComponents].join(", ")}.`);
  }
  const existingIngressOnly = options.existingIngressOnly === true;
  if (existingIngressOnly && (environment !== "staging" || component !== "ingress-nginx")) {
    throw new Error("--existing-ingress-only requires staging and --component ingress-nginx.");
  }
  const ingressApplyId = options.ingressApplyId;
  if (
    ingressApplyId !== undefined &&
    (!existingIngressOnly ||
      typeof ingressApplyId !== "string" ||
      !/^staging-ingress-[1-9]\d*-[1-9]\d*$/.test(ingressApplyId))
  ) {
    throw new Error("--ingress-apply-id requires --existing-ingress-only and a staging run and attempt ID.");
  }
  const existingArgoOnly = environment === "production";

  const installTimeout = options.installTimeout ?? "10m";
  const issuerTimeout = options.issuerTimeout ?? "5m";
  const lbName = loadBalancerName(environment);
  const dns01Zone = environment === "production" ? "chasesets.com" : "preview.chasesets.com";
  const lbAnnotationKey = "controller.service.annotations.service\\.beta\\.kubernetes\\.io/do-loadbalancer-name";

  const steps = [
    {
      name: "add cert-manager repo",
      command: ["helm", "repo", "add", pinned.certManager.repoName, pinned.certManager.repoUrl, "--force-update"],
    },
    {
      name: "refresh repos",
      command: ["helm", "repo", "update", pinned.certManager.repoName],
    },
    {
      name: ingressInstallStep,
      command: [
        "helm",
        "upgrade",
        ...(existingIngressOnly ? [] : ["--install"]),
        pinned.ingressNginx.releaseName,
        pinned.ingressNginx.chartPath,
        "--version",
        pinned.ingressNginx.version,
        "--namespace",
        pinned.ingressNginx.namespace,
        ...(existingIngressOnly ? [] : ["--create-namespace"]),
        "--values",
        pinned.ingressNginx.valuesFile,
        "--set",
        "defaultBackend.enabled=true",
        "--set-string",
        `${lbAnnotationKey}=${lbName}`,
        ...(ingressApplyId === undefined
          ? []
          : ["--set-string", `controller.annotations.chasesets\\.com/ingress-apply-id=${ingressApplyId}`]),
        "--atomic",
        "--wait",
        "--timeout",
        installTimeout,
      ],
    },
    {
      name: "install cert-manager",
      command: [
        "helm",
        "upgrade",
        "--install",
        pinned.certManager.releaseName,
        pinned.certManager.chart,
        "--version",
        pinned.certManager.version,
        "--namespace",
        pinned.certManager.namespace,
        "--create-namespace",
        "--values",
        pinned.certManager.valuesFile,
        "--atomic",
        "--wait",
        "--timeout",
        installTimeout,
      ],
    },
    {
      name: `${existingArgoOnly ? "upgrade" : "install"} Argo Rollouts controller and CRDs`,
      command: [
        "helm",
        "upgrade",
        ...(existingArgoOnly ? [] : ["--install"]),
        pinned.argoRollouts.releaseName,
        pinned.argoRollouts.chartPath,
        "--version",
        pinned.argoRollouts.version,
        "--namespace",
        pinned.argoRollouts.namespace,
        ...(existingArgoOnly ? [] : ["--create-namespace"]),
        "--values",
        pinned.argoRollouts.valuesFile,
        "--atomic",
        "--wait",
        "--timeout",
        installTimeout,
      ],
    },
    {
      name: "install ACME cluster issuers",
      command: [
        "helm",
        "upgrade",
        "--install",
        pinned.clusterIssuers.releaseName,
        pinned.clusterIssuers.chartPath,
        "--namespace",
        pinned.clusterIssuers.namespace,
        "--atomic",
        "--wait",
        "--timeout",
        issuerTimeout,
        "--set",
        "clusterIssuers.production.dns01.enabled=true",
        "--set-string",
        `clusterIssuers.production.dns01.dnsZones[0]=${dns01Zone}`,
        ...(environment === previewEnvironment ? ["--set", "previewWildcardCertificate.enabled=true"] : []),
      ],
    },
  ];

  if (component === "ingress-nginx") {
    return steps.filter((step) => step.name === ingressInstallStep);
  }

  return steps;
}

// Pure manifest builder: never printed or logged with a real token (the
// caller passes it straight to kubectl's stdin, never through a command-line
// argument), so it is safe to unit test without a live cluster or secret
// material.
export function buildDoksDnsTokenSecretManifest(token, environment = "staging") {
  if (!token || !String(token).trim()) {
    throw new Error(
      `DIGITALOCEAN_ACCESS_TOKEN is required to create the ${doksDnsTokenSecretName} secret that the DOKS ${environment} DNS-01 solver reads.`,
    );
  }

  return {
    apiVersion: "v1",
    kind: "Secret",
    metadata: {
      name: doksDnsTokenSecretName,
      namespace: doksDnsTokenSecretNamespace,
      labels: {
        "app.kubernetes.io/name": "chase-sets-doks-ingress",
        "app.kubernetes.io/component": `${environment}-dns01`,
        "app.kubernetes.io/managed-by": "doks-cluster-addons",
      },
    },
    type: "Opaque",
    data: {
      [doksDnsTokenSecretKey]: Buffer.from(String(token), "utf8").toString("base64"),
    },
  };
}

// Applies the manifest by piping it to `kubectl apply -f -` stdin so the
// token value never appears in a spawned command's argv (visible in process
// listings) or in this planner's --dry-run output. cert-manager's namespaced
// resource (this Secret) must exist in the `cert-manager` namespace the
// preceding "install cert-manager" step just created.
export function applyDoksDnsTokenSecret(options = {}) {
  const spawnImpl = options.spawn ?? spawn;
  const kubectlPath = options.kubectlPath ?? "kubectl";
  const manifest = buildDoksDnsTokenSecretManifest(options.token, options.environment);
  const input = `${JSON.stringify(manifest)}\n`;

  return new Promise((resolve, reject) => {
    const child = spawnImpl(kubectlPath, ["apply", "-f", "-"], {
      stdio: ["pipe", "inherit", "inherit"],
      windowsHide: true,
    });
    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0) {
        resolve({ name: manifest.metadata.name, namespace: manifest.metadata.namespace });
        return;
      }
      reject(new Error(`${kubectlPath} apply -f - exited with code ${code ?? "unknown"}.`));
    });
    child.stdin.end(input);
  });
}

function runStep(step, spawnImpl, captureOutput = false) {
  return new Promise((resolve, reject) => {
    const [command, ...args] = step.command;
    const child = spawnImpl(command, args, {
      stdio: captureOutput ? ["ignore", "pipe", "ignore"] : "inherit",
      ...(step.signal ? { signal: step.signal } : {}),
    });
    let output = "";
    if (captureOutput) {
      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (chunk) => (output += chunk));
    }
    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0) {
        resolve(output);
      } else {
        reject(new Error(`Step "${step.name}" failed with exit code ${code}.`));
      }
    });
  });
}

async function assertExistingProductionArgoRollouts(run) {
  const { releaseName, namespace, version, appVersion } = pinned.argoRollouts;
  const context = (
    await run({ name: "read production Kubernetes context", command: ["kubectl", "config", "current-context"] }, true)
  ).trim();
  if (!context || /[\r\n]/.test(context)) {
    throw new Error("DOKS_ARGO_CONTEXT_INVALID: Kubernetes current context must be a single nonempty name.");
  }

  const readJson = async (name, command) => {
    const output = await run({ name, command }, true);
    try {
      return JSON.parse(output);
    } catch {
      throw new Error(`DOKS_ARGO_PROBE_INVALID_JSON: ${name} did not return valid JSON.`);
    }
  };
  const release = await readJson("read existing Argo Rollouts Helm metadata", [
    "helm",
    "get",
    "metadata",
    releaseName,
    "--namespace",
    namespace,
    "--kube-context",
    context,
    "--output",
    "json",
  ]);
  if (
    release?.name !== releaseName ||
    release.namespace !== namespace ||
    release.chart !== "argo-rollouts" ||
    release.version !== version ||
    release.appVersion !== appVersion ||
    release.status !== "deployed" ||
    !Number.isSafeInteger(release.revision) ||
    release.revision < 1
  ) {
    throw new Error(
      `DOKS_ARGO_RELEASE_MISMATCH: expected deployed ${namespace}/${releaseName} chart ${version} (app ${appVersion}) with a positive Helm revision.`,
    );
  }

  const deployment = await readJson("read existing Argo Rollouts Deployment", [
    "kubectl",
    "get",
    "deployment",
    "argo-rollouts",
    "--namespace",
    namespace,
    "--context",
    context,
    "--output",
    "json",
  ]);
  const metadata = deployment?.metadata;
  if (
    deployment?.apiVersion !== "apps/v1" ||
    deployment.kind !== "Deployment" ||
    metadata?.name !== "argo-rollouts" ||
    metadata.namespace !== namespace ||
    metadata.labels?.["app.kubernetes.io/managed-by"] !== "Helm" ||
    metadata.annotations?.["meta.helm.sh/release-name"] !== releaseName ||
    metadata.annotations?.["meta.helm.sh/release-namespace"] !== namespace
  ) {
    throw new Error(
      `DOKS_ARGO_OWNERSHIP_MISMATCH: expected Deployment ${namespace}/argo-rollouts owned by ${namespace}/${releaseName}.`,
    );
  }
  return context;
}

function parseArgs(argv) {
  const options = { environment: "staging", dryRun: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--environment") {
      const value = argv[++index];
      if (!value) {
        throw new Error("--environment requires a value.");
      }
      options.environment = value;
    } else if (arg === "--install-timeout") {
      options.installTimeout = argv[++index];
    } else if (arg === "--issuer-timeout") {
      options.issuerTimeout = argv[++index];
    } else if (arg === "--component") {
      options.component = argv[++index];
      if (!options.component) {
        throw new Error("--component requires a value.");
      }
    } else if (arg === "--existing-ingress-only") {
      options.existingIngressOnly = true;
    } else if (arg === "--ingress-apply-id") {
      options.ingressApplyId = argv[++index] ?? "";
    } else if (arg === "--dry-run") {
      options.dryRun = true;
    } else {
      throw new Error(
        "Usage: node ./scripts/doks-cluster-addons.mjs [--environment staging|production] [--component ingress-nginx] [--existing-ingress-only] [--ingress-apply-id <id>] [--install-timeout <duration>] [--issuer-timeout <duration>] [--dry-run]",
      );
    }
  }

  if (!supportedEnvironments.has(options.environment)) {
    throw new Error(`--environment must be one of ${[...supportedEnvironments].join(", ")}.`);
  }

  return options;
}

function assertArgoRolloutsChartArchive() {
  const { chartPath, version, sha256 } = pinned.argoRollouts;
  let archive;
  try {
    archive = readFileSync(chartPath);
  } catch {
    throw new Error(`DOKS_ARGO_CHART_UNREADABLE: argo-rollouts ${version} archive is unavailable.`);
  }
  if (createHash("sha256").update(archive).digest("hex") !== sha256) {
    throw new Error(`DOKS_ARGO_CHART_DIGEST_MISMATCH: argo-rollouts ${version} archive is not the pinned release.`);
  }
}

const addonInputsPrefix = "doks-addon-inputs sha256:";
const addonInstallKeptForMs = 24 * 60 * 60 * 1000;
const addonReadTimeoutMs = 30_000;

// The bytes of a file, or of every file under a directory by its path within it.
function pathDigests(target) {
  const files = [];
  const visit = (current) => {
    if (statSync(current).isDirectory()) {
      for (const name of readdirSync(current).sort()) visit(path.join(current, name));
    } else {
      const digest = createHash("sha256").update(readFileSync(current)).digest("hex");
      files.push([path.relative(target, current).split(path.sep).join("/"), digest]);
    }
  };
  visit(target);
  return files;
}

// What a release writes into each Helm revision it installs: the upgrade's arguments, with every local chart and
// values file replaced by the digests of its bytes. Helm keeps the text with the revision, so a later release can
// read whether what is installed came from the inputs it has.
export function addonInputsDescription(command) {
  const inputs = command.map((arg) => (path.isAbsolute(arg) ? pathDigests(arg) : arg));
  return `${addonInputsPrefix}${createHash("sha256").update(JSON.stringify(inputs)).digest("hex")}`;
}

// Says why the plan has to run. Says nothing only when the latest revision of every add-on is deployed, was
// installed by a release from these same inputs, and is under a day old: the first release after that installs
// again, which repairs whatever changed in the cluster meanwhile. A read that fails or takes too long is a reason.
async function addonInstallReason(upgrades, run, kubeContext, now) {
  const signal = AbortSignal.timeout(addonReadTimeoutMs);
  const reasons = await Promise.all(
    upgrades.map(async ({ command }) => {
      const release = command[command[2] === "--install" ? 3 : 2];
      const read = ["helm", "history", release, "--namespace", command[command.indexOf("--namespace") + 1]];
      read.push("--max", "1", "--output", "json", ...(kubeContext ? ["--kube-context", kubeContext] : []));
      try {
        const history = JSON.parse(await run({ name: `read ${release} Helm history`, command: read, signal }, true));
        const age = now - Date.parse(history[0].updated);
        if (history.length !== 1 || history[0].status !== "deployed") return `${release} is not deployed`;
        if (history[0].description !== addonInputsDescription(command)) return `${release} has other inputs`;
        return age >= 0 && age < addonInstallKeptForMs ? undefined : `${release} was not installed in the last day`;
      } catch {
        return `${release} could not be read`;
      }
    }),
  );
  return reasons.find((reason) => reason !== undefined);
}

export async function runClusterAddons(argv, { spawn: spawnImpl = spawn, env = process.env, now = Date.now } = {}) {
  const options = parseArgs(argv);
  const steps = planClusterAddons(options);

  const { chartPath, version, sha256 } = pinned.ingressNginx;
  let archive;
  try {
    archive = readFileSync(chartPath);
  } catch {
    throw new Error(`DOKS_INGRESS_CHART_UNREADABLE: ingress-nginx ${version} archive is unavailable.`);
  }
  if (createHash("sha256").update(archive).digest("hex") !== sha256) {
    throw new Error(`DOKS_INGRESS_CHART_DIGEST_MISMATCH: ingress-nginx ${version} archive is not the pinned release.`);
  }
  if (options.component === undefined) assertArgoRolloutsChartArchive();

  if (options.dryRun) {
    console.log(
      JSON.stringify(
        {
          environment: options.environment,
          loadBalancerName: loadBalancerName(options.environment),
          steps: steps.map((step) => ({ name: step.name, command: step.command.join(" ") })),
        },
        null,
        2,
      ),
    );
    return 0;
  }

  const run = (step, captureOutput) => runStep(step, spawnImpl, captureOutput);
  const productionContext =
    options.environment === "production" && options.component === undefined
      ? await assertExistingProductionArgoRollouts(run)
      : undefined;

  // A release asks through its environment, not with an argument: the workflow can run an older commit's copy of
  // this script, which would refuse an argument it does not know and ignores a variable.
  const skipUnchanged = env.DOKS_ADDONS_SKIP_UNCHANGED === "true" && options.existingIngressOnly !== true;
  const upgrades = steps.filter(({ command }) => command[1] === "upgrade");
  const reason = skipUnchanged ? await addonInstallReason(upgrades, run, productionContext, now()) : "asked";
  if (skipUnchanged) console.log(`==> ${reason ? `installing: ${reason}` : "every add-on is as installed"}`);

  for (const step of steps) {
    if (reason) {
      console.log(`==> ${step.name}`);
      const command = [...step.command];
      if (upgrades.includes(step)) {
        if (skipUnchanged) command.push("--description", addonInputsDescription(step.command));
        if (productionContext) command.push("--kube-context", productionContext);
      }
      await run({ ...step, command });
    }

    // The environment-scoped DNS-01 solver reads this Secret, so it must
    // exist before the next step installs the ClusterIssuer that references
    // it. The token is piped over stdin and never appears in argv or output.
    // It is applied even when nothing is installed, so that a rotated token reaches the cluster. Only the full
    // plan has this step: staging's release installs one component, and a workflow step of its own applies its token.
    if (step.name === "install cert-manager") {
      console.log(`==> apply ${options.environment} DNS-01 token secret`);
      const applied = await applyDoksDnsTokenSecret({
        token: env.DIGITALOCEAN_ACCESS_TOKEN,
        environment: options.environment,
        spawn: spawnImpl,
      });
      console.log(`Applied ${applied.name} secret in namespace ${applied.namespace}.`);
    }
  }

  console.log(`DOKS cluster ingress add-ons ${reason ? "installed" : "unchanged"} for ${options.environment}.`);
  return 0;
}

if (process.argv[1]?.endsWith("doks-cluster-addons.mjs")) {
  runClusterAddons(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code;
    },
    (error) => {
      console.error(error instanceof Error ? error.message : String(error));
      process.exitCode = 1;
    },
  );
}
