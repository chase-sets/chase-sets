import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import {
  buildDoksIngressValues,
  buildPlatformHelmStagingValues,
  buildPlatformHelmValues,
} from "./render-platform-helm-values.mjs";
import {
  ADVISORY_CORTEN_PILOT_COMPONENTS,
  buildDeploymentEvidence,
  buildHelmUpgradeArgs,
  parseArgs,
  platformKubernetesWorkloads,
} from "./platform-kubernetes-deployment.mjs";
import { classifyChanges } from "./change-scope.mjs";
import { assertRegistryWritable } from "./digitalocean-registry-gc-gate.mjs";
import { CORTEN_HEALTH_URLS } from "./staging-live-hosts.mjs";

const read = (file) => readFileSync(file, "utf8").replaceAll("\r\n", "\n");
const workflowText = read(".github/workflows/platform-production.yml");
const workflow = parse(workflowText);
const digest = "sha256:" + "a".repeat(64);
const image = `registry.digitalocean.com/chase-sets/chase-sets-corten-admin@${digest}`;
const options = {
  image: `registry.digitalocean.com/chase-sets/chase-sets-platform:release@${digest}`,
  cortenAdminImage: image,
  // marketplace-corten serves marketplace.staging, so a staging deploy needs its image too.
  cortenMarketplaceImage: `registry.digitalocean.com/chase-sets/chase-sets-corten-marketplace@${digest}`,
  cortenPublicImage: `registry.digitalocean.com/chase-sets/chase-sets-corten-public@${digest}`,
  envOverrides: { DEPLOYMENT_ENVIRONMENT: "staging", OBSERVABILITY_ENABLED: "false" },
  env: { GITHUB_RUN_ID: "123", GITHUB_RUN_ATTEMPT: "1" },
  managedPostgresCaSha256: "b".repeat(64),
};

