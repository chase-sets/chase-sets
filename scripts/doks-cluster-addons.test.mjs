import { EventEmitter } from "node:events";
import { spawn, spawnSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { devNull, tmpdir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { PassThrough } from "node:stream";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { parse as parseYaml } from "yaml";
import {
  applyAllowedNormalizedDeltas,
  assertDryRunMatchesGolden,
  assertGoldenProvenance,
  createDanglingCommit,
  dryRunEnvironments,
  emptyAllowedNormalizedDeltas,
  initializePlannerFixtureRepository,
  normalizeCheckoutRootOnly,
  normalizeDryRunOutput,
  originMainRef,
  readCommittedGoldens,
  repositoryGitInventory,
  runGit,
  runRealDryRun,
  withFixtureShallowBoundary,
  withTemporaryDirectory,
} from "./doks-cluster-addons-golden.test-helper.mjs";
import {
  addonInputsDescription,
  applyDoksDnsTokenSecret,
  buildDoksDnsTokenSecretManifest,
  doksDnsTokenSecretName,
  doksDnsTokenSecretNamespace,
  loadBalancerName,
  parseDoksIngressChartVersion,
  pinned,
  planClusterAddons,
  readDoksIngressChartVersion,
  runClusterAddons,
} from "./doks-cluster-addons.mjs";

// Nothing in this file may reach a real cluster. The script starts helm and kubectl through `spawn`, which is closed
// here for the whole file, so a test that forgets its fake fails instead of installing. A tool started any other way
// is given no cluster configuration.
vi.mock("node:child_process", async (importOriginal) => ({
  ...(await importOriginal()),
  spawn: () => {
    throw new Error("TEST_REACHED_REAL_SPAWN: pass a fake spawn.");
  },
}));
const kubeconfigBefore = process.env.KUBECONFIG;
process.env.KUBECONFIG = devNull;
afterAll(() => {
  if (kubeconfigBefore === undefined) delete process.env.KUBECONFIG;
  else process.env.KUBECONFIG = kubeconfigBefore;
});

describe("the tests of the DOKS add-on script", () => {
  it("cannot start a real process through the script's launcher, and see no cluster configuration", () => {
    expect(() => spawn(process.execPath, ["--version"])).toThrow("TEST_REACHED_REAL_SPAWN");
    expect(process.env.KUBECONFIG).toBe(devNull);
  });
});

const ingressNginxValues = readFileSync(
  resolve("infrastructure", "helm", "doks-ingress", "ingress-nginx-values.yaml"),
  "utf8",
);
const ingressNginxValuesDocument = parseYaml(ingressNginxValues);

const repositoryRoot = realpathSync(resolve("."));
const goldenProvenance = "dae5e288572b52a559654343ec229f3a988c4b07";
const historicalNonexistentProvenance = "93172b2173e40bdd0089c63a28b58cd86466a6b9";
const committedGoldens = readCommittedGoldens(repositoryRoot);
const movingMainRef = "refs/remotes/fixture/moving-main";
const plannerDeltas = [
  {
    name: "maintenance backend",
    decision: "Refs #10392: enable the ratified backend in staging and production",
    goldenFragment: "--values <repo>/infrastructure/helm/doks-ingress/ingress-nginx-values.yaml --set-string",
    currentFragment:
      "--values <repo>/infrastructure/helm/doks-ingress/ingress-nginx-values.yaml --set defaultBackend.enabled=true --set-string",
  },
  {
    name: "remove ingress-nginx repo registration",
    decision: "Refs #12238: use the unmodified, checksummed chart without a GitHub asset redirect during deployment",
    goldenFragment: [
      "    {",
      '      "name": "add ingress-nginx repo",',
      '      "command": "helm repo add ingress-nginx https://kubernetes.github.io/ingress-nginx --force-update"',
      "    },",
      "",
    ].join("\n"),
    currentFragment: "",
  },
  {
    name: "remove Argo repo registration",
    decision: "Refs #12238: use the same checksummed Argo chart without a release asset redirect",
    goldenFragment: [
      "    {",
      '      "name": "add Argo repo",',
      '      "command": "helm repo add argo https://argoproj.github.io/argo-helm --force-update"',
      "    },",
      "",
    ].join("\n"),
    currentFragment: "",
  },
  {
    name: "refresh only the remaining remote chart repos",
    decision: "Refs #12238: ingress-nginx and Argo Rollouts use local archives",
    goldenFragment: "helm repo update ingress-nginx jetstack argo",
    currentFragment: "helm repo update jetstack",
  },
  {
    name: "install the local ingress-nginx chart archive",
    decision: "Refs #12238: use the pinned final upstream chart without changing values or Helm flags",
    goldenFragment: "ingress-nginx/ingress-nginx --version 4.11.3",
    currentFragment: "<repo>/infrastructure/helm/vendor/ingress-nginx/ingress-nginx-4.15.1.tgz --version 4.15.1",
  },
  {
    name: "install the local Argo Rollouts chart archive",
    decision: "Refs #12238: pin Argo acquisition without changing chart version or Helm flags",
    goldenFragment: "argo/argo-rollouts --version 2.41.0",
    currentFragment: "<repo>/infrastructure/helm/vendor/argo-rollouts/argo-rollouts-2.41.0.tgz --version 2.41.0",
  },
];
const productionArgoDelta = {
  name: "upgrade only the existing production Argo Rollouts release",
  decision: "Production recovery permits no Argo release installation or namespace creation",
  goldenFragment: [
    '"name": "install Argo Rollouts controller and CRDs",',
    '      "command": "helm upgrade --install argo-rollouts <repo>/infrastructure/helm/vendor/argo-rollouts/argo-rollouts-2.41.0.tgz --version 2.41.0 --namespace argo-rollouts --create-namespace --values',
  ].join("\n"),
  currentFragment: [
    '"name": "upgrade Argo Rollouts controller and CRDs",',
    '      "command": "helm upgrade argo-rollouts <repo>/infrastructure/helm/vendor/argo-rollouts/argo-rollouts-2.41.0.tgz --version 2.41.0 --namespace argo-rollouts --values',
  ].join("\n"),
};

function isOutsideSourceCheckout(root) {
  const pathFromSource = relative(repositoryRoot, root);
  return isAbsolute(pathFromSource) || pathFromSource === ".." || pathFromSource.startsWith(`..${sep}`);
}

describe("doks cluster addons planner", () => {
  it("reads the local chart version through the shared parser", () => {
    const chartPath = resolve("infrastructure", "helm", "doks-ingress", "Chart.yaml");
    const chartSource = readFileSync(chartPath, "utf8");

    expect(readDoksIngressChartVersion()).toBe(parseDoksIngressChartVersion(chartSource));
  });

  it("reads an injected chart path without mutating the tracked chart", () => {
    const fixtureRoot = mkdtempSync(join(tmpdir(), "doks-ingress-chart-version-"));
    const fixturePath = join(fixtureRoot, "Chart.yaml");
    try {
      writeFileSync(fixturePath, "apiVersion: v2\nname: fixture\nversion: 9.8.7\n", "utf8");
      expect(readDoksIngressChartVersion(fixturePath)).toBe("9.8.7");
    } finally {
      rmSync(fixtureRoot, { recursive: true, force: true });
    }
  });

  it("parses only one unambiguous top-level Chart.yaml version scalar", () => {
    const accepted = [
      ["version: 1.2.3\n", "1.2.3"],
      ["version:   1.2.3   \n", "1.2.3"],
      ["version: '1.2.3'\n", "1.2.3"],
      ['version: "1.2.3"\n', "1.2.3"],
      ["version: 1.2.3 # release version\n", "1.2.3"],
      ['version: "1.2.3" # release version\n', "1.2.3"],
    ];
    for (const [source, expected] of accepted) {
      expect(parseDoksIngressChartVersion(source)).toBe(expected);
    }

    const rejected = [
      "name: fixture\n",
      "version:\n",
      "version: 1.2.3\nversion: 2.0.0\n",
      "metadata:\n  version: 1.2.3\n",
      "# version: 1.2.3\n",
    ];
    for (const source of rejected) {
      expect(() => parseDoksIngressChartVersion(source)).toThrow("DOKS_INGRESS_CHART_VERSION_UNPARSABLE");
    }
  });

  it("does not duplicate the current local chart version literal", () => {
    expect(readFileSync(resolve("scripts", "doks-cluster-addons.mjs"), "utf8")).not.toContain("0.1.0");
  });

  it("keeps every script import dependency-free and backed by Node built-ins", () => {
    const source = readFileSync(resolve("scripts", "doks-cluster-addons.mjs"), "utf8");
    const importSpecifiers = [...source.matchAll(/\bfrom\s+["']([^"']+)["']|^\s*import\s+["']([^"']+)["']/gm)].map(
      (match) => match[1] ?? match[2],
    );

    expect(importSpecifiers.length).toBeGreaterThan(0);
    expect(importSpecifiers.every((specifier) => specifier.startsWith("node:"))).toBe(true);
  });

  it("plans both pinned controllers, cert-manager, and issuers in order", () => {
    const steps = planClusterAddons({ environment: "staging" });
    expect(steps.map((step) => step.name)).toEqual([
      "add cert-manager repo",
      "refresh repos",
      "install ingress-nginx controller and DigitalOcean load balancer",
      "install cert-manager",
      "install Argo Rollouts controller and CRDs",
      "install ACME cluster issuers",
    ]);
  });

  it.each(dryRunEnvironments)("plans the unchanged Argo chart from the pinned local archive in %s", (environment) => {
    const steps = planClusterAddons({ environment });
    const refresh = steps.find((step) => step.name === "refresh repos");
    expect(refresh.command).toEqual(["helm", "repo", "update", "jetstack"]);
    const production = environment === "production";
    const argo = steps.find(
      (step) => step.name === `${production ? "upgrade" : "install"} Argo Rollouts controller and CRDs`,
    );
    expect(argo.command).toEqual([
      "helm",
      "upgrade",
      ...(production ? [] : ["--install"]),
      "argo-rollouts",
      pinned.argoRollouts.chartPath,
      "--version",
      "2.41.0",
      "--namespace",
      "argo-rollouts",
      ...(production ? [] : ["--create-namespace"]),
      "--values",
      pinned.argoRollouts.valuesFile,
      "--atomic",
      "--wait",
      "--timeout",
      "10m",
    ]);
  });

  it("uses only the local archive in the ingress-nginx-only selector", () => {
    const steps = planClusterAddons({ environment: "staging", component: "ingress-nginx" });

    expect(steps.map((step) => step.name)).toEqual(["install ingress-nginx controller and DigitalOcean load balancer"]);
    expect(steps[0].command.slice(0, 7)).toEqual([
      "helm",
      "upgrade",
      "--install",
      "ingress-nginx",
      pinned.ingressNginx.chartPath,
      "--version",
      "4.15.1",
    ]);
    expect(steps.map((step) => step.command.join(" ")).join(" ")).not.toMatch(/cert-manager|argo|issuer|access-token/i);
  });

  it.each([
    [false, "DOKS_INGRESS_CHART_UNREADABLE"],
    [true, "DOKS_INGRESS_CHART_DIGEST_MISMATCH"],
  ])("refuses before any Helm step if the ingress archive is unavailable or altered (%s)", (exists, error) => {
    withTemporaryDirectory("doks-ingress-archive-", (root) => {
      const script = join(root, "scripts", "doks-cluster-addons.mjs");
      mkdirSync(join(root, "scripts"));
      copyFileSync(resolve("scripts", "doks-cluster-addons.mjs"), script);
      if (exists) {
        const chartDir = join(root, "infrastructure", "helm", "vendor", "ingress-nginx");
        mkdirSync(chartDir, { recursive: true });
        writeFileSync(join(chartDir, "ingress-nginx-4.15.1.tgz"), "changed archive");
      }
      const result = spawnSync(
        process.execPath,
        ["--permission", `--allow-fs-read=${root}`, script, "--environment", "production"],
        {
          cwd: root,
          encoding: "utf8",
          env: { PATH: root, ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}) },
        },
      );
      expect(result.status).toBe(1);
      expect(result.stderr).toContain(error);
      expect(result.stdout).toBe("");
    });
  });

  it("rejects an unknown component instead of broadening the selector", () => {
    expect(() => planClusterAddons({ component: "all" })).toThrow("component must be one of ingress-nginx");
  });

  it("upgrades existing staging ingress without enabling release or namespace installation", () => {
    const [upgrade, ...otherSteps] = planClusterAddons({
      environment: "staging",
      component: "ingress-nginx",
      existingIngressOnly: true,
    });

    expect(otherSteps).toEqual([]);
    expect(upgrade.command.slice(0, 4)).toEqual(["helm", "upgrade", "ingress-nginx", pinned.ingressNginx.chartPath]);
    expect(upgrade.command).not.toContain("--install");
    expect(upgrade.command).not.toContain("--create-namespace");
    expect(upgrade.command).toContain("--atomic");
    for (const options of [{ environment: "staging" }, { environment: "production", component: "ingress-nginx" }]) {
      expect(() => planClusterAddons({ ...options, existingIngressOnly: true })).toThrow(
        "--existing-ingress-only requires staging and --component ingress-nginx.",
      );
    }
  });

  it("sets the apply ID only on the existing staging controller Deployment", () => {
    const options = { environment: "staging", component: "ingress-nginx", existingIngressOnly: true };
    const applyId = "staging-ingress-900000001-1";
    const [upgrade] = planClusterAddons({ ...options, ingressApplyId: applyId });
    const value = `controller.annotations.chasesets\\.com/ingress-apply-id=${applyId}`;
    expect(upgrade.command[upgrade.command.indexOf(value) - 1]).toBe("--set-string");
    expect(upgrade.command.filter((part) => part.includes(applyId))).toEqual([value]);
    for (const invalid of [
      { ...options, existingIngressOnly: false, ingressApplyId: applyId },
      { ...options, ingressApplyId: `${applyId},controller.replicaCount=0` },
      { ...options, ingressApplyId: "" },
    ]) {
      expect(() => planClusterAddons(invalid)).toThrow("--ingress-apply-id requires");
    }
  });

  it.each([
    [false, "DOKS_ARGO_CHART_UNREADABLE"],
    [true, "DOKS_ARGO_CHART_DIGEST_MISMATCH"],
  ])("refuses the full plan before Helm but retains the ingress-only rehearsal (%s)", (exists, error) => {
    withTemporaryDirectory("doks-argo-archive-", (root) => {
      const script = join(root, "scripts", "doks-cluster-addons.mjs");
      const localVendor = join(root, "infrastructure", "helm", "vendor");
      mkdirSync(join(root, "scripts"));
      copyFileSync(resolve("scripts", "doks-cluster-addons.mjs"), script);
      const ingressDir = join(localVendor, "ingress-nginx");
      mkdirSync(ingressDir, { recursive: true });
      copyFileSync(pinned.ingressNginx.chartPath, join(ingressDir, "ingress-nginx-4.15.1.tgz"));
      if (exists) {
        const argoDir = join(localVendor, "argo-rollouts");
        mkdirSync(argoDir, { recursive: true });
        writeFileSync(join(argoDir, "argo-rollouts-2.41.0.tgz"), "changed archive");
      }
      const run = (args) =>
        spawnSync(process.execPath, ["--permission", `--allow-fs-read=${root}`, script, ...args], {
          cwd: root,
          encoding: "utf8",
          env: {
            PATH: root,
            ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
          },
        });
      const full = run(["--environment", "production"]);
      expect(full.status).toBe(1);
      expect(full.stderr).toContain(error);
      expect(full.stdout).toBe("");
      const isolated = run(["--environment", "staging", "--component", "ingress-nginx", "--dry-run"]);
      expect(isolated.status).toBe(0);
      expect(JSON.parse(isolated.stdout).steps.map((step) => step.name)).toEqual([
        "install ingress-nginx controller and DigitalOcean load balancer",
      ]);
    });
  });

  it.each([undefined, "ingress-nginx"])("enables maintenance in both environments (component=%s)", (component) => {
    expect(ingressNginxValuesDocument.defaultBackend.enabled).toBe(false);
    for (const environment of dryRunEnvironments) {
      const ingress = planClusterAddons({ environment, component }).find((step) =>
        step.name.startsWith("install ingress-nginx"),
      );
      expect(ingress.command.filter((token) => token.startsWith("defaultBackend."))).toEqual([
        "defaultBackend.enabled=true",
      ]);
    }
  });

  it("preserves main's shared ingress values with the backend opt-in at the planner", () => {
    const mainValues = parseYaml(
      runGit(["show", `${originMainRef}:infrastructure/helm/doks-ingress/ingress-nginx-values.yaml`], repositoryRoot),
    );
    const { defaultBackend, ...sharedValues } = ingressNginxValuesDocument;
    const { defaultBackend: mainDefaultBackend, ...mainSharedValues } = mainValues;
    expect(sharedValues).toEqual(mainSharedValues);
    expect(defaultBackend.enabled).toBe(false);
    expect(mainDefaultBackend?.enabled ?? false).toBe(false);
  });

  it("disables ingress-nginx trust in client forwarded headers and forbids copy snippets", () => {
    expect(ingressNginxValuesDocument.controller.config["use-forwarded-headers"]).toBe("false");
    expect(ingressNginxValues).toContain('use-forwarded-headers: "false"');
    expect(ingressNginxValues).not.toMatch(
      /compute-full-forwarded-for|proxy-set-headers|[\w-]+-snippet:[\s\S]*\$http_x_forwarded/,
    );
  });

  it("keeps staging and production ingress error logging discarded", () => {
    const staging = planClusterAddons({ environment: "staging" }).find((step) =>
      step.name.startsWith("install ingress-nginx"),
    );
    const production = planClusterAddons({ environment: "production" }).find((step) =>
      step.name.startsWith("install ingress-nginx"),
    );

    expect(staging.command).not.toContain("controller.config.error-log-path=/dev/stderr");
    expect(staging.command).not.toContain("controller.config.error-log-level=error");
    expect(production.command).not.toContain("controller.config.error-log-path=/dev/stderr");
    expect(production.command).not.toContain("controller.config.error-log-level=error");
    expect(production.command).toEqual(
      expect.arrayContaining([
        "--set-string",
        "controller.service.annotations.service\\.beta\\.kubernetes\\.io/do-loadbalancer-name=chase-sets-production-doks-ingress",
      ]),
    );
  });

  it("pins a query-free access format and discarded error log", () => {
    const config = ingressNginxValuesDocument.controller.config;
    const format = config["log-format-upstream"];
    const tokens = [...format.matchAll(/\$[a-z_]+/g)].map(([token]) => token);
    expect(tokens).toEqual(
      expect.arrayContaining([
        "$remote_addr",
        "$remote_user",
        "$time_local",
        "$request_method",
        "$uri",
        "$server_protocol",
        "$status",
        "$body_bytes_sent",
        "$http_user_agent",
        "$request_length",
        "$request_time",
        "$proxy_upstream_name",
        "$proxy_alternative_upstream_name",
        "$upstream_addr",
        "$upstream_response_length",
        "$upstream_response_time",
        "$upstream_status",
        "$req_id",
      ]),
    );
    expect(tokens).not.toContain("$request");
    expect(format).not.toMatch(
      /\$(?:request_uri|args|query_string|is_args|arg_[a-z_]+|http_referer|http_x_original_uri)\b/,
    );
    expect(config["error-log-path"]).toBe("/dev/null");
  });

  it("captures ingress-nginx release drift before the staging policy upgrade", () => {
    const workflow = readFileSync(resolve(".github", "workflows", "platform-production.yml"), "utf8");
    const stepStart = workflow.indexOf("      - name: Apply staging ingress-nginx forwarded-header policy");
    const stepEnd = workflow.indexOf("\n      - name:", stepStart + 1);
    expect(stepStart).toBeGreaterThanOrEqual(0);
    expect(stepEnd).toBeGreaterThan(stepStart);

    const step = workflow.slice(stepStart, stepEnd);
    const metadataIndex = step.indexOf("helm get metadata ingress-nginx --namespace ingress-nginx");
    const valuesIndex = step.indexOf("helm get values ingress-nginx --namespace ingress-nginx --output yaml");
    const selectorIndex = step.indexOf(
      "node ./scripts/doks-cluster-addons.mjs --environment staging --component ingress-nginx",
    );

    expect(step).toContain("set -euo pipefail");
    expect(metadataIndex).toBeGreaterThanOrEqual(0);
    expect(valuesIndex).toBeGreaterThan(metadataIndex);
    expect(selectorIndex).toBeGreaterThan(valuesIndex);
    expect(step).not.toMatch(/^\s+env:/m);
    expect(step).not.toContain("DIGITALOCEAN_ACCESS_TOKEN");
  });

  it("installs cert-manager before the cluster issuers that need its CRDs", () => {
    const steps = planClusterAddons({ environment: "staging" });
    const certManagerIndex = steps.findIndex((step) => step.name === "install cert-manager");
    const issuerIndex = steps.findIndex((step) => step.name === "install ACME cluster issuers");
    expect(certManagerIndex).toBeGreaterThanOrEqual(0);
    expect(issuerIndex).toBeGreaterThan(certManagerIndex);
  });

  it("pins upstream chart versions", () => {
    const steps = planClusterAddons({ environment: "staging" });
    const ingress = steps.find((step) => step.name.startsWith("install ingress-nginx"));
    const certManager = steps.find((step) => step.name === "install cert-manager");
    const argoRollouts = steps.find((step) => step.name === "install Argo Rollouts controller and CRDs");
    expect(ingress.command).toContain(pinned.ingressNginx.version);
    expect(certManager.command).toContain(pinned.certManager.version);
    expect(argoRollouts.command).toContain(pinned.argoRollouts.version);
    expect(pinned.argoRollouts.appVersion).toBe("v1.9.0");
  });

  it("names the DigitalOcean load balancer per environment", () => {
    expect(loadBalancerName("staging")).toBe("chase-sets-staging-doks-ingress");
    expect(loadBalancerName("production")).toBe("chase-sets-production-doks-ingress");

    const staging = planClusterAddons({ environment: "staging" });
    const controller = staging.find((step) => step.name.startsWith("install ingress-nginx"));
    expect(controller.command.join(" ")).toContain("=chase-sets-staging-doks-ingress");

    const production = planClusterAddons({ environment: "production" });
    const productionController = production.find((step) => step.name.startsWith("install ingress-nginx"));
    expect(productionController.command.join(" ")).toContain("=chase-sets-production-doks-ingress");
  });

  it("pairs the DOKS REGIONAL_NETWORK load balancer with hostPort ingress targets", () => {
    // Live #4680 evidence showed the DOKS 1.36 CCM forces REGIONAL_NETWORK and
    // re-stamps the annotation within seconds. REGIONAL_NETWORK is same-port L4
    // passthrough, so controller pods must bind host :80/:443 for LB targets.
    expect(ingressNginxValues).toContain('service.beta.kubernetes.io/do-loadbalancer-type: "REGIONAL_NETWORK"');
    expect(ingressNginxValues).toMatch(/\n  hostPort:\n    enabled: true\n/);
    expect(ingressNginxValues).toContain("externalTrafficPolicy: Local");
    expect(ingressNginxValues).toContain("DOKS 1.36 CCM coerces this Service to REGIONAL_NETWORK");
  });

  it("keeps load balancer and ingress-nginx PROXY protocol disabled for REGIONAL_NETWORK", () => {
    expect(ingressNginxValues).not.toContain("service.beta.kubernetes.io/do-loadbalancer-enable-proxy-protocol");
    expect(ingressNginxValues).toContain('use-proxy-protocol: "false"');
    expect(ingressNginxValues).not.toContain('use-proxy-protocol: "true"');
  });

  it("installs every helm release atomically so a failed release rolls back", () => {
    const steps = planClusterAddons({ environment: "staging" });
    for (const step of steps.filter((entry) => entry.command.includes("upgrade"))) {
      expect(step.command).toContain("--atomic");
      expect(step.command).toContain("--wait");
    }
  });

  it("rejects unsupported environments", () => {
    expect(() => planClusterAddons({ environment: "preview" })).toThrow("environment must be one of");
  });

  // #4857: only the staging DOKS cluster hosts previews, so only a staging
  // install enables the shared *.preview.chasesets.com wildcard Certificate
  // (previewWildcardCertificate) on the ClusterIssuer release. Installing it
  // a second time onto production would double ACME issuance for no reader.
  it("enables the shared preview wildcard certificate only for the staging install", () => {
    const staging = planClusterAddons({ environment: "staging" });
    const stagingIssuers = staging.find((step) => step.name === "install ACME cluster issuers");
    expect(stagingIssuers.command).toEqual(
      expect.arrayContaining(["--set", "previewWildcardCertificate.enabled=true"]),
    );

    const production = planClusterAddons({ environment: "production" });
    const productionIssuers = production.find((step) => step.name === "install ACME cluster issuers");
    expect(productionIssuers.command).not.toContain("previewWildcardCertificate.enabled=true");
  });

  it("scopes the DNS-01 solver to previews on staging and the live zone on production", () => {
    const stagingIssuers = planClusterAddons({ environment: "staging" }).find(
      (step) => step.name === "install ACME cluster issuers",
    );
    const productionIssuers = planClusterAddons({ environment: "production" }).find(
      (step) => step.name === "install ACME cluster issuers",
    );

    expect(stagingIssuers.command).toEqual(
      expect.arrayContaining([
        "--set",
        "clusterIssuers.production.dns01.enabled=true",
        "--set-string",
        "clusterIssuers.production.dns01.dnsZones[0]=preview.chasesets.com",
      ]),
    );
    expect(productionIssuers.command).toEqual(
      expect.arrayContaining([
        "--set",
        "clusterIssuers.production.dns01.enabled=true",
        "--set-string",
        "clusterIssuers.production.dns01.dnsZones[0]=chasesets.com",
      ]),
    );
  });

  describe("DOKS DNS-01 token secret", () => {
    it("base64-encodes the token into an Opaque Secret in the cert-manager namespace", () => {
      const manifest = buildDoksDnsTokenSecretManifest("do_fake_token_value", "production");

      expect(manifest).toMatchObject({
        apiVersion: "v1",
        kind: "Secret",
        metadata: {
          name: doksDnsTokenSecretName,
          namespace: doksDnsTokenSecretNamespace,
          labels: { "app.kubernetes.io/component": "production-dns01" },
        },
        type: "Opaque",
      });
      expect(manifest.data["access-token"]).toBe(Buffer.from("do_fake_token_value", "utf8").toString("base64"));
      // The manifest never carries the raw token value in plaintext.
      expect(JSON.stringify(manifest)).not.toContain("do_fake_token_value");
    });

    it("refuses to build a secret manifest without a token instead of applying an empty credential", () => {
      expect(() => buildDoksDnsTokenSecretManifest("")).toThrow("DIGITALOCEAN_ACCESS_TOKEN is required");
      expect(() => buildDoksDnsTokenSecretManifest(undefined)).toThrow("DIGITALOCEAN_ACCESS_TOKEN is required");
      expect(() => buildDoksDnsTokenSecretManifest("   ")).toThrow("DIGITALOCEAN_ACCESS_TOKEN is required");
    });

    it("applies the secret by piping it to kubectl stdin, never as a command-line argument", async () => {
      const calls = [];
      const spawn = (command, args) => {
        const child = new EventEmitter();
        child.stdin = { end: (input) => calls.push({ command, args, input }) };
        queueMicrotask(() => child.emit("close", 0));
        return child;
      };

      const applied = await applyDoksDnsTokenSecret({ token: "do_fake_token_value", environment: "production", spawn });

      expect(applied).toEqual({ name: doksDnsTokenSecretName, namespace: doksDnsTokenSecretNamespace });
      expect(calls).toHaveLength(1);
      expect(calls[0].command).toBe("kubectl");
      expect(calls[0].args).toEqual(["apply", "-f", "-"]);
      expect(calls[0].args.join(" ")).not.toContain("do_fake_token_value");
      expect(JSON.parse(calls[0].input).data["access-token"]).toBe(
        Buffer.from("do_fake_token_value", "utf8").toString("base64"),
      );
    });
  });

  it("never prints a real token into --dry-run output (the token secret is applied outside the printed plan)", () => {
    // The dry-run path returns before any DIGITALOCEAN_ACCESS_TOKEN read, so
    // the printed step commands can never contain token material regardless
    // of what is set in the environment.
    const steps = planClusterAddons({ environment: "staging" });
    const serialized = JSON.stringify(steps.map((step) => ({ name: step.name, command: step.command.join(" ") })));
    expect(serialized).not.toContain("digitalocean-dns-token");
    expect(serialized.toLowerCase()).not.toContain("access-token");
  });
});

