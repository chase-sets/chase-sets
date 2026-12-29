import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import {
  buildDoksIngressValues,
  buildPlatformHelmProductionValues,
  buildPlatformHelmStagingValues,
  buildPlatformHelmValues,
} from "./render-platform-helm-values.mjs";
import {
  buildDeploymentEvidence,
  buildHelmUpgradeArgs,
  droppedAdvisoryCortenPilots,
  parseArgs,
  platformKubernetesWorkloads,
} from "./platform-kubernetes-deployment.mjs";
import { CORTEN_HEALTH_URLS } from "./live-hosts.mjs";

const read = (file) => readFileSync(file, "utf8").replaceAll("\r\n", "\n");
const workflowText = read(".github/workflows/platform-production.yml");
const workflow = parse(workflowText);
const digest = "sha256:" + "a".repeat(64);
const image = `registry.digitalocean.com/chase-sets/chase-sets-corten-marketplace@${digest}`;
const options = {
  image: `registry.digitalocean.com/chase-sets/chase-sets-platform:release@${digest}`,
  cortenMarketplaceImage: image,
  // admin-corten and public-corten serve admin.staging and www.staging, so a staging deploy needs their images too.
  cortenAdminImage: image.replace("corten-marketplace", "corten-admin"),
  cortenPublicImage: `registry.digitalocean.com/chase-sets/chase-sets-corten-public@${digest}`,
  envOverrides: { DEPLOYMENT_ENVIRONMENT: "staging", OBSERVABILITY_ENABLED: "false" },
  env: { GITHUB_RUN_ID: "123", GITHUB_RUN_ATTEMPT: "1" },
  managedPostgresCaSha256: "b".repeat(64),
};
const workload = "chase-sets-platform-chase-sets-platform-marketplace-corten";