describe("Corten admin staging deployment", () => {
  it("preserves every production job byte-for-byte at the deployment baseline", () => {
    const expected = {
      // These production branches exclude staging-only recovery without changing Deploy Production.
      // The marker and deploy notifier also reject recovery digests outside staging-only mode.
      "reconcile-production-marker": "7de5bb7ca1c6180b3d3731f68d95adae2a215a03592a899668a0ed24400f9d87",
      "reconcile-managed-postgres-ca-production": "328b885a727a8346c1d3d50e8f96e70d62a823efb5dc438ee365405e6f1057e2",
      // Moved for the production admin and public switches (PRODUCTION_ADMIN_APP, PRODUCTION_PUBLIC_APP), the staged Corten
      // images and best-effort PROXIES, then for retiring marketplace-web: no PRODUCTION_MARKETPLACE_APP, and the
      // marketplace signed-in smoke runs whenever production serves a marketplace.
      // Then for retiring admin-web: no PRODUCTION_ADMIN_APP, and admin-corten is always readied and smoked.
      // Then for retiring public-web: no PRODUCTION_PUBLIC_APP, and public-corten is always deployed.
      // Then for refusing managed PostgreSQL major changes before applying the saved plan.
      // Then for pooled production query URLs outside the landing profile (#12534).
      // Promotion verifies registry manifests without starting a builder.
      // Then for giving the worker production's tax-provider requirement (#13447).
      // Then for resolving the release record's metadata in one script shared with staging.
      // Then for checking its configuration through one tested script shared with preview and staging.
      // Then for keying the restore point to the Helm revision, which moves the Kubernetes context before it, running its
      // script from the workflow's commit and renewing the registry login on retries.
      // Then for reporting a rollback that stopped before it wrote a result as a failed rollback (job outputs only).
      // Then for keeping Terraform recovery state in private storage.
      // Then for dropping the account-cart canary results from its release record (env only).
      "deploy-production": "c3a816e2c885d60d3da60fbcf0c0c8146e1866d7fcbbadcb03195f92b2131cd4",
      // Moved for naming the failed step in an incident with no known root cause.
      // Then for filing through one tested script shared with the rollback and advisory incidents.
      "notify-production-deploy-incident": "0bd071714dad34aef5d4c6a6d7c361f90c79ed8914cfe043ae5af8de30607b4d",
      // Moved for filing through one tested script, which needs the repository checked out.
      "notify-production-rollback-incident": "4759e60fa9e67fbf075b3f2549f8776bfcb45163aec23ede9030be8ea6de4850",
    };
    const headings = [...workflowText.matchAll(/^  ([a-z][a-z0-9-]*):\n/gm)];
    expect(
      Object.keys(workflow.jobs)
        .filter((name) => name.includes("production"))
        .sort(),
    ).toEqual(Object.keys(expected).sort());
    for (const [index, heading] of headings.entries()) {
      if (!(heading[1] in expected)) continue;
      const bytes = workflowText.slice(heading.index, headings[index + 1]?.index);
      expect(createHash("sha256").update(bytes).digest("hex"), heading[1]).toBe(expected[heading[1]]);
    }
  });

  it("preserves the production values at the deployment baseline", () => {
    for (const [file, digest] of Object.entries({
      // Moved for retiring marketplace-web: the base values no longer carry the marketplace component,
      // and production no longer disables it.
      // Then for retiring public-web: the base values no longer carry the public-web component.
      // Then for retiring admin-web: the base values no longer carry the admin-web component.
      // Then for the upload routes' own Ingress entries (#13285).
      // Then for giving the bootstrap Jobs the worker's marketplace indexing decision.
      // Then for lowering the disabled worker autoscaler's maximum to staging's two workers.
      // Then for giving the worker production's tax-provider requirement (#13447).
      // Then for running node in place of the worker's container shell, so a pod's SIGTERM starts the drain.
      // Then for EasyPost's versioned API address (#13668), which production overrides for now.
      "values.yaml": "e7598de8055a89eecb55b46f0b3c32cccd21a00f2f0731f0a00a0dab3d576d1e",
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
      "values.production.yaml": "5a82604f7cc813a1f93565968ad130eeff67bdd5ef076f94596f830cc0e40d53",
    })) {
      expect(
        createHash("sha256")
          .update(read(`infrastructure/helm/platform/${file}`))
          .digest("hex"),
      ).toBe(digest);
    }
  });

  it.each([
    "Dockerfile.corten-app",
    "Dockerfile.corten-app.dockerignore",
    "deployables/corten-pilot/Cargo.toml",
    "deployables/corten-pilot/Cargo.lock",
    "deployables/corten-pilot/admin/src/main.rs",
    "deployables/corten-pilot/platform/src/api.rs",
    "deployables/corten-pilot/scripts/export.mjs",
  ])("selects Platform Deploy for a pilot image input: %s", (file) => {
    expect(classifyChanges({ changedFiles: [file], workspaces: [] }).deployRequired).toBe(true);
  });

  it("keeps the pilot out of base and preview values, and out of production's hosts and DNS", () => {
    expect(buildPlatformHelmValues().components).not.toHaveProperty("admin-corten");
    expect(read("infrastructure/helm/platform/values.preview.yaml")).not.toContain("admin-corten");
    expect(
      platformKubernetesWorkloads({ envOverrides: { DEPLOYMENT_ENVIRONMENT: "preview" } }).deployments,
    ).not.toContain("chase-sets-platform-chase-sets-platform-admin-corten");
    // Production takes over admin.chasesets.com itself (corten-admin-production.test.mjs); it has no pilot host.
    expect(
      buildDoksIngressValues({
        environment: "production",
        env: { PRODUCTION_DOKS_INGRESS_TARGET: "192.0.2.1" },
      }).hosts.some(({ host }) => host.includes("corten")),
    ).toBe(false);
    const dns = read("infrastructure/digitalocean/platform/locals.tf");
    expect(dns).toMatch(/app_serving_record_names = local\.is_staging \? toset\(\[\s*"admin-corten"/);
    expect(dns.slice(dns.indexOf("]) : local.is_production ? toset(concat("))).not.toContain('"admin-corten"');
  });

  it("declares the health, host, HTTPS, origin and existing-secret runtime contract", () => {
    const component = buildPlatformHelmStagingValues().components["admin-corten"];
    expect(component).toMatchObject({
      enabled: true,
      kind: "service",
      replicas: 1,
      port: 8080,
      service: { port: 8080 },
      healthPath: "/health/ready",
      livenessPath: "/health/live",
      readinessProbe: { timeoutSeconds: 2 },
      command: "exec /usr/local/bin/corten-pilot-admin",
    });
    const env = Object.fromEntries(component.env.map(({ name, value }) => [name, value]));
    expect(env).toMatchObject({
      HOST: "0.0.0.0",
      PORT: "8080",
      HOSTS: "admin-corten.staging.chasesets.com,admin.staging.chasesets.com",
      PUBLIC_PROTO: "https",
      PROXIES: "",
      CHASE_SETS_INTERNAL_API_ORIGIN: "",
      PLATFORM_API_ORIGIN: "",
      ADMIN_WEB_ORIGIN: "https://admin.staging.chasesets.com",
      CHASE_SETS_MARKETPLACE_ORIGIN: "https://marketplace.staging.chasesets.com",
    });
    expect(component.env.filter(({ secret }) => secret)).toEqual([
      { name: "PLATFORM_INTERNAL_AUTH_SECRET", secret: true, secretKey: "PLATFORM_INTERNAL_AUTH_SECRET" },
    ]);
    expect(env).not.toHaveProperty("CHASE_SETS_TRUST_FORWARDED_HEADERS");
    expect(platformKubernetesWorkloads(options).deployments).toContain(
      "chase-sets-platform-chase-sets-platform-admin-corten",
    );
  });

  it("renders the staging Deployment, Service and TLS host, and keeps that host out of production", () => {
    const nativeHelm = spawnSync("helm", ["version", "--short"], { encoding: "utf8" }).status === 0;
    const render = (overlay, extra = [], release = "chase-sets-platform") => {
      const args = ["template", release, "infrastructure/helm/platform", "--values", overlay, ...extra];
      const output = execFileSync(
        nativeHelm ? "helm" : "docker",
        nativeHelm
          ? args
          : [
              "run",
              "--rm",
              "--label",
              "agent.owner=codex",
              "--label",
              "agent.task=corten-admin-staging-test",
              "-v",
              `${process.cwd()}:/repo`,
              "-w",
              "/repo",
              "ghcr.io/chase-sets/ci-mirror-helm:3.15.4@sha256:105741fa6621ed9a3ea944066de78bb27d4b9bb93a56ce8e7cb4d621e1e4bbf2",
              ...args,
            ],
        { encoding: "utf8", maxBuffer: 4 * 1024 * 1024 },
      );
      return output
        .split(/^---\s*$/m)
        .map((part) => parse(part))
        .filter(Boolean);
    };
    const args = buildHelmUpgradeArgs({ ...options, env: { ...options.env, DOKS_INGRESS_TARGET: "192.0.2.1" } });
    const staged = render("infrastructure/helm/platform/values.staging.yaml", args.slice(args.indexOf("--values") + 2));
    const name = "chase-sets-platform-chase-sets-platform-admin-corten";
    const deployment = staged.find((item) => item.kind === "Deployment" && item.metadata.name === name);
    const container = deployment.spec.template.spec.containers[0];
    expect(container.image).toBe(image);
    expect(container.readinessProbe.httpGet.path).toBe("/health/ready");
    expect(container.readinessProbe.timeoutSeconds).toBe(2);
    expect(container.livenessProbe.httpGet.path).toBe("/health/live");
    expect(container.env.find(({ name }) => name === "CHASE_SETS_INTERNAL_API_ORIGIN").value).toBe(
      "http://chase-sets-platform-chase-sets-platform-platform-api:8080",
    );
    expect(container.env.find(({ name }) => name === "PLATFORM_API_ORIGIN").value).toBe(
      container.env.find(({ name }) => name === "CHASE_SETS_INTERNAL_API_ORIGIN").value,
    );
    expect(staged.find((item) => item.kind === "Service" && item.metadata.name === name).spec.ports[0].port).toBe(8080);
    const ingress = staged.find(
      (item) =>
        item.kind === "Ingress" && item.spec.rules.some(({ host }) => host === "admin-corten.staging.chasesets.com"),
    );
    expect(ingress.spec.tls[0].hosts).toContain("admin-corten.staging.chasesets.com");
    expect(
      ingress.spec.rules.find(({ host }) => host === "admin-corten.staging.chasesets.com").http.paths.at(-1).backend
        .service.name,
    ).toBe(name);
    const productionArgs = buildHelmUpgradeArgs({
      ...options,
      // admin-corten, marketplace-corten and public-corten serve production, so production always carries their
      // staged images.
      cortenMarketplaceImage: image.replace("corten-admin", "corten-marketplace"),
      envOverrides: { DEPLOYMENT_ENVIRONMENT: "production", OBSERVABILITY_ENABLED: "false", PROXIES: "10.244.0.0/25" },
      env: { ...options.env, PRODUCTION_DOKS_INGRESS_TARGET: "192.0.2.1" },
    });
    const production = render(
      "infrastructure/helm/platform/values.production.yaml",
      productionArgs.slice(productionArgs.indexOf("--values") + 2),
    );
    expect(production.some((item) => item.kind === "Deployment" && item.metadata.name === name)).toBe(true);
    expect(JSON.stringify(production)).not.toContain("admin-corten.staging.chasesets.com");
    // #13285: ingress-nginx refuses bodies over 1 MB, which refused a 15.5 MB TCGplayer export. Only the routes that
    // take files accept more, on every host serving them, and no host and path belongs to two Ingresses.
    for (const [environment, manifests] of Object.entries({ staging: staged, production })) {
      const routes = manifests
        .filter(({ kind }) => kind === "Ingress")
        .flatMap(({ metadata, spec }) =>
          spec.rules.flatMap(({ host, http }) =>
            http.paths.map(({ path, backend }) => ({
              route: `${host}${path}`,
              path,
              host,
              service: backend.service.name.replace("chase-sets-platform-chase-sets-platform-", ""),
              limit: metadata.annotations?.["nginx.ingress.kubernetes.io/proxy-body-size"],
            })),
          ),
        );
      expect(new Set(routes.map(({ route }) => route)).size, environment).toBe(routes.length);
      const raised = [
        ["platform-api", "32m", ["/channel-connector/oauth/connections"]],
        ["platform-api", "3m", ["/api/public/catalog/operator-session"]],
        [
          "marketplace-corten",
          "34m",
          ["/account/channels", "/account/bulk-reprice", "/account/inventory/imports", "/account/inventory/switching"],
        ],
        ["marketplace-corten", "61m", ["/account/listings", "/account/sell-list/evidence", "/account/support"]],
        ["admin-corten", "17m", ["/catalog/scopes/sync-batches"]],
        ["admin-corten", "101m", ["/commerce/return-intake"]],
      ].flatMap(([service, limit, paths]) => {
        const hosts = new Set(
          routes.filter((route) => route.service === service && !route.limit).map(({ host }) => host),
        );
        if (service !== "marketplace-corten" || environment === "staging")
          expect(hosts.size, service).toBeGreaterThan(0);
        return [...hosts].flatMap((host) => paths.map((path) => `${service} ${host}${path} ${limit}`));
      });
      // A progressive rollout weights its upload routes with its other routes.
      for (const { spec } of manifests.filter(({ kind }) => kind === "Rollout")) {
        const { stableService, trafficRouting } = spec.strategy.canary;
        expect([...trafficRouting.nginx.stableIngresses].sort(), stableService).toEqual(
          manifests
            .filter(
              ({ kind, spec: { rules } = {} }) =>
                kind === "Ingress" &&
                rules.some(({ http }) => http.paths.some(({ backend }) => backend.service.name === stableService)),
            )
            .map(({ metadata }) => metadata.name)
            .sort(),
        );
      }
      expect(
        routes
          .filter(({ limit }) => limit)
          .map(({ service, route, limit }) => `${service} ${route} ${limit}`)
          .sort(),
        environment,
      ).toEqual(raised.sort());
    }
    expect(
      staged.some(({ kind }) => kind === "Rollout"),
      "the canary check above ran",
    ).toBe(true);
    // Helm allows 53-character release names: every upload Ingress still gets its own name.
    const longNames = render(
      "infrastructure/helm/platform/values.staging.yaml",
      args.slice(args.indexOf("--values") + 2),
      "r".repeat(53),
    ).filter(({ kind }) => kind === "Ingress");
    const uploadNames = longNames
      .filter(({ metadata }) => metadata.labels["chase-sets.com/traffic-role"] === "uploads")
      .map(({ metadata }) => metadata.name);
    expect(uploadNames).toHaveLength(6);
    for (const name of uploadNames) {
      expect(name.length).toBeLessThanOrEqual(63);
      expect(longNames.filter(({ metadata }) => metadata.name === name)).toHaveLength(1);
    }
    expect(() =>
      render("infrastructure/helm/platform/values.staging.yaml", ["--set", "doksIngress.enabled=true"]),
    ).toThrow("component.image is required");
  });

  it("pins the pilot image only on staging and production and refuses mutable or wrong-repository references", () => {
    expect(buildHelmUpgradeArgs(options)).toContain(`components.admin-corten.image=${image}`);
    expect(parseArgs(["deploy", "--corten-admin-image", image], {}).cortenAdminImage).toBe(image);
    expect(() => buildHelmUpgradeArgs({ ...options, envOverrides: { DEPLOYMENT_ENVIRONMENT: "preview" } })).toThrow(
      "corten-admin-image is staging and production only.",
    );
    // Production deploys the same pinned image, since admin-corten serves admin.chasesets.com too.
    const production = buildHelmUpgradeArgs({
      ...options,
      cortenMarketplaceImage: image.replace("corten-admin", "corten-marketplace"),
      envOverrides: { DEPLOYMENT_ENVIRONMENT: "production", PROXIES: "10.244.0.0/25" },
    });
    expect(production.filter((arg) => String(arg).startsWith("components.admin-corten."))).toEqual([
      `components.admin-corten.image=${image}`,
    ]);
    expect(() => buildHelmUpgradeArgs({ ...options, cortenAdminImage: image.split("@")[0] + ":latest" })).toThrow();
    expect(() =>
      buildHelmUpgradeArgs({ ...options, cortenAdminImage: image.replace("corten-admin", "platform") }),
    ).toThrow();
    const helper = read("infrastructure/helm/platform/templates/_helpers.tpl");
    expect(helper).toContain('if hasKey $component "image"');
    expect(helper).toContain('required "component.image is required for separately built components" $component.image');
  });

  it("requires pilot readiness in both the staging ingress wait and the Smoke check, with no advisory admin step", () => {
    const steps = workflow.jobs["deploy-staging"].steps;
    const url = "https://admin-corten.staging.chasesets.com/health/ready";
    const wait = steps.find(({ name }) => name === "Wait for staging ingress URLs");
    const smoke = steps.find(({ name }) => name === "Smoke check");
    // admin-corten serves admin.staging on every deploy, so neither check is gated.
    // staging-live-hosts.test.mjs covers what the script does with this address in each step.
    expect(CORTEN_HEALTH_URLS).toContain(url);
    expect(wait.run).toContain('node scripts/staging-live-hosts.mjs wait "$GITHUB_WORKSPACE"');
    expect(smoke.run).toContain('node scripts/staging-live-hosts.mjs smoke "$GITHUB_WORKSPACE"');
    for (const step of [wait, smoke]) {
      expect(step.env).not.toHaveProperty("ADMIN_APP");
      expect(step.run).not.toMatch(/ADMIN_APP/);
    }
    // The enforcing smoke runs the authenticated admin smoke against admin.staging.
    expect(smoke.env.SMOKE_REQUIRE_ADMIN).toBe("true");
    // The advisory step only reported which app served admin.staging, so it is gone with the switch.
    expect(steps.map(({ name }) => name)).not.toContain("Advisory Corten admin smoke");
  });

  it("uses the existing release writer admission and passes its immutable output only to staging", () => {
    const build = workflow.jobs["build-corten-pilot-images"];
    const gate = build.steps.find(({ id }) => id === "corten_pilot_gate");
    const push = build.steps.find(({ id }) => id === "corten_pilot_push");
    const publish = build.steps.find(({ id }) => id === "corten_pilot_image");
    expect(build.environment).toBe("staging");
    expect(build.strategy).toEqual({ "fail-fast": false, matrix: { pilot: ["admin", "marketplace", "public"] } });
    expect(build.outputs.corten_admin_image).toBe("${{ steps.corten_pilot_image.outputs.corten_admin_image }}");
    // The registry admission runs before, and in a different step from, the write; a refusal skips the push.
    expect(gate.run).toContain("digitalocean-registry-gc-gate.mjs assert-writable");
    expect(gate.run).not.toContain("--push");
    expect(gate.run).not.toContain("doctl registry create");
    expect(build.steps.indexOf(gate)).toBeLessThan(build.steps.indexOf(push));
    expect(push.if).toBe("steps.corten_pilot_gate.outcome == 'success'");
    expect(push.env.IMAGE).toBe("${{ steps.corten_pilot_gate.outputs.image }}");
    expect(push.run).toContain("--cache-to type=inline");
    expect(push.run).toContain('echo "image=${IMAGE}@${digest}"');
    // The reference reaches the job output only after a successful push.
    expect(publish.if).toBe("steps.corten_pilot_push.outcome == 'success'");
    expect(publish.env).toMatchObject({
      IMAGE: "${{ steps.corten_pilot_gate.outputs.image }}",
      IMAGE_REF: "${{ steps.corten_pilot_push.outputs.image }}",
      PILOT: "${{ matrix.pilot }}",
    });
    expect(publish.run).toContain('echo "corten_${PILOT}_image=${IMAGE_REF}"');
    expect(build.steps.filter(({ run }) => run?.includes("corten_${PILOT}_image="))).toEqual([publish]);
    const deploy = workflow.jobs["deploy-staging"].steps.find(({ id }) => id === "staging_kubernetes_deploy");
    expect(deploy.env.CORTEN_ADMIN_IMAGE).toBe("${{ needs.build-corten-pilot-images.outputs.corten_admin_image }}");
    expect(deploy.run).toContain(
      'if [ -n "$CORTEN_ADMIN_IMAGE" ]; then\n  corten_image_args+=(--corten-admin-image "$CORTEN_ADMIN_IMAGE")',
    );
    expect(deploy.run).toContain('"${corten_image_args[@]}" \\\n');
    expect(deploy.run).toContain("PROXIES=${ingress_pod_cidrs}");
    expect(deploy.run).toContain('metadata.annotations["network.cilium.io/ipv4-pod-cidr"]');
    expect(deploy.run).toContain("ADMIN_WEB_ORIGIN=https://${admin_domain}");
  });

  it("builds the required images in parallel and blocks staging on any failed pilot leg", () => {
    const jobs = workflow.jobs;
    const pilot = jobs["build-corten-pilot-images"];
    expect(pilot.needs).toEqual(jobs["build-image"].needs);
    expect(pilot.if).toBe(jobs["build-image"].if);
    expect(pilot).not.toHaveProperty("continue-on-error");
    // Only the first attempt at Buildx setup can fail without failing the job.
    expect(pilot.steps.filter((step) => step["continue-on-error"]).map((step) => step.id)).toEqual(["buildx"]);
    const retry = pilot.steps.find((step) => step.if === "steps.buildx.outcome == 'failure'");
    expect(retry.uses).toBe(pilot.steps.find((step) => step.id === "buildx").uses);
    for (const step of pilot.steps) {
      expect(step["timeout-minutes"], step.name ?? step.uses).toBeGreaterThan(0);
    }
    const stepMinutes = pilot.steps.reduce((total, step) => total + step["timeout-minutes"], 0);
    expect(pilot["timeout-minutes"]).toBeGreaterThan(stepMinutes);
    expect(pilot.steps.find(({ id }) => id === "corten_pilot_push")["timeout-minutes"]).toBe(15);

    expect(jobs["deploy-staging"].needs).toEqual([
      "resolve-release",
      "deployment-contract-preflight",
      "build-image",
      "build-corten-pilot-images",
    ]);
    expect(jobs["deploy-staging"].if).not.toContain("always()");

    // Production consumes staged references, not the build outputs.
    expect(jobs["deploy-production"].needs).toEqual(["resolve-release", "deploy-staging"]);
    const dependants = Object.entries(jobs)
      .filter(([, job]) => [job.needs ?? []].flat().includes("build-corten-pilot-images"))
      .map(([name]) => name);
    expect(dependants).toEqual(["deploy-staging", "check-corten-image-receipts", "notify-production-deploy-incident"]);
  });

  describe("pilot image steps, run in order with stubbed registry tools", () => {
    const steps = workflow.jobs["build-corten-pilot-images"].steps;
    const step = (id) => steps.find((candidate) => candidate.id === id);
    const bash = process.platform === "win32" ? "C:\\Program Files\\Git\\usr\\bin\\bash.exe" : "bash";
    const digestValue = "sha256:" + "c".repeat(64);
    const registry = "synthetic-registry";
    const activeRefusal = () =>
      assertRegistryWritable(registry, {
        commandOutput: async () =>
          JSON.stringify([
            { uuid: "aaaaaaaa-0000-4000-8000-000000000001", registry_name: registry, status: "running" },
          ]),
      });
    // The stubs record each call. The registry has the image when $REGISTRY_HAS_IMAGE says so, or once a push ran.
    const stubs = [
      'doctl() { echo "doctl $*" >> "$CALLS"; if [ "$1 $2" = "registry get" ]; then',
      '  if [ "$LOOKUP_EXIT" != 0 ]; then echo "synthetic registry lookup failed" >&2; return "$LOOKUP_EXIT"; fi',
      '  echo "$REGISTRY"; fi; }',
      "docker() {",
      '  echo "docker $*" >> "$CALLS"',
      '  if [ "$2" = "build" ]; then [ "$BUILD_EXIT" = 0 ] && touch "$PUSHED"; return "$BUILD_EXIT"; fi',
      '  if [ -n "$EARLIER_IMAGE" ] && [ "$4" = "$EARLIER_IMAGE" ]; then return 0; fi',
      '  if [ "$REGISTRY_HAS_IMAGE" != true ] && [ ! -e "$PUSHED" ]; then return 1; fi',
      '  case "$*" in *--format*) echo "$DIGEST_VALUE" ;; esac',
      "}",
      'git() { echo "git $*" >> "$CALLS"; printf "%s\\n" "$EARLIER_COMMITS"; }',
      "node() {",
      '  echo "node $*" >> "$CALLS"',
      '  case "$1 $2" in',
      '    "./scripts/digitalocean-registry-gc-gate.mjs assert-writable")',
      '      if [ -n "$GATE_RECORD" ]; then printf "%s\n" "$GATE_RECORD" > "${4#--out=}"; fi',
      '      return "$GATE_EXIT";;',
      '    "./scripts/platform-deploy-incident.mjs --command") shift; "$NODE_BIN" "$INCIDENT_SCRIPT" "$@";;',
      "    *) return 90;;",
      "  esac",
      "}",
    ].join("\n");
    // Bash's own tools first on PATH, and no ambient credential reaches the stubbed steps.
    const ambientPath = process.env.PATH ?? process.env.Path ?? "";
    const shellEnv = (extra) => {
      const environment = Object.fromEntries(
        Object.entries(process.env).filter(
          ([name]) => name.toLowerCase() !== "path" && !/(?:DIGITALOCEAN|GITHUB|TOKEN|SECRET|PASSWORD)/i.test(name),
        ),
      );
      const shellDirectory = process.platform === "win32" ? dirname(bash) : null;
      return {
        ...environment,
        ...extra,
        PATH: shellDirectory ? `${shellDirectory}${delimiter}${ambientPath}` : ambientPath,
      };
    };
    const readFile = (path) =>
      spawnSync(bash, ["-c", 'cat "$1" 2>/dev/null || true', "read", path], { encoding: "utf8", env: shellEnv({}) })
        .stdout;
    // Runs one step's script; returns its exit code and the outputs it wrote.
    const runStep = (id, env, scratch) => {
      const output = `${scratch}/output-${id}`;
      const result = spawnSync(bash, ["-c", `${stubs}\n${step(id).run}`], {
        encoding: "utf8",
        cwd: scratch,
        env: shellEnv({ ...env, GITHUB_OUTPUT: output }),
      });
      const outputs = Object.fromEntries(
        readFile(output)
          .split(/\r?\n/)
          .filter(Boolean)
          .map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]),
      );
      expect(result.error).toBeUndefined();
      return { status: result.status, stderr: result.stderr, outputs };
    };
    // The workflow's step conditions, read from the steps themselves rather than restated.
    const runsAfter = (id, outcomes, conclusion) => {
      const condition = /^steps\.([a-z_]+)\.outcome == 'success'$/.exec(step(id).if);
      return conclusion === "success" && outcomes[condition[1]] === "success";
    };
    const runLeg = ({
      pilot = "admin",
      legacy = false,
      registryHasImage = false,
      gateExit = 0,
      gateRecord,
      staleRecord,
      lookupExit = 0,
      buildExit = 0,
      digest,
      imageRef,
      earlierImage = "",
    }) => {
      const scratch = mkdtempSync(join(tmpdir(), "corten-pilot-image-"));
      try {
        writeFileSync(join(scratch, legacy ? `Dockerfile.corten-${pilot}` : "Dockerfile.corten-app"), "");
        if (staleRecord) {
          mkdirSync(join(scratch, "artifacts/release-health"), { recursive: true });
          writeFileSync(
            join(scratch, `artifacts/release-health/registry-gc-corten-${pilot}.json`),
            JSON.stringify(staleRecord),
          );
        }
        const base = {
          CALLS: `${scratch}/calls`,
          PUSHED: `${scratch}/pushed`,
          REGISTRY_HAS_IMAGE: String(registryHasImage),
          REGISTRY: registry,
          LOOKUP_EXIT: String(lookupExit),
          GATE_EXIT: String(gateExit),
          GATE_RECORD: gateRecord === undefined ? "" : JSON.stringify(gateRecord),
          BUILD_EXIT: String(buildExit),
          DIGEST_VALUE: digest ?? digestValue,
          EARLIER_COMMITS: earlierCommits.join("\n"),
          EARLIER_IMAGE: earlierImage,
          PILOT: pilot,
          RELEASE_COMMIT: "a".repeat(40),
          STAGING_RECOVERY_ONLY: "false",
          NODE_BIN: process.execPath,
          INCIDENT_SCRIPT: resolve("scripts/platform-deploy-incident.mjs"),
          GITHUB_STEP_SUMMARY: `${scratch}/summary`,
          RUNNER_TEMP: scratch,
        };
        const outcomes = {};
        let conclusion = "success";
        const run = (id, env) => {
          const result = runStep(id, { ...base, ...env }, scratch);
          outcomes[id] = result.status === 0 ? "success" : "failure";
          if (result.status !== 0 && !step(id)["continue-on-error"]) conclusion = "failure";
          return result;
        };
        const gate = run("corten_pilot_gate");
        let published = {};
        if (runsAfter("corten_pilot_push", outcomes, conclusion)) {
          const push = run("corten_pilot_push", { IMAGE: gate.outputs.image, IMAGE_EXISTS: gate.outputs.exists });
          if (runsAfter("corten_pilot_image", outcomes, conclusion)) {
            published = run("corten_pilot_image", {
              IMAGE: gate.outputs.image,
              IMAGE_REF: imageRef ?? push.outputs.image,
            }).outputs;
          }
        }
        const diagnostic = step("corten_gc_refusal");
        const refusal =
          diagnostic?.if === "failure() && steps.corten_pilot_gate.outcome == 'failure'" &&
          conclusion === "failure" &&
          outcomes.corten_pilot_gate === "failure"
            ? runStep(
                diagnostic.id,
                {
                  ...base,
                  ...Object.fromEntries(
                    Object.entries(diagnostic.env)
                      .filter(([name]) => name !== "PILOT")
                      .map(([name, expr]) => {
                        const output = /^\$\{\{ steps\.corten_pilot_gate\.outputs\.(\w+) \}\}$/.exec(expr);
                        expect(output, name).not.toBeNull();
                        return [name, gate.outputs[output[1]] ?? ""];
                      }),
                  ),
                },
                scratch,
              )
            : undefined;
        return { conclusion, outcomes, published, refusal, gate, calls: readFile(base.CALLS) };
      } finally {
        rmSync(scratch, { recursive: true, force: true });
      }
    };
    const image = (pilot, commit = "a".repeat(40)) =>
      `registry.digitalocean.com/${registry}/chase-sets-corten-${pilot}:${commit}`;
    const earlierCommits = ["b", "c", "d"].map((digit) => digit.repeat(40));

    it("reuses an existing exact image without checking write admission or pushing", () => {
      const { conclusion, published, calls } = runLeg({ pilot: "public", registryHasImage: true, gateExit: 1 });
      expect(conclusion).toBe("success");
      expect(published).toEqual({ corten_public_image: image("public") + "@" + digestValue });
      expect(calls).not.toContain("assert-writable");
      expect(calls).not.toContain("buildx build");
    });

    it.each(["admin", "marketplace", "public"])(
      "builds only the admitted %s target from the shared recipe",
      (pilot) => {
        const { conclusion, published, calls } = runLeg({ pilot });
        expect(conclusion).toBe("success");
        expect(published).toEqual({ [`corten_${pilot}_image`]: image(pilot) + "@" + digestValue });
        expect(calls).toContain(`--file Dockerfile.corten-app --target ${pilot} `);
        expect(calls.indexOf("assert-writable")).toBeGreaterThan(-1);
        expect(calls.indexOf("assert-writable")).toBeLessThan(calls.indexOf("buildx build"));
      },
    );

    it("can rebuild a checked-out historical release with its own app recipe", () => {
      const { conclusion, calls } = runLeg({ pilot: "marketplace", legacy: true });
      expect(conclusion).toBe("success");
      expect(calls).toContain("--file Dockerfile.corten-marketplace ");
      expect(calls).not.toContain("--target");
      expect(calls).not.toContain("--no-cache-filter");
    });

    it("reuses the nearest earlier release's image as the build cache and always rebuilds the runtime stage", () => {
      const earlier = image("marketplace", earlierCommits[1]);
      const { conclusion, calls } = runLeg({ pilot: "marketplace", earlierImage: earlier });
      expect(conclusion).toBe("success");
      expect(calls).toContain("git rev-list --first-parent --skip=1 --max-count=12 HEAD");
      expect(calls).toContain(`--cache-from type=registry,ref=${earlier} --cache-to type=inline `);
      expect(calls).toContain("--no-cache-filter runtime ");
      // The search stops at the first image it finds.
      expect(calls).toContain(image("marketplace", earlierCommits[0]));
      expect(calls).not.toContain(image("marketplace", earlierCommits[2]));
    });

    it("builds from cold when no earlier release image exists", () => {
      const { conclusion, calls } = runLeg({ pilot: "marketplace" });
      expect(conclusion).toBe("success");
      expect(calls).toContain(image("marketplace", earlierCommits[2]));
      expect(calls).not.toContain("--cache-from");
    });

    it.each(["admin", "marketplace", "public"])(
      "classifies a fresh canonical GC refusal for %s without pushing",
      async (pilot) => {
        const { conclusion, outcomes, published, refusal, calls } = runLeg({
          pilot,
          gateExit: 1,
          gateRecord: await activeRefusal(),
        });
        expect(outcomes).toEqual({ corten_pilot_gate: "failure" });
        expect(published).toEqual({});
        expect(calls).toContain("assert-writable");
        expect(calls).not.toContain("buildx build");
        expect(conclusion).toBe("failure");
        expect(refusal.status, refusal.stderr).toBe(0);
        expect(refusal.outputs).toEqual({ [`corten_${pilot}_gc_refusal`]: "running" });
      },
    );

    it("does not attribute a failed registry lookup to a stale canonical GC record", async () => {
      const { conclusion, refusal, gate, calls } = runLeg({ lookupExit: 23, staleRecord: await activeRefusal() });
      expect(gate).toMatchObject({ status: 23, stderr: expect.stringContaining("synthetic registry lookup failed") });
      expect(calls).not.toContain("assert-writable");
      expect(calls).not.toContain("buildx build");
      expect(conclusion).toBe("failure");
      expect(refusal.status, refusal.stderr).toBe(0);
      expect(refusal.outputs).toEqual({});
    });

    it.each([
      ["missing", () => undefined],
      ["incomplete", () => ({ rootCauseCode: "registry-gc-read-only", active: true })],
      ["malformed", () => null],
      ["wrong registry", async () => ({ ...(await activeRefusal()), repository: "synthetic-other-registry" })],
      [
        "non-GC",
        () =>
          assertRegistryWritable(registry, {
            commandOutput: async () => {
              throw new Error("synthetic read failed");
            },
          }),
      ],
    ])("does not attribute a failed admission to %s GC evidence", async (_evidence, record) => {
      const gateRecord = await record();
      const { conclusion, published, refusal, calls } = runLeg({ gateExit: 1, gateRecord });
      expect(conclusion).toBe("failure");
      expect(published).toEqual({});
      expect(calls).toContain("assert-writable");
      expect(calls).not.toContain("buildx build");
      expect(refusal.status, refusal.stderr).toBe(0);
      expect(refusal.outputs).toEqual({});
    });

    it.each([
      ["failed build/push", { buildExit: 17 }, "corten_pilot_push"],
      ["empty digest", { digest: "" }, "corten_pilot_push"],
      ["missing publication reference", { imageRef: "" }, "corten_pilot_image"],
      ["another leg's publication reference", { imageRef: image("public") + "@" + digestValue }, "corten_pilot_image"],
    ])("fails the job on %s", (_case, config, firstFailure) => {
      const { conclusion, outcomes, published, refusal } = runLeg(config);
      expect({
        conclusion,
        failedSteps: Object.keys(outcomes).filter((id) => outcomes[id] === "failure"),
        published,
      }).toEqual({ conclusion: "failure", failedSteps: [firstFailure], published: {} });
      expect(refusal).toBeUndefined();
    });
  });

  describe("ingress pod CIDR discovery", () => {
    const deploy = workflow.jobs["deploy-staging"].steps.find(({ id }) => id === "staging_kubernetes_deploy");
    const filter = deploy.run.match(/ingress_pod_cidrs=[\s\S]*?'([^']+)'/)[1];
    const annotation = (cidr) => ({ "network.cilium.io/ipv4-pod-cidr": cidr });
    const node = (name, spec = {}, annotations = {}) => ({ metadata: { name, annotations }, spec });
    const discover = (items, nodes = ["synthetic-ingress-node"]) =>
      spawnSync("jq", ["-er", "--argjson", "nodes", JSON.stringify(nodes), filter], {
        input: JSON.stringify({ items }),
        encoding: "utf8",
      });

    it.each([{}, { podCIDRs: null }, { podCIDRs: [] }, { podCIDR: "", podCIDRs: [] }])(
      "reads Cilium annotations when spec has no pod CIDRs: %j",
      (spec) => {
        const result = discover([node("synthetic-ingress-node", spec, annotation("192.0.2.0/25"))]);
        expect(result.error).toBeUndefined();
        expect(result.status, result.stderr).toBe(0);
        expect(result.stdout.trim()).toBe("192.0.2.0/25");
      },
    );

    it("prefers spec CIDRs, deduplicates and sorts only ingress nodes for PROXIES", () => {
      const result = discover(
        [
          node(
            "synthetic-ingress-node",
            { podCIDRs: ["2001:db8::/64", "192.0.2.0/25"] },
            annotation("198.51.100.0/24"),
          ),
          node("synthetic-ingress-node-2", {}, annotation("192.0.2.0/25")),
          node("synthetic-other-node"),
        ],
        ["synthetic-ingress-node", "synthetic-ingress-node-2"],
      );
      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout.trim()).toBe("192.0.2.0/25,2001:db8::/64");
    });

    it.each([undefined, ""])("fails closed if any ingress node has no CIDR (annotation %j)", (cidr) => {
      const result = discover(
        [
          node("synthetic-ingress-node", {}, annotation("192.0.2.0/25")),
          node("synthetic-ingress-node-2", { podCIDRs: [] }, annotation(cidr)),
        ],
        ["synthetic-ingress-node", "synthetic-ingress-node-2"],
      );
      expect(result.error).toBeUndefined();
      expect(result.status).not.toBe(0);
      expect(result.stdout).toBe("");
      expect(result.stderr).toContain("Missing pod CIDR for ingress node: synthetic-ingress-node-2");
    });

    it("fails closed if an ingress node is absent from the node list", () => {
      const result = discover([]);
      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain("Missing pod CIDR for ingress node: synthetic-ingress-node");
    });
  });
});