describe("production Argo Rollouts existing-release guard", () => {
  const context = "synthetic-production-context";
  const release = {
    name: "argo-rollouts",
    namespace: "argo-rollouts",
    chart: "argo-rollouts",
    version: "2.41.0",
    appVersion: "v1.9.0",
    revision: 27,
    status: "deployed",
  };
  const deployment = {
    apiVersion: "apps/v1",
    kind: "Deployment",
    metadata: {
      name: "argo-rollouts",
      namespace: "argo-rollouts",
      labels: { "app.kubernetes.io/managed-by": "Helm" },
      annotations: {
        "meta.helm.sh/release-name": "argo-rollouts",
        "meta.helm.sh/release-namespace": "argo-rollouts",
      },
    },
  };
  const probes = [
    ["kubectl", "config", "current-context"],
    [
      "helm",
      "get",
      "metadata",
      "argo-rollouts",
      "--namespace",
      "argo-rollouts",
      "--kube-context",
      context,
      "--output",
      "json",
    ],
    [
      "kubectl",
      "get",
      "deployment",
      "argo-rollouts",
      "--namespace",
      "argo-rollouts",
      "--context",
      context,
      "--output",
      "json",
    ],
  ];

  function recordRun(argv, override) {
    const calls = [];
    const outputs = [`${context}\n`, JSON.stringify(release), JSON.stringify(deployment)];
    const spawn = (command, args, { stdio }) => {
      const index = calls.length;
      calls.push([command, ...args]);
      const child = new EventEmitter();
      if (Array.isArray(stdio) && stdio[1] === "pipe") child.stdout = new PassThrough();
      child.stdin = { end() {} };
      queueMicrotask(() => {
        const [code, output] = override?.index === index ? override.response : [0, outputs[index]];
        child.stdout?.end(output);
        child.emit("close", code);
      });
      return child;
    };
    const result = runClusterAddons(argv, { spawn, env: { DIGITALOCEAN_ACCESS_TOKEN: "synthetic-argo-test-token" } });
    return { calls, result };
  }

  it("probes the established context before the first Helm write and upgrades only the existing Argo release", async () => {
    const { calls, result } = recordRun(["--environment", "production"]);
    await expect(result).resolves.toBe(0);
    expect(calls.slice(0, probes.length)).toEqual(probes);
    expect(calls[probes.length]).toEqual([
      "helm",
      "repo",
      "add",
      "jetstack",
      "https://charts.jetstack.io",
      "--force-update",
    ]);
    const upgrades = calls.filter((call) => call[0] === "helm" && call[1] === "upgrade");
    expect(upgrades.map((call) => call.slice(-2))).toEqual(Array(4).fill(["--kube-context", context]));
    expect(upgrades.filter((call) => call.includes("argo-rollouts"))).toEqual([
      [
        "helm",
        "upgrade",
        "argo-rollouts",
        pinned.argoRollouts.chartPath,
        "--version",
        "2.41.0",
        "--namespace",
        "argo-rollouts",
        "--values",
        pinned.argoRollouts.valuesFile,
        "--atomic",
        "--wait",
        "--timeout",
        "10m",
        "--kube-context",
        context,
      ],
    ]);
  });

  it.each([
    ["missing context", 0, [0, "\n"], "DOKS_ARGO_CONTEXT_INVALID"],
    ["ambiguous context output", 0, [0, "context-a\ncontext-b\n"], "DOKS_ARGO_CONTEXT_INVALID"],
    ["missing release", 1, [1, ""], 'Helm metadata" failed with exit code 1'],
    [
      "failed Helm probe with plausible stdout",
      1,
      [1, JSON.stringify(release)],
      'Helm metadata" failed with exit code 1',
    ],
    ["malformed Helm JSON", 1, [0, "{"], "DOKS_ARGO_PROBE_INVALID_JSON"],
    ["empty Helm record", 1, [0, "null"], "DOKS_ARGO_RELEASE_MISMATCH"],
    ...Object.entries({
      name: "other-release",
      namespace: "other-namespace",
      chart: "other-chart",
      version: "2.42.0",
      appVersion: "1.9.0",
      status: "pending-upgrade",
      revision: "27",
    }).map(([key, value]) => [
      `wrong Helm ${key}`,
      1,
      [0, JSON.stringify({ ...release, [key]: value })],
      "DOKS_ARGO_RELEASE_MISMATCH",
    ]),
    ["missing Deployment", 2, [1, ""], 'Deployment" failed with exit code 1'],
    ["malformed Deployment JSON", 2, [0, "{"], "DOKS_ARGO_PROBE_INVALID_JSON"],
    ["Deployment list", 2, [0, JSON.stringify({ kind: "List", items: [deployment] })], "DOKS_ARGO_OWNERSHIP_MISMATCH"],
    ...Object.entries({
      name: "other-deployment",
      namespace: "other-namespace",
      labels: { "app.kubernetes.io/managed-by": "kubectl" },
      annotations: { ...deployment.metadata.annotations, "meta.helm.sh/release-name": "other-release" },
    }).map(([key, value]) => [
      `wrong Deployment ${key}`,
      2,
      [0, JSON.stringify({ ...deployment, metadata: { ...deployment.metadata, [key]: value } })],
      "DOKS_ARGO_OWNERSHIP_MISMATCH",
    ]),
    [
      "wrong Helm owner namespace",
      2,
      [
        0,
        JSON.stringify({
          ...deployment,
          metadata: {
            ...deployment.metadata,
            annotations: { ...deployment.metadata.annotations, "meta.helm.sh/release-namespace": "other-namespace" },
          },
        }),
      ],
      "DOKS_ARGO_OWNERSHIP_MISMATCH",
    ],
  ])("refuses %s before any Helm mutation", async (_label, index, response, error) => {
    const { calls, result } = recordRun(["--environment", "production"], { index, response });
    await expect(result).rejects.toThrow(error);
    expect(calls).toEqual(probes.slice(0, index + 1));
  });

  it.each([
    { args: [], component: undefined },
    { args: ["--component", "ingress-nginx"], component: "ingress-nginx" },
  ])("uses the staging plan without the production ownership probe ($args)", async ({ args, component }) => {
    const { calls, result } = recordRun(["--environment", "staging", ...args]);
    await expect(result).resolves.toBe(0);
    const steps = planClusterAddons({ environment: "staging", component });
    expect(calls).toEqual(
      steps.flatMap(({ name, command }) =>
        name === "install cert-manager" ? [command, ["kubectl", "apply", "-f", "-"]] : [command],
      ),
    );
  });
});

