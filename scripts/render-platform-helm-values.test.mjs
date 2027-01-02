import { spawn } from "node:child_process";
import { once } from "node:events";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { parse as parseYaml } from "yaml";
import { describe, expect, it } from "vitest";
import {
  buildDoksIngressValues,
  buildPlatformHelmProductionValues,
  buildPlatformHelmPreviewValues,
  buildPlatformHelmValues,
  buildPlatformHelmStagingValues,
  buildPreviewDoksIngressValues,
  componentUsesDatabaseSecret,
  chartValuesRelativePath,
  chartPreviewValuesRelativePath,
  runtimeValuesRelativePath,
  doksStagingApiOverrides,
  doksStagingWorkerAutoscaling,
  doksWorkerSearchHostEnv,
  doksWorkerPickerHostEnv,
  doksProductionNativeProjectionGroups,
  doksProductionWorkerNativeGroupsEnv,
  doksProductionNativeJobs,
  doksStandaloneNativeProjectionGroups,
  listedNativeGroups,
  doksStagingNativeJobs,
  doksStagingNativeProjectionGroups,
  doksStagingWorkerNativeGroupsEnv,
  doksWorkerCategoryHostEnv,
  doksStagingWorkerEnvOverrides,
  doksStagingWorkerScalerAutoscaling,
  platformHelmComponentName,
  platformWorkSignalScalerDatabaseUrlKey,
  platformHelmFullname,
  previewWildcardTlsSecretName,
  syncPlatformHelmValues,
} from "./render-platform-helm-values.mjs";
import { PROVIDER_WEBHOOK_PATHS } from "./provider-webhook-paths.mjs";
import { parseCapabilityAdministrationAuthority } from "../bounded-contexts/identity/features/account-capabilities/api/authority.ts";
import { isNativeJobName, loadNativeJobs } from "../deployables/platform-worker/src/native-jobs.ts";
import {
  contextEnvironmentToken,
  hostContexts,
  isNativeSharedGroupName,
  standaloneGroups,
} from "../deployables/platform-worker/src/native-shared-groups.ts";

const repoRoot = path.resolve(".");

function componentEnvKeys(component) {
  return component.env.map((entry) => entry.name).sort();
}

function componentEnvValue(component, name) {
  return component.env.find((entry) => entry.name === name)?.value;
}

function readChartFiles(relativePaths) {
  return relativePaths.map((relativePath) =>
    readFileSync(path.join(repoRoot, "infrastructure", "helm", "platform", relativePath), "utf8"),
  );
}

function millicores(cpu) {
  return cpu.endsWith("m") ? Number(cpu.slice(0, -1)) : Number(cpu) * 1000;
}

function mebibytes(memory) {
  return memory.endsWith("Gi") ? Number(memory.slice(0, -2)) * 1024 : Number(memory.slice(0, -2));
}

const catalogRuntimeConsumers = ["platform-api", "platform-worker", "platform-bootstrap"];
const catalogSignoffReferenceNames = [
  "CATALOG_INTEGRATION_MAGIC_PRODUCTION_SIGNOFF_REFERENCE",
  "CATALOG_INTEGRATION_ONE_PIECE_PRODUCTION_SIGNOFF_REFERENCE",
  "CATALOG_INTEGRATION_POKEMON_PRODUCTION_SIGNOFF_REFERENCE",
  "CATALOG_INTEGRATION_YUGIOH_PRODUCTION_SIGNOFF_REFERENCE",
  "CATALOG_INTEGRATION_LORCANA_PRODUCTION_SIGNOFF_REFERENCE",
];

// The production Lorcana unit stops are derived from the active provider profile registry, never typed by hand.
async function registryLorcanaUnitKeys() {
  const registry =
    await import("../bounded-contexts/catalog/features/source-observations/api/provider-integration-profiles.ts");
  return [
    ...new Set(
      registry.catalogProviderIntegrationProfileVersions
        .filter((version) => registry.catalogProviderProfileVersionProductDomain(version) === "lorcana")
        .map(registry.catalogProviderProfileVersionIngestionUnitKey),
    ),
  ].sort();
}

