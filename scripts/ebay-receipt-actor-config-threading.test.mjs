import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { buildPlatformHelmStagingValues, buildPlatformHelmValues } from "./render-platform-helm-values.mjs";
import {
  buildPlatformSecretBundle,
  collectPlatformSecretKeys,
  summarizePlatformSecret,
} from "./platform-kubernetes-secret.mjs";
import { buildHelmUpgradeArgs } from "./platform-kubernetes-deployment.mjs";

const repoRoot = process.cwd();
const actorKey = "EBAY_RECEIPT_LOOKUP_STAGING_ACTOR_JSON";
const signingKeys = "UCP_BUSINESS_SIGNING_PUBLIC_JWKS";
const managedPostgresCaSha256 = "a".repeat(64);

describe("staging eBay receipt actor configuration threading", () => {
  it("passes the staging Secret under the same key", () => {
    const workflow = readFileSync(".github/workflows/platform-production.yml", "utf8");
    expect(workflow).toContain(`${actorKey}: \${{ secrets.${actorKey} || '' }}`);
  });

  it("threads staging through the renderer, Secret collector, bundle, and summary", () => {
    const base = buildPlatformHelmValues({ repoRoot });
    const staging = buildPlatformHelmValues({ repoRoot, deploymentEnvironment: "staging" });
    const stagingOverlay = buildPlatformHelmStagingValues({ repoRoot });
    const { stagingListingPhotoEnv } = JSON.parse(
      readFileSync("infrastructure/helm/platform/runtime-values.json", "utf8"),
    );
    const baseApiEnv = base.components["platform-api"].env;
    const stagingApiEnv = staging.components["platform-api"].env;
    expect(stagingApiEnv).toEqual([
      ...baseApiEnv.map((entry) => ({
        ...entry,
        ...(entry.name === "EBAY_APPLICATION_CLIENT_ID" ? { secretKey: "EBAY_SANDBOX_APP_ID" } : {}),
        ...(entry.name === "EBAY_APPLICATION_CLIENT_SECRET" ? { secretKey: "EBAY_SANDBOX_CERT_ID" } : {}),
      })),
      { name: "EBAY_OAUTH_RUNAME", secret: true, secretKey: "EBAY_SANDBOX_RUNAME" },
      { name: "EBAY_LISTING_PHOTOS_ENABLED", value: "true" },
      ...stagingListingPhotoEnv,
      { name: "SETTLEMENT_PREPAID_BALANCE_ENABLED", value: "true" },
      { name: actorKey, secret: true, secretKey: actorKey },
      {
        name: "CONNECTOR_STAGING_PERSONA_MAGIC_LINK_VERIFIER_SHA256",
        secret: true,
        secretKey: "CONNECTOR_STAGING_PERSONA_MAGIC_LINK_VERIFIER_SHA256",
        optional: true,
      },
      { name: signingKeys, secret: true, secretKey: signingKeys, optional: true },
    ]);
    expect(stagingOverlay.components["platform-api"].env).toEqual(stagingApiEnv);
    expect(staging.components["platform-worker"].env.some((entry) => entry.name === actorKey)).toBe(false);
    expect(staging.components["platform-bootstrap"].env.some((entry) => entry.name === actorKey)).toBe(false);
    expect(
      buildPlatformHelmValues({ repoRoot, deploymentEnvironment: "production" }).components["platform-api"].env,
    ).not.toEqual(expect.arrayContaining([expect.objectContaining({ name: actorKey })]));

    const keys = collectPlatformSecretKeys(undefined, { deploymentEnvironment: "staging" });
    expect(keys).toContain(actorKey);
    const env = Object.fromEntries(keys.map((key) => [key, ""]));
    const defaultBundle = buildPlatformSecretBundle({
      deploymentEnvironment: "staging",
      env,
      observabilityEnabled: false,
    });
    expect(defaultBundle.runtimeSecret.data[actorKey]).toBe("");
    expect(
      summarizePlatformSecret({ deploymentEnvironment: "staging", env, observabilityEnabled: false }).keys,
    ).toContain(actorKey);
    const bundle = buildPlatformSecretBundle({
      values: staging,
      deploymentEnvironment: "staging",
      env,
      observabilityEnabled: false,
    });
    expect(bundle.runtimeSecret.data[actorKey]).toBe("");
    expect(
      summarizePlatformSecret({ values: staging, deploymentEnvironment: "staging", env, observabilityEnabled: false })
        .keys,
    ).toContain(actorKey);
    const productionKeys = collectPlatformSecretKeys(undefined, { deploymentEnvironment: "production" });
    expect(productionKeys).not.toContain(actorKey);
    const productionEnv = {
      ...Object.fromEntries(productionKeys.map((key) => [key, ""])),
      // Production connects real eBay accounts, so its Secret needs these three.
      EBAY_APPLICATION_CLIENT_ID: "synthetic-app",
      EBAY_APPLICATION_CLIENT_SECRET: "PRD-synthetic",
      EBAY_PRODUCTION_RUNAME: "synthetic-runame",
    };
    expect(
      buildPlatformSecretBundle({
        deploymentEnvironment: "production",
        env: productionEnv,
        observabilityEnabled: false,
      }).runtimeSecret.data,
    ).not.toHaveProperty(actorKey);
    expect(
      summarizePlatformSecret({ deploymentEnvironment: "production", env: productionEnv, observabilityEnabled: false })
        .keys,
    ).not.toContain(actorKey);
    expect(collectPlatformSecretKeys(undefined, { deploymentEnvironment: "preview" })).not.toContain(actorKey);
    expect(collectPlatformSecretKeys(undefined)).not.toContain(actorKey);
  });

  it("requires a non-optional staging pod replacement revision", () => {
    const stagingArgs = buildHelmUpgradeArgs({
      release: "chase-sets-platform",
      namespace: "chase-sets-platform",
      timeout: "10m",
      image: "registry.digitalocean.com/chase-sets/chase-sets-platform:proof",
      cortenAdminImage: `registry.digitalocean.com/chase-sets/chase-sets-corten-admin@sha256:${"c".repeat(64)}`,
      cortenMarketplaceImage: `registry.digitalocean.com/chase-sets/chase-sets-corten-marketplace@sha256:${"c".repeat(64)}`,
      cortenPublicImage: `registry.digitalocean.com/chase-sets/chase-sets-corten-public@sha256:${"c".repeat(64)}`,
      managedPostgresCaSha256,
      envOverrides: { DEPLOYMENT_ENVIRONMENT: "staging" },
      env: { GITHUB_RUN_ID: "107110001", GITHUB_RUN_ATTEMPT: "2" },
    });
    expect(stagingArgs).toContain(
      "components.platform-api.podAnnotations.chase-sets\\.com/staging-runtime-revision=107110001-2",
    );
    const productionArgs = buildHelmUpgradeArgs({
      release: "chase-sets-platform",
      namespace: "chase-sets-platform",
      timeout: "10m",
      image: "registry.digitalocean.com/chase-sets/chase-sets-platform:proof",
      cortenAdminImage: `registry.digitalocean.com/chase-sets/chase-sets-corten-admin@sha256:${"c".repeat(64)}`,
      cortenMarketplaceImage: `registry.digitalocean.com/chase-sets/chase-sets-corten-marketplace@sha256:${"c".repeat(64)}`,
      cortenPublicImage: `registry.digitalocean.com/chase-sets/chase-sets-corten-public@sha256:${"c".repeat(64)}`,
      managedPostgresCaSha256,
      envOverrides: { DEPLOYMENT_ENVIRONMENT: "production", PROXIES: "10.244.0.0/25" },
      env: { GITHUB_RUN_ID: "107110001", GITHUB_RUN_ATTEMPT: "2" },
    });
    expect(productionArgs.join(" ")).not.toContain("staging-runtime-revision");
    expect(() =>
      buildHelmUpgradeArgs({
        release: "chase-sets-platform",
        namespace: "chase-sets-platform",
        timeout: "10m",
        image: "registry.digitalocean.com/chase-sets/chase-sets-platform:proof",
        cortenAdminImage: `registry.digitalocean.com/chase-sets/chase-sets-corten-admin@sha256:${"c".repeat(64)}`,
        cortenMarketplaceImage: `registry.digitalocean.com/chase-sets/chase-sets-corten-marketplace@sha256:${"c".repeat(64)}`,
        cortenPublicImage: `registry.digitalocean.com/chase-sets/chase-sets-corten-public@sha256:${"c".repeat(64)}`,
        managedPostgresCaSha256,
        envOverrides: { DEPLOYMENT_ENVIRONMENT: "staging" },
        env: { GITHUB_RUN_ID: "0", GITHUB_RUN_ATTEMPT: "2" },
      }),
    ).toThrow("GITHUB_RUN_ID");
  });
});
