import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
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
import { collectPlatformSecretKeys } from "./platform-kubernetes-secret.mjs";
import { CORTEN_HEALTH_URLS } from "./live-hosts.mjs";

const read = (file) => readFileSync(file, "utf8").replaceAll("\r\n", "\n");
const workflowText = read(".github/workflows/platform-production.yml");
const workflow = parse(workflowText);
const digest = "sha256:" + "a".repeat(64);
const image = `registry.digitalocean.com/chase-sets/chase-sets-corten-public@${digest}`;
const options = {
  image: `registry.digitalocean.com/chase-sets/chase-sets-platform:release@${digest}`,
  cortenPublicImage: image,
  // admin-corten and marketplace-corten serve admin.staging and marketplace.staging, so a staging deploy needs
  // their images too.
  cortenAdminImage: `registry.digitalocean.com/chase-sets/chase-sets-corten-admin@${digest}`,
  cortenMarketplaceImage: `registry.digitalocean.com/chase-sets/chase-sets-corten-marketplace@${digest}`,
  envOverrides: { DEPLOYMENT_ENVIRONMENT: "staging", OBSERVABILITY_ENABLED: "false" },
  env: { GITHUB_RUN_ID: "123", GITHUB_RUN_ATTEMPT: "1" },
  managedPostgresCaSha256: "b".repeat(64),
};
const workload = "chase-sets-platform-chase-sets-platform-public-corten";