describe("admin-corten serves admin.staging", () => {
  const withoutAdminImage = { ...options, cortenAdminImage: undefined };
  // Values a leftover STAGING_ADMIN_APP may hold until it is deleted from the environment.
  const leftovers = [undefined, "", "admin-corten", "admin-web", "not-an-app"];
  const withLeftover = (base, STAGING_ADMIN_APP) => ({ ...base, env: { ...base.env, STAGING_ADMIN_APP } });

  it("reads no admin app variable in Deploy Staging", () => {
    const job = workflow.jobs["deploy-staging"];
    expect(job.environment).toBe("staging");
    expect(job.env).not.toHaveProperty("STAGING_ADMIN_APP");
    expect(job.outputs).not.toHaveProperty("admin_app");
    for (const step of job.steps) expect(String(step.run ?? "")).not.toMatch(/STAGING_ADMIN_APP|ADMIN_APP/);
  });

  it("keeps admin-corten off the advisory list", () => {
    expect(ADVISORY_CORTEN_PILOT_COMPONENTS).toEqual([]);
  });

  it("fails a deploy without the admin image, whatever a leftover variable says", () => {
    for (const value of leftovers) {
      expect(() => buildHelmUpgradeArgs(withLeftover(withoutAdminImage, value))).toThrow(
        "corten-admin-image is required on staging: admin-corten is not an advisory pilot.",
      );
    }
  });

  it("deploys the pilot with its image and routes admin.staging to it, whatever a leftover variable says", () => {
    for (const value of leftovers) {
      const args = buildHelmUpgradeArgs({
        ...options,
        env: { ...options.env, DOKS_INGRESS_TARGET: "192.0.2.1", STAGING_ADMIN_APP: value },
      });
      expect(args.filter((arg) => String(arg).startsWith("components.admin-corten."))).toEqual([
        `components.admin-corten.image=${image}`,
      ]);
      const hostArg = args.find((arg) => /^doksIngress\.hosts\[\d+\]\.host=admin\.staging\.chasesets\.com$/.test(arg));
      const host = hostArg.match(/hosts\[(\d+)\]/)[1];
      const services = args.filter(
        (arg) => arg.startsWith(`doksIngress.hosts[${host}].paths[`) && arg.includes(".service="),
      );
      expect(services.at(-1).split("=")[1]).toBe("admin-corten");
      expect(args.join(" ")).not.toContain(".service=admin-web");
    }
    expect(buildPlatformHelmStagingValues().components).not.toHaveProperty("admin-web");
  });

  it("keeps no admin app in the deploy record", () => {
    for (const value of leftovers) {
      const evidence = buildDeploymentEvidence({ ...withLeftover(options, value), workloads: {} });
      expect(evidence).not.toHaveProperty("stagingAdminApp");
      expect(evidence).not.toHaveProperty("productionAdminApp");
    }
    // parseArgs reads the summary path only from the flag, so no other command writes a summary by inheriting it.
    expect(parseArgs(["deploy", "--github-summary", "s.md"], {}).githubSummaryPath).toBe("s.md");
    expect(parseArgs(["deploy"], { GITHUB_STEP_SUMMARY: "s.md" }).githubSummaryPath).toBeUndefined();
  });

  it("says in the runbook that rollback is a revert, or staging-only recovery for staging alone", () => {
    const runbook = read("docs/runbooks/staging-admin-app.md");
    expect(runbook).toContain("admin-corten serves admin.staging on every staging deploy.");
    expect(runbook).toContain("To roll back, revert the change on `main` and let the revert release.");
    expect(runbook).toContain("staging-only recovery (`staging_recovery_only=true`");
    // An earlier release_ref deploys nothing unforced and is refused when forced.
    expect(runbook).not.toContain("deploy an earlier release_ref");
    expect(runbook).not.toContain("gh variable set STAGING_ADMIN_APP");
    expect(read("docs/README.md")).toContain("(./runbooks/staging-admin-app.md)");
  });
});