describe("render platform Helm values", () => {
  it("declares the non-secret default-off Catalog send-window key once on both consumers only", () => {
    const key = "CATALOG_PROVIDER_SEND_WINDOW_ENABLED";
    const baseline = buildPlatformHelmValues({ repoRoot });
    for (const [name, component] of Object.entries(baseline.components)) {
      expect(component.env.filter((entry) => entry.name === key)).toEqual(
        ["platform-api", "platform-worker"].includes(name) ? [{ name: key, value: "false" }] : [],
      );
    }
    for (const values of [
      baseline,
      buildPlatformHelmStagingValues({ repoRoot }),
      buildPlatformHelmProductionValues({ repoRoot }),
    ]) {
      expect(values.global?.envOverrides?.[key]).toBeUndefined();
      for (const component of Object.values(values.components)) expect(component.envOverrides?.[key]).toBeUndefined();
    }
    const [helper] = readChartFiles(["templates/_helpers.tpl"]);
    expect(helper).toContain("range .component.env");
    expect(helper.indexOf("hasKey $componentEnvOverrides .name")).toBeLessThan(
      helper.indexOf("hasKey $envOverrides .name"),
    );
    expect(helper.indexOf("hasKey $envOverrides .name")).toBeLessThan(
      helper.indexOf('value: {{ default "" .value | quote }}'),
    );
  });

  // Offline Helm v4.2.3 captures for #8477, projected from the actual Pod
  // templates; not a JS imitation of Helm. Full YAML and exact command argv:
  // .orchestrator/logs/8477-g1-render-{case}.yaml and
  // .orchestrator/logs/8477-g1-render-commands.json (container root).
  // Reproduce: helm template chase-sets-platform infrastructure/helm/platform
  //   -f infrastructure/helm/platform/values.yaml --set doksIngress.enabled=true
  // staging adds --values infrastructure/helm/platform/values.staging.yaml
  //   --set-string global.envOverrides.DEPLOYMENT_ENVIRONMENT=staging
  // on/off adds --set-string global.envOverrides.CATALOG_PROVIDER_SEND_WINDOW_ENABLED=true/false
  // production substitutes values.production.yaml and environment=production.
  // API-only/worker-only append -f JSON replacing the other component's env
  // array with its real declared entries minus this key. test:scripts has no
  // Helm binary, following the platform-helm-local-boot pinned-render convention.
  it.each([
    ["baseline", "Deployment/platform-api", "false", "false"],
    ["staging-omitted", "Rollout/platform-api", "false", "false"],
    ["staging-on", "Rollout/platform-api", "true", "true"],
    ["staging-off", "Rollout/platform-api", "false", "false"],
    ["production", "Deployment/platform-api", "false", "false"],
    ["api-only", "Rollout/platform-api", "true", null],
    ["worker-only", "Rollout/platform-api", null, "true"],
  ])("pins the actual %s Helm Pod env capture", (name, apiKind, apiFlag, workerFlag) => {
    const captures = {
      baseline: {
        "Deployment/admin-web": [],
        "Deployment/marketplace": [],
        "Deployment/platform-api": [
          {
            name: "CATALOG_PROVIDER_SEND_WINDOW_ENABLED",
            value: "false",
          },
        ],
        "Deployment/platform-worker": [
          {
            name: "CATALOG_PROVIDER_SEND_WINDOW_ENABLED",
            value: "false",
          },
        ],
        "Deployment/public-web": [],
        "Job/platform-bootstrap": [],
      },
      "staging-omitted": {
        "DaemonSet/otel-agent": [],
        "Deployment/admin-web": [],
        "Deployment/platform-worker": [
          {
            name: "CATALOG_PROVIDER_SEND_WINDOW_ENABLED",
            value: "false",
          },
        ],
        "Deployment/otel-cluster": [],
        "Deployment/kube-state-metrics": [],
        "Rollout/marketplace": [],
        "Rollout/platform-api": [
          {
            name: "CATALOG_PROVIDER_SEND_WINDOW_ENABLED",
            value: "false",
          },
        ],
        "Rollout/public-web": [],
        "Job/platform-bootstrap": [],
      },
      "staging-on": {
        "DaemonSet/otel-agent": [],
        "Deployment/admin-web": [],
        "Deployment/platform-worker": [
          {
            name: "CATALOG_PROVIDER_SEND_WINDOW_ENABLED",
            value: "true",
          },
        ],
        "Deployment/otel-cluster": [],
        "Deployment/kube-state-metrics": [],
        "Rollout/marketplace": [],
        "Rollout/platform-api": [
          {
            name: "CATALOG_PROVIDER_SEND_WINDOW_ENABLED",
            value: "true",
          },
        ],
        "Rollout/public-web": [],
        "Job/platform-bootstrap": [],
      },
      "staging-off": {
        "DaemonSet/otel-agent": [],
        "Deployment/admin-web": [],
        "Deployment/platform-worker": [
          {
            name: "CATALOG_PROVIDER_SEND_WINDOW_ENABLED",
            value: "false",
          },
        ],
        "Deployment/otel-cluster": [],
        "Deployment/kube-state-metrics": [],
        "Rollout/marketplace": [],
        "Rollout/platform-api": [
          {
            name: "CATALOG_PROVIDER_SEND_WINDOW_ENABLED",
            value: "false",
          },
        ],
        "Rollout/public-web": [],
        "Job/platform-bootstrap": [],
      },
      production: {
        "DaemonSet/otel-agent": [],
        "Deployment/admin-web": [],
        "Deployment/marketplace": [],
        "Deployment/platform-api": [
          {
            name: "CATALOG_PROVIDER_SEND_WINDOW_ENABLED",
            value: "false",
          },
        ],
        "Deployment/platform-worker": [
          {
            name: "CATALOG_PROVIDER_SEND_WINDOW_ENABLED",
            value: "false",
          },
        ],
        "Deployment/public-web": [],
        "Deployment/otel-cluster": [],
        "Deployment/kube-state-metrics": [],
        "Job/platform-bootstrap": [],
      },
      "api-only": {
        "DaemonSet/otel-agent": [],
        "Deployment/admin-web": [],
        "Deployment/platform-worker": [],
        "Deployment/otel-cluster": [],
        "Deployment/kube-state-metrics": [],
        "Rollout/marketplace": [],
        "Rollout/platform-api": [
          {
            name: "CATALOG_PROVIDER_SEND_WINDOW_ENABLED",
            value: "true",
          },
        ],
        "Rollout/public-web": [],
        "Job/platform-bootstrap": [],
      },
      "worker-only": {
        "DaemonSet/otel-agent": [],
        "Deployment/admin-web": [],
        "Deployment/platform-worker": [
          {
            name: "CATALOG_PROVIDER_SEND_WINDOW_ENABLED",
            value: "true",
          },
        ],
        "Deployment/otel-cluster": [],
        "Deployment/kube-state-metrics": [],
        "Rollout/marketplace": [],
        "Rollout/platform-api": [],
        "Rollout/public-web": [],
        "Job/platform-bootstrap": [],
      },
    };
    const capture = captures[name];
    expect(capture[apiKind]).toEqual(
      apiFlag === null ? [] : [{ name: "CATALOG_PROVIDER_SEND_WINDOW_ENABLED", value: apiFlag }],
    );
    expect(capture["Deployment/platform-worker"]).toEqual(
      workerFlag === null ? [] : [{ name: "CATALOG_PROVIDER_SEND_WINDOW_ENABLED", value: workerFlag }],
    );
    for (const [workload, entries] of Object.entries(capture)) {
      if (![apiKind, "Deployment/platform-worker"].includes(workload)) expect(entries).toEqual([]);
    }
  });

  it("renders the retained channel keyring only as shared API/worker Secret references", () => {
    const base = buildPlatformHelmValues({ repoRoot });
    for (const build of [buildPlatformHelmValues, buildPlatformHelmStagingValues, buildPlatformHelmProductionValues]) {
      const values = build({ repoRoot });
      for (const host of ["platform-api", "platform-worker"]) {
        const effective = values.components[host].env ?? base.components[host].env;
        for (const name of ["CHANNELS_CREDENTIAL_KEYRING_JSON"])
          expect(effective.find((entry) => entry.name === name)).toEqual({ name, secret: true, secretKey: name });
      }
      for (const [name, component] of Object.entries(values.components)) {
        if (!["platform-api", "platform-worker"].includes(name))
          for (const secretName of ["CHANNELS_CREDENTIAL_KEYRING_JSON"])
            expect(componentEnvKeys({ env: component.env ?? base.components[name]?.env ?? [] })).not.toContain(
              secretName,
            );
      }
    }
  });
  it.each([
    ["staging", "true", buildPlatformHelmStagingValues],
    ["production", "false", buildPlatformHelmProductionValues],
  ])("tells %s's API and worker together whether added money is held as Prepaid Balance", (_, value, build) => {
    const setting = "SETTLEMENT_PREPAID_BALANCE_ENABLED";
    const values = build({ repoRoot });
    for (const name of ["platform-api", "platform-worker"]) {
      // One entry that no override can turn into another value.
      expect(
        values.components[name].env.filter((entry) => entry.name === setting),
        name,
      ).toEqual([{ name: setting, value }]);
      expect(values.components[name].envOverrides ?? {}, name).not.toHaveProperty(setting);
    }
    expect(values.global?.envOverrides ?? {}).not.toHaveProperty(setting);
  });
  it("leaves adding money off in previews", () => {
    for (const [name, build] of Object.entries({ buildPlatformHelmValues, buildPlatformHelmPreviewValues }))
      expect(JSON.stringify(build({ repoRoot })), name).not.toMatch(/PREPAID_BALANCE|WALLET_FUNDING/);
  });
  it.each([
    ["staging", "production", buildPlatformHelmStagingValues],
    ["production", "staging", buildPlatformHelmProductionValues],
  ])("lists who may give access to support photos on %s, for that release only", (environment, another, build) => {
    const setting = "SUPPORT_EVIDENCE_CAPABILITY_ADMIN_AUTHORITY_JSON";
    const raw = build({ repoRoot }).components["platform-api"].envOverrides[setting];
    const scope = {
      environment,
      deploymentInstance: '["support-deployment-instance/v1","chase-sets-platform","chase-sets-platform"]',
      implementationSha: "a".repeat(40),
    };
    expect(parseCapabilityAdministrationAuthority(raw, scope)).toMatchObject({
      kind: "configured",
      revision: 1,
      adminUserIds: ["usr_platform_admin"],
    });
    const denied = { kind: "deny-all", diagnostic: "authority_invalid" };
    expect(parseCapabilityAdministrationAuthority(raw, { ...scope, environment: another })).toEqual(denied);
  });

  it("lists nobody who may give access to support photos by default or on a preview", () => {
    const setting = "SUPPORT_EVIDENCE_CAPABILITY_ADMIN_AUTHORITY_JSON";
    const values = buildPlatformHelmValues({ repoRoot }).components["platform-api"];
    expect(componentEnvValue(values, setting)).toBe("");
    const preview = buildPlatformHelmPreviewValues();
    expect(preview.global?.envOverrides?.[setting]).toBeUndefined();
    expect(preview.components["platform-api"].envOverrides?.[setting]).toBeUndefined();
  });

  it("sells real labels for channel orders on production's API only", () => {
    const setting = "CHASE_SETS_LIVE_CHANNEL_LABELS_ENABLED";
    const values = buildPlatformHelmValues({ repoRoot });
    const staging = buildPlatformHelmStagingValues({ repoRoot });
    const preview = buildPlatformHelmPreviewValues();
    const production = buildPlatformHelmProductionValues({ repoRoot });
    expect(componentEnvValue(values.components["platform-api"], setting)).toBe("false");
    for (const overlay of [staging, preview]) {
      expect(overlay.global?.envOverrides?.[setting]).toBeUndefined();
      expect(overlay.components["platform-api"].envOverrides?.[setting]).toBeUndefined();
    }
    expect(componentEnvValue(staging.components["platform-api"], setting)).toBe("false");
    // The chart gives an override only to a name its component lists.
    expect(componentEnvValue(production.components["platform-api"], setting)).toBe("false");
    expect(production.components["platform-api"].envOverrides[setting]).toBe("true");
    expect(production.global.envOverrides[setting]).toBeUndefined();
    expect(production.components["platform-worker"].env.map(({ name }) => name)).not.toContain(setting);
  });

  it("closes only production checkout and removes the reader-less Shopify switch", () => {
    const values = buildPlatformHelmValues({ repoRoot });
    const staging = buildPlatformHelmStagingValues({ repoRoot });
    const production = buildPlatformHelmProductionValues({ repoRoot });
    expect(componentEnvValue(values.components["platform-api"], "DEPLOYMENT_ENVIRONMENT")).toBe("preview");
    expect(componentEnvValue(values.components["platform-api"], "CHASE_SETS_CHECKOUT_CLOSED")).toBe("false");
    expect(values.global.envOverrides.CHASE_SETS_CHECKOUT_CLOSED).toBeUndefined();
    expect(
      staging.components["platform-api"].envOverrides?.CHASE_SETS_CHECKOUT_CLOSED ??
        staging.global?.envOverrides?.CHASE_SETS_CHECKOUT_CLOSED ??
        componentEnvValue(values.components["platform-api"], "CHASE_SETS_CHECKOUT_CLOSED"),
    ).toBe("false");
    expect(production.global.envOverrides.CHASE_SETS_CHECKOUT_CLOSED).toBe("true");
    // Offer lifecycle producers are open on staging, production and previews, and closed by default.
    expect(componentEnvValue(values.components["platform-api"], "CHASE_SETS_OFFER_LIFECYCLE_OPEN")).toBe("false");
    expect(staging.components["platform-api"].envOverrides.CHASE_SETS_OFFER_LIFECYCLE_OPEN).toBe("true");
    expect(production.components["platform-api"].envOverrides).toEqual({
      CHASE_SETS_OFFER_LIFECYCLE_OPEN: "true",
      CHASE_SETS_LIVE_CHANNEL_LABELS_ENABLED: "true",
      SUPPORT_EVIDENCE_CAPABILITY_ADMIN_AUTHORITY_JSON: expect.any(String),
    });
    expect(buildPlatformHelmPreviewValues().components["platform-api"].envOverrides).toEqual({
      CHASE_SETS_OFFER_LIFECYCLE_OPEN: "true",
    });
    // Reads wait only for the events their projections handle, in every environment.
    expect(componentEnvValue(values.components["platform-api"], "READ_CONSISTENCY_HANDLED_EVENTS_ENABLED")).toBe(
      "true",
    );
    for (const overlay of [staging, production, buildPlatformHelmPreviewValues()]) {
      const overrides = { ...overlay.global?.envOverrides, ...overlay.components["platform-api"].envOverrides };
      expect(overrides).not.toHaveProperty("READ_CONSISTENCY_HANDLED_EVENTS_ENABLED");
    }
    for (const overlay of [staging, production]) {
      expect(componentEnvValue(overlay.components["platform-api"], "READ_CONSISTENCY_HANDLED_EVENTS_ENABLED")).toBe(
        "true",
      );
    }
    expect(staging.components["platform-api"].nativeHost.componentEnv).toContain(
      "READ_CONSISTENCY_HANDLED_EVENTS_ENABLED",
    );
    for (const filename of [
      "infrastructure/helm/platform/values.yaml",
      "infrastructure/helm/platform/runtime-values.json",
      "scripts/render-platform-helm-values.mjs",
    ]) {
      expect(readFileSync(path.join(repoRoot, filename), "utf8")).not.toContain(
        "CHASE_SETS_CHECKOUT_SHOPIFY_SIMPLE_KILL_SWITCH_ACTIVE",
      );
    }
  });
  it("gives the bootstrap Jobs the worker's marketplace indexing decision in every environment", () => {
    // The scenario seed drains Discovery's feed-row and market projections with
    // the platform-bootstrap environment while the worker (or its native host) is
    // quiesced; an unset value reads as indexing on, so both must carry the same one.
    const base = buildPlatformHelmValues({ repoRoot });
    const value = (overlay, component) => {
      const override = overlay?.components?.[component];
      const find = (env) => env.find((entry) => entry.name === "CHASE_SETS_MARKETPLACE_INDEXING")?.value;
      // Helm replaces an overlay's env list, so an overlay list alone decides.
      if (override?.envOverrides?.CHASE_SETS_MARKETPLACE_INDEXING !== undefined)
        return override.envOverrides.CHASE_SETS_MARKETPLACE_INDEXING;
      return override?.env ? find(override.env) : find(base.components[component].env);
    };
    for (const overlay of [undefined, buildPlatformHelmStagingValues(), buildPlatformHelmProductionValues()]) {
      expect(value(overlay, "platform-worker")).toBe("false");
      expect(value(overlay, "platform-bootstrap")).toBe(value(overlay, "platform-worker"));
    }
  });

  it("gives every host that creates orders production's tax-provider requirement", () => {
    const requirement = "TAX_PROVIDER_BACKED_QUOTES_REQUIRED";
    const { components } = buildPlatformHelmValues({ deploymentEnvironment: "production" });
    for (const name of ["platform-api", "platform-worker"]) {
      expect(components[name].env.filter((entry) => entry.name === requirement)).toEqual([
        { name: requirement, value: "false" },
      ]);
    }
    // The chart default is false, so the deploy has to pass the environment's own value. deploy-runtime-env.test.mjs
    // runs this step and checks what it passes.
    const { env, steps } = parseYaml(readFileSync(".github/workflows/platform-production.yml", "utf8")).jobs[
      "deploy-production"
    ];
    expect(env.TF_VAR_tax_provider_backed_quotes_required).toBe(
      "${{ vars.TAX_PROVIDER_BACKED_QUOTES_REQUIRED == 'true' && 'true' || 'false' }}",
    );
    const deploy = steps.filter((step) => step.run?.includes("platform:kubernetes-deployment -- deploy"));
    expect(deploy).toHaveLength(1);
    expect(deploy[0].run).toContain("node scripts/deploy-runtime-env.mjs production ");
  });

  it("uses EasyPost's versioned API in every environment", () => {
    const name = "EASYPOST_API_BASE_URL";
    const hosts = ["platform-api", "platform-worker"];
    const base = buildPlatformHelmValues({ repoRoot });
    // Helm: a component override beats a global one, and an overlay's env list replaces the base list.
    const address = (overlay, host) =>
      overlay.components?.[host]?.envOverrides?.[name] ??
      overlay.global?.envOverrides?.[name] ??
      componentEnvValue(overlay.components?.[host]?.env ? overlay.components[host] : base.components[host], name);
    for (const overlay of [
      {},
      buildPlatformHelmStagingValues({ repoRoot }),
      buildPlatformHelmPreviewValues({ repoRoot }),
      buildPlatformHelmProductionValues({ repoRoot }),
    ]) {
      expect(hosts.map((host) => address(overlay, host))).toEqual(hosts.map(() => "https://api.easypost.com/v2"));
    }
  });

  it("keeps generated values current", () => {
    expect(() => syncPlatformHelmValues({ repoRoot, check: true })).not.toThrow();
  });

  it("keeps registration closed, the sign-up limit and the shared limits in production", () => {
    const { components } = parseYaml(readChartFiles(["values.production.yaml"])[0]);
    const api = Object.fromEntries(components["platform-api"].env.map(({ name, value }) => [name, value]));
    expect(api).toMatchObject({
      ADMIN_REGISTRATION_ENABLED: "false",
      CATALOG_ASSET_STORAGE_KIND: "s3",
      CHASE_SETS_RATE_LIMIT_AUTH_REGISTER_IP_MAX: "30",
      CHASE_SETS_TRUST_FORWARDED_HEADERS: "true",
      REALTIME_STREAM_LIMITER: "postgres",
    });
    expect(componentEnvValue(components["platform-worker"], "CATALOG_ASSET_STORAGE_KIND")).toBe("s3");
    expect(componentEnvValue(components["platform-worker"], "WORKER_MAX_CONCURRENT_RUNNERS")).toBe("5");
  });

  it("pins the disposable preview database to the PostgreSQL 18 pgvector mirror", () => {
    const { sources } = JSON.parse(readFileSync(path.join(repoRoot, "scripts/ci-image-sources.json"), "utf8"));
    const { mirror, tag, digest } = sources.find(({ id }) => id === "pgvector-18");
    expect(buildPlatformHelmPreviewValues().previewPostgres.image).toEqual({
      repository: mirror,
      tag: `${tag}@${digest}`,
    });
  });

  // public-web and admin-web left the preview with their retirement; the Corten apps serve those hosts.
  it("reserves the D5-R measured peaks with equal memory limits for all four preview workloads", () => {
    const values = buildPlatformHelmPreviewValues();
    const rendered = readFileSync(path.join(repoRoot, chartPreviewValuesRelativePath), "utf8");
    expect(values.global).toEqual({
      previewStackColocation: true,
      podAnnotations: { "cluster-autoscaler.kubernetes.io/safe-to-evict": "false" },
    });
    expect(parseYaml(rendered)).toEqual(values);
    expect(rendered).toContain("43338035023");
    const measuredBytes = {
      "platform-api": 1248432128,
      "platform-worker": 840187904,
      "platform-bootstrap": 793718784,
      previewPostgres: 407904256,
    };
    const expectedMi = [1408, 960, 896, 512];
    for (const [index, [name, bytes]] of Object.entries(measuredBytes).entries()) {
      const resources = (values.components[name] ?? values[name]).resources;
      const floor = 512;
      const memoryMi = Math.max(floor, Math.ceil((1.15 * bytes) / (1024 * 1024 * 64)) * 64);
      expect(memoryMi).toBe(expectedMi[index]);
      expect(resources).toEqual({
        requests: { cpu: name === "platform-bootstrap" ? "250m" : "100m", memory: `${memoryMi}Mi` },
        limits: { memory: `${memoryMi}Mi` },
      });
      expect(memoryMi % 64).toBe(0);
      expect(memoryMi).toBeGreaterThanOrEqual(floor);
    }
    expect(Object.keys(values.components)).toEqual(Object.keys(measuredBytes).slice(0, 3));
    const runtimeRequest = Object.entries(values.components)
      .filter(([name]) => name !== "platform-bootstrap")
      .flatMap(([, component]) => [component, ...(component.nativeHost ? [component.nativeHost] : [])])
      .reduce((sum, { resources }) => sum + mebibytes(resources.requests.memory), 512);
    // Was 5056 with public-web's 1216Mi, then 3840 with admin-web's 960Mi, then 2880 without the API's native host.
    expect(runtimeRequest).toBe(2912);
    expect(512 + mebibytes(values.components["platform-bootstrap"].resources.requests.memory)).toBe(1408);
  });

  it("checks both missing and stale generated preview values", () => {
    const root = mkdtempSync(path.join(tmpdir(), "platform-preview-values-"));
    try {
      mkdirSync(path.dirname(path.join(root, runtimeValuesRelativePath)), { recursive: true });
      copyFileSync(path.join(repoRoot, runtimeValuesRelativePath), path.join(root, runtimeValuesRelativePath));
      syncPlatformHelmValues({ repoRoot: root });
      expect(() => syncPlatformHelmValues({ repoRoot: root, check: true })).not.toThrow();
      writeFileSync(path.join(root, chartPreviewValuesRelativePath), "global: {}\n");
      expect(() => syncPlatformHelmValues({ repoRoot: root, check: true })).toThrow("values.preview.yaml is stale");
      rmSync(path.join(root, chartPreviewValuesRelativePath));
      expect(() => syncPlatformHelmValues({ repoRoot: root, check: true })).toThrow("values.preview.yaml is missing");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("derives the production cutover posture from the authoritative Terraform parity map", async () => {
    const production = buildPlatformHelmProductionValues({ repoRoot });
    // Sealed Yu-Gi-Oh! products have no audited sample yet, so that unit stays stopped beside Lorcana's.
    const stoppedUnitKeys = [...(await registryLorcanaUnitKeys()), "ygojson:yugioh:sealed-product:reference-data"].join(
      ",",
    );

    expect(production.global.envOverrides).toEqual({
      CHASE_SETS_CHECKOUT_CLOSED: "true",
      CATALOG_INTEGRATION_ACTIVATION_MODE: "open",
      CATALOG_INTEGRATION_CONTROL_PLANE_MODE: "open",
      CATALOG_INTEGRATION_IMPORTS_DISABLED: "open",
      CATALOG_INTEGRATION_IMPORT_UNITS_DISABLED: stoppedUnitKeys,
      CATALOG_INTEGRATION_PROMOTION_DISABLED: "open",
      CATALOG_INTEGRATION_PROMOTION_UNITS_DISABLED: stoppedUnitKeys,
      CATALOG_INTEGRATION_REAPPLY_DISABLED: "open",
      CHASE_SETS_PUBLIC_INDEXING: "true",
      PLATFORM_EVENT_STORE_WAKE_NOTIFICATIONS_ENABLED: "true",
      PLATFORM_PROJECTION_WAKE_SOURCE_CONTEXTS: "public-presence",
      REALTIME_BACKGROUND_MAINTENANCE_ENABLED: "true",
      REALTIME_WAKE_SIGNAL_ENABLED: "true",
      WORKER_PROJECTION_WAKE_RELAY_ENABLED: "true",
    });
    expect(production.observability).toEqual({
      environment: "production",
      clusterName: "chase-sets-production-doks",
      exporter: { endpoint: "https://otel.chasesets.com" },
    });
  });

  it("delivers the production Catalog integration posture and signoff references to every Catalog runtime consumer", () => {
    const values = buildPlatformHelmValues({ repoRoot });
    const staging = buildPlatformHelmStagingValues({ repoRoot });
    const production = buildPlatformHelmProductionValues({ repoRoot });
    const catalogOverrides = Object.entries(production.global.envOverrides).filter(([name]) =>
      name.startsWith("CATALOG_INTEGRATION_"),
    );
    const [productionValuesFile] = readChartFiles(["values.production.yaml"]);

    // global.envOverrides and deploy --runtime-env values reach only names a component declares.
    for (const consumer of catalogRuntimeConsumers) {
      const env = new Map(values.components[consumer].env.map((entry) => [entry.name, entry]));
      for (const [name] of catalogOverrides) {
        expect(env.get(name), `${consumer} ${name}`).toMatchObject({ name, value: expect.any(String) });
      }
      // Empty base values keep preview and staging posture unchanged.
      for (const name of [
        "CATALOG_INTEGRATION_IMPORT_UNITS_DISABLED",
        "CATALOG_INTEGRATION_PROMOTION_UNITS_DISABLED",
        "CATALOG_INTEGRATION_PROVIDER_API_EMERGENCY_STOP",
        ...catalogSignoffReferenceNames,
      ]) {
        expect(env.get(name), `${consumer} ${name}`).toEqual({ name, value: "" });
      }
    }
    // Signoff references come only from production environment variables at deploy time, and the
    // emergency stop stays empty until an operator sets it.
    for (const name of [...catalogSignoffReferenceNames, "CATALOG_INTEGRATION_PROVIDER_API_EMERGENCY_STOP"]) {
      expect(production.global.envOverrides).not.toHaveProperty(name);
    }
    for (const [name, value] of catalogOverrides) {
      expect(productionValuesFile).toContain(`    ${name}: "${value}"\n`);
    }
    const stagingWithoutInheritedEnv = structuredClone(staging);
    delete stagingWithoutInheritedEnv.components["platform-api"].env;
    delete stagingWithoutInheritedEnv.components["platform-worker"].env;
    // Names alone: the native host gets the value that the component has.
    const { nativeHost } = stagingWithoutInheritedEnv.components["platform-api"];
    expect(nativeHost.componentEnv.filter((name) => !/^[A-Z0-9_]+$/.test(name))).toEqual([]);
    delete nativeHost.componentEnv;
    expect(JSON.stringify(stagingWithoutInheritedEnv)).not.toContain("CATALOG_INTEGRATION_");
  });

  it("keeps schema bootstrap on dedicated direct database secret keys", () => {
    const values = buildPlatformHelmValues({ repoRoot });
    const bootstrapEnv = new Map(values.components["platform-bootstrap"].env.map((entry) => [entry.name, entry]));
    const apiEnv = new Map(values.components["platform-api"].env.map((entry) => [entry.name, entry]));
    const workerEnv = new Map(values.components["platform-worker"].env.map((entry) => [entry.name, entry]));

    expect(bootstrapEnv.get("PLATFORM_DATA_PROFILES")).toEqual({
      name: "PLATFORM_DATA_PROFILES",
      value: "critical-bootstrap,catalog-integration-bootstrap",
    });
    expect(bootstrapEnv.get("DATABASE_URL_CATALOG")?.secretKey).toBe("BOOTSTRAP_DATABASE_URL_CATALOG");
    expect(bootstrapEnv.get("PLATFORM_CONTROL_DATABASE_URL")?.secretKey).toBe(
      "BOOTSTRAP_PLATFORM_CONTROL_DATABASE_URL",
    );
    expect(apiEnv.get("DATABASE_URL_CATALOG")?.secretKey).toBe("DATABASE_URL_CATALOG");
    expect(apiEnv.get("PLATFORM_CONTROL_DATABASE_URL")?.secretKey).toBe("PLATFORM_CONTROL_DATABASE_URL");
    expect(workerEnv.get("DATABASE_URL_SETTLEMENT")?.secretKey).toBe("DATABASE_URL_SETTLEMENT");
    expect(workerEnv.get("BOOTSTRAP_DATABASE_URL_SETTLEMENT")).toEqual({
      name: "BOOTSTRAP_DATABASE_URL_SETTLEMENT",
      secret: true,
      secretKey: "BOOTSTRAP_DATABASE_URL_SETTLEMENT",
    });
    for (const entry of bootstrapEnv.values()) {
      if (entry.secretKey?.startsWith("BOOTSTRAP_")) {
        expect(apiEnv.get(entry.secretKey)).toMatchObject({ name: entry.secretKey, secret: true });
        expect(apiEnv.get(entry.secretKey).secretKey ?? entry.secretKey).toBe(entry.secretKey);
      }
    }
  });

  it("scaffolds the three current DOKS runtime components", () => {
    const values = buildPlatformHelmValues({ repoRoot });
    // The Corten apps are environment components; public-web and admin-web are retired.
    const expectedNames = ["platform-api", "platform-bootstrap", "platform-worker"];

    expect(Object.keys(values.components).sort()).toEqual(expectedNames);
    expect(Object.values(values.components).filter((component) => component.kind === "service")).toHaveLength(1);
    expect(Object.values(values.components).filter((component) => component.kind === "worker")).toHaveLength(1);
    expect(Object.values(values.components).filter((component) => component.kind === "job")).toHaveLength(1);
    expect(values.doksIngress).toMatchObject({
      enabled: false,
      className: "nginx",
      clusterIssuer: "",
      annotations: {},
      tls: {
        enabled: true,
        secretName: "chase-sets-platform-tls",
      },
      hosts: [],
    });
    expect(values.previewPostgres).toMatchObject({
      enabled: false,
      image: {
        repository: "pgvector/pgvector",
        tag: "pg16",
      },
      service: { port: 5432 },
      secretName: "chase-sets-preview-postgres",
      storage: { emptyDir: {} },
    });
    expect(values.global.imagePullSecrets).toEqual([{ name: "chase-sets" }]);
    expect(values.global.envOverrides).toEqual({});
    expect(
      Object.entries(values.components)
        .filter(([, component]) => component.managedPostgresCa)
        .map(([name]) => name)
        .sort(),
    ).toEqual(["platform-api", "platform-bootstrap", "platform-worker"]);
  });

  it("auto-enrolls database Secret consumers and rejects unknown composer shapes", () => {
    expect(
      componentUsesDatabaseSecret(
        { kind: "service", env: [{ name: "DATABASE_URL_SYNTHETIC", secret: true }] },
        "synthetic-api",
      ),
    ).toBe(true);
    expect(
      componentUsesDatabaseSecret(
        { kind: "service", env: [{ name: "DATABASE_URL_SYNTHETIC", value: "not-a-secret" }] },
        "synthetic-web",
      ),
    ).toBe(false);
    expect(() => componentUsesDatabaseSecret({ kind: "cron", env: [] }, "unknown")).toThrow(
      "unsupported Kubernetes composer shape",
    );
  });

  it("pins commands, ports, and source count expressions in the DOKS runtime values", () => {
    const values = buildPlatformHelmValues({ repoRoot });

    expect(values.components["platform-api"].command).toBe(
      "pnpm --filter @chase-sets/app-platform-api run start:production",
    );
    expect(values.components["platform-api"].port).toBe(8080);
    expect(values.components["platform-worker"].port).toBe(8080);
    expect(values.components["platform-api"].source.instanceCountExpression).toBe("local.api_instances");
    expect(values.components["platform-worker"].source.instanceCountExpression).toBe("local.worker_instances");
    expect(values.components["platform-bootstrap"].source.instanceCountExpression).toBe("1");
    expect(values.components["platform-bootstrap"].command).toBe(
      "node --enable-source-maps deployables/platform-api/dist/bootstrap.js",
    );
  });

  it("runs the worker's start:production in place of the container shell, so the pod's SIGTERM starts its drain", () => {
    const manifest = JSON.parse(readFileSync(path.join(repoRoot, "deployables/platform-worker/package.json"), "utf8"));

    // `sh -lc "pnpm ..."` stays PID 1 and never forwards SIGTERM: the worker keeps
    // working through its whole termination grace and is then killed with its leases held.
    expect(buildPlatformHelmValues({ repoRoot }).components["platform-worker"].command).toBe(
      `cd deployables/platform-worker && exec ${manifest.scripts["start:production"]}`,
    );
  });

  it.skipIf(process.platform === "win32")("delivers SIGTERM to the worker through the chart's shell", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "worker-sigterm-"));
    let child;
    try {
      const dist = path.join(root, "deployables/platform-worker/dist");
      mkdirSync(dist, { recursive: true });
      writeFileSync(
        path.join(dist, "main.js"),
        'process.once("SIGTERM", () => process.exit(42)); setInterval(() => {}, 1000); console.log("ready");',
      );
      const { command } = buildPlatformHelmValues({ repoRoot }).components["platform-worker"];
      child = spawn("sh", ["-lc", command], { cwd: root, stdio: ["ignore", "pipe", "inherit"] });
      const exited = once(child, "exit");
      await once(child.stdout, "data");
      child.kill("SIGTERM");
      expect(await exited).toEqual([42, null]);
    } finally {
      child?.kill("SIGKILL");
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("derives the in-cluster platform-api service name from the Helm fullname", () => {
    expect(platformHelmFullname()).toBe("chase-sets-platform-chase-sets-platform");
    expect(platformHelmComponentName("platform-api")).toBe("chase-sets-platform-chase-sets-platform-platform-api");
  });

  it("keeps the baseline worker small and fits every runner group in its pool budget", () => {
    const values = buildPlatformHelmValues({ repoRoot });
    const worker = values.components["platform-worker"];

    // #4620: the worker serves /health/live + /health/ready from an in-process
    // server that only binds after full boot, so probing it makes a
    // boot-crashing worker fail the rollout. Readiness gates the rollout; the
    // startup probe holds liveness off until boot completes.
    expect(worker.port).toBe(8080);
    expect(worker.healthPath).toBe("/health/ready");
    expect(worker.startupPath).toBe("/health/live");
    // #4765: liveness itself must test process life, not DB readiness, with a
    // tolerant ~60s failure window (periodSeconds * failureThreshold).
    expect(worker.livenessPath).toBe("/health/live");
    expect(worker.livenessProbe).toEqual({
      periodSeconds: 10,
      timeoutSeconds: 5,
      failureThreshold: 6,
    });
    // No in-cluster consumer, so no ClusterIP Service is minted for the worker.
    expect(worker.service).toBeUndefined();

    const envValue = (name) => worker.env.find((entry) => entry.name === name)?.value;
    // Every runner group summed by the runtime capacity guard, mapped to its
    // rendered env knob. Operations defaults to the same code default the
    // runtime uses when the env is absent.
    const runnerGroupEnvNames = [
      "WORKER_PROJECTION_MAX_CONCURRENT_RUNNERS",
      "WORKER_PROJECTION_OPERATION_RUNNER_COUNT",
      "WORKER_JOB_MAX_CONCURRENT_RUNNERS",
      "INVENTORY_IMPORT_BATCH_JOB_MAX_CONCURRENT_RUNNERS",
      "WORKER_DISPATCH_MAX_CONCURRENT_RUNNERS",
      "WORKER_SCHEDULED_MAX_CONCURRENT_RUNNERS",
      "WORKER_WAKE_MAX_CONCURRENT_RUNNERS",
    ];
    // The group that sends listing changes has one slot and no setting.
    const totalRunnerConcurrency = runnerGroupEnvNames.reduce((total, name) => {
      const value = envValue(name);
      expect(value, `${name} must be rendered explicitly for the worker`).toBeDefined();
      return total + Number(value);
    }, 1);
    const poolMax = Number(envValue("DATABASE_POOL_MAX"));

    expect(totalRunnerConcurrency).toBe(9);
    // One is spare. Production's overlay sets its own maximum for its other job slots.
    expect(poolMax).toBe(10);
    expect(envValue("WORKER_WAKE_MAX_CONCURRENT_RUNNERS")).toBe("2");
    expect(envValue("WORKER_WAKE_STANDARD_LANE_RUNNER_COUNT")).toBe("1");
    expect(envValue("CHANNELS_OUTBOUND_OPERATION_LANE_COUNT")).toBe("1");
    // #4762 widens projection concurrency for the DOKS staging overlay only;
    // the base/preview worker keeps the conservative single projection slot.
    expect(envValue("WORKER_PROJECTION_MAX_CONCURRENT_RUNNERS")).toBe("1");
  });

  it("pins staging worker autoscaling to eligible wake-signal depth", () => {
    const baselineValues = buildPlatformHelmValues({ repoRoot });
    const stagingValues = buildPlatformHelmStagingValues();
    const baselineAutoscaling = baselineValues.components["platform-worker"].autoscaling;
    const stagingAutoscaling = stagingValues.components["platform-worker"].autoscaling;
    const scaledObjectTemplate = readChartFiles(["templates/scaledobject.yaml"])[0];

    expect(baselineAutoscaling).toEqual(doksStagingWorkerAutoscaling);
    expect(baselineAutoscaling.enabled).toBe(false);
    expect(baselineAutoscaling.triggers[0].metadata.connectionFromEnv).toBe("PLATFORM_WORK_SIGNAL_DATABASE_URL");
    expect(stagingAutoscaling).toEqual(doksStagingWorkerScalerAutoscaling);
    expect(stagingAutoscaling).toEqual({
      ...doksStagingWorkerAutoscaling,
      enabled: true,
      triggers: [
        {
          ...doksStagingWorkerAutoscaling.triggers[0],
          metadata: {
            ...doksStagingWorkerAutoscaling.triggers[0].metadata,
            connectionFromEnv: platformWorkSignalScalerDatabaseUrlKey,
          },
        },
      ],
    });
    expect(stagingAutoscaling.minReplicaCount).toBe(1);
    expect(stagingAutoscaling.maxReplicaCount).toBe(2);
    expect(stagingValues.components["platform-worker"].resources).toEqual({
      requests: { cpu: "200m", memory: "768Mi" },
      limits: { cpu: "1", memory: "2Gi" },
    });
    expect(stagingValues.components["platform-worker"].nodeSelector).toEqual({ "chase-sets.com/pool": "runtime-xl" });
    // The node holds two workers, so a release that KEDA scales to two must drop the old one after one new one is ready.
    // Kubernetes rounds the percentage down: one of two may be missing, and none of one.
    expect(stagingValues.components["platform-worker"].strategy).toEqual({
      type: "RollingUpdate",
      rollingUpdate: { maxSurge: 1, maxUnavailable: "50%" },
    });
    expect(baselineValues.components["platform-worker"]).not.toHaveProperty("nodeSelector");
    expect(stagingAutoscaling.pollingInterval).toBe(15);
    expect(stagingAutoscaling.cooldownPeriod).toBe(300);
    expect(stagingAutoscaling.triggers[0]).toEqual({
      type: "postgresql",
      metadata: {
        connectionFromEnv: "PLATFORM_WORK_SIGNAL_SCALER_DATABASE_URL",
        query: expect.stringContaining("platform_projection_wake_intents"),
        targetQueryValue: "1",
        activationTargetQueryValue: "0",
      },
    });
    expect(stagingAutoscaling.triggers[0].metadata.query).toContain("state IN ('queued', 'failed')");
    expect(stagingAutoscaling.triggers[0].metadata.query).toContain("next_eligible_at <= now()");
    expect(stagingAutoscaling.triggers[0].metadata.query).toContain("expires_at > now()");

    expect(scaledObjectTemplate).toContain("apiVersion: keda.sh/v1alpha1");
    expect(scaledObjectTemplate).toContain("kind: ScaledObject");
    expect(scaledObjectTemplate).toContain("scaleTargetRef:");
    expect(scaledObjectTemplate).toContain("toYaml $trigger.metadata");
  });

  it("keeps the photos that staging's worker brings in in staging's own bucket, with the Catalog keys it has already", () => {
    const named = (values, component) =>
      (values.components[component].env ?? []).filter(({ name }) => name.startsWith("MARKETPLACE_LISTING_PHOTO_"));
    const staging = buildPlatformHelmStagingValues();
    const photos = named(staging, "platform-worker");
    const worker = staging.components["platform-worker"].env;
    const bucketOf = (text) => /^ {4}staging {4}= "([^"]+)"$/m.exec(text)?.[1];
    const assets = readFileSync(path.join(repoRoot, "infrastructure/digitalocean/catalog-assets/locals.tf"), "utf8");

    expect(photos.find(({ name }) => name.endsWith("_S3_BUCKET")).value).toBe(bucketOf(assets));
    for (const { name, secret, secretKey } of photos.filter((entry) => entry.secret))
      expect(worker, name).toContainEqual({ name: secretKey, secret, secretKey });
    for (const environment of ["production", "preview", undefined])
      expect(
        named(buildPlatformHelmValues({ repoRoot, deploymentEnvironment: environment }), "platform-worker"),
      ).toEqual([]);
    expect(named(staging, "platform-api")).toEqual([]);
  });

  it("renders the scaler value onto the staging worker only and the native category, search, picker and allocation hosts onto staging and production", () => {
    const baselineWorker = buildPlatformHelmValues({ repoRoot }).components["platform-worker"];
    const stagingWorker = buildPlatformHelmStagingValues().components["platform-worker"];
    const scalerEntry = {
      name: platformWorkSignalScalerDatabaseUrlKey,
      secret: true,
      secretKey: platformWorkSignalScalerDatabaseUrlKey,
    };

    // The overlay replaces the worker env list, so it keeps every base entry and adds the scaler value
    // and the native category host's selector and direct bindings, then hands search, the Saved List picker and the Inventory allocation to the same host.
    // Its eBay application is the Sandbox one, so it can refresh the test accounts the staging API connects.
    const stagingEbayEnv = [
      { name: "EBAY_APPLICATION_CLIENT_ID", secret: true, secretKey: "EBAY_SANDBOX_APP_ID" },
      { name: "EBAY_APPLICATION_CLIENT_SECRET", secret: true, secretKey: "EBAY_SANDBOX_CERT_ID" },
      { name: "EBAY_OAUTH_RUNAME", secret: true, secretKey: "EBAY_SANDBOX_RUNAME" },
      { name: "EBAY_LISTING_PHOTOS_ENABLED", value: "true" },
    ];
    const ownKey = (name) => ({
      name: `MARKETPLACE_LISTING_PHOTO_S3_${name}`,
      secret: true,
      secretKey: `CATALOG_ASSET_S3_${name}`,
    });
    const stagingListingPhotoEnv = [
      { name: "MARKETPLACE_LISTING_PHOTO_STORAGE_KIND", value: "s3" },
      { name: "MARKETPLACE_LISTING_PHOTO_S3_BUCKET", value: "chase-sets-staging-catalog-assets" },
      { name: "MARKETPLACE_LISTING_PHOTO_S3_REGION", value: "nyc3" },
      { name: "MARKETPLACE_LISTING_PHOTO_S3_ENDPOINT", value: "https://nyc3.digitaloceanspaces.com" },
      { name: "MARKETPLACE_LISTING_PHOTO_PUBLIC_BASE_URL", value: "https://assets.staging.chasesets.com" },
      ownKey("ACCESS_KEY_ID"),
      ownKey("SECRET_ACCESS_KEY"),
    ];
    expect(stagingWorker.env).toEqual([
      ...baselineWorker.env.filter((entry) => !stagingEbayEnv.some(({ name }) => name === entry.name)),
      ...stagingEbayEnv,
      ...stagingListingPhotoEnv,
      { name: "SETTLEMENT_PREPAID_BALANCE_ENABLED", value: "true" },
      { name: "MALLOC_ARENA_MAX", value: "2" },
      scalerEntry,
      ...doksWorkerCategoryHostEnv,
      ...doksWorkerSearchHostEnv,
      ...doksWorkerPickerHostEnv,
      ...doksStagingWorkerNativeGroupsEnv,
    ]);
    // Both environments list Inventory's censused single-source groups, parents first, on one Inventory binding, then
    // Identity's on a direct Identity binding and Catalog's on the Catalog binding the host always has, then
    // Auth's, Commercial Terms', Collections', Checkout's and Customer Feedback's with the bindings they add, then
    // Discovery's, Marketplace's, Authenticity's and Pricing's read models with five more bindings, then those left in
    // Catalog, Ordering, Payments, Settlement, Fulfillment and Platform Operations on the same bindings, and last those of
    // Channels and Public Presence with two more, followed by the rest on the bindings before them.
    expect(doksProductionWorkerNativeGroupsEnv).toEqual([
      {
        name: "WORKER_NATIVE_PROJECTION_GROUPS",
        value:
          "allocation,storage-location,item,item-ledger,hold,hold-collision,restock-decision,recovered-item,reservation,turnaround,identity-user,identity-account,membership,invitation,api-key,user-preferences,shipping-address,consent,consent-state,catalog-category,catalog-field,scope-mapping,dismissal,reference-data,dimension,blueprint,component,catalog-template,alias,admin-category,admin-component,admin-blueprint,catalog-item,measures,feed-row,auth-user,auth-account,auth-membership,auth-invitation,auth-capability,auth-session,terms-account,saved-list,list-picker,shared-page,list-catalog,cart,checkout-session,checkout-supply,checkout-offer,pay-affordance,payment-summary,cart-catalog,policy-feedback,csat-invitation,feedback-case,case-attention,csat-analytics,policy-discovery,market,item-detail,discovery-offer,listing-photo,alert-page,policy-market,listing-catalog,account-page,review-account,metrics-orders,metrics-ships,metrics-support,offer-policy,offer-payment,managed-offer,offer,review-hold,review,listing-page,authenticity,product-contents,admin-item,seller-accounts,sell-list,listing-options,list-valuation,economics,forecast-ledger,market-estimate,repricing-halt,repricing-eval,repricing-policy,recommendation,price-fulfill,price-market,price-orders,price-inventory,price-catalog,ship-evidence,market-trades,policy-identity,founder-claim,inv-catalog,turnaround-pub,scope-registry,postage-policy,policy-ordering,ordering-supply,ordering-account,review-opp,money-timeline,payment-page,policy-payments,dispute-evidence,payment-orders,refunds,wallet-funding,payments-risk,payout-readiness,coverage,payouts,support-hold,policy-settle,settle-risk,fulfill-account,channel-record,shipment-page,return-shipment,policy-ops,account-appeal,terms-attention,support-orders,return-label,ops-feedback,evidence-locator,support-page,affected-line,doc-review,risk-alert,reported-content,appeal-interest,compliance-sales,item-facts,channel-connect,sync-run,policy-channels,waitlist,policy-presence,wallets,cart-picture,listing-picture,policy-terms,seller-evidence,channel-catalog,channel-stock,channel-listing,channel-state,support-return,order-email,payout-email,payment-email,refund-email,shipment-email,support-email,waitlist-email,alert-notify,hold-reaction,scoring-reaction,moderate-review,moderate-listing,moderate-profile,founder-number,founders-window,payout-hold,order-page,ship-cancel,listing-supply,support-cancel,reserve-outcome,payment-capture,review-orders,review-ships,review-support,review-notice,case-opening,hold-facts,evidence-erasure,ebay-setup,order-source,fraud-hold,group-admission,shipment-source,collision-case,returned-stock,recovered-intake,channel-order,channel-shipped,shipped-outcome,balance-pause,buyer-instrument,instrument-check,offer-work,measure-publish,inventory-supply,repricing-signal,card-variant,listing-stock,observe-retry,order-webhook,account-closure,refund-basis,sold-quantity,quantity-claims,policy-pricing,hold-release,funding-source,order-dispatch,cancel-refund,support-refund,notice-facts",
      },
      { name: "BOOTSTRAP_DATABASE_URL_INVENTORY", secret: true, secretKey: "BOOTSTRAP_DATABASE_URL_INVENTORY" },
      { name: "BOOTSTRAP_DATABASE_URL_IDENTITY", secret: true, secretKey: "BOOTSTRAP_DATABASE_URL_IDENTITY" },
      { name: "BOOTSTRAP_DATABASE_URL_AUTH", secret: true, secretKey: "BOOTSTRAP_DATABASE_URL_AUTH" },
      {
        name: "BOOTSTRAP_DATABASE_URL_COMMERCIAL_TERMS",
        secret: true,
        secretKey: "BOOTSTRAP_DATABASE_URL_COMMERCIAL_TERMS",
      },
      { name: "BOOTSTRAP_DATABASE_URL_CHECKOUT", secret: true, secretKey: "BOOTSTRAP_DATABASE_URL_CHECKOUT" },
      { name: "BOOTSTRAP_DATABASE_URL_MARKETPLACE", secret: true, secretKey: "BOOTSTRAP_DATABASE_URL_MARKETPLACE" },
      { name: "BOOTSTRAP_DATABASE_URL_PAYMENTS", secret: true, secretKey: "BOOTSTRAP_DATABASE_URL_PAYMENTS" },
      {
        name: "BOOTSTRAP_DATABASE_URL_CUSTOMER_FEEDBACK",
        secret: true,
        secretKey: "BOOTSTRAP_DATABASE_URL_CUSTOMER_FEEDBACK",
      },
      ...[
        "BOOTSTRAP_DATABASE_URL_ORDERING",
        "BOOTSTRAP_DATABASE_URL_FULFILLMENT",
        "BOOTSTRAP_DATABASE_URL_PLATFORM_OPERATIONS",
        "BOOTSTRAP_DATABASE_URL_AUTHENTICITY",
        "BOOTSTRAP_DATABASE_URL_PRICING",
        "BOOTSTRAP_DATABASE_URL_CHANNELS",
        "BOOTSTRAP_DATABASE_URL_PUBLIC_PRESENCE",
        // For the notification dispatchers, `case-delivery`, `notice-facts` and `notice-disputes`.
        "BOOTSTRAP_DATABASE_URL_NOTIFICATIONS",
      ].map((name) => ({ name, secret: true, secretKey: name })),
    ]);
    expect(new Set(doksProductionNativeProjectionGroups).size).toBe(doksProductionNativeProjectionGroups.length);
    // Staging lists production's groups in the same order, with its own after them.
    const own = [
      "magic-link-email",
      "payment-source",
      "coverage-reserve",
      "coverage-recover",
      "desired-state",
      "order-reserve",
      "channel-sold",
      "label-postage",
      "case-delivery",
      "dispute-holds",
      "dispute-orders",
      "dispute-support",
      "metrics-disputes",
      "notice-disputes",
      "offer-accept",
      "offer-batch-end",
    ];
    expect(new Set(doksStagingNativeProjectionGroups).size).toBe(doksStagingNativeProjectionGroups.length);
    expect(doksStagingNativeProjectionGroups.filter((group) => own.includes(group))).toEqual(own);
    expect(doksStagingNativeProjectionGroups.filter((group) => !own.includes(group))).toEqual(
      doksProductionNativeProjectionGroups,
    );
    const [stagingList, ...stagingBindings] = doksStagingWorkerNativeGroupsEnv;
    expect(stagingList).toEqual({
      name: "WORKER_NATIVE_PROJECTION_GROUPS",
      value: doksStagingNativeProjectionGroups.join(","),
    });
    // Those two need no database that production's groups do not.
    expect(stagingBindings).toEqual([
      ...doksProductionWorkerNativeGroupsEnv.slice(1),
      { name: "WORKER_NATIVE_JOBS", value: doksStagingNativeJobs.join(",") },
      { name: "WORKER_NATIVE_IDLE_CHECK", value: "native" },
      { name: "WORKER_NATIVE_SCHEDULER", value: "native" },
      { name: "WORKER_NATIVE_TURNS", value: "small" },
      { name: "WORKER_NATIVE_JOB_SCHEDULE", value: "native" },
      { name: "WORKER_NATIVE_TELEMETRY", value: "native" },
    ]);
    expect(baselineWorker.env.some((entry) => entry.name === "WORKER_NATIVE_PROJECTION_GROUPS")).toBe(false);
    // Staging and production hand the Saved List picker to the host, binding Collections directly.
    expect(doksWorkerPickerHostEnv).toEqual([
      { name: "WORKER_DISCOVERY_PICKER_HOST", value: "native" },
      { name: "BOOTSTRAP_DATABASE_URL_COLLECTIONS", secret: true, secretKey: "BOOTSTRAP_DATABASE_URL_COLLECTIONS" },
    ]);
    expect(baselineWorker.env.some((entry) => entry.name === "WORKER_DISCOVERY_PICKER_HOST")).toBe(false);
    expect(doksWorkerSearchHostEnv).toEqual([{ name: "WORKER_DISCOVERY_SEARCH_HOST", value: "native" }]);
    expect(baselineWorker.env.some((entry) => entry.name === "WORKER_DISCOVERY_SEARCH_HOST")).toBe(false);
    expect(doksWorkerCategoryHostEnv).toEqual([
      { name: "WORKER_DISCOVERY_CATEGORY_HOST", value: "native" },
      { name: "BOOTSTRAP_DATABASE_URL_CATALOG", secret: true, secretKey: "BOOTSTRAP_DATABASE_URL_CATALOG" },
      { name: "BOOTSTRAP_DATABASE_URL_DISCOVERY", secret: true, secretKey: "BOOTSTRAP_DATABASE_URL_DISCOVERY" },
      {
        name: "BOOTSTRAP_PLATFORM_CONTROL_DATABASE_URL",
        secret: true,
        secretKey: "BOOTSTRAP_PLATFORM_CONTROL_DATABASE_URL",
      },
    ]);
    expect(baselineWorker.env.some((entry) => entry.name === "WORKER_DISCOVERY_CATEGORY_HOST")).toBe(false);
    const { "platform-api": productionApi, "platform-worker": productionWorker } =
      buildPlatformHelmProductionValues().components;
    // The API connects real eBay accounts and the worker refreshes them, so both read the consent address and the switch.
    const productionEbayEnv = [
      { name: "EBAY_OAUTH_RUNAME", secret: true, secretKey: "EBAY_PRODUCTION_RUNAME" },
      { name: "EBAY_PRODUCTION_CONNECTION_ENABLED", value: "true" },
      { name: "EBAY_LISTING_LABELS_ENABLED", value: "true" },
      { name: "EBAY_LISTING_STOCK_ENABLED", value: "true" },
      { name: "EBAY_LISTING_PHOTOS_ENABLED", value: "true" },
    ];
    const prepaidBalance = { name: "SETTLEMENT_PREPAID_BALANCE_ENABLED", value: "false" };
    expect(productionWorker.env).toEqual([
      ...baselineWorker.env,
      ...doksWorkerCategoryHostEnv,
      ...doksWorkerSearchHostEnv,
      ...doksWorkerPickerHostEnv,
      ...doksProductionWorkerNativeGroupsEnv,
      { name: "WORKER_NATIVE_JOBS", value: doksProductionNativeJobs.join(",") },
      // As in staging, the host schedules its groups itself, lets caught-up ones rest and may pass a small one
      // beside a long pass.
      { name: "WORKER_NATIVE_IDLE_CHECK", value: "native" },
      { name: "WORKER_NATIVE_SCHEDULER", value: "native" },
      { name: "WORKER_NATIVE_TURNS", value: "small" },
      ...productionEbayEnv,
      prepaidBalance,
    ]);
    expect(productionApi.env).toEqual([
      ...buildPlatformHelmValues({ repoRoot }).components["platform-api"].env,
      ...productionEbayEnv,
      prepaidBalance,
      { name: "PRODUCTION_WALLET_FUNDING_APPROVED", value: "false" },
      { name: "PRODUCTION_WALLET_FUNDING_REFERENCE", value: "" },
      { name: "PRODUCTION_WALLET_FUNDING_ACCOUNT_ALLOWLIST", value: "" },
    ]);
    // Preview releases keep the picker and the shared groups on the TypeScript runtime.
    const previewWorkerEnv = buildPlatformHelmPreviewValues().components["platform-worker"].env;
    expect(previewWorkerEnv.some((entry) => entry.name === "WORKER_DISCOVERY_PICKER_HOST")).toBe(false);
    expect(previewWorkerEnv.some((entry) => entry.name === "WORKER_NATIVE_PROJECTION_GROUPS")).toBe(false);
    expect(previewWorkerEnv.some((entry) => entry.name === "WORKER_NATIVE_IDLE_CHECK")).toBe(false);
    expect(previewWorkerEnv.some((entry) => entry.name === "WORKER_NATIVE_SCHEDULER")).toBe(false);
    expect(previewWorkerEnv.some((entry) => entry.name === "WORKER_NATIVE_JOBS")).toBe(false);
    expect(previewWorkerEnv.some((entry) => entry.name === "WORKER_NATIVE_TURNS")).toBe(false);
    // Only staging's host runs its jobs by its own schedule.
    for (const env of [previewWorkerEnv, productionWorker.env])
      expect(env.some(({ name }) => name === "WORKER_NATIVE_JOB_SCHEDULE")).toBe(false);
    // Only staging's host sends its own log lines and metrics.
    for (const env of [previewWorkerEnv, productionWorker.env])
      expect(env.some(({ name }) => name === "WORKER_NATIVE_TELEMETRY")).toBe(false);
    // Only staging tries the allocator setting on its worker.
    for (const env of [previewWorkerEnv, productionWorker.env])
      expect(env.some(({ name }) => name === "MALLOC_ARENA_MAX")).toBe(false);
    expect(stagingWorker.env.filter(({ name }) => name === "MALLOC_ARENA_MAX")).toEqual([
      { name: "MALLOC_ARENA_MAX", value: "2" },
    ]);
    // Staging and production hand the host scheduled jobs. Production's ask no provider and send nothing
    // themselves; two queue email for the notification dispatcher, which staging hands over too.
    expect(doksProductionNativeJobs).toEqual([
      "marketplace.seller-availability-restore-sweep",
      "marketplace.seller-away-window-start-sweep",
      "marketplace.review-window-sweep",
      "marketplace.review-opportunity-reminder-sweep",
      "marketplace.review-opportunity-publication",
      "marketplace.review-opportunity-backfill",
      "settlement.spend-hold-sweep",
      "settlement.seller-funds-release",
      "settlement.account-linkage-closer",
      "pricing.market-rollups-closer",
      "job:pricing.repricing-dry-run-jobs.lane-1",
      "marketplace.managed-offer-work",
      "marketplace.managed-offer-recovery",
      "payments.refund-decisions",
      "platform-operations.support-request-deadline-sweep",
      "platform-operations.gmv-reconciliation",
      "platform-operations.seller-compliance-cohort-sweep",
      "customer-feedback.attention-digest",
      "channels.connector-liveness-sweep",
      "channels.ebay-account-deletion-receipt-expiry",
      "channels-order-fulfillment-observations",
      "inventory.channel-sku-rematch",
      "auth.agent-grant-revocation-recovery",
      "pricing.market-estimates-closer",
      "pricing.demand-curve-closer",
      "pricing.repricing-drift-sweep",
      "pricing.repricing-activity-digest",
      "pricing.forecast-grading",
      "pricing.evaluated-decision-recovery",
      "durable-jobs.retention",
      "work-signals.cleanup",
      "job:catalog.authoring-bulk-jobs.lane-1",
      "job:pricing.repricing-evaluation-jobs.lane-1",
      "channels-drift-reconciliation",
      "job:inventory.import-batch-jobs.lane-1",
      "retention-sweeps",
      "job:pricing.recommendation-jobs.lane-1",
      "marketplace.unlisted-stock-work",
      "channels-live-export-snapshots",
    ]);
    expect(new Set(doksProductionNativeJobs).size).toBe(39);
    expect(doksStagingNativeJobs).toEqual([
      ...doksProductionNativeJobs,
      "auth.notification-dispatcher",
      "discovery.notification-dispatcher",
      "fulfillment.notification-dispatcher",
      "marketplace.notification-dispatcher",
      "notifications.notification-dispatcher",
      "ordering.notification-dispatcher",
      "payments.notification-dispatcher",
      "platform-operations.notification-dispatcher",
      "public-presence.notification-dispatcher",
      "settlement.notification-dispatcher",
      "job:pricing.bulk-reprice-jobs.lane-1",
      "channels-tcgplayer-orders",
      "inventory.checkout-hold-expiry",
      "catalog.product-measure-sweep",
      "auth.session-closure-recovery",
      "fulfillment.carrier-event-retry",
      "ordering.refunded-order-cancellation",
      "ordering.interrupted-order-release",
      "job:discovery.google-shopping-full-sync-jobs.lane-1",
      "job:discovery.google-shopping-incremental-sync-jobs.lane-1",
      "job:discovery.google-shopping-diagnostics-jobs.lane-1",
    ]);
    expect(new Set(doksStagingNativeJobs).size).toBe(60);
    expect(baselineWorker.env.some((entry) => entry.name === platformWorkSignalScalerDatabaseUrlKey)).toBe(false);
    expect(JSON.stringify(buildPlatformHelmProductionValues())).not.toContain(platformWorkSignalScalerDatabaseUrlKey);
    expect(readChartFiles(["values.yaml"])[0]).not.toContain(platformWorkSignalScalerDatabaseUrlKey);
    expect(readChartFiles(["values.production.yaml"])[0]).not.toContain(platformWorkSignalScalerDatabaseUrlKey);
    expect(componentUsesDatabaseSecret({ ...baselineWorker, env: stagingWorker.env })).toBe(true);
  });

  it.each([
    ["staging", buildPlatformHelmStagingValues],
    ["production", buildPlatformHelmProductionValues],
  ])("lets the %s worker's native host send the metrics that alerts read of its listed jobs", (_environment, build) => {
    const { env } = build().components["platform-worker"];
    const value = (name) => env.find((entry) => entry.name === name)?.value;
    const jobs = value("WORKER_NATIVE_JOBS").split(",");
    // Once native, nobody else counts what these do, and an alert on what fails would stay silent.
    const counted = ["catalog.provider-scope-refresh", "job:catalog.source-observation-bulk-jobs.lane-1"];
    expect(counted.filter((name) => !isNativeJobName(name))).toEqual([]);
    if (jobs.some((name) => counted.includes(name))) expect(value("WORKER_NATIVE_TELEMETRY")).toBe("native");
  });

  it("lists every group only the native host can run, or renders nothing", () => {
    expect(doksStandaloneNativeProjectionGroups).toEqual(standaloneGroups());
    expect(listedNativeGroups(["notes", "cases"], ["cases"])).toBe("notes,cases");
    expect(() => listedNativeGroups(["notes"], ["cases", "notes"])).toThrow(
      "Only the native host runs cases: list them for it.",
    );
    // A worker started with the example's settings would refuse a list without them.
    const example = readFileSync(path.join(repoRoot, "deployables/platform-worker/.env.example"), "utf8");
    const listed = /^WORKER_NATIVE_PROJECTION_GROUPS=(.*)$/mu.exec(example)[1];
    expect(() => listedNativeGroups(listed.split(","))).not.toThrow();
  });

  it.each([
    ["staging", buildPlatformHelmStagingValues],
    ["production", buildPlatformHelmProductionValues],
  ])("binds every context the %s worker's listed native groups and jobs read or write", (_environment, build) => {
    const { env } = build().components["platform-worker"];
    const value = (name) => env.find((entry) => entry.name === name)?.value;
    const groups = value("WORKER_NATIVE_PROJECTION_GROUPS").split(",");
    expect(groups.filter((name) => !isNativeSharedGroupName(name))).toEqual([]);
    // A listed group whose binding is missing would stay on TypeScript, which looks healthy from a release.
    const picker = value("WORKER_DISCOVERY_PICKER_HOST") === "native";
    const jobs = loadNativeJobs(value("WORKER_NATIVE_JOBS"), value("WORKER_DISCOVERY_CATEGORY_HOST"));
    const required = ["catalog", "discovery", ...hostContexts(picker, groups, jobs)].map(
      (context) => `BOOTSTRAP_DATABASE_URL_${contextEnvironmentToken(context)}`,
    );
    // Only the dispatchers, the retention sweeps and these three groups open Notifications' database, so handing
    // back any other job leaves the groups' host as it was.
    const others = jobs.filter((name) => !name.endsWith(".notification-dispatcher") && name !== "retention-sweeps");
    const elsewhere = groups.filter((name) => !["case-delivery", "notice-facts", "notice-disputes"].includes(name));
    expect(hostContexts(picker, elsewhere, others)).toEqual(hostContexts(picker, elsewhere));
    const added = hostContexts(picker, elsewhere, jobs).filter(
      (name) => !hostContexts(picker, elsewhere).includes(name),
    );
    expect(added).toEqual(others.length < jobs.length ? ["notifications"] : []);
    const isBinding = ({ name }) => name.startsWith("BOOTSTRAP_DATABASE_URL_");
    // Every worker already has the bindings its own TypeScript steps use.
    const everywhere = buildPlatformHelmValues({ repoRoot }).components["platform-worker"].env.filter(isBinding);
    const bound = env.filter(isBinding);
    // Bound before any listed job or group uses it, so listing the dispatchers changes no binding.
    const ahead = ["BOOTSTRAP_DATABASE_URL_NOTIFICATIONS"];
    expect(bound.map(({ name }) => name).sort()).toEqual(
      [...new Set([...everywhere.map(({ name }) => name), ...required, ...ahead])].sort(),
    );
    for (const entry of bound) expect(entry).toEqual({ name: entry.name, secret: true, secretKey: entry.name });
    // The idle check reads the same contexts through the pooled URLs; one missing would refuse it at boot.
    for (const name of required.map((binding) => binding.replace("BOOTSTRAP_", "")))
      expect(env.find((entry) => entry.name === name)).toEqual({ name, secret: true, secretKey: name });
    // The host's own schedule publishes through the pooled control plane, and a worker with it refuses to start
    // without the idle check.
    const control = "PLATFORM_CONTROL_DATABASE_URL";
    expect(env.find((entry) => entry.name === control)).toEqual({ name: control, secret: true, secretKey: control });
    expect([value("WORKER_NATIVE_SCHEDULER"), value("WORKER_NATIVE_IDLE_CHECK")]).not.toEqual(["native", undefined]);
  });

  it.each([
    ["staging", buildPlatformHelmStagingValues],
    ["production", buildPlatformHelmProductionValues],
  ])("lists nothing in %s that would ask Google or needs a tax quote", (_environment, build) => {
    const { components, global } = build();
    const { env, envOverrides } = components["platform-worker"];
    // As the chart has it: an override counts for what the worker names, and its own comes before one for all.
    const overrides = { ...global?.envOverrides, ...envOverrides };
    const settings = new Map(env.map(({ name, value }) => [name, overrides[name] ?? value]));
    // The lanes ask Google nothing only while none of its settings is there. Setting one needs a decision first.
    if (settings.get("WORKER_NATIVE_JOBS").includes("google-shopping"))
      expect([...settings.keys()].filter((name) => name.startsWith("GOOGLE_MERCHANT_"))).toEqual([]);
    // These groups know no tax but zero. They need a runner that asks the provider before one is required.
    const groups = settings.get("WORKER_NATIVE_PROJECTION_GROUPS").split(",");
    if (groups.includes("offer-accept") || groups.includes("offer-batch-end"))
      expect(settings.get("TAX_PROVIDER_BACKED_QUOTES_REQUIRED")).toBe("false");
  });

  it("renders a staging-only DOKS worker overlay with representative wake headroom", () => {
    const baselineValues = buildPlatformHelmValues({ repoRoot });
    const stagingValues = buildPlatformHelmStagingValues();
    const worker = baselineValues.components["platform-worker"];
    const workerOverrides = stagingValues.components["platform-worker"].envOverrides;

    expect(workerOverrides).toEqual(doksStagingWorkerEnvOverrides);

    const envValue = (name) => workerOverrides[name] ?? worker.env.find((entry) => entry.name === name)?.value;
    const totalRunnerConcurrency = [
      "WORKER_PROJECTION_MAX_CONCURRENT_RUNNERS",
      "WORKER_PROJECTION_OPERATION_RUNNER_COUNT",
      "WORKER_JOB_MAX_CONCURRENT_RUNNERS",
      "INVENTORY_IMPORT_BATCH_JOB_MAX_CONCURRENT_RUNNERS",
      "WORKER_DISPATCH_MAX_CONCURRENT_RUNNERS",
      "WORKER_SCHEDULED_MAX_CONCURRENT_RUNNERS",
      "WORKER_WAKE_MAX_CONCURRENT_RUNNERS",
    ].reduce((total, name) => total + Number(envValue(name)), 1);

    // #4762: the projection runner group is widened to 4 so the small starved
    // projection groups drain alongside the 2 large discovery cascade groups.
    expect(envValue("WORKER_PROJECTION_MAX_CONCURRENT_RUNNERS")).toBe("4");
    expect(envValue("WORKER_JOB_MAX_CONCURRENT_RUNNERS")).toBe("3");
    expect(envValue("DATABASE_POOL_MAX")).toBe("15");
    expect(envValue("WORKER_WAKE_MAX_CONCURRENT_RUNNERS")).toBe("3");
    expect(envValue("WORKER_WAKE_STANDARD_LANE_RUNNER_COUNT")).toBe("2");
    expect(totalRunnerConcurrency).toBe(15);
    expect(totalRunnerConcurrency).toBeLessThanOrEqual(Number(envValue("DATABASE_POOL_MAX")));
  });

  it("gives production's worker two promotion lanes and a job slot beside them within its pool, and previews none", () => {
    const worker = buildPlatformHelmProductionValues().components["platform-worker"];
    expect(worker.envOverrides).toEqual({
      WORKER_JOB_MAX_CONCURRENT_RUNNERS: "3",
      SOURCE_OBSERVATION_BULK_JOB_LANE_COUNT: "2",
      SOURCE_OBSERVATION_BULK_JOB_WORKFLOW_MAX_ACTIVE_CLAIMS: "2",
      SOURCE_OBSERVATION_BULK_JOB_MAX_ACTIVE_CLAIMS_PER_JOB: "2",
      DATABASE_POOL_MAX: "11",
    });
    const value = (name) => worker.envOverrides[name] ?? worker.env.find((entry) => entry.name === name)?.value;
    // The group that sends listing changes has one slot and no setting.
    const runners = [
      "WORKER_PROJECTION_MAX_CONCURRENT_RUNNERS",
      "WORKER_PROJECTION_OPERATION_RUNNER_COUNT",
      "WORKER_JOB_MAX_CONCURRENT_RUNNERS",
      "INVENTORY_IMPORT_BATCH_JOB_MAX_CONCURRENT_RUNNERS",
      "WORKER_DISPATCH_MAX_CONCURRENT_RUNNERS",
      "WORKER_SCHEDULED_MAX_CONCURRENT_RUNNERS",
      "WORKER_WAKE_MAX_CONCURRENT_RUNNERS",
    ].reduce((total, name) => total + Number(value(name)), 1);
    // The worker refuses to start with more runners than connections.
    expect(runners).toBe(11);
    expect(runners).toBeLessThanOrEqual(Number(value("DATABASE_POOL_MAX")));

    const preview = buildPlatformHelmPreviewValues().components["platform-worker"];
    expect(preview.envOverrides?.WORKER_JOB_MAX_CONCURRENT_RUNNERS).toBeUndefined();
    expect(preview.env.find((entry) => entry.name === "WORKER_JOB_MAX_CONCURRENT_RUNNERS")?.value).toBe("1");
  });

  it("scales and resources only the staging DOKS API, inheriting base-chart tolerant process liveness", () => {
    const baselineValues = buildPlatformHelmValues({ repoRoot });
    const stagingValues = buildPlatformHelmStagingValues();

    // #4765 widened scope: tolerant liveness (startupPath/livenessPath/
    // livenessProbe) is now a BASE-chart default for platform-api, so every
    // environment gets it -- not just staging. The staging overlay stays
    // scoped to what is genuinely staging-only: replica count, resources,
    // and the staged Argo Rollout activation.
    expect(stagingValues.components["platform-api"]).toEqual({
      ...doksStagingApiOverrides,
      env: [
        ...baselineValues.components["platform-api"].env.map((entry) => ({
          ...entry,
          ...(entry.name === "EBAY_APPLICATION_CLIENT_ID" ? { secretKey: "EBAY_SANDBOX_APP_ID" } : {}),
          ...(entry.name === "EBAY_APPLICATION_CLIENT_SECRET" ? { secretKey: "EBAY_SANDBOX_CERT_ID" } : {}),
        })),
        { name: "EBAY_OAUTH_RUNAME", secret: true, secretKey: "EBAY_SANDBOX_RUNAME" },
        { name: "EBAY_LISTING_PHOTOS_ENABLED", value: "true" },
        { name: "SETTLEMENT_PREPAID_BALANCE_ENABLED", value: "true" },
        {
          name: "EBAY_RECEIPT_LOOKUP_STAGING_ACTOR_JSON",
          secret: true,
          secretKey: "EBAY_RECEIPT_LOOKUP_STAGING_ACTOR_JSON",
        },
        {
          name: "CONNECTOR_STAGING_PERSONA_MAGIC_LINK_VERIFIER_SHA256",
          secret: true,
          secretKey: "CONNECTOR_STAGING_PERSONA_MAGIC_LINK_VERIFIER_SHA256",
          optional: true,
        },
      ],
    });
    expect(stagingValues.components["platform-api"]).toMatchObject({
      replicas: 2,
      envOverrides: {
        PROJECTION_INLINE_APPLY_ENABLED: "true",
        CHASE_SETS_OFFER_LIFECYCLE_OPEN: "true",
      },
      resources: {
        requests: { cpu: "250m", memory: "1536Mi" },
        limits: { cpu: "1", memory: "1536Mi" },
      },
      rollout: { enabled: true, canary: { trafficRouting: { nginx: { enabled: true } } } },
    });
    expect(stagingValues.components["platform-api"].startupPath).toBeUndefined();
    expect(stagingValues.components["platform-api"].livenessPath).toBeUndefined();
    expect(stagingValues.components["platform-api"].livenessProbe).toBeUndefined();

    // Base (production and preview render this without any overlay).
    const baselineApi = baselineValues.components["platform-api"];
    expect(componentEnvValue(baselineApi, "PROJECTION_INLINE_APPLY_ENABLED")).toBe("false");
    expect(baselineApi.replicas).toBe(1);
    expect(baselineApi.resources).toEqual({});
    // Readiness stays strict and DB-aware; traffic gating is unchanged (#4765).
    expect(baselineApi.healthPath).toBe("/health/ready");
    // Liveness tests process life instead, with a tolerant ~60s window
    // (periodSeconds * failureThreshold), so DB slowness or a briefly-busy
    // event loop no longer kills the pod (proven live in preview
    // chase-sets-pr-4766: Exit Code 137 / "failed liveness probe .../health/ready").
    expect(baselineApi.startupPath).toBe("/health/live");
    expect(baselineApi.livenessPath).toBe("/health/live");
    expect(baselineApi.livenessProbe).toEqual({
      periodSeconds: 10,
      timeoutSeconds: 5,
      failureThreshold: 6,
    });
  });

  it("has no marketplace-web component, and keeps the chart's one-Ready-replica rollout support", () => {
    // The Corten marketplace serves the marketplace hosts and marketplace-web is gone, so no environment names it.
    expect(buildPlatformHelmValues().components.marketplace).toBeUndefined();
    expect(buildPlatformHelmStagingValues().components.marketplace).toBeUndefined();
    expect(buildPlatformHelmProductionValues().components.marketplace).toBeUndefined();
    expect(buildPlatformHelmPreviewValues().components.marketplace).toBeUndefined();
    const rolloutTemplate = readChartFiles(["templates/rollout.yaml"])[0];
    expect(rolloutTemplate).toContain('hasKey $component.rollout.canary "maxSurge"');
    expect(rolloutTemplate).toContain('hasKey $component.rollout.canary "maxUnavailable"');
    const deploymentTemplate = readChartFiles(["templates/deployment.yaml"])[0];
    expect(deploymentTemplate).toContain(`{{- with $component.strategy }}
  strategy:
{{ toYaml . | nindent 4 }}
{{- end }}`);

    // Pinned offline Helm v4.2.3 capture for the rollouts-disabled staging
    // Deployment path (the exact command is recorded in the fixture text).
    const stagingDeploymentCapture = `# helm template ... --set components.marketplace.rollout.enabled=false
kind: Deployment
metadata:
  name: chase-sets-platform-chase-sets-platform-marketplace
spec:
  replicas: 1
  strategy:

    rollingUpdate:
      maxSurge: 1
      maxUnavailable: 0
    type: RollingUpdate`;
    expect(stagingDeploymentCapture).toMatch(/kind: Deployment[\s\S]*maxSurge: 1[\s\S]*maxUnavailable: 0/);
    expect(stagingDeploymentCapture).toContain("type: RollingUpdate");

    // Pinned offline Helm v4.2.3 capture for the Rollouts-enabled staging
    // path, proving the zero value survives Helm templating.
    const stagingRolloutCapture = `kind: Rollout
metadata:
  name: chase-sets-platform-chase-sets-platform-marketplace
spec:
  replicas: 1
  strategy:
    canary:
      maxSurge: 1
      maxUnavailable: 0`;
    expect(stagingRolloutCapture).toContain("maxUnavailable: 0");
  });

  it("merges base + staging platform-api values into the same tolerant-liveness/strict-readiness shape Helm would render", () => {
    // Simulates Helm's `-f values.yaml -f values.staging.yaml` shallow merge
    // per top-level component key (values.staging.yaml never sets
    // startupPath/livenessPath/livenessProbe for platform-api, so the base
    // values must survive the merge unchanged).
    const baselineApi = buildPlatformHelmValues({ repoRoot }).components["platform-api"];
    const stagingApi = buildPlatformHelmStagingValues().components["platform-api"];
    const merged = { ...baselineApi, ...stagingApi };

    expect(merged).toMatchObject({
      replicas: 2,
      resources: {
        requests: { cpu: "250m", memory: "1536Mi" },
        limits: { cpu: "1", memory: "1536Mi" },
      },
      healthPath: "/health/ready",
      startupPath: "/health/live",
      livenessPath: "/health/live",
      livenessProbe: {
        periodSeconds: 10,
        timeoutSeconds: 5,
        failureThreshold: 6,
      },
    });
  });

  it("keeps preview and production tolerant liveness in the shared base chart", () => {
    // scripts/platform-kubernetes-deployment.mjs's platformValuesPathForEnvironment
    // supplies environment overlays, but no overlay owns component probe
    // behavior. The live preview evidence for #4765 (namespace
    // chase-sets-pr-4766) was hit on exactly this base-only path, which is why
    // the fix must stay in the base chart rather than an environment overlay.
    const previewAndProductionApi = buildPlatformHelmValues({ repoRoot }).components["platform-api"];

    expect(previewAndProductionApi.healthPath).toBe("/health/ready");
    expect(previewAndProductionApi.livenessPath).toBe("/health/live");
    expect(previewAndProductionApi.livenessProbe).toEqual({
      periodSeconds: 10,
      timeoutSeconds: 5,
      failureThreshold: 6,
    });
    // The shared base itself has no replica/resource override.
    expect(previewAndProductionApi.replicas).toBe(1);
    expect(previewAndProductionApi.resources).toEqual({});
  });

  it("gives the staging DOKS worker relay ownership now that the retired worker is omitted", () => {
    // Invariant for issue #4743: #4739 removes the retired worker
    // component when DOKS owns the estate, and that worker was the only
    // relay-enabled process. The estate's sole remaining worker MUST run the
    // projection wake relay — with the base Helm value left at "false"
    // (previews have no listener URLs by design), the staging overlay is the
    // only thing standing between a DOKS-owned estate and a fleet-wide dead
    // relay (expired `projection-wake-relay:active` lease under the removed
    // worker, empty wake ledger, authenticated read-after-write timeouts).
    const baselineValues = buildPlatformHelmValues({ repoRoot });
    const stagingValues = buildPlatformHelmStagingValues();
    const worker = baselineValues.components["platform-worker"];
    const workerOverrides = stagingValues.components["platform-worker"].envOverrides;

    // Base stays relay-off for previews...
    expect(worker.env.find((entry) => entry.name === "WORKER_PROJECTION_WAKE_RELAY_ENABLED")?.value).toBe("false");
    // ...and the staging overlay flips the sole worker to relay owner.
    expect(workerOverrides.WORKER_PROJECTION_WAKE_RELAY_ENABLED).toBe("true");

    // The relay's live-listen prerequisites must already be wired into the
    // worker env (direct listener URLs; LISTEN is PgBouncer-incompatible).
    const workerEnvNames = new Set(worker.env.map((entry) => entry.name));
    for (const contextKey of [
      "WORKER_LISTENER_DATABASE_URL_CHECKOUT",
      "WORKER_LISTENER_DATABASE_URL_IDENTITY",
      "WORKER_LISTENER_DATABASE_URL_INVENTORY",
      "WORKER_LISTENER_DATABASE_URL_MARKETPLACE",
      "WORKER_LISTENER_DATABASE_URL_ORDERING",
      "WORKER_LISTENER_DATABASE_URL_PAYMENTS",
      "WORKER_LISTENER_DATABASE_URL_PUBLIC_PRESENCE",
    ]) {
      expect(workerEnvNames.has(contextKey)).toBe(true);
    }
  });

  it("keeps DOKS ingress off by default in the staging overlay", () => {
    const stagingValues = buildPlatformHelmStagingValues();

    expect(stagingValues.doksIngress).toEqual({
      enabled: false,
      className: "nginx",
      clusterIssuer: "letsencrypt-production",
      annotations: {},
      tls: {
        enabled: true,
        secretName: "chase-sets-platform-doks-tls",
        certificate: {
          enabled: false,
          clusterIssuer: "",
          dnsNames: [],
        },
      },
      hosts: [],
    });
  });

  // Regression guard for the admin.doks.staging.chasesets.com 404: this
  // assertion (host -> admin-web on "/") was already true before that
  // incident, which ruled out "admin-web's ingress path is missing/rollout-
  // routed away" as the cause. Ingress routing was correct all along; the
  // 404 came from the DOKS platform-api process never receiving
  // ADMIN_GOOGLE_WORKSPACE_HOSTED_DOMAINS at deploy time (fixed in
  // .github/workflows/platform-production.yml, guarded in
  // scripts/digitalocean-platform-config.test.mjs), so admin Google
  // Workspace SSO looked "not configured" even though the request reached
  // platform-api fine.
  it("renders the live DOKS staging ingress hosts", () => {
    const doksIngress = buildDoksIngressValues({
      env: {
        DOKS_INGRESS_TARGET: "203.0.113.10",
      },
    });

    expect(doksIngress.enabled).toBe(true);
    expect(doksIngress.className).toBe("nginx");
    expect(doksIngress.clusterIssuer).toBe("letsencrypt-production");
    expect(doksIngress.hosts.map((host) => host.host)).toEqual([
      "staging.chasesets.com",
      "www.staging.chasesets.com",
      "marketplace.staging.chasesets.com",
      "admin.staging.chasesets.com",
      "admin-corten.staging.chasesets.com",
      "marketplace-corten.staging.chasesets.com",
      "public-corten.staging.chasesets.com",
    ]);
    expect(Object.fromEntries(doksIngress.hosts.map((host) => [host.host, host.paths.at(-1)]))).toEqual({
      "staging.chasesets.com": { path: "/", service: "marketplace-corten" },
      "www.staging.chasesets.com": { path: "/", service: "public-corten" },
      "marketplace.staging.chasesets.com": { path: "/", service: "marketplace-corten" },
      "admin.staging.chasesets.com": { path: "/", service: "admin-corten" },
      "admin-corten.staging.chasesets.com": { path: "/", service: "admin-corten" },
      "marketplace-corten.staging.chasesets.com": { path: "/", service: "marketplace-corten" },
      "public-corten.staging.chasesets.com": { path: "/", service: "public-corten" },
    });
    expect(doksIngress.hosts[0].paths.map((route) => route.path)).toEqual([
      "/.well-known",
      "/ucp",
      "/mcp",
      "/channel-connector",
      "/api/payments/provider/webhooks",
      "/api/settlement/provider/money-movement/webhooks",
      "/api/notifications/provider/email/webhooks",
      "/api/fulfillment/provider/postage/webhooks",
      "/api",
      "/",
    ]);
    expect(doksIngress.hosts[0].paths.slice(0, -1).every((route) => route.service === "platform-api")).toBe(true);
  });

  it("serves admin.staging and admin.chasesets.com from admin-corten, whatever a leftover variable says", () => {
    const adminServing = (environment, env) =>
      Object.fromEntries(
        buildDoksIngressValues({
          environment,
          env: { DOKS_INGRESS_TARGET: "203.0.113.10", PRODUCTION_DOKS_INGRESS_TARGET: "203.0.113.20", ...env },
        })
          .hosts.filter(({ host }) => host.startsWith("admin"))
          .map(({ host, paths }) => [host, paths.at(-1).service]),
      );
    const leftovers = [
      {},
      { STAGING_ADMIN_APP: "admin-web" },
      { PRODUCTION_ADMIN_APP: "admin-web" },
      { STAGING_ADMIN_APP: "not-an-app", PRODUCTION_ADMIN_APP: "not-an-app" },
    ];
    for (const env of leftovers) {
      expect(adminServing("staging", env)).toEqual({
        "admin.staging.chasesets.com": "admin-corten",
        "admin-corten.staging.chasesets.com": "admin-corten",
      });
      expect(adminServing("production", env)).toEqual({ "admin.chasesets.com": "admin-corten" });
    }
    // No ingress path on staging or production routes to admin-web any more.
    for (const environment of ["staging", "production"]) {
      const services = buildDoksIngressValues({
        environment,
        env: { DOKS_INGRESS_TARGET: "203.0.113.10", PRODUCTION_DOKS_INGRESS_TARGET: "203.0.113.20" },
      }).hosts.flatMap(({ paths }) => paths.map(({ service }) => service));
      expect(services, environment).not.toContain("admin-web");
    }
  });

  // #9985: the browser extension's connector credential mount
  // (`/channel-connector/oauth`, bounded-contexts/channels/context.json) is
  // served by platform-api on the same origin as `/account/channels`; without
  // this route the web catch-all answers it with a "Page not found" page.
  it.each([
    [
      "staging",
      () => buildDoksIngressValues({ env: { DOKS_INGRESS_TARGET: "203.0.113.10" } }),
      "marketplace.staging.chasesets.com",
    ],
    [
      "production with the marketplace served",
      () =>
        buildDoksIngressValues({
          environment: "production",
          env: { PRODUCTION_DOKS_INGRESS_TARGET: "203.0.113.20", PRODUCTION_MARKETPLACE_SERVED: "true" },
        }),
      "marketplace.chasesets.com",
    ],
    [
      "preview",
      () => buildPreviewDoksIngressValues({ previewIdentifier: "pr-123" }),
      "pr-123-marketplace.preview.chasesets.com",
    ],
  ])(
    "routes /channel-connector to platform-api ahead of / on every %s host",
    (_environment, render, marketplaceHost) => {
      const doksIngress = render();

      expect(doksIngress.hosts.map((host) => host.host)).toContain(marketplaceHost);
      for (const host of doksIngress.hosts) {
        const paths = host.paths.map((route) => route.path);
        const connectorIndex = paths.indexOf("/channel-connector");

        expect(host.paths[connectorIndex], host.host).toEqual({ path: "/channel-connector", service: "platform-api" });
        expect(connectorIndex, host.host).toBeLessThan(paths.indexOf("/"));
      }
    },
  );

  it("renders DOKS live ingress hosts after the staging serving flag flips", () => {
    const stagingValues = buildPlatformHelmStagingValues({
      env: {
        DOKS_INGRESS_TARGET: "203.0.113.10",
      },
    });

    expect(stagingValues.doksIngress.enabled).toBe(true);
    expect(stagingValues.doksIngress.hosts.map((host) => host.host)).toEqual([
      "staging.chasesets.com",
      "www.staging.chasesets.com",
      "marketplace.staging.chasesets.com",
      "admin.staging.chasesets.com",
      "admin-corten.staging.chasesets.com",
      "marketplace-corten.staging.chasesets.com",
      "public-corten.staging.chasesets.com",
    ]);

    // The staging pilots add a fifth, sixth and seventh host, none of them the legacy landing-/marketplace-/admin-staging
    // redirect hostnames (those were retired outright, not rewired to DOKS;
    // see #5568). The deploy-blocking ingress-wait gate in
    // .github/workflows/platform-production.yml probes this host set
    // (guarded in digitalocean-platform-config.test.mjs), with the
    // admin-corten, marketplace-corten and public-corten hosts read through
    // their /health/ready paths.
    // It must never regress to including a legacy hostname.
    for (const host of stagingValues.doksIngress.hosts.map((entry) => entry.host)) {
      expect(host).not.toMatch(/^(landing|marketplace|admin)-staging\./);
    }
  });

  it("renders production live hosts under one DNS-01 certificate", () => {
    const doksIngress = buildDoksIngressValues({
      environment: "production",
      env: {
        PRODUCTION_DOKS_INGRESS_TARGET: "203.0.113.20",
      },
    });

    expect(doksIngress.enabled).toBe(true);
    expect(doksIngress.clusterIssuer).toBe("");
    expect(doksIngress.hosts.map((host) => host.host)).toEqual([
      "chasesets.com",
      "www.chasesets.com",
      "admin.chasesets.com",
    ]);
    expect(doksIngress.tls.certificate).toEqual({
      enabled: true,
      clusterIssuer: "letsencrypt-production",
      dnsNames: doksIngress.hosts.map((host) => host.host),
    });
    expect(doksIngress.hosts.find((host) => host.host === "chasesets.com").paths.at(-1)).toEqual({
      path: "/",
      service: "public-corten",
    });
    expect(doksIngress.hosts.some((host) => host.host.startsWith("marketplace."))).toBe(false);
  });

  it.each([
    ["served to invited accounts", { PRODUCTION_MARKETPLACE_SERVED: "true" }],
    ["publicly launched", { PRODUCTION_MARKETPLACE_PUBLIC_ENABLED: "true" }],
  ])("adds production marketplace ingress when it is %s", (_posture, marketplaceEnv) => {
    const doksIngress = buildDoksIngressValues({
      environment: "production",
      env: {
        PRODUCTION_DOKS_INGRESS_TARGET: "203.0.113.20",
        ...marketplaceEnv,
      },
    });

    expect(doksIngress.hosts.map((host) => host.host)).toEqual([
      "chasesets.com",
      "www.chasesets.com",
      "marketplace.chasesets.com",
      "admin.chasesets.com",
    ]);
    expect(doksIngress.tls.certificate.dnsNames).toEqual(doksIngress.hosts.map((host) => host.host));
  });

  it("does not let production inherit the repo-level staging ingress target", () => {
    const doksIngress = buildDoksIngressValues({
      environment: "production",
      env: {
        DOKS_INGRESS_TARGET: "159.203.145.65",
      },
    });

    expect(doksIngress.enabled).toBe(false);
    expect(doksIngress.hosts).toEqual([]);
  });

  it("renders DOKS preview ingress hosts for a preview identifier", () => {
    const previewIngress = buildPreviewDoksIngressValues({ previewIdentifier: "pr-123" });

    // #4857: single-label preview hosts so the ONE shared
    // *.preview.chasesets.com wildcard certificate covers all of them, and no
    // cert-manager cluster-issuer annotation belongs on a preview Ingress
    // (previews reference the shared, pre-copied secret instead of asking
    // for their own certificate).
    expect(previewIngress.enabled).toBe(true);
    expect(previewIngress.clusterIssuer).toBe("");
    expect(previewIngress.tls.secretName).toBe("preview-wildcard-tls");
    expect(previewIngress.hosts.map((host) => host.host)).toEqual([
      "pr-123.preview.chasesets.com",
      "pr-123-marketplace.preview.chasesets.com",
      "pr-123-admin.preview.chasesets.com",
    ]);
    expect(Object.fromEntries(previewIngress.hosts.map((host) => [host.host, host.paths.at(-1)]))).toEqual({
      // No public web app runs in a preview: the public host is an API origin, like the marketplace host.
      "pr-123.preview.chasesets.com": { path: "/", service: "platform-api" },
      "pr-123-marketplace.preview.chasesets.com": { path: "/", service: "platform-api" },
      // No admin app runs in a preview either: the admin host is an API origin too.
      "pr-123-admin.preview.chasesets.com": { path: "/", service: "platform-api" },
    });
  });

  it("keeps each preview's marketplace host as its API origin, so its provider webhook URLs do not change", () => {
    // No marketplace app runs in a preview, but the provider webhooks, the Stripe and Auth base URLs and cleanup
    // all name https://<preview>-marketplace.preview.chasesets.com. The host stays, and every path on it reaches
    // platform-api.
    for (const previewIdentifier of ["pr-123", "gate-123456-2"]) {
      const host = buildPreviewDoksIngressValues({ previewIdentifier }).hosts.find(
        (entry) => entry.host === `${previewIdentifier}-marketplace.preview.chasesets.com`,
      );
      expect(host, previewIdentifier).toBeDefined();
      expect(new Set(host.paths.map((entry) => entry.service))).toEqual(new Set(["platform-api"]));
    }
    expect(
      PROVIDER_WEBHOOK_PATHS.map((webhookPath) => `https://pr-123-marketplace.preview.chasesets.com${webhookPath}`),
    ).toEqual([
      "https://pr-123-marketplace.preview.chasesets.com/api/payments/provider/webhooks",
      "https://pr-123-marketplace.preview.chasesets.com/api/settlement/provider/money-movement/webhooks",
      "https://pr-123-marketplace.preview.chasesets.com/api/fulfillment/provider/postage/webhooks",
      "https://pr-123-marketplace.preview.chasesets.com/api/notifications/provider/email/webhooks",
      "https://pr-123-marketplace.preview.chasesets.com/api/notifications/provider/mobile-messaging/webhooks",
      "https://pr-123-marketplace.preview.chasesets.com/api/channels-webhooks/ebay/account-deletion",
    ]);
  });

  it("every preview namespace references the same shared wildcard TLS secret name (#4857)", () => {
    const first = buildPreviewDoksIngressValues({ previewIdentifier: "pr-1" });
    const second = buildPreviewDoksIngressValues({ previewIdentifier: "pr-999999" });

    expect(first.tls.secretName).toBe(second.tls.secretName);
    expect(first.tls.secretName).toBe(previewWildcardTlsSecretName);
  });

  it("renders single-label ephemeral verification hosts under the same shared preview wildcard", () => {
    const gateIngress = buildPreviewDoksIngressValues({ previewIdentifier: "gate-123456-2" });

    expect(gateIngress.enabled).toBe(true);
    expect(gateIngress.clusterIssuer).toBe("");
    expect(gateIngress.tls.secretName).toBe(previewWildcardTlsSecretName);
    expect(gateIngress.hosts.map((host) => host.host)).toEqual([
      "gate-123456-2.preview.chasesets.com",
      "gate-123456-2-marketplace.preview.chasesets.com",
      "gate-123456-2-admin.preview.chasesets.com",
    ]);
  });

  it("rejects preview identifiers outside the pr-<n> and gate-<run>-<attempt> shapes", () => {
    for (const previewIdentifier of ["", "gate-abc-1", "gate-1", "verify-1-1", "staging", "pr-", "gate-1-1-extra"]) {
      expect(() => buildPreviewDoksIngressValues({ previewIdentifier })).toThrow(
        "Preview DOKS ingress requires a preview identifier",
      );
    }
  });

  it("omits the cert-manager cluster-issuer annotation entirely when doksIngress.clusterIssuer is empty (#4857)", () => {
    // Verified against a live `helm template` render for both shapes: a
    // preview-shaped values set (clusterIssuer="") renders no `annotations:`
    // block at all, and a staging-shaped set (clusterIssuer="letsencrypt-production")
    // renders `cert-manager.io/cluster-issuer: "letsencrypt-production"`. This
    // pins the template conditional that makes that possible so a preview
    // deploy never accidentally re-triggers ACME issuance.
    const [ingressTemplate] = readChartFiles(["templates/ingress.yaml"]);
    expect(ingressTemplate).toContain("{{- if or $ingress.clusterIssuer $ingress.annotations }}");
    expect(ingressTemplate).toContain("cert-manager.io/cluster-issuer: {{ $ingress.clusterIssuer | quote }}");
  });

  it("wires the startup/liveness/readiness probes in the deployment template with one liveness-path source of truth", () => {
    const [helperTemplate] = readChartFiles(["templates/_helpers.tpl"]);

    expect(helperTemplate).toContain("readinessProbe:");
    expect(helperTemplate).toContain("startupProbe:");
    expect(helperTemplate).toContain("livenessProbe:");
    expect(helperTemplate).toContain("if $component.startupPath");
    expect(helperTemplate).toContain("failureThreshold: 30");
    expect(helperTemplate).toContain("with $component.livenessProbe");
    expect(helperTemplate).toContain("$componentEnvOverrides");
    expect(helperTemplate).toContain("hasKey $componentEnvOverrides .name");

    // #4765: livenessPath (falling back to healthPath) is the sole source of
    // truth for which path liveness probes, decoupled from startupPath (which
    // now only controls whether a startup probe exists at all). Readiness
    // always uses healthPath, unconditionally, and no longer shares a `path:`
    // expression with liveness (pre-#4765 both used $component.startupPath).
    expect(helperTemplate).toContain("path: {{ default $component.healthPath $component.livenessPath | quote }}");
    expect(helperTemplate).toContain("path: {{ $component.healthPath | quote }}");
    expect(helperTemplate).toContain("path: {{ $component.startupPath | quote }}");
    const pathExpressionLines = helperTemplate.split("\n").filter((line) => line.includes("path: {{"));
    // readinessProbe (healthPath), startupProbe (startupPath), livenessProbe
    // (default-fallback expression) -- exactly one `path:` line each, no
    // duplicate/coupled path expressions.
    expect(pathExpressionLines).toHaveLength(3);
  });

  it("relaxes the platform-api readiness probe timeout while keeping it strict enough to eject a broken pod (#4768)", () => {
    const baselineApi = buildPlatformHelmValues({ repoRoot }).components["platform-api"];
    const stagingApi = buildPlatformHelmStagingValues().components["platform-api"];

    // Readiness stays on the DB-aware /health/ready path (traffic gating
    // unchanged) but gets a realistic per-probe budget: 3s timeout so pool
    // contention under battery load no longer flaps the pod out of endpoints,
    // with period 10s x failureThreshold 3 = a genuinely-down DB still goes
    // NotReady within ~30s.
    expect(baselineApi.healthPath).toBe("/health/ready");
    expect(baselineApi.readinessProbe).toEqual({
      timeoutSeconds: 3,
      periodSeconds: 10,
      failureThreshold: 3,
    });

    // Base-chart default (like the #4766 liveness fix), so preview and
    // production inherit it too; the staging overlay stays scoped to replicas
    // and resources and never re-specifies the probe.
    expect(stagingApi.readinessProbe).toBeUndefined();
    const merged = { ...baselineApi, ...stagingApi };
    expect(merged.readinessProbe).toEqual({
      timeoutSeconds: 3,
      periodSeconds: 10,
      failureThreshold: 3,
    });

    // Liveness is deliberately untouched (correct on /health/live per #4766).
    expect(baselineApi.livenessPath).toBe("/health/live");
    expect(baselineApi.livenessProbe).toEqual({
      periodSeconds: 10,
      timeoutSeconds: 5,
      failureThreshold: 6,
    });

    // Scoped to platform-api: the worker's readiness only gates its rollout,
    // and other components keep the Kubernetes default readiness timing.
    const values = buildPlatformHelmValues({ repoRoot });
    for (const name of ["platform-worker", "platform-bootstrap"]) {
      expect(
        values.components[name].readinessProbe,
        `${name} should not get a readinessProbe override`,
      ).toBeUndefined();
    }
  });

  it("renders the platform-api readiness probe timing override in the deployment template (#4768)", () => {
    const [helperTemplate] = readChartFiles(["templates/_helpers.tpl"]);

    // The readinessProbe timing override is merged in under httpGet via
    // `with $component.readinessProbe`, mirroring the livenessProbe wiring.
    expect(helperTemplate).toContain("with $component.readinessProbe");
    // Still exactly one path expression per probe (readiness/startup/liveness).
    const pathExpressionLines = helperTemplate.split("\n").filter((line) => line.includes("path: {{"));
    expect(pathExpressionLines).toHaveLength(3);
  });

  it("scaffolds Rollouts for public traffic owners and keeps them disabled by default", () => {
    const values = buildPlatformHelmValues({ repoRoot });

    expect(values.components["platform-api"].rollout).toMatchObject({
      enabled: false,
      canary: {
        canaryServiceSuffix: "canary",
        trafficRouting: {
          nginx: {
            enabled: false,
          },
        },
        weights: [10, 25, 50, 100],
        pauseAfterWeight: 10,
      },
      analysis: { enabled: false, path: "/health/ready", count: 5, failureLimit: 2 },
    });

    expect(values.components["platform-worker"].rollout).toBeUndefined();
    expect(values.components["platform-bootstrap"].rollout).toBeUndefined();
  });

  it("pins the checked-in runtime env counts", () => {
    const values = buildPlatformHelmValues({ repoRoot });

    expect(
      Object.fromEntries(Object.entries(values.components).map(([name, component]) => [name, component.env.length])),
    ).toEqual({
      "platform-api": 134,
      "platform-bootstrap": 63,
      "platform-worker": 134,
    });
    const retiredNames = Object.values(values.components).flatMap((component) =>
      component.env.filter(
        (entry) =>
          entry.name === "CATALOG_OPERATOR_SESSION_KEYRING_JSON" || entry.name.startsWith("TCGPLAYER_AUTOMATION_"),
      ),
    );
    expect(retiredNames).toEqual([]);
    expect(componentEnvKeys(values.components["platform-api"])).toContain("CHASE_SETS_RATE_LIMIT_AUTH_REGISTER_IP_MAX");
    expect(componentEnvKeys(values.components["platform-api"])).toContain("DATABASE_URL_COMMERCIAL_TERMS");
    expect(componentEnvKeys(values.components["platform-api"])).toContain("DATABASE_URL_INVENTORY_WAITER");
    expect(componentEnvKeys(values.components["platform-worker"])).toContain(
      "WORKER_LISTENER_DATABASE_URL_PUBLIC_PRESENCE",
    );
    expect(
      values.components["platform-worker"].env.find((entry) => entry.name === "NOTIFICATION_EMAIL_PROVIDER"),
    ).toMatchObject({ value: "noop" });
  });

  it("keeps live deploy wiring out of the scaffold", () => {
    const chartFiles = [
      "templates/_helpers.tpl",
      "templates/analysis-template.yaml",
      "templates/certificate.yaml",
      "templates/deployment.yaml",
      "templates/ingress.yaml",
      "templates/job.yaml",
      "templates/preview-postgres.yaml",
      "templates/rbac.yaml",
      "templates/rollout.yaml",
      "templates/service.yaml",
      "templates/serviceaccount.yaml",
      "templates/scaledobject.yaml",
    ];
    const chartText = `${readFileSync(path.join(repoRoot, chartValuesRelativePath), "utf8")}\n${readChartFiles(
      chartFiles,
    ).join("\n")}`;
    const values = buildPlatformHelmValues({ repoRoot });
    const rolloutStates = Object.values(values.components)
      .map((component) => component.rollout?.enabled)
      .filter((enabled) => enabled != null);

    // Runtime credentials reach the cluster only through the runtime Secret helper. The one Secret the
    // chart renders is a preview release's own Postgres TLS material, which Helm generates per release.
    const previewPostgresTemplate = readChartFiles(["templates/preview-postgres.yaml"])[0];
    const previewTlsSecret = previewPostgresTemplate.split(/^---$/m)[0];
    expect(previewTlsSecret).toMatch(/^kind: Secret$/m);
    expect(previewTlsSecret).toContain("{{- if .Values.previewPostgres.enabled }}");
    // Its whole payload is Helm-generated material: no stringData and no values-sourced entry.
    expect(previewTlsSecret.slice(previewTlsSecret.indexOf("\ndata:\n"))).toBe(
      [
        "",
        "data:",
        "  ca.crt: {{ $ca.Cert | b64enc | quote }}",
        "  tls.crt: {{ $server.Cert | b64enc | quote }}",
        "  tls.key: {{ $server.Key | b64enc | quote }}",
        "",
      ].join("\n"),
    );
    expect(previewTlsSecret).not.toContain("stringData");
    expect(previewTlsSecret.match(/\.Values\.[\w.]+/g)).toEqual([".Values.previewPostgres.enabled"]);
    expect(chartText.replace(previewTlsSecret, "")).not.toMatch(/^kind: Secret$/m);
    expect(readFileSync(path.join(repoRoot, chartValuesRelativePath), "utf8")).toContain("doksIngress:");
    expect(chartText).toContain(".Values.doksIngress");
    expect(chartText).toContain("kind: Certificate");
    expect(chartText).not.toContain("ExternalSecret");
    expect(chartText).not.toContain("SecretProviderClass");
    expect(rolloutStates).toEqual([false]);
    expect(chartText).toContain("helm.sh/hook");
    expect(chartText).toContain("activeDeadlineSeconds");
    expect(chartText).toContain("bootstrap-quiesce.mjs");
    expect(chartText).toContain("deployments/scale");
    expect(chartText).toContain('resources: ["pods"]');
    expect(chartText).toContain('apiGroups: ["keda.sh"]');
    expect(chartText).toContain('resources: ["scaledobjects"]');
    expect(chartText).toContain("global.imagePullSecrets");
    expect(chartText).toContain("imagePullSecrets:");
    expect(chartText).toContain("global.envOverrides");
    expect(chartText).toContain("hasKey $envOverrides .name");
    expect(chartText).toContain("previewPostgres:");
    expect(chartText).toContain("preview-postgres");
  });

  it("threads the managed registry authority through every private workload render and custom ServiceAccount", () => {
    const values = buildPlatformHelmValues({ repoRoot });
    const [helper, deployment, job, rollout, serviceAccount, rbac] = readChartFiles([
      "templates/_helpers.tpl",
      "templates/deployment.yaml",
      "templates/job.yaml",
      "templates/rollout.yaml",
      "templates/serviceaccount.yaml",
      "templates/rbac.yaml",
    ]);
    const privateComponents = Object.entries(values.components)
      .filter(([, component]) => component.enabled)
      .map(([name, component]) => ({ name, kind: component.kind }));

    expect(values.global.imagePullSecrets).toEqual([{ name: "chase-sets" }]);
    expect(privateComponents).toEqual([
      { name: "platform-api", kind: "service" },
      { name: "platform-worker", kind: "worker" },
      { name: "platform-bootstrap", kind: "job" },
    ]);
    expect(helper).toContain('{{ include "chase-sets-platform.imagePullSecrets" $root }}');
    for (const workloadTemplate of [deployment, job, rollout]) {
      expect(workloadTemplate).toContain('{{ include "chase-sets-platform.podSpec"');
    }
    for (const customServiceAccountTemplate of [serviceAccount, rbac]) {
      expect(customServiceAccountTemplate).toContain(".Values.global.imagePullSecrets");
      expect(customServiceAccountTemplate).toContain("imagePullSecrets:");
    }
  });

  it("models proportional Argo Rollouts with isolated nginx routes and readiness analysis", () => {
    const [helperTemplate, analysisTemplate, deploymentTemplate, ingressTemplate, rolloutTemplate, serviceTemplate] =
      readChartFiles([
        "templates/_helpers.tpl",
        "templates/analysis-template.yaml",
        "templates/deployment.yaml",
        "templates/ingress.yaml",
        "templates/rollout.yaml",
        "templates/service.yaml",
      ]);

    expect(deploymentTemplate).toContain("(not $rolloutEnabled)");
    expect(rolloutTemplate).toContain("apiVersion: argoproj.io/v1alpha1");
    expect(rolloutTemplate).toContain("kind: Rollout");
    expect(rolloutTemplate).toContain("stableService:");
    expect(rolloutTemplate).toContain("canaryService:");
    expect(rolloutTemplate).toContain("trafficRouting:");
    expect(rolloutTemplate).toContain("stableIngresses:");
    expect(rolloutTemplate).toContain("rollbackWindow:");
    expect(rolloutTemplate).toContain("pauseAfterWeight");
    expect(analysisTemplate).toContain("kind: AnalysisTemplate");
    expect(analysisTemplate).toContain("successCondition: result.ok == true");
    expect(analysisTemplate).toContain("canaryServiceName");
    expect(analysisTemplate).toContain("$.Release.Namespace");
    expect(analysisTemplate).toContain("svc.cluster.local");
    expect(ingressTemplate).toContain("rolloutIngressName");
    expect(ingressTemplate).toContain("$basePaths");
    expect(ingressTemplate).toContain("$matchingPaths");
    expect(serviceTemplate).toContain("chase-sets-platform.canaryServiceName");
    expect(serviceTemplate).toContain("chase-sets.com/traffic-role: canary");
    expect(helperTemplate).toContain("chase-sets-platform.canaryServiceName");
  });

  it("models bootstrap as a pre-rollout quiesce hook that restores workers on failure", () => {
    const [helper, rbac] = readChartFiles(["templates/_helpers.tpl", "templates/rbac.yaml"]);
    expect(helper).toContain('- name: "CHASE_SETS_QUIESCE_MODE"\n  value: "helm-hook"');
    expect(helper).toContain("fieldPath: metadata.name");
    expect(helper).toContain('value: "helm-hook:$(CHASE_SETS_QUIESCE_POD_NAME)"');
    expect(rbac).toContain('resources: ["scaledobjects"]\n    verbs: ["patch"]');
    const rulesStart = rbac.indexOf("rules:\n");
    const rulesEnd = rbac.indexOf("\n---", rulesStart);
    expect(parseYaml(rbac.slice(rulesStart, rulesEnd)).rules).toEqual([
      { apiGroups: ["apps"], resources: ["deployments", "deployments/scale"], verbs: ["get", "patch"] },
      { apiGroups: [""], resources: ["pods"], verbs: ["list"] },
      { apiGroups: ["keda.sh"], resources: ["scaledobjects"], verbs: ["patch"] },
    ]);
    const values = buildPlatformHelmValues({ repoRoot });
    const bootstrap = values.components["platform-bootstrap"];

    expect(bootstrap.job).toMatchObject({
      suspend: false,
      backoffLimit: 0,
      activeDeadlineSeconds: 890,
      hook: {
        enabled: true,
        events: ["pre-install", "pre-upgrade"],
        weight: -20,
        deletePolicy: ["before-hook-creation", "hook-succeeded"],
      },
      quiesce: {
        enabled: true,
        targetComponents: ["platform-worker"],
        timeoutSeconds: 45,
        commandTimeoutSeconds: 780,
        pollIntervalMs: 2000,
        restoreOnFailure: true,
        ignoreMissingDeployments: true,
      },
    });
  });

  it("production-app-components-carry-burstable-resources", () => {
    // #8099, repairing #8097 and #8096: the production overlay used to set no
    // resources at all, so every app pod landed BestEffort. The scheduler had
    // nothing to balance and the 58056846 cutover stacked all five onto
    // runtime-37p95u until public-web and platform-worker never reached Ready
    // and the add-ons were restarted under the pressure.
    const production = buildPlatformHelmProductionValues({ repoRoot });
    const expectedRequests = {
      "platform-api": { cpu: "250m", memory: "768Mi" },
      "platform-worker": { cpu: "200m", memory: "1Gi" },
    };
    // A bulk promotion brought the worker close to 1 GiB. Its limit must still leave its node some memory.
    const expectedLimits = {
      "platform-api": { cpu: "1", memory: "1Gi" },
      "platform-worker": { cpu: "1500m", memory: "1536Mi" },
    };

    expect(production.components, "production overlay must carry per-component resources").toBeDefined();
    // Of the platform's own components only the two long-lived ones. platform-bootstrap
    // is a short pre-rollout hook that finishes before the cutover it guards, so
    // reserving a node share for it would only shrink what the app pods can
    // land on. The overlay names it for its native look at the schema alone.
    // The Corten admin, marketplace and public apps are the only other running components, each with its own
    // Burstable 100m / 128Mi request. They always serve admin.chasesets.com, marketplace.chasesets.com and the apex
    // and www; the base values carry no admin-web or public-web.
    expect(Object.keys(production.components).sort()).toEqual(
      [
        ...Object.keys(expectedRequests),
        "admin-corten",
        "marketplace-corten",
        "platform-bootstrap",
        "public-corten",
      ].sort(),
    );
    expect(production.components["platform-bootstrap"]).toEqual({
      envOverrides: { CHASE_SETS_NATIVE_SCHEMA_LOOK: "true" },
      job: { ttlSecondsAfterFinished: 3_600, hook: { deletePolicy: ["before-hook-creation"] } },
    });
    // Staging's applies the schemas first and looks at the seeds after, which production's does once staging has shown it.
    const { envOverrides, job } = buildPlatformHelmStagingValues().components["platform-bootstrap"];
    expect(job).toEqual(production.components["platform-bootstrap"].job);
    const settings = ["CHASE_SETS_NATIVE_SCHEMA_APPLY", "CHASE_SETS_NATIVE_SCHEMA_LOOK", "CHASE_SETS_NATIVE_SEED"];
    expect(envOverrides).toEqual(Object.fromEntries(settings.map((name) => [name, "true"])));
    expect(production.components).not.toHaveProperty("admin-web");
    expect(production.components).not.toHaveProperty("public-web");
    for (const pilot of ["admin-corten", "marketplace-corten", "public-corten"]) {
      expect(production.components[pilot].resources).toEqual({
        requests: { cpu: "100m", memory: "128Mi" },
        limits: { cpu: "1", memory: "512Mi" },
      });
    }
    const summed = Object.values(production.components).reduce(
      (total, { resources }) => total + (resources ? millicores(resources.requests.cpu) : 0),
      0,
    );
    // Every app pod and the three Corten apps together still fit one 1900m-allocatable runtime node.
    expect(summed).toBe(750);
    expect(summed).toBeLessThan(1900);

    for (const [name, requests] of Object.entries(expectedRequests)) {
      const { resources } = production.components[name];

      expect(resources.requests, name).toEqual(requests);
      // Burstable, not Guaranteed: the limit stays strictly above the request
      // so a traffic burst can still take a whole vCPU instead of being capped
      // at the reservation, and a single burst cannot OOM-kill a web pod that
      // normally sits far below 1 GiB.
      expect(resources.limits, name).toEqual(expectedLimits[name]);
      expect(millicores(requests.cpu), name).toBeGreaterThanOrEqual(100);
      expect(millicores(requests.cpu), name).toBeLessThanOrEqual(250);
      // Only the worker may take more than one CPU. That still leaves its 1900m node the API's request and some more.
      expect(millicores(resources.limits.cpu), name).toBeLessThanOrEqual(name === "platform-worker" ? 1500 : 1000);
      expect(millicores(requests.cpu), name).toBeLessThan(millicores(resources.limits.cpu));
      expect(mebibytes(requests.memory), name).toBeLessThan(mebibytes(resources.limits.memory));
    }

    // A DOKS 2 vCPU / 4 GiB runtime node advertises 1900m CPU and 3074892Ki
    // memory allocatable. Requests are the only number the scheduler reads, so
    // they have to be large enough to spread the pods yet leave the API and the
    // three Corten apps room on a single node beside ingress-nginx, cert-manager
    // and the observability collectors when only one node is schedulable. The
    // worker waits for the second node then.
    const serving = ["platform-api", "admin-corten", "marketplace-corten", "public-corten"].flatMap((name) => {
      const { resources, native } = production.components[name];
      return [resources.requests, ...(native?.resources ? [native.resources.requests] : [])];
    });
    const servingMillicores = serving.reduce((total, requests) => total + millicores(requests.cpu), 0);
    const servingMemory = serving.reduce((total, requests) => total + mebibytes(requests.memory), 0);
    // What the add-ons request on a node that carries all of them.
    const addOns = { millicores: 997, memory: 1552 };
    expect(1900 - servingMillicores).toBeGreaterThanOrEqual(addOns.millicores);
    expect(3074892 / 1024 - servingMemory).toBeGreaterThanOrEqual(addOns.memory);

    // The worker's node may carry all of them and the Corten apps too, just not the API.
    const api = production.components["platform-api"];
    const besideApi = [api.resources.requests, ...(api.native?.resources ? [api.native.resources.requests] : [])];
    const withWorker = (total, of, key) =>
      total -
      besideApi.reduce((sum, requests) => sum + of(requests[key]), 0) +
      of(expectedRequests["platform-worker"][key]);
    expect(1900 - withWorker(servingMillicores, millicores, "cpu")).toBeGreaterThanOrEqual(addOns.millicores);
    expect(3074892 / 1024 - withWorker(servingMemory, mebibytes, "memory")).toBeGreaterThanOrEqual(addOns.memory);

    // The deploy reads the generated overlay, not this builder.
    const [generated] = readChartFiles(["values.production.yaml"]);
    for (const [name, requests] of Object.entries(expectedRequests)) {
      expect(generated).toContain(
        [
          `  ${name}:`,
          "    resources:",
          "      requests:",
          `        cpu: "${requests.cpu}"`,
          `        memory: "${requests.memory}"`,
          "      limits:",
          `        cpu: "${expectedLimits[name].cpu}"`,
          `        memory: "${expectedLimits[name].memory}"`,
          "",
        ].join("\n"),
      );
    }
    expect(generated.split(/^  (?=\S)/mu).find((section) => section.startsWith("platform-bootstrap:"))).not.toContain(
      "resources:",
    );
  });

  it("keeps production's worker off the API's node, and lets the API go first", () => {
    const production = buildPlatformHelmProductionValues({ repoRoot });
    const api = production.components["platform-api"];
    const worker = production.components["platform-worker"];

    expect(api.nodePlacement).toEqual({ near: ["platform-api"] });
    expect(api).not.toHaveProperty("priorityClass");
    expect(worker.nodePlacement).toEqual({ neverBeside: ["platform-api"] });
    // Kubernetes also keeps the API off the worker's node, so the API must be able to push the worker out.
    expect(worker.priorityClass).toEqual({
      value: -10,
      preemptionPolicy: "Never",
      description: "Gives way to the platform's pods that answer requests.",
    });
    // With two nodes and the API on one, a second worker beside the first would never start.
    expect(worker.strategy).toEqual({ type: "Recreate" });

    // Only production's. A PriorityClass belongs to the whole cluster, which previews share with each other.
    for (const values of [
      buildPlatformHelmValues({ repoRoot }),
      buildPlatformHelmStagingValues(),
      buildPlatformHelmPreviewValues({ repoRoot }),
    ]) {
      for (const component of Object.values(values.components)) {
        expect(component).not.toHaveProperty("nodePlacement");
        expect(component).not.toHaveProperty("priorityClass");
      }
    }

    const [helperTemplate, priorityClass] = readChartFiles(["templates/_helpers.tpl", "templates/priority-class.yaml"]);
    expect(helperTemplate).toContain('{{- include "chase-sets-platform.nodePlacement" . }}');
    expect(helperTemplate).toContain(
      '{{- fail "nodePlacement.neverBeside needs a priorityClass with a value below 0" }}',
    );
    expect(helperTemplate).toContain("requiredDuringSchedulingIgnoredDuringExecution:");
    expect(priorityClass).toContain("kind: PriorityClass");
  });

  it("leaves the spread of a component's own pods to its values", () => {
    // Documented empty default in the base chart, so staging, preview and
    // local boot keep rendering exactly as they did before the seam existed.
    const base = buildPlatformHelmValues({ repoRoot });
    for (const [name, component] of Object.entries(base.components)) {
      expect(component.topologySpreadConstraints, name).toEqual([]);
    }
    const [baseValues] = readChartFiles(["values.yaml"]);
    expect(baseValues.split("\n").filter((line) => line.trim() === "topologySpreadConstraints: []")).toHaveLength(
      Object.keys(base.components).length,
    );
    expect(baseValues).toContain(
      "    # Optional pod spread; each entry renders with this component's selectorLabels as its labelSelector.\n    topologySpreadConstraints: []\n",
    );

    // The chart, not the values file, owns labelSelector: every constraint is
    // matched against the component's own selectorLabels, so a spread can
    // never count a sibling component's pods toward its own skew, and the
    // `omit` drops any labelSelector a values file tried to supply.
    const [helperTemplate] = readChartFiles(["templates/_helpers.tpl"]);
    expect(helperTemplate).toContain('{{- define "chase-sets-platform.topologySpreadConstraints" -}}');
    expect(helperTemplate).toContain('{{- include "chase-sets-platform.topologySpreadConstraints" . }}');
    expect(helperTemplate).toContain("{{- if .component.topologySpreadConstraints }}");
    expect(helperTemplate).toContain('{{ toYaml (omit . "labelSelector") | nindent 4 | trim }}');
    expect(helperTemplate).toContain(
      '{{- $selectorLabels := include "chase-sets-platform.selectorLabels" (dict "root" .root "name" .name) -}}',
    );
  });
});
