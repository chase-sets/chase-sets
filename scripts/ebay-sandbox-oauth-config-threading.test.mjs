import { readFileSync } from "node:fs";
import { parse } from "yaml";
import { describe, expect, it } from "vitest";
import { parseEbayOAuthConfiguration } from "../bounded-contexts/channels/features/ebay-connection/domain/configuration.ts";
import {
  buildPlatformHelmPreviewValues,
  buildPlatformHelmValues,
  buildPlatformHelmStagingValues,
  buildPlatformHelmProductionValues,
} from "./render-platform-helm-values.mjs";
import {
  buildPlatformSecretManifest,
  collectPlatformSecretKeys,
  summarizePlatformSecret,
} from "./platform-kubernetes-secret.mjs";
const read = (path) => readFileSync(path, "utf8");
const mapping = {
  EBAY_APPLICATION_CLIENT_ID: "EBAY_SANDBOX_APP_ID",
  EBAY_APPLICATION_CLIENT_SECRET: "EBAY_SANDBOX_CERT_ID",
  EBAY_OAUTH_RUNAME: "EBAY_SANDBOX_RUNAME",
};
const productionConnection = [
  { name: "EBAY_OAUTH_RUNAME", secret: true, secretKey: "EBAY_PRODUCTION_RUNAME" },
  { name: "EBAY_PRODUCTION_CONNECTION_ENABLED", value: "true" },
  { name: "EBAY_LISTING_LABELS_ENABLED", value: "true" },
  { name: "EBAY_LISTING_STOCK_ENABLED", value: "true" },
  { name: "EBAY_LISTING_PHOTOS_ENABLED", value: "true" },
];
const connectionNames = productionConnection.map((entry) => entry.name);
describe("ebay-sandbox-oauth-config-threading", () => {
  it("maps existing Sandbox secrets into the API and the worker that keeps their access current, nowhere else", () => {
    const base = buildPlatformHelmValues();
    const staging = buildPlatformHelmStagingValues();
    for (const [id, component] of Object.entries(staging.components)) {
      const env = component.env ?? base.components[id].env;
      for (const [name, secretKey] of Object.entries(mapping)) {
        expect(env.filter((entry) => entry.secretKey === secretKey)).toEqual(
          ["platform-api", "platform-worker"].includes(id) ? [{ name, secret: true, secretKey }] : [],
        );
        if (id === "platform-worker") expect(env.filter((entry) => entry.name === name)).toHaveLength(1);
      }
    }
    for (const values of [base, buildPlatformHelmProductionValues()])
      for (const component of Object.values(values.components)) {
        const env = component.env ?? [];
        expect(env.some((entry) => Object.values(mapping).includes(entry.secretKey))).toBe(false);
      }
    for (const deployable of ["platform-api", "platform-worker"]) {
      expect(read(`deployables/${deployable}/src/main.ts`)).toContain(
        "ebayOAuthConfiguration: config.ebayOAuthConfiguration",
      );
      const example = read(`deployables/${deployable}/.env.example`).split(/\r?\n/);
      for (const name of Object.keys(mapping)) {
        expect(read(`deployables/${deployable}/src/config.ts`)).toContain(`process.env.${name}`);
        expect(example).toContain(`${name}=`);
      }
      expect(example).toContain("EBAY_PRODUCTION_CONNECTION_ENABLED=false");
    }
  });
  it("hands the custom label setting to the API and the worker alike, off unless a deployment sets it", () => {
    for (const deployable of ["platform-api", "platform-worker"]) {
      expect(read(`deployables/${deployable}/src/main.ts`)).toContain(
        "ebayListingLabelsEnabled: config.ebayListingLabelsEnabled",
      );
      expect(read(`deployables/${deployable}/src/config.ts`)).toContain(
        'getBooleanEnv("EBAY_LISTING_LABELS_ENABLED", false)',
      );
      expect(read(`deployables/${deployable}/.env.example`).split(/\r?\n/)).toContain(
        "EBAY_LISTING_LABELS_ENABLED=false",
      );
    }
  });
  it("hands the setting for stock from eBay listings to the API and the worker alike, off unless a deployment sets it", () => {
    for (const deployable of ["platform-api", "platform-worker"]) {
      expect(read(`deployables/${deployable}/src/main.ts`)).toContain(
        "ebayListingStockEnabled: config.ebayListingStockEnabled",
      );
      expect(read(`deployables/${deployable}/src/config.ts`)).toContain(
        'getBooleanEnv("EBAY_LISTING_STOCK_ENABLED", false)',
      );
      expect(read(`deployables/${deployable}/.env.example`).split(/\r?\n/)).toContain(
        "EBAY_LISTING_STOCK_ENABLED=false",
      );
    }
  });
  it("hands the setting for photos from eBay listings to the API and the worker alike, off unless a deployment sets it", () => {
    for (const deployable of ["platform-api", "platform-worker"]) {
      expect(read(`deployables/${deployable}/src/main.ts`)).toContain(
        "ebayListingPhotosEnabled: config.ebayListingPhotosEnabled",
      );
      expect(read(`deployables/${deployable}/src/config.ts`)).toContain(
        'getBooleanEnv("EBAY_LISTING_PHOTOS_ENABLED", false)',
      );
      expect(read(`deployables/${deployable}/.env.example`).split(/\r?\n/)).toContain(
        "EBAY_LISTING_PHOTOS_ENABLED=false",
      );
    }
  });
  it("turns photos from eBay listings on for staging's and production's API and worker, and nowhere else", () => {
    const base = buildPlatformHelmValues();
    for (const [values, on] of [
      [base, []],
      [buildPlatformHelmPreviewValues(), []],
      [buildPlatformHelmStagingValues(), ["platform-api", "platform-worker"]],
      [buildPlatformHelmProductionValues(), ["platform-api", "platform-worker"]],
    ])
      for (const [id, component] of Object.entries(values.components)) {
        const env = component.env ?? base.components[id]?.env ?? [];
        expect(env.filter(({ name }) => name === "EBAY_LISTING_PHOTOS_ENABLED")).toEqual(
          on.includes(id) ? [{ name: "EBAY_LISTING_PHOTOS_ENABLED", value: "true" }] : [],
        );
      }
  });
  it("hands the listing comparison setting to the worker, off unless a deployment sets it", () => {
    const worker = "deployables/platform-worker";
    expect(read(`${worker}/src/main.ts`)).toContain(
      "ebayListingComparisonEnabled: config.ebayListingComparisonEnabled",
    );
    expect(read(`${worker}/src/config.ts`)).toContain('getBooleanEnv("EBAY_LISTING_COMPARISON_ENABLED", false)');
    expect(read(`${worker}/.env.example`).split(/\r?\n/)).toContain("EBAY_LISTING_COMPARISON_ENABLED=false");
  });
  it("hands the daily listing check setting to the worker, off unless a deployment sets it", () => {
    const worker = "deployables/platform-worker";
    expect(read(`${worker}/src/main.ts`)).toContain(
      "channelListingRecheckEnabled: config.channelListingRecheckEnabled",
    );
    expect(read(`${worker}/src/config.ts`)).toContain('getBooleanEnv("CHANNEL_LISTING_RECHECK_ENABLED", false)');
    expect(read(`${worker}/.env.example`).split(/\r?\n/)).toContain("CHANNEL_LISTING_RECHECK_ENABLED=false");
  });
  it("connects real seller accounts only from production's API and worker", () => {
    const base = buildPlatformHelmValues();
    for (const [id, component] of Object.entries(buildPlatformHelmProductionValues().components)) {
      const env = component.env ?? base.components[id]?.env ?? [];
      expect(env.filter((entry) => connectionNames.includes(entry.name))).toEqual(
        ["platform-api", "platform-worker"].includes(id) ? productionConnection : [],
      );
    }
    for (const values of [base, buildPlatformHelmStagingValues(), buildPlatformHelmPreviewValues()]) {
      expect(JSON.stringify(values)).not.toContain("EBAY_PRODUCTION_CONNECTION_ENABLED");
      expect(JSON.stringify(values)).not.toContain("EBAY_PRODUCTION_RUNAME");
    }
  });
  it("reads the production consent address only in production's secret-apply step", () => {
    const secretName = "EBAY_PRODUCTION_RUNAME";
    const uses = [];
    for (const workflow of ["pr", "ephemeral-verification", "production"]) {
      const { jobs } = parse(read(`.github/workflows/platform-${workflow}.yml`));
      for (const [jobId, job] of Object.entries(jobs)) {
        expect(job.env ?? {}).not.toHaveProperty(secretName);
        for (const step of job.steps ?? [])
          if (Object.hasOwn(step.env ?? {}, secretName)) uses.push([jobId, step.name, step.env[secretName]]);
      }
    }
    expect(uses).toEqual([
      ["deploy-production", "Apply production Kubernetes runtime secrets", `\${{ secrets.${secretName} || '' }}`],
    ]);
  });
  it.each([
    ["all three production values", {}, true],
    ["no consent address", { EBAY_PRODUCTION_RUNAME: "" }, false],
    ["a consent address with a trailing newline", { EBAY_PRODUCTION_RUNAME: "synthetic-private-sentinel\n" }, false],
    ["no application keys", { EBAY_APPLICATION_CLIENT_ID: "", EBAY_APPLICATION_CLIENT_SECRET: "" }, false],
    ["a Sandbox client secret", { EBAY_APPLICATION_CLIENT_SECRET: "SBX-synthetic-private-sentinel" }, false],
  ])("writes production's Secret with %s only when its apps can start on it", (_label, overrides, usable) => {
    const deploymentEnvironment = "production";
    const keys = collectPlatformSecretKeys(undefined, { deploymentEnvironment, env: {} });
    const env = {
      ...Object.fromEntries(keys.map((key) => [key, ""])),
      EBAY_APPLICATION_CLIENT_ID: "synthetic-app",
      EBAY_APPLICATION_CLIENT_SECRET: "PRD-synthetic",
      EBAY_PRODUCTION_RUNAME: "synthetic-runame",
      ...overrides,
    };
    const parseConfiguration = () =>
      parseEbayOAuthConfiguration(
        deploymentEnvironment,
        env.EBAY_APPLICATION_CLIENT_ID,
        env.EBAY_APPLICATION_CLIENT_SECRET,
        env.EBAY_PRODUCTION_RUNAME,
        true,
      );
    const build = () => buildPlatformSecretManifest({ deploymentEnvironment, observabilityEnabled: false, env });
    if (usable) {
      expect(parseConfiguration()).toMatchObject({ environment: "production", ruName: "synthetic-runame" });
      expect(Buffer.from(build().data.EBAY_PRODUCTION_RUNAME, "base64").toString()).toBe("synthetic-runame");
      return;
    }
    expect(parseConfiguration).toThrow("ebay_production_connection_configuration_invalid");
    expect(build).toThrow(
      /^platform-api connects real eBay accounts, so EBAY_APPLICATION_CLIENT_ID, EBAY_APPLICATION_CLIENT_SECRET, EBAY_PRODUCTION_RUNAME must all be set to production values\. The Kubernetes Secret was not changed\.$/,
    );
  });
  it("uses only the existing staging secrets in the owning secret-apply step", () => {
    const workflow = parse(read(".github/workflows/platform-production.yml"));
    const steps = workflow.jobs["deploy-staging"].steps;
    const owners = steps.filter((step) => step.name === "Apply staging Kubernetes runtime secrets");
    expect(owners).toHaveLength(1);
    const [step] = owners;
    for (const secretName of Object.values(mapping)) {
      expect(step.env[secretName]).toBe(`\${{ secrets.${secretName} || '' }}`);
      for (const [jobId, job] of Object.entries(workflow.jobs)) {
        expect(job.env ?? {}).not.toHaveProperty(secretName);
        for (const other of job.steps ?? [])
          if (jobId !== "deploy-staging" || other.name !== step.name)
            expect(other.env ?? {}).not.toHaveProperty(secretName);
      }
    }
  });
  it("withholds each mapped value without diagnostics exposing the sentinel", () => {
    const values = buildPlatformHelmValues({ deploymentEnvironment: "staging" }),
      names = collectPlatformSecretKeys(values);
    const applicationKeys = [mapping.EBAY_APPLICATION_CLIENT_ID, mapping.EBAY_APPLICATION_CLIENT_SECRET];
    for (const name of Object.values(mapping)) {
      const env = Object.fromEntries(names.map((key) => [key, ""]));
      const together = applicationKeys.includes(name) ? applicationKeys : [name];
      for (const key of together) env[key] = "synthetic-private-sentinel";
      expect(Buffer.from(buildPlatformSecretManifest({ values, env }).data[name], "base64").toString()).toBe(env[name]);
      expect(JSON.stringify(summarizePlatformSecret({ values }))).not.toContain(env[name]);
      for (const key of together) env[key] = "";
      expect(buildPlatformSecretManifest({ values, env }).data[name]).toBe("");
    }
  });
  it.each([mapping.EBAY_APPLICATION_CLIENT_ID, mapping.EBAY_APPLICATION_CLIENT_SECRET])(
    "refuses a staging Secret that sets only %s, without exposing it",
    (name) => {
      const values = buildPlatformHelmValues({ deploymentEnvironment: "staging" });
      const env = Object.fromEntries(collectPlatformSecretKeys(values).map((key) => [key, ""]));
      env[name] = "synthetic-private-sentinel";
      expect(() => buildPlatformSecretManifest({ values, env })).toThrow(
        /^EBAY_SANDBOX_APP_ID and EBAY_SANDBOX_CERT_ID are not a usable eBay application key pair\. The Kubernetes Secret was not changed\.$/,
      );
    },
  );
});