describe("a release that finds its add-ons as installed", () => {
  const context = "synthetic-production-context";
  const now = Date.parse("2027-01-02T01:30:00Z");
  const anHourAgo = "2027-01-02T00:30:00.157715395Z";
  const argoRelease = {
    name: "argo-rollouts",
    namespace: "argo-rollouts",
    chart: "argo-rollouts",
    version: "2.41.0",
    appVersion: "v1.9.0",
    revision: 27,
    status: "deployed",
  };
  const argoDeployment = {
    apiVersion: "apps/v1",
    kind: "Deployment",
    metadata: {
      name: "argo-rollouts",
      namespace: "argo-rollouts",
      labels: { "app.kubernetes.io/managed-by": "Helm" },
      annotations: {
        "meta.helm.sh/release-name": "argo-rollouts",
        "meta.helm.sh/release-namespace": "argo-rollouts",
      },
    },
  };
  const upgradesOf = (options) => planClusterAddons(options).filter(({ command }) => command[1] === "upgrade");
  const releaseOf = (command) => command[command[2] === "--install" ? 3 : 2];
  const history = (command, changes = {}) =>
    JSON.stringify([
      {
        revision: 2163,
        updated: anHourAgo,
        status: "deployed",
        chart: "synthetic-1.0.0",
        app_version: "1.0.0",
        description: addonInputsDescription(command),
        ...changes,
      },
    ]);
  /** The latest revision of every add-on of a plan, as a release that installed these inputs an hour ago left it. */
  const asInstalled = (options) =>
    Object.fromEntries(upgradesOf(options).map(({ command }) => [releaseOf(command), [0, history(command)]]));

  /**
   * Runs the script as a release does, which asks through its environment, against a cluster whose Helm history
   * answers `histories[release]` as [exit code, output].
   */
  function release(argv, histories, asks = { DOKS_ADDONS_SKIP_UNCHANGED: "true" }) {
    const calls = [];
    const signals = [];
    const spawn = (command, args, { stdio, signal }) => {
      calls.push([command, ...args]);
      const child = new EventEmitter();
      if (Array.isArray(stdio) && stdio[1] === "pipe") child.stdout = new PassThrough();
      child.stdin = { end() {} };
      let answer = [0, ""];
      if (command === "kubectl" && args[0] === "config") answer = [0, `${context}\n`];
      if (command === "helm" && args[1] === "metadata") answer = [0, JSON.stringify(argoRelease)];
      if (command === "kubectl" && args[1] === "deployment") answer = [0, JSON.stringify(argoDeployment)];
      if (command === "helm" && args[0] === "history") {
        signals.push(signal);
        answer = histories[args[1]] ?? [1, ""];
      }
      queueMicrotask(() => {
        if (answer === "cannot start") return child.emit("error", new Error("spawn failed"));
        child.stdout?.end(answer[1]);
        child.emit("close", answer[0]);
      });
      return child;
    };
    const result = runClusterAddons(argv, {
      spawn,
      env: { DIGITALOCEAN_ACCESS_TOKEN: "synthetic-skip-test-token", ...asks },
      now: () => now,
    });
    return { calls, signals, result };
  }
  const writes = (calls) =>
    calls.filter(([command, verb]) => (command === "helm" && ["upgrade", "repo"].includes(verb)) || verb === "apply");

  it("installs nothing in staging when the ingress revision carries these inputs, and only reads", async () => {
    const options = { environment: "staging", component: "ingress-nginx" };
    const argv = ["--environment", "staging", "--component", "ingress-nginx"];
    const { calls, signals, result } = release(argv, asInstalled(options));
    await expect(result).resolves.toBe(0);
    expect(calls).toEqual([
      ["helm", "history", "ingress-nginx", "--namespace", "ingress-nginx", "--max", "1", "--output", "json"],
    ]);
    expect(signals).toEqual([expect.any(AbortSignal)]);
  });

  it("installs nothing in production when all four revisions carry these inputs, and still applies the DNS token", async () => {
    const { calls, result } = release(["--environment", "production"], asInstalled({ environment: "production" }));
    await expect(result).resolves.toBe(0);
    const reads = calls.filter(([, verb]) => verb === "history");
    expect(reads.map((call) => call[2])).toEqual([
      "ingress-nginx",
      "cert-manager",
      "argo-rollouts",
      "chase-sets-doks-ingress",
    ]);
    for (const read of reads) expect(read.slice(-2)).toEqual(["--kube-context", context]);
    expect(reads[3].slice(3, 5)).toEqual(["--namespace", "cert-manager"]);
    // The three ownership reads, the four history reads, then the one write that is left.
    expect(calls).toHaveLength(8);
    expect(writes(calls)).toEqual([["kubectl", "apply", "-f", "-"]]);
  });

  const fullPlan = (options, productionContext) =>
    planClusterAddons(options).flatMap(({ name, command }) => {
      const sent =
        command[1] === "upgrade"
          ? [
              ...command,
              "--description",
              addonInputsDescription(command),
              ...(productionContext ? ["--kube-context", productionContext] : []),
            ]
          : command;
      return name === "install cert-manager" ? [sent, ["kubectl", "apply", "-f", "-"]] : [sent];
    });

  it.each([
    ["was installed without these inputs", { description: "Upgrade complete" }],
    ["was installed from other inputs", { description: `doks-addon-inputs sha256:${"0".repeat(64)}` }],
    ["was rolled back", { description: "Rollback to 2162" }],
    ["has no description", { description: undefined }],
    ["failed", { status: "failed" }],
    ["is still being upgraded", { status: "pending-upgrade" }],
    ["is superseded", { status: "superseded" }],
    ["was installed a day ago", { updated: "2027-01-01T01:30:00Z" }],
    ["was installed in the future", { updated: "2027-01-02T01:30:01Z" }],
    ["has no readable install time", { updated: "yesterday" }],
    ["has no install time", { updated: undefined }],
  ])("runs the whole production plan when one add-on %s", async (_name, changes) => {
    const options = { environment: "production" };
    const histories = asInstalled(options);
    const certManager = upgradesOf(options).find(({ command }) => releaseOf(command) === "cert-manager");
    histories["cert-manager"] = [0, history(certManager.command, changes)];
    const { calls, result } = release(["--environment", "production"], histories);
    await expect(result).resolves.toBe(0);
    expect(writes(calls)).toEqual(fullPlan(options, context));
  });

  it.each([
    ["cannot be read", [1, ""]],
    ["is read with a failure after a plausible answer", "plausible"],
    ["answers something that is not JSON", [0, "{"]],
    ["has no revision", [0, "[]"]],
    ["answers more than the latest revision", "two"],
    ["answers one revision outside a list", "bare"],
    ["answers null", [0, "null"]],
    ["cannot be asked at all", "cannot start"],
  ])("runs the whole staging plan when the Helm history %s", async (_name, answer) => {
    const options = { environment: "staging", component: "ingress-nginx" };
    const [{ command }] = upgradesOf(options);
    const good = history(command);
    const answers = {
      plausible: [1, good],
      two: [0, JSON.stringify([...JSON.parse(good), ...JSON.parse(good)])],
      bare: [0, JSON.stringify(JSON.parse(good)[0])],
    };
    const { calls, result } = release(["--environment", "staging", "--component", "ingress-nginx"], {
      "ingress-nginx": answers[answer] ?? answer,
    });
    await expect(result).resolves.toBe(0);
    expect(calls.slice(1)).toEqual(fullPlan(options));
    expect(calls.slice(1)).toHaveLength(1);
  });

  it("keeps the last 24 hours, to the millisecond", async () => {
    const options = { environment: "staging", component: "ingress-nginx" };
    const [{ command }] = upgradesOf(options);
    const argv = ["--environment", "staging", "--component", "ingress-nginx"];
    const at = (updated) => release(argv, { "ingress-nginx": [0, history(command, { updated })] });
    const inside = at("2027-01-01T01:30:00.001Z");
    await inside.result;
    expect(writes(inside.calls)).toEqual([]);
    const outside = at("2027-01-01T01:30:00.000Z");
    await outside.result;
    expect(writes(outside.calls)).toHaveLength(1);
  });

  it.each([
    ["sets nothing", {}],
    ["is forced", { DOKS_ADDONS_SKIP_UNCHANGED: "false" }],
    ["sets it empty", { DOKS_ADDONS_SKIP_UNCHANGED: "" }],
    ["sets another word", { DOKS_ADDONS_SKIP_UNCHANGED: "1" }],
  ])("neither reads the history nor marks the revision when a run %s", async (_name, asks) => {
    const { calls, result } = release(
      ["--environment", "production"],
      asInstalled({ environment: "production" }),
      asks,
    );
    await expect(result).resolves.toBe(0);
    expect(calls.some(([, verb]) => verb === "history")).toBe(false);
    expect(calls.flat()).not.toContain("--description");
    expect(writes(calls).filter(([, verb]) => verb === "upgrade")).toHaveLength(4);
  });

  it("never skips a maintenance upgrade of the existing staging ingress, even when asked", async () => {
    const options = { environment: "staging", component: "ingress-nginx", existingIngressOnly: true };
    const { calls, result } = release(
      ["--environment", "staging", "--component", "ingress-nginx", "--existing-ingress-only"],
      asInstalled(options),
    );
    await expect(result).resolves.toBe(0);
    expect(calls).toEqual(planClusterAddons(options).map(({ command }) => command));
  });

  it("refuses the earlier argument form before anything is started, as an older copy of the script does", async () => {
    const { calls, result } = release(["--environment", "staging", "--skip-unchanged"], {});
    await expect(result).rejects.toThrow("Usage:");
    expect(calls).toEqual([]);
  });

  it("names the inputs by their bytes, wherever the checkout is", () => {
    withTemporaryDirectory("doks-addon-inputs-", (root) => {
      const checkout = (name) => {
        const chart = join(root, name, "chart");
        mkdirSync(join(chart, "templates"), { recursive: true });
        writeFileSync(join(chart, "Chart.yaml"), "name: synthetic\nversion: 1.0.0\n");
        writeFileSync(join(chart, "templates", "issuer.yaml"), "kind: ClusterIssuer\n");
        writeFileSync(join(root, name, "values.yaml"), "replicas: 1\n");
        writeFileSync(join(root, name, "chart.tgz"), "archive bytes");
        return {
          chart,
          values: join(root, name, "values.yaml"),
          archive: join(root, name, "chart.tgz"),
        };
      };
      const command = ({ chart, values }, ...rest) => [
        "helm",
        "upgrade",
        "--install",
        "synthetic",
        chart,
        "--namespace",
        "synthetic",
        "--values",
        values,
        "--set",
        "enabled=true",
        ...rest,
      ];
      const first = checkout("first");
      const second = checkout("second");
      const description = addonInputsDescription(command(first));
      expect(description).toMatch(/^doks-addon-inputs sha256:[0-9a-f]{64}$/);
      expect(addonInputsDescription(command(second))).toBe(description);
      expect(addonInputsDescription(command({ ...second, chart: second.archive }))).toBe(
        addonInputsDescription(command({ ...first, chart: first.archive })),
      );

      const changed = new Set([
        description,
        addonInputsDescription(command(first, "--timeout", "5m")),
        addonInputsDescription(command(first).map((arg) => (arg === "enabled=true" ? "enabled=false" : arg))),
        addonInputsDescription(command({ ...first, chart: first.archive })),
      ]);
      const changes = [
        () => writeFileSync(second.values, "replicas: 2\n"),
        () => writeFileSync(join(second.chart, "Chart.yaml"), "name: synthetic\nversion: 1.0.1\n"),
        () => writeFileSync(join(second.chart, "templates", "issuer.yaml"), "kind: Issuer\n"),
        () => writeFileSync(join(second.chart, "templates", "added.yaml"), ""),
        () => rmSync(join(second.chart, "templates", "added.yaml")),
        () => writeFileSync(join(second.chart, "issuer.yaml"), "kind: Issuer\n"),
      ];
      for (const change of changes.slice(0, 4)) {
        change();
        changed.add(addonInputsDescription(command(second)));
      }
      expect(changed.size).toBe(8);
      changes[4]();
      // Back to three files with the third changed, which was seen before.
      expect(changed.has(addonInputsDescription(command(second)))).toBe(true);
      changes[5]();
      changed.add(addonInputsDescription(command(second)));
      expect(changed.size).toBe(9);
      second.archive && writeFileSync(second.archive, "other archive bytes");
      changed.add(addonInputsDescription(command({ ...second, chart: second.archive })));
      expect(changed.size).toBe(10);
      expect(() => addonInputsDescription(command({ ...first, values: join(root, "missing.yaml") }))).toThrow();
    });
  });

  it("gives the real plans four different names in production, and the staging ingress its own", () => {
    const names = [
      ...upgradesOf({ environment: "production" }),
      ...upgradesOf({ environment: "staging", component: "ingress-nginx" }),
    ].map(({ command }) => addonInputsDescription(command));
    expect(new Set(names).size).toBe(5);
  });

  it("asks to skip in both release steps unless the release is forced, by environment and nowhere else", () => {
    const asks = "DOKS_ADDONS_SKIP_UNCHANGED=${{ inputs.force_deploy != true && 'true' || 'false' }}";
    const workflow = (name) => readFileSync(resolve(".github", "workflows", name), "utf8");
    const invocations = (name) =>
      workflow(name)
        .split("\n")
        .filter((line) => line.includes("doks-cluster-addons.mjs") && !line.trimStart().startsWith("#"))
        .map((line) => line.trim());
    expect(invocations("platform-production.yml")).toEqual([
      `${asks} node ./scripts/doks-cluster-addons.mjs --environment staging --component ingress-nginx`,
      `${asks} node ./scripts/doks-cluster-addons.mjs --environment production`,
    ]);
    expect(workflow("platform-production.yml").split("DOKS_ADDONS_SKIP_UNCHANGED")).toHaveLength(3);
    for (const name of readdirSync(resolve(".github", "workflows"))) {
      if (name !== "platform-production.yml") expect(workflow(name)).not.toContain("DOKS_ADDONS_SKIP_UNCHANGED");
    }
    for (const name of ["platform-staging-cluster-addons.yml", "platform-pr.yml"]) {
      expect(invocations(name).length).toBeGreaterThan(0);
    }
  });
});