// The first slice built the public pilot's image and named its staging host. The second enabled the staging
// workload, had Deploy Staging pass the image, and walked the public routes on it advisorily. The switch has it
// serve www.staging, with public-web one variable (STAGING_PUBLIC_APP) away, so a missing image now fails the deploy.
describe("Corten public staging, first slice", () => {
  it("preserves the production values", () => {
    for (const [file, sha] of Object.entries({
      // Moved for retiring marketplace-web: the base values no longer carry the marketplace component,
      // and production no longer disables it.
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
      // Then for the marketplace's links to the public site: production names where that site is.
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
    expect(hosts.filter(({ host }) => host.startsWith("public-corten."))).toEqual([
      {
        host: "public-corten.staging.chasesets.com",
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
    expect(buildPlatformHelmValues().components).not.toHaveProperty("public-corten");
    // Production declares it too (corten-public-production.test.mjs).
    expect(buildPlatformHelmProductionValues().components).toHaveProperty("public-corten");
    expect(read("infrastructure/helm/platform/values.preview.yaml")).not.toContain("public-corten");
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
    const component = buildPlatformHelmStagingValues().components["public-corten"];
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
      command: "exec /usr/local/bin/corten-pilot-public",
    });
    const env = Object.fromEntries(
      component.env.filter(({ secret }) => !secret).map(({ name, value }) => [name, value]),
    );
    expect(env).toMatchObject({
      HOST: "0.0.0.0",
      PORT: "8080",
      HOSTS: "public-corten.staging.chasesets.com,www.staging.chasesets.com",
      PUBLIC_PROTO: "https",
      PROXIES: "",
      CHASE_SETS_INTERNAL_API_ORIGIN: "",
      PLATFORM_API_ORIGIN: "",
      CHASE_SETS_PUBLIC_ORIGIN: "https://staging.chasesets.com",
      PUBLIC_WEB_ORIGIN: "https://staging.chasesets.com",
      CHASE_SETS_MARKETPLACE_ORIGIN: "https://marketplace.staging.chasesets.com",
      CHASE_SETS_PUBLIC_INDEXING: "false",
      CHASE_SETS_M86_DEVELOPER_PORTAL_READY: "false",
      DEPLOYMENT_ENVIRONMENT: "staging",
    });
    expect(env).not.toHaveProperty("CHASE_SETS_TRUST_FORWARDED_HEADERS");
    // Every secret it reads is written to the staging runtime Secret, though no base component reads it now.
    const secrets = component.env.filter(({ secret }) => secret);
    expect(secrets.map(({ name }) => name)).toEqual(["CHASE_SETS_DISCORD_INVITE_URL"]);
    const written = collectPlatformSecretKeys(undefined, { deploymentEnvironment: "staging", env: {} });
    for (const { name, secretKey } of secrets) {
      expect(secretKey).toBe(name);
      expect(written, secretKey).toContain(secretKey);
    }
    expect(platformKubernetesWorkloads(options).deployments).toContain(workload);
    expect(droppedAdvisoryCortenPilots(options)).not.toContain("public-corten");
    // It serves www.staging, so it is no longer advisory: with no image the deploy refuses instead of removing
    // what serves the host.
    const withoutImage = { ...options, cortenPublicImage: undefined };
    expect(droppedAdvisoryCortenPilots(withoutImage)).not.toContain("public-corten");
    expect(() => buildHelmUpgradeArgs(withoutImage)).toThrow(
      "corten-public-image is required on staging: public-corten is not an advisory pilot.",
    );
  });

  it("pins the pilot image only on staging and refuses mutable or wrong-repository references", () => {
    expect(buildHelmUpgradeArgs(options)).toContain(`components.public-corten.image=${image}`);
    expect(parseArgs(["deploy", "--corten-public-image", image], {}).cortenPublicImage).toBe(image);
    const preview = {
      ...options,
      cortenAdminImage: undefined,
      cortenMarketplaceImage: undefined,
      envOverrides: { DEPLOYMENT_ENVIRONMENT: "preview" },
    };
    expect(() => buildHelmUpgradeArgs(preview)).toThrow("corten-public-image is staging and production only.");
    expect(() => buildHelmUpgradeArgs({ ...options, cortenPublicImage: image.split("@")[0] + ":latest" })).toThrow();
    for (const repository of ["chase-sets-platform", "chase-sets-corten-admin", "chase-sets-corten-marketplace"]) {
      expect(() =>
        buildHelmUpgradeArgs({
          ...options,
          cortenPublicImage: image.replace("chase-sets-corten-public", repository),
        }),
      ).toThrow("chase-sets-corten-public repository");
    }
    const both = buildHelmUpgradeArgs({
      ...options,
      cortenAdminImage: image.replace("corten-public", "corten-admin"),
    });
    expect(both).toContain(`components.admin-corten.image=${image.replace("corten-public", "corten-admin")}`);
    expect(both).toContain(`components.public-corten.image=${image}`);
  });

  it("builds the image in the pilot images job with the same writer admission, and only Deploy Staging reads it", () => {
    const build = workflow.jobs["build-corten-pilot-images"];
    const gate = build.steps.find(({ id }) => id === "corten_pilot_gate");
    const push = build.steps.find(({ id }) => id === "corten_pilot_push");
    expect(build.strategy.matrix.pilot).toContain("public");
    expect(gate.run).toContain("digitalocean-registry-gc-gate.mjs assert-writable");
    expect(gate.run).toContain("/chase-sets-corten-${PILOT}:");
    expect(push.if).toBe("steps.corten_pilot_gate.outcome == 'success'");
    expect(push.run).toContain("--cache-to type=inline");
    expect(build.steps.find(({ id }) => id === "corten_pilot_image").run).toContain(
      'echo "corten_${PILOT}_image=${IMAGE_REF}"',
    );
    expect(build.outputs.corten_public_image).toBe("${{ steps.corten_pilot_image.outputs.corten_public_image }}");
    expect(JSON.stringify(workflow.jobs["build-image"])).not.toContain("corten");
    const deploy = workflow.jobs["deploy-staging"].steps.find(({ id }) => id === "staging_kubernetes_deploy");
    expect(deploy.env.CORTEN_PUBLIC_IMAGE).toBe("${{ needs.build-corten-pilot-images.outputs.corten_public_image }}");
    expect(deploy.run).toContain('  --corten-public-image "$CORTEN_PUBLIC_IMAGE" \\\n');
    // Production takes only the image Deploy Staging deployed (corten-public-production.test.mjs), never the build's.
    expect(JSON.stringify(workflow.jobs["deploy-production"])).not.toContain("build-corten-pilot-images");
  });

  it("requires pilot readiness in both the staging ingress wait and the Smoke check, with no advisory public step", () => {
    const steps = workflow.jobs["deploy-staging"].steps;
    const url = "https://public-corten.staging.chasesets.com/health/ready";
    const wait = steps.find(({ name }) => name === "Wait for staging ingress URLs");
    const smoke = steps.find(({ name }) => name === "Smoke check");
    // public-corten serves www.staging on every deploy, so neither check is gated.
    // live-hosts.test.mjs covers what the script does with this address in each step.
    expect(CORTEN_HEALTH_URLS).toContain(url);
    expect(wait.run).toContain('node scripts/live-hosts.mjs staging wait "$GITHUB_WORKSPACE"');
    expect(smoke.run).toContain('node scripts/live-hosts.mjs staging smoke "$GITHUB_WORKSPACE"');
    for (const step of [wait, smoke]) {
      expect(step.env ?? {}).not.toHaveProperty("PUBLIC_APP");
      expect(step.run).not.toMatch(/PUBLIC_APP/);
    }
    // The advisory step only reported which app served www.staging, so it is gone with public-web.
    expect(steps.map(({ name }) => name)).not.toContain("Advisory Corten public smoke");
  });

  it("serves www.staging from the Corten public app, whatever a leftover variable says", () => {
    const withLeftover = (base, STAGING_PUBLIC_APP) => ({ ...base, env: { ...base.env, STAGING_PUBLIC_APP } });
    const ingress = (env) =>
      Object.fromEntries(
        buildDoksIngressValues({ environment: "staging", env: { DOKS_INGRESS_TARGET: "192.0.2.1", ...env } }).hosts.map(
          ({ host, paths }) => [host, paths.find(({ path }) => path === "/").service],
        ),
      );
    const routedToApi = (env) =>
      buildDoksIngressValues({ environment: "staging", env: { DOKS_INGRESS_TARGET: "192.0.2.1", ...env } })
        .hosts.find(({ host }) => host === "www.staging.chasesets.com")
        .paths.filter(({ service }) => service === "platform-api")
        .map(({ path }) => path);
    for (const value of [undefined, "", "public-corten", "public-web", "not-an-app"]) {
      const hosts = ingress({ STAGING_PUBLIC_APP: value });
      expect(hosts["www.staging.chasesets.com"]).toBe("public-corten");
      expect(hosts["public-corten.staging.chasesets.com"]).toBe("public-corten");
      // The staging root stays with the marketplace.
      expect(hosts["staging.chasesets.com"]).toBe("marketplace-corten");
      const args = buildHelmUpgradeArgs(withLeftover(options, value));
      expect(args.filter((arg) => String(arg).startsWith("components.public-corten."))).toEqual([
        `components.public-corten.image=${image}`,
      ]);
      // Serving the host, a missing image refuses the deploy.
      expect(() => buildHelmUpgradeArgs(withLeftover({ ...options, cortenPublicImage: undefined }, value))).toThrow(
        "corten-public-image is required on staging",
      );
      expect(routedToApi({ STAGING_PUBLIC_APP: value })).toEqual(routedToApi({}));
    }
    expect(routedToApi({})).toEqual(expect.arrayContaining(["/mcp", "/ucp", "/.well-known", "/api"]));
  });

  it("no longer deploys public-web on staging or routes to it", () => {
    // The base values carry no public-web component, so staging has nothing to disable.
    expect(buildPlatformHelmValues().components).not.toHaveProperty("public-web");
    expect(buildPlatformHelmStagingValues().components).not.toHaveProperty("public-web");
    expect(read("infrastructure/helm/platform/values.staging.yaml")).not.toMatch(/\n {2}public-web:\n/);
    const routes = JSON.stringify(
      buildDoksIngressValues({ environment: "staging", env: { DOKS_INGRESS_TARGET: "192.0.2.1" } }).hosts.flatMap(
        ({ paths }) => paths,
      ),
    );
    expect(routes).not.toContain('"service":"public-web"');
    expect(platformKubernetesWorkloads(options).deployments).not.toContain(
      "chase-sets-platform-chase-sets-platform-public-web",
    );
  });

  it("keeps no public app in the deploy record", () => {
    for (const env of [{}, { STAGING_PUBLIC_APP: "public-web" }]) {
      const evidence = buildDeploymentEvidence({ ...options, env, workloads: {} });
      expect(evidence).not.toHaveProperty("stagingPublicApp");
      expect(evidence).not.toHaveProperty("productionPublicApp");
    }
  });

  it("reads no public app variable in Deploy Staging and walks the public routes on www.staging", () => {
    const job = workflow.jobs["deploy-staging"];
    expect(job.environment).toBe("staging");
    expect(job.env).not.toHaveProperty("STAGING_PUBLIC_APP");
    expect(job.outputs).not.toHaveProperty("public_app");
    expect(workflowText).not.toMatch(/STAGING_PUBLIC_APP|STAGING_PUBLIC_PILOT/);
    const smoke = job.steps.find(({ name }) => name === "Smoke check");
    // The enforcing Smoke check walks the derived public routes on landing_domain (www.staging) in healthy mode.
    expect(smoke.run).toContain('node scripts/live-hosts.mjs staging smoke "$GITHUB_WORKSPACE"');
    expect(smoke.env).not.toHaveProperty("SMOKE_REQUIRE_LANDING");
    const platformSmoke = read("scripts/platform-smoke.mjs");
    expect(platformSmoke).toContain('readBooleanEnv("SMOKE_REQUIRE_LANDING", true)');
    expect(platformSmoke).toMatch(/smokePublicWebRoutes\(\{\s*baseUrl: landingUrl,\s*mode: "healthy",/);
    expect(read("infrastructure/digitalocean/platform/locals.tf")).toContain(
      'local.is_staging ? "www.${var.environment}.${var.root_domain}"',
    );
    const runbook = read("docs/runbooks/staging-public-app.md");
    expect(runbook).toContain("public-corten serves www.staging on every staging deploy.");
    expect(runbook).toContain("To roll back, revert the change on `main` and let the revert release.");
    expect(runbook).toContain("staging-only recovery (`staging_recovery_only=true`");
    // An earlier release_ref deploys nothing unforced and is refused when forced.
    expect(runbook).not.toContain("deploy an earlier release_ref");
    expect(runbook).not.toContain("gh variable set STAGING_PUBLIC_APP");
  });
});