// The first slice built the marketplace pilot's image and named its staging host. The second enables the staging
// workload, has Deploy Staging pass the image, and smokes the pilot advisorily. With no image the deploy drops it.
describe("Corten marketplace staging, first slice", () => {
  it("preserves the production values", () => {
    for (const [file, sha] of Object.entries({
      // Moved for retiring marketplace-web: the chart has no marketplace component.
      // Then for retiring public-web: the base values no longer carry the public-web component.
      // Then for retiring admin-web: the base values no longer carry the admin-web component.
      // Then for the upload routes' own Ingress entries (#13285).
      // Then for giving the bootstrap Jobs the worker's marketplace indexing decision.
      // Then for lowering the disabled worker autoscaler's maximum to staging's two workers.
      // Then for giving the worker production's tax-provider requirement (#13447).
      // Then for running node in place of the worker's container shell, so a pod's SIGTERM starts the drain.
      // Then for EasyPost's versioned API address (#13668).
      // Then for more preview database connections, which the API's native host needs.
      // Then for naming the setting that waits only for projections that handle a write, off (#14303).
      "values.yaml": "fde5bdcf420c22d6fe57c6d5300b3df8c7e4e32e7af2b46cae14a33f55d50df9",
      // Then for retiring admin-web: production keeps no admin-web resources and disables it.
      // Then for retiring public-web: production keeps no public-web resources and disables it.
      // Then for removing public-web from the base values: production no longer needs to disable it.
      // Then for the native Discovery category host: the production worker gets its env and a 180 s grace.
      // Then for removing admin-web from the base values: production no longer needs to disable it.
      // Then for the native Discovery search host: the production worker gets WORKER_DISCOVERY_SEARCH_HOST=native.
      // Then for the native picker and allocation groups: the production worker binds Collections and Inventory.
      // Then for Inventory's other single-source groups: the production worker lists all ten.
      // Then for the native Identity, Catalog and feed row groups: the production worker lists them and binds Identity.
      // Then for giving the worker production's tax-provider requirement (#13447).
      // Then for the read models left in Catalog, Ordering, Payments, Settlement, Fulfillment and Platform Operations.
      // Then for handing the payment page back: a blocked stream keeps production's rebuild of it from finishing (#13317).
      // Then for keeping production on EasyPost's old address until live postage is approved (#13668).
      // Then for live postage: production uses the shared EasyPost address like every other environment (#13668).
      // Then for the native API host, which relays every production request to the TypeScript API.
      // Then for connecting real eBay accounts, which the production API and worker read two more entries for (#9305).
      // Then for telling the marketplace where the public site's policies, help and contact page are.
      // Then for opening Pokemon and Yu-Gi-Oh! single card imports in production (#9430).
      // Then for naming the setting that waits only for projections that handle a write, off (#14303).
      // Then for the payment page again, whose rebuild has finished, and sixteen more read models with two bindings.
      "values.production.yaml": "65c0d07c6b172877d4ca95a9253799af5d22218a77e02972d206cb0ec1f12aef",
    })) {
      expect(
        createHash("sha256")
          .update(read(`infrastructure/helm/platform/${file}`))
          .digest("hex"),
      ).toBe(sha);
    }
  });

  it("adds the DNS name only to staging and leaves production's names and hosts as they were", () => {
    const dns = read("infrastructure/digitalocean/platform/locals.tf");
    const start = dns.indexOf("  app_serving_record_names = ");
    const set = dns.slice(start, dns.indexOf("toset([])", start) + "toset([])".length);
    expect(set).toBe(
      [
        "  app_serving_record_names = local.is_staging ? toset([",
        '    "admin-corten",',
        '    "admin",',
        '    "marketplace-corten",',
        '    "marketplace",',
        '    "public-corten",',
        '    "www",',
        "    ]) : local.is_production ? toset(concat(",
        '    ["admin", "www"],',
        '    local.marketplace_served ? ["marketplace"] : [],',
        "  )) : toset([])",
      ].join("\n"),
    );

    const hosts = JSON.parse(read("scripts/environment-hosts.json")).hosts;
    expect(hosts.filter(({ host }) => host.startsWith("marketplace-corten."))).toEqual([
      {
        host: "marketplace-corten.staging.chasesets.com",
        status: "current",
        environment: "staging",
        class: "application",
        templated: false,
        authorityAnchor: "A3",
      },
    ]);
    // The production entries are pinned by digest so this file names no diagnostic host.
    const production = hosts.filter(({ environment }) => environment === "production");
    expect(production).toHaveLength(12);
    expect(createHash("sha256").update(JSON.stringify(production)).digest("hex")).toBe(
      "4ad8b21ca496884ec5028c66128085748e48be58659b528fb2af595b0ef07294",
    );
  });

  it("keeps the pilot out of base and preview values and preview workloads, and adds no production ingress host", () => {
    expect(buildPlatformHelmValues().components).not.toHaveProperty("marketplace-corten");
    // Production declares and serves it (corten-marketplace-production.test.mjs).
    expect(buildPlatformHelmProductionValues().components).toHaveProperty("marketplace-corten");
    expect(read("infrastructure/helm/platform/values.preview.yaml")).not.toContain("marketplace-corten");
    expect(
      platformKubernetesWorkloads({ envOverrides: { DEPLOYMENT_ENVIRONMENT: "preview" } }).deployments,
    ).not.toContain(workload);
    expect(
      buildDoksIngressValues({
        environment: "production",
        env: { PRODUCTION_DOKS_INGRESS_TARGET: "192.0.2.1" },
      }).hosts.some(({ host }) => host.includes("corten")),
    ).toBe(false);
  });

  it("enables the staging workload with existing secrets only, and waits for it only when the deploy passes its image", () => {
    const component = buildPlatformHelmStagingValues().components["marketplace-corten"];
    expect(component).toMatchObject({
      enabled: true,
      kind: "service",
      replicas: 1,
      image: "",
      port: 8080,
      service: { port: 8080 },
      healthPath: "/health/ready",
      livenessPath: "/health/live",
      readinessProbe: { timeoutSeconds: 2 },
      command: "exec /usr/local/bin/corten-pilot-marketplace",
    });
    const env = Object.fromEntries(
      component.env.filter(({ secret }) => !secret).map(({ name, value }) => [name, value]),
    );
    expect(env).toMatchObject({
      HOST: "0.0.0.0",
      PORT: "8080",
      HOSTS: "marketplace-corten.staging.chasesets.com,marketplace.staging.chasesets.com,staging.chasesets.com",
      PUBLIC_PROTO: "https",
      PROXIES: "",
      CHASE_SETS_INTERNAL_API_ORIGIN: "",
      PLATFORM_API_ORIGIN: "",
      MARKETPLACE_WEB_ORIGIN: "https://marketplace.staging.chasesets.com",
      // staging.chasesets.com is the marketplace's own host, where the policies and help are a 404.
      PUBLIC_WEB_ORIGIN: "https://www.staging.chasesets.com",
      CHASE_SETS_MARKETPLACE_INDEXING: "false",
      DEPLOYMENT_ENVIRONMENT: "staging",
    });
    expect(env).not.toHaveProperty("CHASE_SETS_TRUST_FORWARDED_HEADERS");
    // Every secret it reads is one a deployed web host already reads from the same key.
    const secrets = component.env.filter(({ secret }) => secret);
    expect(secrets.map(({ name }) => name).sort()).toEqual(
      ["OTEL_EXPORTER_OTLP_HEADERS", "PLATFORM_INTERNAL_AUTH_SECRET", "STRIPE_PUBLISHABLE_KEY"].sort(),
    );
    const existing = new Set(
      [
        ...Object.values(buildPlatformHelmValues().components),
        buildPlatformHelmStagingValues().components["admin-corten"],
      ].flatMap((other) => (other.env ?? []).filter(({ secret }) => secret).map(({ secretKey }) => secretKey)),
    );
    for (const { name, secretKey } of secrets) {
      expect(secretKey).toBe(name);
      expect(existing.has(secretKey), secretKey).toBe(true);
    }
    expect(platformKubernetesWorkloads(options).deployments).toContain(workload);
    expect(droppedAdvisoryCortenPilots(options)).not.toContain("marketplace-corten");
    // It serves marketplace.staging, so it is no longer advisory: with no image the deploy refuses instead of
    // removing what serves the host.
    const withoutImage = { ...options, cortenMarketplaceImage: undefined };
    expect(droppedAdvisoryCortenPilots(withoutImage)).not.toContain("marketplace-corten");
    expect(() => buildHelmUpgradeArgs(withoutImage)).toThrow(
      "corten-marketplace-image is required on staging: marketplace-corten is not an advisory pilot.",
    );
  });

  it("pins the pilot image only on staging and refuses mutable or wrong-repository references", () => {
    expect(buildHelmUpgradeArgs(options)).toContain(`components.marketplace-corten.image=${image}`);
    expect(parseArgs(["deploy", "--corten-marketplace-image", image], {}).cortenMarketplaceImage).toBe(image);
    expect(() =>
      buildHelmUpgradeArgs({
        ...options,
        cortenAdminImage: undefined,
        envOverrides: { DEPLOYMENT_ENVIRONMENT: "preview" },
      }),
    ).toThrow("corten-marketplace-image is staging and production only.");
    expect(() =>
      buildHelmUpgradeArgs({ ...options, cortenMarketplaceImage: image.split("@")[0] + ":latest" }),
    ).toThrow();
    for (const repository of ["chase-sets-platform", "chase-sets-corten-admin"]) {
      expect(() =>
        buildHelmUpgradeArgs({
          ...options,
          cortenMarketplaceImage: image.replace("chase-sets-corten-marketplace", repository),
        }),
      ).toThrow("chase-sets-corten-marketplace repository");
    }
    // Both pilots pinned: admin-corten serves admin.staging.
    const both = buildHelmUpgradeArgs(options);
    expect(both).toContain(`components.admin-corten.image=${image.replace("corten-marketplace", "corten-admin")}`);
    expect(both).toContain(`components.marketplace-corten.image=${image}`);
  });

  it("builds the image in the pilot images job with the same writer admission, and only Deploy Staging reads it", () => {
    const build = workflow.jobs["build-corten-pilot-images"];
    const gate = build.steps.find(({ id }) => id === "corten_pilot_gate");
    const push = build.steps.find(({ id }) => id === "corten_pilot_push");
    expect(build.strategy.matrix.pilot).toContain("marketplace");
    expect(gate.run).toContain("digitalocean-registry-gc-gate.mjs assert-writable");
    expect(gate.run).toContain("/chase-sets-corten-${PILOT}:");
    expect(push.if).toBe("steps.corten_pilot_gate.outcome == 'success'");
    expect(push.run).toContain("--cache-to type=inline");
    expect(build.steps.find(({ id }) => id === "corten_pilot_image").run).toContain(
      'echo "corten_${PILOT}_image=${IMAGE_REF}"',
    );
    expect(build.outputs.corten_marketplace_image).toBe(
      "${{ steps.corten_pilot_image.outputs.corten_marketplace_image }}",
    );
    expect(JSON.stringify(workflow.jobs["build-image"])).not.toContain("corten");
    const deploy = workflow.jobs["deploy-staging"].steps.find(({ id }) => id === "staging_kubernetes_deploy");
    expect(deploy.env.CORTEN_MARKETPLACE_IMAGE).toBe(
      "${{ needs.build-corten-pilot-images.outputs.corten_marketplace_image }}",
    );
    expect(deploy.run).toContain('  --corten-marketplace-image "$CORTEN_MARKETPLACE_IMAGE" \\\n');
    // Production takes only the image Deploy Staging deployed (corten-marketplace-production.test.mjs), never the build's.
    expect(JSON.stringify(workflow.jobs["deploy-production"])).not.toContain("build-corten-pilot-images");
  });

  it("has no advisory marketplace step: the enforcing checks cover the pilot that serves marketplace.staging", () => {
    const steps = workflow.jobs["deploy-staging"].steps.map(({ name }) => name);
    expect(steps).not.toContain("Advisory Corten marketplace smoke");
    expect(steps).not.toContain("Advisory Corten admin smoke");
    expect(steps).not.toContain("Advisory Corten public smoke");
    expect(JSON.parse(read("package.json")).scripts).not.toHaveProperty("smoke:corten-marketplace");
  });

  it("serves marketplace.staging and the staging root from the Corten marketplace, whatever a leftover variable says", () => {
    const ingress = (env) =>
      Object.fromEntries(
        buildDoksIngressValues({ environment: "staging", env: { DOKS_INGRESS_TARGET: "192.0.2.1", ...env } }).hosts.map(
          ({ host, paths }) => [host, paths.find(({ path }) => path === "/").service],
        ),
      );
    for (const STAGING_MARKETPLACE_APP of [undefined, "marketplace"]) {
      const hosts = ingress({ STAGING_MARKETPLACE_APP });
      expect(hosts["marketplace.staging.chasesets.com"]).toBe("marketplace-corten");
      expect(hosts["staging.chasesets.com"]).toBe("marketplace-corten");
      expect(hosts["marketplace-corten.staging.chasesets.com"]).toBe("marketplace-corten");
      const withEnv = { ...options, env: { ...options.env, STAGING_MARKETPLACE_APP } };
      const args = buildHelmUpgradeArgs(withEnv);
      expect(args.filter((arg) => String(arg).startsWith("components.marketplace-corten."))).toEqual([
        `components.marketplace-corten.image=${image}`,
      ]);
      expect(() => buildHelmUpgradeArgs({ ...withEnv, cortenMarketplaceImage: undefined })).toThrow(
        "corten-marketplace-image is required on staging",
      );
    }
    // marketplace-web is no longer deployed on staging, and no ingress path reaches it.
    expect(buildPlatformHelmStagingValues().components).not.toHaveProperty("marketplace");
    expect(Object.values(ingress({}))).not.toContain("marketplace");
    const { deployments, rollouts } = platformKubernetesWorkloads(options);
    expect([...deployments, ...rollouts]).not.toContain("chase-sets-platform-chase-sets-platform-marketplace");
  });

  it("keeps no marketplace app in the staging deploy record", () => {
    const evidence = buildDeploymentEvidence({
      ...options,
      env: { ...options.env, STAGING_MARKETPLACE_APP: "marketplace" },
      workloads: {},
    });
    expect(evidence).not.toHaveProperty("stagingMarketplaceApp");
  });

  it("reads no marketplace variable, and always waits for and smokes the Corten marketplace signed in", () => {
    const job = workflow.jobs["deploy-staging"];
    expect(workflowText).not.toMatch(/STAGING_MARKETPLACE_(APP|PILOT)/);
    expect(job.outputs).not.toHaveProperty("marketplace_app");
    const wait = job.steps.find(({ name }) => name === "Wait for staging ingress URLs");
    const smoke = job.steps.find(({ name }) => name === "Smoke check");
    // live-hosts.test.mjs covers what the script does with this address in each step.
    expect(CORTEN_HEALTH_URLS).toContain("https://marketplace-corten.staging.chasesets.com/health/ready");
    for (const [step, mode] of [
      [wait, "wait"],
      [smoke, "smoke"],
    ]) {
      expect(step.env).not.toHaveProperty("MARKETPLACE_APP");
      expect(step.run).toContain(`node scripts/live-hosts.mjs staging ${mode} "$GITHUB_WORKSPACE"`);
      expect(step.run).not.toContain('"$MARKETPLACE_APP"');
    }
    expect(smoke.env.SMOKE_REQUIRE_MARKETPLACE_SIGNED_IN).toBe("true");
    expect(smoke.env.PLATFORM_ADMIN_EMAIL).toBe("${{ secrets.PLATFORM_ADMIN_EMAIL }}");
    const platformSmoke = read("scripts/platform-smoke.mjs");
    expect(platformSmoke).toContain('readBooleanEnv("SMOKE_REQUIRE_MARKETPLACE_SIGNED_IN", false)');
    expect(platformSmoke).toContain("`${marketplaceOrigin}/account`");
    const runbook = read("docs/runbooks/staging-marketplace-app.md");
    expect(runbook).toContain("To roll back, revert the change on `main` and let the revert release.");
    expect(runbook).toContain("staging-only recovery (`staging_recovery_only=true`");
    // An earlier release_ref deploys nothing unforced and is refused when forced.
    expect(runbook).not.toContain("deploy an earlier `release_ref` through Platform Deploy");
    expect(runbook).not.toContain("gh variable");
  });
});