describe("DOKS add-on dry-run ancestry-safe golden contract", () => {
  let syntheticSuiteRoot;
  let captureFixture;
  let movingMainFixture;
  let sourceStatusBeforeSetup;

  beforeAll(() => {
    sourceStatusBeforeSetup = runGit(["status", "--porcelain"], repositoryRoot);
    syntheticSuiteRoot = realpathSync(mkdtempSync(join(tmpdir(), ".doks-golden-suite-")));
    try {
      const fixtureRoot = join(syntheticSuiteRoot, "planner");
      const fixture = initializePlannerFixtureRepository({
        root: fixtureRoot,
        sourceGitRoot: repositoryRoot,
        sourceSha: goldenProvenance,
        goldens: committedGoldens,
        advanceCount: 2,
      });
      runGit(["update-ref", "--stdin"], fixtureRoot, {
        input: [`update ${movingMainRef} ${fixture.mainSha}`, `update ${originMainRef} ${fixture.baseSha}`, ""].join(
          "\n",
        ),
      });
      captureFixture = {
        root: fixtureRoot,
        baseSha: fixture.baseSha,
        mainSha: fixture.baseSha,
      };
      movingMainFixture = {
        root: fixtureRoot,
        baseRef: movingMainRef,
        ...fixture,
      };
    } catch (error) {
      rmSync(syntheticSuiteRoot, { recursive: true, force: true });
      throw error;
    }
  });

  afterAll(() => {
    rmSync(syntheticSuiteRoot, { recursive: true, force: true });
    expect(existsSync(syntheticSuiteRoot)).toBe(false);
  });

  it("keeps the source checkout clean while the golden suite fixture is alive", () => {
    expect(sourceStatusBeforeSetup).toBe("");
    expect(existsSync(captureFixture.root)).toBe(true);
    expect(runGit(["status", "--porcelain"], repositoryRoot)).toBe("");
    expect(isOutsideSourceCheckout(syntheticSuiteRoot)).toBe(true);
  });

  it("keeps helper fixtures outside the source checkout during use", () => {
    const observations = [];
    const observeRoot = (root) => {
      writeFileSync(join(root, "fixture-lifetime-control.txt"), "live fixture\n", "utf8");
      observations.push({
        root,
        alive: existsSync(root),
        outside: isOutsideSourceCheckout(root),
        status: runGit(["status", "--porcelain"], repositoryRoot),
      });
    };
    assertGoldenProvenance({
      gitRoot: repositoryRoot,
      provenanceSha: goldenProvenance,
      goldens: committedGoldens,
      baseRef: originMainRef,
      onReconstructionRoot: observeRoot,
    });
    withTemporaryDirectory("doks-golden-non-git-", observeRoot);

    expect(observations).toHaveLength(2);
    for (const { root, alive, outside, status } of observations) {
      expect(alive).toBe(true);
      expect(status).toBe("");
      expect(outside).toBe(true);
      expect(existsSync(root)).toBe(false);
    }
    expect(runGit(["status", "--porcelain"], repositoryRoot)).toBe("");
  });

  it("matches the staging and production immutable goldens through the real CLI", () => {
    for (const environment of dryRunEnvironments) {
      assertDryRunMatchesGolden({
        environment,
        golden: committedGoldens[environment],
        actual: runRealDryRun({ repositoryRoot, environment }),
        allowlist: environment === "production" ? [...plannerDeltas, productionArgoDelta] : plannerDeltas,
      });
    }
  });

  it("records an explicit zero-entry normalized-delta allowlist", () => {
    expect(emptyAllowedNormalizedDeltas).toEqual([]);
  });

  it("verifies the recorded main-ancestor provenance and reconstructs both goldens", () => {
    expect(() =>
      assertGoldenProvenance({
        gitRoot: repositoryRoot,
        provenanceSha: goldenProvenance,
        goldens: committedGoldens,
        baseRef: originMainRef,
      }),
    ).not.toThrow();
  });

  it("reaches the named nonexistent-provenance-object failure for the historical bad SHA", () => {
    expect(() =>
      assertGoldenProvenance({
        gitRoot: repositoryRoot,
        provenanceSha: historicalNonexistentProvenance,
        goldens: committedGoldens,
        baseRef: originMainRef,
      }),
    ).toThrow(`golden-provenance-object-does-not-exist: ${historicalNonexistentProvenance}`);
  });

  it("reaches the distinct not-an-ancestor failure in a non-shallow fixture", () => {
    const danglingSha = createDanglingCommit(captureFixture.root);

    expect(runGit(["rev-parse", "--is-shallow-repository"], captureFixture.root)).toBe("false");
    expect(() =>
      assertGoldenProvenance({
        gitRoot: captureFixture.root,
        provenanceSha: danglingSha,
        goldens: committedGoldens,
        baseRef: originMainRef,
      }),
    ).toThrow(`golden-provenance-not-an-ancestor: ${danglingSha} -> ${originMainRef}`);
  });

  it("survives planner-unrelated moving-main advances that reject the predecessor predicate", () => {
    expect(movingMainFixture.baseSha).not.toBe(movingMainFixture.mainSha);
    expect(() =>
      assertGoldenProvenance({
        gitRoot: movingMainFixture.root,
        provenanceSha: movingMainFixture.baseSha,
        goldens: committedGoldens,
        baseRef: movingMainFixture.baseRef,
      }),
    ).not.toThrow();

    const predecessorMergeBase = runGit(["merge-base", "HEAD", movingMainFixture.baseRef], movingMainFixture.root);
    expect(predecessorMergeBase).toBe(movingMainFixture.mainSha);
    expect(predecessorMergeBase).not.toBe(movingMainFixture.baseSha);
  });

  it("canonicalizes Windows and posix repository-token separators while the predecessor does not", () => {
    const escapedRoot = JSON.stringify(repositoryRoot).slice(1, -1);
    const windowsShape = `{"command":"--values ${escapedRoot}\\\\infrastructure\\\\helm\\\\doks-ingress\\\\values.yaml"}\n`;
    const posixShape = `{"command":"--values ${escapedRoot}/infrastructure/helm/doks-ingress/values.yaml"}\n`;

    expect(normalizeDryRunOutput(windowsShape, repositoryRoot)).toBe(normalizeDryRunOutput(posixShape, repositoryRoot));
    expect(normalizeCheckoutRootOnly(windowsShape, repositoryRoot)).not.toBe(
      normalizeCheckoutRootOnly(posixShape, repositoryRoot),
    );
  });

  it("does not absorb annotation escapes or an absolute path outside the repository token", () => {
    const annotationDrift = committedGoldens.staging.replace("service\\\\.beta", "service\\\\.betx");
    expect(() =>
      assertDryRunMatchesGolden({
        environment: "staging",
        golden: committedGoldens.staging,
        actual: normalizeDryRunOutput(annotationDrift, repositoryRoot),
      }),
    ).toThrow("dry-run-parity-mismatch: staging line 23");

    const outsidePathDrift = committedGoldens.staging.replace(
      "--atomic --wait --timeout 10m",
      "--values C:\\\\outside\\\\must-remain-visible.yaml --atomic --wait --timeout 10m",
    );
    expect(() =>
      assertDryRunMatchesGolden({
        environment: "staging",
        golden: committedGoldens.staging,
        actual: normalizeDryRunOutput(outsidePathDrift, repositoryRoot),
      }),
    ).toThrow("dry-run-parity-mismatch: staging line 23");

    const embeddedRepositoryToken = "prefix<repo>\\\\must-remain-visible";
    expect(normalizeDryRunOutput(embeddedRepositoryToken, repositoryRoot)).toBe(embeddedRepositoryToken);
  });

  it("rejects an adversarial planner-and-golden rebaseline that the predecessor admits", () => {
    const originalFragment = "<repo>/infrastructure/helm/doks-ingress --namespace cert-manager";
    const rebaselinedFragment =
      "<repo>/infrastructure/helm/doks-ingress --values <repo>/infrastructure/helm/doks-ingress/values.yaml --namespace cert-manager";
    const adversarialGoldens = {
      ...committedGoldens,
      staging: committedGoldens.staging.replace(originalFragment, rebaselinedFragment),
    };

    expect(adversarialGoldens.staging).not.toBe(committedGoldens.staging);
    expect(() =>
      assertGoldenProvenance({
        gitRoot: captureFixture.root,
        provenanceSha: captureFixture.baseSha,
        goldens: adversarialGoldens,
        baseRef: originMainRef,
      }),
    ).toThrow("golden-provenance-reconstruction-mismatch: staging line");

    expect(() =>
      assertDryRunMatchesGolden({
        environment: "staging",
        golden: adversarialGoldens.staging,
        actual: adversarialGoldens.staging,
      }),
    ).not.toThrow();
    expect(runGit(["cat-file", "-t", captureFixture.baseSha], captureFixture.root)).toBe("commit");
    expect(runGit(["merge-base", "HEAD", originMainRef], captureFixture.root)).toBe(captureFixture.baseSha);
  });

  it.each(dryRunEnvironments)("reaches the %s line diff when one captured golden byte drifts", (environment) => {
    const actual = runRealDryRun({ repositoryRoot, environment });
    const driftedGolden = committedGoldens[environment].replace(
      `"environment": "${environment}"`,
      `"environment": "${environment}x"`,
    );
    expect(() => assertDryRunMatchesGolden({ environment, golden: driftedGolden, actual })).toThrow(
      `dry-run-parity-mismatch: ${environment} line 2`,
    );
  });

  it.each(dryRunEnvironments)("reaches the %s line diff when one command token is added", (environment) => {
    const actual = runRealDryRun({ repositoryRoot, environment }).replace("--force-update", "--force-update --debug");
    expect(() =>
      assertDryRunMatchesGolden({
        environment,
        golden: committedGoldens[environment],
        actual,
        allowlist: plannerDeltas,
      }),
    ).toThrow(`dry-run-parity-mismatch: ${environment} line 7`);
  });

  it("rejects an unallowlisted normalized delta", () => {
    const actual = runRealDryRun({ repositoryRoot, environment: "production" }).replace(
      "--force-update",
      "--force-update --debug",
    );
    expect(() =>
      assertDryRunMatchesGolden({
        environment: "production",
        golden: committedGoldens.production,
        actual,
        allowlist: plannerDeltas,
      }),
    ).toThrow("dry-run-parity-mismatch: production line 7");
  });

  it("permits a temporary exact normalized-delta allowlist entry", () => {
    const goldenFragment = "helm repo add jetstack https://charts.jetstack.io --force-update";
    const currentFragment = `${goldenFragment} --debug`;
    const actual = runRealDryRun({ repositoryRoot, environment: "staging" }).replace(goldenFragment, currentFragment);
    expect(() =>
      assertDryRunMatchesGolden({
        environment: "staging",
        golden: committedGoldens.staging,
        actual,
        allowlist: [
          ...plannerDeltas,
          {
            name: "test-only cert-manager repo debug token",
            decision: "synthetic proof for #6166; not committed policy",
            goldenFragment,
            currentFragment,
          },
        ],
      }),
    ).not.toThrow();
  });

  it("rejects an allowlist entry whose golden fragment is absent", () => {
    expect(() =>
      applyAllowedNormalizedDeltas(committedGoldens.staging, [
        {
          name: "absent fragment",
          decision: "synthetic proof for #6166; not committed policy",
          goldenFragment: "this fragment is not present",
          currentFragment: "replacement",
        },
      ]),
    ).toThrow("dry-run-allowlist-invalid-entry: absent fragment");
  });

  it("rejects an allowlist entry whose golden fragment is non-unique", () => {
    expect(() =>
      applyAllowedNormalizedDeltas(committedGoldens.staging, [
        {
          name: "non-unique fragment",
          decision: "synthetic proof for #6166; not committed policy",
          goldenFragment: "--atomic",
          currentFragment: "--atomic --debug",
        },
      ]),
    ).toThrow("dry-run-allowlist-invalid-entry: non-unique fragment");
  });

  it("fails closed with a named guard error outside a Git repository", () => {
    let nonGitRoot;
    withTemporaryDirectory("doks-golden-non-git-", (root) => {
      nonGitRoot = root;
      expect(() =>
        assertGoldenProvenance({
          gitRoot: root,
          provenanceSha: goldenProvenance,
          goldens: committedGoldens,
          baseRef: originMainRef,
        }),
      ).toThrow("golden-provenance-not-a-git-repository");
    });
    expect(existsSync(nonGitRoot)).toBe(false);
  });

  it("fails closed with a named guard error when the origin/main authority is missing", () => {
    const missingRef = "refs/remotes/origin/does-not-exist";
    expect(() =>
      assertGoldenProvenance({
        gitRoot: repositoryRoot,
        provenanceSha: goldenProvenance,
        goldens: committedGoldens,
        baseRef: missingRef,
      }),
    ).toThrow(`golden-provenance-base-ref-missing: ${missingRef}`);
  });

  it("classifies non-reachability as shallow-undecidable when the visible main root is a boundary", () => {
    withFixtureShallowBoundary(captureFixture.root, captureFixture.mainSha, () => {
      const danglingSha = createDanglingCommit(captureFixture.root, "shallow undecidable local commit");

      expect(runGit(["rev-parse", "--is-shallow-repository"], captureFixture.root)).toBe("true");
      expect(runGit(["cat-file", "-t", danglingSha], captureFixture.root)).toBe("commit");
      expect(() =>
        assertGoldenProvenance({
          gitRoot: captureFixture.root,
          provenanceSha: danglingSha,
          goldens: committedGoldens,
          baseRef: originMainRef,
        }),
      ).toThrow(`golden-provenance-ancestry-undecidable-shallow: ${danglingSha} -> ${originMainRef}`);
    });
    expect(runGit(["rev-parse", "--is-shallow-repository"], captureFixture.root)).toBe("false");
  });

  it("passes in a shallow repository when the provenance ancestry answer is positive", () => {
    withFixtureShallowBoundary(captureFixture.root, captureFixture.mainSha, () => {
      expect(runGit(["rev-parse", "--is-shallow-repository"], captureFixture.root)).toBe("true");
      expect(() =>
        assertGoldenProvenance({
          gitRoot: captureFixture.root,
          provenanceSha: captureFixture.mainSha,
          goldens: committedGoldens,
          baseRef: originMainRef,
        }),
      ).not.toThrow();
    });
    expect(runGit(["rev-parse", "--is-shallow-repository"], captureFixture.root)).toBe("false");
  });

  it("removes a successful reconstruction root without changing refs or worktrees", () => {
    const before = repositoryGitInventory(repositoryRoot);
    const reconstructionRoots = [];
    assertGoldenProvenance({
      gitRoot: repositoryRoot,
      provenanceSha: goldenProvenance,
      goldens: committedGoldens,
      baseRef: originMainRef,
      onReconstructionRoot: (root) => reconstructionRoots.push(root),
    });

    expect(reconstructionRoots).toHaveLength(1);
    expect(reconstructionRoots.every((root) => !existsSync(root))).toBe(true);
    expect(repositoryGitInventory(repositoryRoot)).toEqual(before);
  });

  it("removes a failing reconstruction root without changing refs or worktrees", () => {
    const before = repositoryGitInventory(repositoryRoot);
    const reconstructionRoots = [];
    const failingGoldens = {
      ...committedGoldens,
      production: committedGoldens.production.replace('"environment": "production"', '"environment": "productionx"'),
    };
    expect(() =>
      assertGoldenProvenance({
        gitRoot: repositoryRoot,
        provenanceSha: goldenProvenance,
        goldens: failingGoldens,
        baseRef: originMainRef,
        onReconstructionRoot: (root) => reconstructionRoots.push(root),
      }),
    ).toThrow("golden-provenance-reconstruction-mismatch: production line 2");

    expect(reconstructionRoots).toHaveLength(1);
    expect(reconstructionRoots.every((root) => !existsSync(root))).toBe(true);
    expect(repositoryGitInventory(repositoryRoot)).toEqual(before);
  });
});
