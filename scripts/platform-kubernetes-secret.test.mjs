import { EventEmitter } from "node:events";
import { createHash, createHmac } from "node:crypto";
import { Writable } from "node:stream";
import { readFileSync, readdirSync } from "node:fs";
import { parse as parseYaml } from "yaml";
import { describe, expect, it, vi } from "vitest";
import { loadStripeProviderConfig } from "../infrastructure/platform-runtime/config-schema.ts";
import { createStripePaymentProcessorGateway } from "../infrastructure/stripe-payments/index.ts";
import registry from "../infrastructure/stripe-config/webhook-events.json" with { type: "json" };
import {
  applyPlatformSecretManifest,
  applyKedaManagedPostgresCa,
  applyManagedPostgresCaSecret,
  buildKedaManagedPostgresCaManifests,
  buildManagedPostgresCaSecretManifest,
  buildManagedPostgresDatabaseEnv,
  buildNamespaceManifest,
  buildPlatformSecretBundle,
  buildPlatformSecretManifest,
  collectPlatformSecretKeys,
  deriveOtlpWriteToken,
  kedaManagedPostgresCaPath,
  managedPostgresPodCaPath,
  summarizePlatformSecret,
} from "./platform-kubernetes-secret.mjs";
import {
  buildPlatformHelmProductionValues,
  buildPlatformHelmStagingValues,
  buildPlatformHelmValues,
  isDatabaseSecretKey,
  platformHelmPreviewPostgresName,
  platformWorkSignalScalerDatabaseUrlKey,
} from "./render-platform-helm-values.mjs";
import {
  admitPostgresClientConnection,
  managedPostgresPodCaPath as runtimePodCaPath,
  previewPostgresHostEnvName,
} from "../infrastructure/event-core-postgres/pool.ts";

const stagingPodEnv = { DEPLOYMENT_ENVIRONMENT: "staging", KUBERNETES_SERVICE_HOST: "10.245.0.1" };
const runnerEnvForPodUrls = { GITHUB_ACTIONS: "true", RUNNER_TEMP: "/home/runner/work/_temp" };

const sampleValues = {
  global: {
    existingSecretName: "chase-sets-platform-runtime",
  },
  components: {
    api: {
      env: [
        { name: "NODE_ENV", value: "production" },
        { name: "DATABASE_URL_CHECKOUT", secret: true, secretKey: "DATABASE_URL_CHECKOUT" },
      ],
    },
    worker: {
      env: [
        { name: "DATABASE_URL_CHECKOUT", secret: true, secretKey: "DATABASE_URL_CHECKOUT" },
        { name: "STRIPE_SECRET_KEY", secret: true, secretKey: "STRIPE_SECRET_KEY" },
      ],
    },
  },
};

const previewProviderSecretNames = [
  "SCRYDEX_API_KEY",
  "SCRYDEX_TEAM_ID",
  "SES_AWS_ACCESS_KEY_ID",
  "SES_AWS_SECRET_ACCESS_KEY",
  "SES_SOURCE_ARN",
];

const previewProviderValues = {
  global: { existingSecretName: "chase-sets-platform-runtime" },
  components: {
    api: {
      env: previewProviderSecretNames.map((name) => ({ name, secret: true, secretKey: name })),
    },
  },
};

describe("platform Kubernetes secret", () => {
  it("threads only the Secret-apply steps; chart identity does not gate keyring reconciliation", () => {
    let sinks = 0;
    for (const name of ["platform-pr", "platform-ephemeral-verification", "platform-production"]) {
      const workflow = parseYaml(readFileSync(`.github/workflows/${name}.yml`, "utf8"));
      for (const job of Object.values(workflow.jobs))
        for (const step of job.steps ?? []) {
          if (!/^Apply .*Kubernetes runtime secrets$/.test(step.name ?? "")) continue;
          sinks++;
          for (const secretName of ["CHANNELS_CREDENTIAL_KEYRING_JSON"]) {
            expect(step.env[secretName]).toBe(`\${{ secrets.${secretName} || '' }}`);
            expect(step.run).not.toContain(secretName);
            expect(job.env ?? {}).not.toHaveProperty(secretName);
          }
          expect(step.if ?? "").not.toMatch(/chart|helm|changed|fingerprint/i);
          // apply-runtime-secret.test.mjs runs the staging and production steps.
          expect(step.run).toMatch(/platform-kubernetes-secret|apply-runtime-secret/);
        }
    }
    expect(sinks).toBe(4);
    const resetSource = readFileSync(".github/workflows/platform-staging-reset.yml", "utf8");
    const reset = parseYaml(resetSource);
    const runs = Object.values(reset.jobs)
      .flatMap((job) => job.steps ?? [])
      .map((step) => step.run ?? "")
      .join("\n");
    expect(reset.permissions.actions).toBe("read");
    expect(runs).not.toContain("gh workflow run");
    expect(runs).toContain("authorized staging-only recovery procedure with prior image receipts");
    expect(runs).toContain("Verify runtime credential rotation and staging smoke");
    expect(resetSource).not.toContain("CHANNELS_CREDENTIAL_KEYRING_JSON");
    expect(resetSource).not.toContain("CATALOG_OPERATOR_SESSION_KEYRING_JSON");
  });
  it("gives every preview key the GitHub secret of its own name, with these exceptions", () => {
    const workflow = parseYaml(readFileSync(".github/workflows/platform-pr.yml", "utf8"));
    const { env, run } = workflow.jobs["preview-deploy-smoke"].steps.find(
      ({ name }) => name === "Apply preview Kubernetes runtime secrets",
    );
    const bound = Object.fromEntries(
      Object.entries(env).map(([name, value]) => [name, /secrets\.(\w+)/.exec(value)?.[1] ?? value]),
    );
    const { data } = buildPlatformSecretBundle({
      env: { ...bound, CHASE_SETS_HELM_RELEASE: "chase-sets-pr-1" },
      namespace: "chase-sets-pr-1",
    }).runtimeSecret;
    const values = Object.entries(data)
      .filter(([key]) => !isDatabaseSecretKey(key))
      .map(([key, value]) => [key, Buffer.from(value, "base64").toString()]);

    expect(run).toBe('node ./scripts/platform-kubernetes-secret.mjs --namespace "$CHASE_SETS_KUBERNETES_NAMESPACE"');
    expect(env.STRIPE_CONNECT_WEBHOOK_SECRET).toBe(
      "${{ secrets.STRIPE_CONNECT_WEBHOOK_SECRET || secrets.STRIPE_WEBHOOK_SECRET }}",
    );
    expect(Object.fromEntries(values.filter(([key, value]) => key !== value))).toEqual({
      CATALOG_ASSET_S3_ACCESS_KEY_ID: "PREVIEW_RUNTIME_SPACES_ACCESS_ID",
      CATALOG_ASSET_S3_SECRET_ACCESS_KEY: "PREVIEW_RUNTIME_SPACES_SECRET_KEY",
      OTEL_EXPORTER_OTLP_HEADERS: "",
      PLATFORM_PREVIEW_POSTGRES_ADMIN_URL: expect.stringMatching(/^postgresql:\/\/postgres:/),
      UCP_BUSINESS_SIGNING_ALG: "ES256",
      UCP_BUSINESS_SIGNING_KEY_ID: "",
      UCP_BUSINESS_SIGNING_PREVIOUS_PUBLIC_JWKS: "[]",
      UCP_BUSINESS_SIGNING_PRIVATE_JWK: "",
    });
  });
  it("gives what runs in staging and previews the storage key of its own environment", () => {
    const pairs = {
      _S3_ACCESS_KEY_ID: "SPACES_ACCESS_ID",
      _S3_SECRET_ACCESS_KEY: "SPACES_SECRET_KEY",
    };
    const found = {};
    for (const file of readdirSync(".github/workflows").filter((name) => name.endsWith(".yml"))) {
      const { jobs } = parseYaml(readFileSync(`.github/workflows/${file}`, "utf8"));
      for (const job of Object.values(jobs)) {
        for (const env of [job.env, ...(job.steps ?? []).map((step) => step.env)]) {
          for (const [name, value] of Object.entries(env ?? {})) {
            const suffix = Object.keys(pairs).find((ending) => name.endsWith(ending));
            if (!suffix) continue;
            const environment = job.environment?.name ?? job.environment;
            const prefix = environment === "production" ? "" : `${environment.toUpperCase()}_RUNTIME_`;
            expect(value, `${file} ${name}`).toBe(`\${{ secrets.${prefix}${pairs[suffix]} }}`);
            found[file] = environment === "production" ? found[file] : environment;
          }
        }
      }
    }
    expect(found).toEqual({
      "platform-ephemeral-verification.yml": "preview",
      "platform-pr.yml": "preview",
      "platform-production.yml": "staging",
      "platform-staging-representative-commerce-state.yml": "staging",
    });
  });
  it("reconciles a rotated keyring on the same values through stdin only", async () => {
    const values = buildPlatformHelmValues();
    const env = Object.fromEntries(collectPlatformSecretKeys(values).map((key) => [key, ""]));
    const calls = [],
      inputs = [];
    const spawn = (command, args, options) => {
      calls.push({ command, args, options });
      const child = new EventEmitter();
      child.stdin = new Writable({
        write(chunk, _encoding, callback) {
          inputs.push(chunk.toString());
          callback();
        },
      });
      queueMicrotask(() => child.emit("close", 0));
      return child;
    };
    for (const marker of ["synthetic-old-keyring", "synthetic-new-keyring"]) {
      await applyPlatformSecretManifest({
        values,
        env: { ...env, CHANNELS_CREDENTIAL_KEYRING_JSON: marker },
        spawn,
        kubectlPath: "synthetic-kubectl",
      });
    }
    expect(calls).toHaveLength(2);
    expect(
      inputs.map((input) => Buffer.from(JSON.parse(input).data.CHANNELS_CREDENTIAL_KEYRING_JSON, "base64").toString()),
    ).toEqual(["synthetic-old-keyring", "synthetic-new-keyring"]);
    expect(JSON.stringify(calls)).not.toMatch(/synthetic-(old|new)-keyring/);
  });
  it.each(["CHANNELS_CREDENTIAL_KEYRING_JSON"])("includes optional %s without its value in a summary", (secretName) => {
    const values = buildPlatformHelmValues();
    expect(collectPlatformSecretKeys(values)).toEqual(expect.arrayContaining(["CHANNELS_CREDENTIAL_KEYRING_JSON"]));
    const env = Object.fromEntries(collectPlatformSecretKeys(values).map((key) => [key, "synthetic-value"]));
    env[secretName] = "synthetic-custody-marker";
    const manifest = buildPlatformSecretManifest({ values, env, namespace: "synthetic" });
    expect(Buffer.from(manifest.data[secretName], "base64").toString()).toBe("synthetic-custody-marker");
    expect(JSON.stringify(summarizePlatformSecret({ values, namespace: "synthetic" }))).not.toContain(
      "synthetic-custody-marker",
    );
    env[secretName] = "";
    expect(buildPlatformSecretManifest({ values, env, namespace: "synthetic" }).data[secretName]).toBe("");
  });
  it("collects unique secret keys from Helm values", () => {
    expect(collectPlatformSecretKeys(sampleValues)).toEqual(["DATABASE_URL_CHECKOUT", "STRIPE_SECRET_KEY"]);
  });

  it.each([
    ["staging", buildPlatformHelmStagingValues],
    ["production", buildPlatformHelmProductionValues],
  ])("writes every key a component deployed on %s reads, including the environment-only apps", (environment, build) => {
    // No base component reads the Discord invite since public-web left the base values; only the Corten
    // public app does, from the environment's own components. Dropping it would empty that key on apply.
    const overlay = build().components;
    const deployed = { ...buildPlatformHelmValues({ deploymentEnvironment: environment }).components };
    for (const [name, component] of Object.entries(overlay)) {
      if (component.enabled === false) delete deployed[name];
      else if (component.env) deployed[name] = component;
    }
    const read = [
      ...new Set(
        Object.values(deployed).flatMap((component) =>
          (component.env ?? [])
            .filter((entry) => entry.secret && !entry.optional)
            .map((entry) => entry.secretKey ?? entry.name),
        ),
      ),
    ];
    const keys = collectPlatformSecretKeys(undefined, { deploymentEnvironment: environment, env: {} });
    expect(read).toContain("CHASE_SETS_DISCORD_INVITE_URL");
    expect(read.filter((key) => !keys.includes(key))).toEqual([]);
    const summary = summarizePlatformSecret({ deploymentEnvironment: environment, env: {}, secretName: "synthetic" });
    expect(summary.keys).toEqual(keys);
    // The public keys are worked out from the private one, so that has to be a key or nothing.
    const signing = { UCP_BUSINESS_SIGNING_KEY_ID: "", UCP_BUSINESS_SIGNING_PRIVATE_JWK: "" };
    const env = { ...Object.fromEntries(keys.map((key) => [key, "synthetic-value"])), ...signing };
    const bundle = buildPlatformSecretBundle({
      deploymentEnvironment: environment,
      env,
      secretName: "synthetic",
      observabilityEnabled: false,
    });
    expect(Object.keys(bundle.runtimeSecret.data)).toContain("CHASE_SETS_DISCORD_INVITE_URL");
  });

  it("keeps the environment-only apps' keys out of previews and out of explicit values", () => {
    expect(collectPlatformSecretKeys(undefined, { deploymentEnvironment: "preview", env: {} })).not.toContain(
      "CHASE_SETS_DISCORD_INVITE_URL",
    );
    expect(collectPlatformSecretKeys(sampleValues, { deploymentEnvironment: "production", env: {} })).toEqual([
      "DATABASE_URL_CHECKOUT",
      "STRIPE_SECRET_KEY",
    ]);
  });

  describe("production Payments webhook overlap key", () => {
    const key = "STRIPE_WEBHOOK_SECRET_PREVIOUS";
    const current = "whsec_synthetic_current";
    const previous = "whsec_synthetic_previous";

    it("admits just the production Secret-apply step and renders an optional API Secret reference", () => {
      const workflow = parseYaml(readFileSync(".github/workflows/platform-production.yml", "utf8"));
      expect(workflow.jobs["deploy-production"].environment).toBe("production");
      const uses = Object.entries(workflow.jobs).flatMap(([id, job]) => [
        ...(Object.hasOwn(job.env ?? {}, key) ? [[id, "job"]] : []),
        ...(job.steps ?? []).filter((step) => Object.hasOwn(step.env ?? {}, key)).map((step) => [id, step.name]),
      ]);
      expect(uses).toEqual([["deploy-production", "Apply production Kubernetes runtime secrets"]]);
      const steps = workflow.jobs["deploy-production"].steps;
      const step = steps.find((candidate) => Object.hasOwn(candidate.env ?? {}, key));
      expect(step.env[key]).toBe(`\${{ secrets.${key} }}`);
      expect(step.run).toContain("node scripts/apply-runtime-secret.mjs production ");
      const values = parseYaml(readFileSync("infrastructure/helm/platform/values.yaml", "utf8"));
      const api = values.components["platform-api"].env;
      expect(api.filter((entry) => entry.name === "STRIPE_WEBHOOK_SECRET" || entry.name === key)).toEqual([
        { name: "STRIPE_WEBHOOK_SECRET", secret: true, secretKey: "STRIPE_WEBHOOK_SECRET" },
        { name: key, secret: true, secretKey: key, optional: true },
      ]);
      expect(values.components["platform-worker"].env.some((entry) => entry.name === key)).toBe(false);
    });

    it.each([undefined, "", previous])(
      "installs and verifies only the configured Payments keys (%s)",
      async (overlap) => {
        const values = buildPlatformHelmValues({ deploymentEnvironment: "production" });
        const options = { values, deploymentEnvironment: "production", observabilityEnabled: false };
        const env = Object.fromEntries(
          collectPlatformSecretKeys(values, { ...options, env: {} }).map((name) => [name, ""]),
        );
        Object.assign(env, {
          STRIPE_SECRET_KEY: "sk_live_synthetic_server",
          STRIPE_PUBLISHABLE_KEY: "pk_live_synthetic_public",
          STRIPE_WEBHOOK_SECRET: current,
          STRIPE_CONNECT_WEBHOOK_SECRET: "whsec_synthetic_connect",
          // Production connects real eBay accounts, so its Secret needs these three as well.
          EBAY_APPLICATION_CLIENT_ID: "synthetic-app",
          EBAY_APPLICATION_CLIENT_SECRET: "PRD-synthetic",
          EBAY_PRODUCTION_RUNAME: "synthetic-runame",
          ...(overlap !== undefined ? { [key]: overlap } : {}),
        });
        const manifest = buildPlatformSecretManifest({ ...options, env });
        expect(manifest.kind).toBe("Secret");
        expect(Object.hasOwn(manifest.data, key)).toBe(Boolean(overlap));
        expect(collectPlatformSecretKeys(values, { deploymentEnvironment: "staging", env })).not.toContain(key);
        try {
          for (const name of [
            "STRIPE_SECRET_KEY",
            "STRIPE_PUBLISHABLE_KEY",
            "STRIPE_WEBHOOK_SECRET",
            "STRIPE_CONNECT_WEBHOOK_SECRET",
            key,
            "STRIPE_CONNECT_WEBHOOK_SECRET_PREVIOUS",
            "STRIPE_API_BASE_URL",
            "STRIPE_CONNECT_ACCOUNTS_API",
          ]) {
            // Model the API container's Secret-backed env; Kubernetes omits missing optional keys.
            const ref = values.components["platform-api"].env.find((entry) => entry.name === name && entry.secret);
            const value = ref && manifest.data[ref.secretKey];
            vi.stubEnv(name, value ? Buffer.from(value, "base64").toString("utf8") : undefined);
          }
          const config = loadStripeProviderConfig({
            productionLike: true,
            deploymentEnvironment: "production",
            productionMissingConfigError:
              "STRIPE_SECRET_KEY, STRIPE_PUBLISHABLE_KEY, STRIPE_WEBHOOK_SECRET, and STRIPE_CONNECT_WEBHOOK_SECRET are required for Stripe payment processing and Connect money movement in production.",
          });
          expect(config.paymentProcessor.previousWebhookSecrets).toEqual(overlap ? [previous] : []);
          expect(config.moneyMovement.previousWebhookSecrets).toEqual([]);
          const gateway = createStripePaymentProcessorGateway(config.paymentProcessor);
          const timestamp = Math.floor(Date.now() / 1000);
          const rawBody = JSON.stringify({
            id: "evt_synthetic_overlap",
            type: "payment_intent.canceled",
            api_version: registry.apiVersion,
            livemode: true,
            created: timestamp,
            data: {
              object: { id: "pi_synthetic_overlap", status: "canceled", metadata: { payment_id: "pay_synthetic" } },
            },
          });
          const signedWith = (secret) => {
            const digest = createHmac("sha256", secret).update(`${timestamp}.${rawBody}`).digest("hex");
            return gateway.parseWebhook({ rawBody, signatureHeader: `t=${timestamp},v1=${digest}` });
          };
          await expect(signedWith(current)).resolves.toMatchObject({ eventId: "evt_synthetic_overlap" });
          if (overlap) await expect(signedWith(previous)).resolves.toMatchObject({ eventId: "evt_synthetic_overlap" });
          else await expect(signedWith(previous)).rejects.toThrow("Stripe webhook signature verification failed");
          await expect(signedWith("whsec_synthetic_unrelated")).rejects.toThrow(
            "Stripe webhook signature verification failed",
          );
        } finally {
          vi.unstubAllEnvs();
        }
      },
    );
  });

  describe("optional keys", () => {
    const optionalKey = "SYNTHETIC_OPTIONAL_KEY";
    const optionalEntry = { name: optionalKey, secret: true, secretKey: optionalKey, optional: true };
    const valuesWithOptionalKey = {
      ...sampleValues,
      components: {
        api: { env: [...sampleValues.components.api.env, optionalEntry] },
        worker: { env: [...sampleValues.components.worker.env, optionalEntry] },
      },
    };
    const deployEnv = { DATABASE_URL_CHECKOUT: "postgres-url-marker", STRIPE_SECRET_KEY: "stripe-key-marker" };

    it("neither collects, supplies nor preserves an optional key while unrelated secrets stay collected", () => {
      expect(collectPlatformSecretKeys(valuesWithOptionalKey)).toEqual(["DATABASE_URL_CHECKOUT", "STRIPE_SECRET_KEY"]);
      const manifest = buildPlatformSecretManifest({
        values: valuesWithOptionalKey,
        env: { ...deployEnv, [optionalKey]: "optional-secret-marker" },
      });
      expect(Object.keys(manifest.data).sort()).toEqual(["DATABASE_URL_CHECKOUT", "STRIPE_SECRET_KEY"]);
      expect(JSON.stringify(manifest)).not.toContain(Buffer.from("optional-secret-marker").toString("base64"));
      expect(summarizePlatformSecret({ values: valuesWithOptionalKey, env: deployEnv }).keys).not.toContain(
        optionalKey,
      );
    });

    it("keeps every unflagged secret required", () => {
      expect(() =>
        buildPlatformSecretManifest({
          values: valuesWithOptionalKey,
          env: { [optionalKey]: "optional-secret-marker" },
        }),
      ).toThrow("Missing Kubernetes secret environment value(s): DATABASE_URL_CHECKOUT, STRIPE_SECRET_KEY.");
    });

    it("flags only the Payments overlap key optional", () => {
      const values = buildPlatformHelmValues();
      const optionalNames = Object.values(values.components).flatMap((component) =>
        component.env.filter((entry) => entry.optional !== undefined).map((entry) => entry.name),
      );
      expect(optionalNames).toEqual(["STRIPE_WEBHOOK_SECRET_PREVIOUS"]);
    });
  });

  it("preserves the canonical 54-key managed database URL inventory", () => {
    const urlKeys = collectPlatformSecretKeys(buildPlatformHelmValues()).filter(isDatabaseSecretKey);
    expect(urlKeys).toHaveLength(54);
    expect(new Set(urlKeys).size).toBe(54);
  });

  it("derives the collector token without changing the application OTLP header contract", () => {
    expect(deriveOtlpWriteToken("X-Other=value,X-Chase-Sets-Observability-Token=shared-write-token")).toBe(
      "shared-write-token",
    );
    expect(() => deriveOtlpWriteToken("X-Other=value")).toThrow("X-Chase-Sets-Observability-Token");
  });

  it("adds a derived collector token only for long-lived Kubernetes environments", () => {
    const values = {
      ...sampleValues,
      observability: { exporter: { secretKey: "CHASE_SETS_OTLP_TOKEN" } },
    };
    expect(collectPlatformSecretKeys(values, { deploymentEnvironment: "preview" })).not.toContain(
      "CHASE_SETS_OTLP_TOKEN",
    );
    expect(collectPlatformSecretKeys(values, { deploymentEnvironment: "staging" })).toContain("CHASE_SETS_OTLP_TOKEN");
    expect(
      collectPlatformSecretKeys(values, { deploymentEnvironment: "staging", observabilityEnabled: "false" }),
    ).not.toContain("CHASE_SETS_OTLP_TOKEN");

    const manifest = buildPlatformSecretManifest({
      values,
      deploymentEnvironment: "staging",
      env: {
        DATABASE_URL_CHECKOUT: "postgres://checkout-secret",
        STRIPE_SECRET_KEY: "sk_test_secret",
        OTEL_EXPORTER_OTLP_HEADERS: "X-Chase-Sets-Observability-Token=shared-write-token",
      },
    });
    expect(Buffer.from(manifest.data.CHASE_SETS_OTLP_TOKEN, "base64").toString("utf8")).toBe("shared-write-token");
  });

  it("builds a Kubernetes Secret without exposing plaintext values", () => {
    const manifest = buildPlatformSecretManifest({
      values: sampleValues,
      namespace: "staging",
      env: {
        DATABASE_URL_CHECKOUT: "postgres://checkout-secret",
        STRIPE_SECRET_KEY: "sk_test_secret",
      },
    });

    expect(manifest).toMatchObject({
      apiVersion: "v1",
      kind: "Secret",
      metadata: {
        name: "chase-sets-platform-runtime",
        namespace: "staging",
      },
      type: "Opaque",
    });
    expect(manifest.data.DATABASE_URL_CHECKOUT).toBe(Buffer.from("postgres://checkout-secret").toString("base64"));
    expect(manifest.data.STRIPE_SECRET_KEY).toBe(Buffer.from("sk_test_secret").toString("base64"));
    expect(JSON.stringify(manifest)).not.toContain("sk_test_secret");
  });

  it("builds the namespace manifest used before namespaced secrets", () => {
    expect(buildNamespaceManifest("production")).toMatchObject({
      apiVersion: "v1",
      kind: "Namespace",
      metadata: {
        name: "production",
        labels: {
          "app.kubernetes.io/name": "chase-sets-platform",
          "app.kubernetes.io/managed-by": "github-actions",
        },
      },
    });
    expect(buildNamespaceManifest()).toBeNull();
  });

  it("requires the CI environment to define every chart secret key", () => {
    expect(() =>
      buildPlatformSecretManifest({
        values: sampleValues,
        env: {
          DATABASE_URL_CHECKOUT: "postgres://checkout-secret",
        },
      }),
    ).toThrow("STRIPE_SECRET_KEY");
  });

  it.each(previewProviderSecretNames)("fails closed when %s is omitted", (missingName) => {
    const env = Object.fromEntries(previewProviderSecretNames.map((name) => [name, `synthetic-${name}`]));
    delete env[missingName];

    expect(() => buildPlatformSecretManifest({ values: previewProviderValues, env })).toThrow(
      `Missing Kubernetes secret environment value(s): ${missingName}.`,
    );
  });

  it("synthesizes disposable preview Postgres secrets and database URLs", () => {
    const bundle = buildPlatformSecretBundle({
      values: {
        ...sampleValues,
        previewPostgres: {
          secretName: "chase-sets-preview-postgres",
          service: { port: 5432 },
          superuserSecretKey: "POSTGRES_PASSWORD",
          applicationSecretKey: "APP_DATABASE_PASSWORD",
        },
      },
      namespace: "chase-sets-pr-123",
      release: "chase-sets-pr-123",
      deploymentEnvironment: "preview",
      secretKeys: [
        "DATABASE_URL_CHECKOUT",
        "DATABASE_URL_CATALOG_WAITER",
        "PLATFORM_CONTROL_DATABASE_URL",
        "PLATFORM_PREVIEW_POSTGRES_ADMIN_URL",
        "STRIPE_SECRET_KEY",
      ],
      env: {
        PREVIEW_POSTGRES_SUPERUSER_PASSWORD: "super-secret",
        PREVIEW_POSTGRES_APPLICATION_PASSWORD: "app-secret",
        STRIPE_SECRET_KEY: "sk_test_secret",
      },
    });

    expect(bundle.previewPostgresSecret).toMatchObject({
      kind: "Secret",
      metadata: {
        name: "chase-sets-preview-postgres",
        namespace: "chase-sets-pr-123",
      },
      data: {
        POSTGRES_PASSWORD: Buffer.from("super-secret").toString("base64"),
        APP_DATABASE_PASSWORD: Buffer.from("app-secret").toString("base64"),
      },
    });
    // The in-cluster preview Postgres does not serve SSL and the shared pool
    // factory force-upgrades non-local hosts without an explicit sslmode, so
    // every synthesized preview URL must state sslmode=disable.
    expect(Buffer.from(bundle.runtimeSecret.data.PLATFORM_PREVIEW_POSTGRES_ADMIN_URL, "base64").toString("utf8")).toBe(
      "postgresql://postgres:super-secret@chase-sets-pr-123-chase-sets-platform-preview-postgres:5432/postgres?sslmode=disable",
    );
    expect(Buffer.from(bundle.runtimeSecret.data.DATABASE_URL_CHECKOUT, "base64").toString("utf8")).toBe(
      "postgresql://cs_preview_checkout:app-secret@chase-sets-pr-123-chase-sets-platform-preview-postgres:5432/chase_sets_preview_checkout?sslmode=disable",
    );
    expect(Buffer.from(bundle.runtimeSecret.data.DATABASE_URL_CATALOG_WAITER, "base64").toString("utf8")).toBe(
      "postgresql://cs_preview_catalog:app-secret@chase-sets-pr-123-chase-sets-platform-preview-postgres:5432/chase_sets_preview_catalog?sslmode=disable",
    );
    expect(JSON.stringify(bundle)).not.toContain("super-secret");
    expect(JSON.stringify(bundle)).not.toContain("app-secret");
    const previewUrl = Buffer.from(bundle.runtimeSecret.data.DATABASE_URL_CATALOG_WAITER, "base64").toString("utf8");
    // The chart renders the same release's Service name into the pod.
    const previewPod = {
      DEPLOYMENT_ENVIRONMENT: "preview",
      KUBERNETES_SERVICE_HOST: "10.245.0.1",
      [previewPostgresHostEnvName]: platformHelmPreviewPostgresName({ releaseName: "chase-sets-pr-123" }),
    };
    expect(admitPostgresClientConnection(previewUrl, previewPod).transport).toBe("plaintext-preview");
    expect(() =>
      admitPostgresClientConnection(previewUrl, {
        ...previewPod,
        [previewPostgresHostEnvName]: platformHelmPreviewPostgresName({ releaseName: "chase-sets-pr-124" }),
      }),
    ).toThrow("remote-postgres-sslmode-downgraded");
    for (const environment of ["staging", "production"]) {
      expect(() =>
        admitPostgresClientConnection(previewUrl, { ...previewPod, DEPLOYMENT_ENVIRONMENT: environment }),
      ).toThrow("remote-postgres-sslmode-downgraded");
    }
  });

  it("names the #7512 pod mount as the only runtime CA path", () => {
    expect(managedPostgresPodCaPath).toBe("/var/run/secrets/chase-sets/managed-postgres/ca.crt");
    expect(runtimePodCaPath).toBe(managedPostgresPodCaPath);
  });

  it("keeps the Terraform managed URL locals on the same verify-full pod query", () => {
    const locals = readFileSync("infrastructure/digitalocean/platform/locals.tf", "utf8");
    expect(locals).toContain(
      `managed_postgres_pod_url_query = "sslmode=verify-full&sslrootcert=\${urlencode("${managedPostgresPodCaPath}")}&uselibpqcompat=true"`,
    );
    expect(locals).not.toMatch(/sslmode=(?:require|prefer|allow|verify-ca)\b/u);
    expect(locals.match(/"postgresql:\/\/%s:%s@%s:%d\/%s\?%s",/gu)).toHaveLength(3);
    expect(locals.match(/^ {6}local\.managed_postgres_pod_url_query,$/gmu)).toHaveLength(3);
  });

  it("never rewrites non-preview database URLs to sslmode=disable", () => {
    const bundle = buildPlatformSecretBundle({
      values: sampleValues,
      namespace: "staging",
      deploymentEnvironment: "staging",
      env: {
        DATABASE_URL_CHECKOUT:
          "postgresql://cs_staging_checkout:managed@private-db.ondigitalocean.com:25061/chase_sets_staging_checkout?sslmode=require",
        STRIPE_SECRET_KEY: "sk_test_secret",
      },
    });

    expect(Buffer.from(bundle.runtimeSecret.data.DATABASE_URL_CHECKOUT, "base64").toString("utf8")).toBe(
      "postgresql://cs_staging_checkout:managed@private-db.ondigitalocean.com:25061/chase_sets_staging_checkout?sslmode=require",
    );
    expect(bundle.previewPostgresSecret).toBeNull();
    const decodedSecretValues = Object.values(bundle.runtimeSecret.data).map((value) =>
      Buffer.from(value, "base64").toString("utf8"),
    );
    expect(decodedSecretValues.join("\n")).not.toContain("sslmode=disable");
  });

  it("exports pooled staging query URLs while listener, waiter, work-signal, and bootstrap URLs stay direct", () => {
    const databaseEnv = buildManagedPostgresDatabaseEnv({
      terraformState: managedPostgresTerraformState(),
      environment: "staging",
      queryConnectionMode: "pooled",
      secretKeys: [
        "BOOTSTRAP_DATABASE_URL_CATALOG",
        "BOOTSTRAP_PLATFORM_CONTROL_DATABASE_URL",
        "DATABASE_URL_CATALOG",
        "DATABASE_URL_CATALOG_WAITER",
        "PLATFORM_CONTROL_DATABASE_URL",
        "PLATFORM_WORK_SIGNAL_DATABASE_URL",
        "WORKER_LISTENER_DATABASE_URL_CATALOG",
      ],
    });

    const podTrust = `?sslmode=verify-full&sslrootcert=${encodeURIComponent(managedPostgresPodCaPath)}&uselibpqcompat=true`;
    expect(databaseEnv).toEqual({
      BOOTSTRAP_DATABASE_URL_CATALOG: `postgresql://cs_staging_catalog:catalog-direct-password@staging-db.example:25060/chase_sets_staging_catalog${podTrust}`,
      BOOTSTRAP_PLATFORM_CONTROL_DATABASE_URL: `postgresql://cs_staging_control:control-direct-password@staging-db.example:25060/chase_sets_staging_control${podTrust}`,
      DATABASE_URL_CATALOG: `postgresql://cs_staging_catalog:catalog-direct-password@staging-pool.example:25061/catalog-runtime${podTrust}`,
      DATABASE_URL_CATALOG_WAITER: `postgresql://cs_staging_catalog_wake:catalog-wake-password@staging-db.example:25060/chase_sets_staging_catalog${podTrust}`,
      PLATFORM_CONTROL_DATABASE_URL: `postgresql://cs_staging_control:control-direct-password@staging-pool.example:25061/control-runtime${podTrust}`,
      PLATFORM_WORK_SIGNAL_DATABASE_URL: `postgresql://cs_staging_control:control-direct-password@staging-db.example:25060/chase_sets_staging_control${podTrust}`,
      WORKER_LISTENER_DATABASE_URL_CATALOG: `postgresql://cs_staging_catalog_wake:catalog-wake-password@staging-db.example:25060/chase_sets_staging_catalog${podTrust}`,
    });
    for (const url of Object.values(databaseEnv)) {
      expect(admitPostgresClientConnection(url, stagingPodEnv).transport).toBe("verified-managed");
      expect(() => admitPostgresClientConnection(url, runnerEnvForPodUrls)).toThrow(
        "remote-postgres-rootcert-path-unexpected",
      );
    }
  });

  it("refuses pooled query URLs when a context has no pool, so the landing profile must export direct", () => {
    // The production landing profile provisions pools only for its active contexts while the Secret still
    // requests every context's query key (#12534). Pooled export must fail closed; direct export must succeed.
    const terraformState = managedPostgresTerraformState();
    const pools = terraformState.resources.find(
      (resource) => resource.type === "digitalocean_database_connection_pool" && resource.name === "contexts",
    );
    pools.instances = pools.instances.filter((instance) => instance.index_key !== "control");
    const secretKeys = ["DATABASE_URL_CATALOG", "PLATFORM_CONTROL_DATABASE_URL"];

    expect(() =>
      buildManagedPostgresDatabaseEnv({
        terraformState,
        environment: "production",
        queryConnectionMode: "pooled",
        secretKeys,
      }),
    ).toThrow("Production Terraform state is missing a transaction pool for 'control'.");

    const databaseEnv = buildManagedPostgresDatabaseEnv({
      terraformState,
      environment: "production",
      queryConnectionMode: "direct",
      secretKeys,
    });
    expect(new URL(databaseEnv.DATABASE_URL_CATALOG).port).toBe("25060");
    expect(new URL(databaseEnv.PLATFORM_CONTROL_DATABASE_URL).port).toBe("25060");
  });

  it("applies the secret manifest through kubectl stdin", async () => {
    const writes = [];
    const child = new EventEmitter();
    child.stdin = new Writable({
      write(chunk, _encoding, callback) {
        writes.push(chunk.toString("utf8"));
        callback();
      },
    });
    const calls = [];
    const spawn = (command, args, options) => {
      calls.push({ command, args, options });
      queueMicrotask(() => child.emit("close", 0));
      return child;
    };

    const result = await applyPlatformSecretManifest({
      kubectlPath: "kubectl",
      spawn,
      manifest: buildPlatformSecretManifest({
        values: sampleValues,
        env: {
          DATABASE_URL_CHECKOUT: "postgres://checkout-secret",
          STRIPE_SECRET_KEY: "sk_test_secret",
        },
      }),
    });

    expect(result).toEqual({ name: "chase-sets-platform-runtime", namespace: null, keyCount: 2 });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      command: "kubectl",
      args: [
        "apply",
        "--server-side",
        "--force-conflicts",
        "--field-manager",
        "chase-sets-platform-runtime",
        "-f",
        "-",
      ],
    });
    expect(calls[0].options.stdio).toEqual(["pipe", "inherit", "inherit"]);
    expect(writes.join("")).toContain('"kind":"Secret"');
  });

  it("applies the namespace before a namespaced secret manifest", async () => {
    const writes = [];
    const calls = [];
    const spawn = (command, args, options) => {
      calls.push({ command, args, options });
      const child = new EventEmitter();
      child.stdin = new Writable({
        write(chunk, _encoding, callback) {
          writes.push(chunk.toString("utf8"));
          callback();
        },
      });
      queueMicrotask(() => child.emit("close", 0));
      return child;
    };

    const result = await applyPlatformSecretManifest({
      kubectlPath: "kubectl",
      spawn,
      manifest: buildPlatformSecretManifest({
        values: sampleValues,
        namespace: "production",
        env: {
          DATABASE_URL_CHECKOUT: "postgres://checkout-secret",
          STRIPE_SECRET_KEY: "sk_test_secret",
        },
      }),
    });

    expect(result).toEqual({ name: "chase-sets-platform-runtime", namespace: "production", keyCount: 2 });
    expect(calls.map((call) => call.args)).toEqual([
      ["apply", "-f", "-"],
      ["apply", "--server-side", "--force-conflicts", "--field-manager", "chase-sets-platform-runtime", "-f", "-"],
    ]);
    expect(writes).toHaveLength(2);
    expect(writes[0]).toContain('"kind":"Namespace"');
    expect(writes[0]).toContain('"name":"production"');
    expect(writes[1]).toContain('"kind":"Secret"');
    expect(writes[1]).toContain('"namespace":"production"');
    expect(writes.join("")).not.toContain("sk_test_secret");
  });

  it("prints only a redacted dry-run summary", () => {
    expect(summarizePlatformSecret({ values: sampleValues, namespace: "production" })).toEqual({
      name: "chase-sets-platform-runtime",
      namespace: "production",
      keyCount: 2,
      keys: ["DATABASE_URL_CHECKOUT", "STRIPE_SECRET_KEY"],
    });
  });

  it("server-side applies only the managed Postgres CA key under its dedicated manager", async () => {
    const calls = [];
    const writes = [];
    const spawn = (command, args, options) => {
      calls.push({ command, args, options });
      const child = new EventEmitter();
      child.stdin = new Writable({
        write(chunk, _encoding, callback) {
          writes.push(chunk.toString("utf8"));
          callback();
        },
      });
      queueMicrotask(() => child.emit("close", 0));
      return child;
    };
    const certificate = Buffer.from("synthetic-ca-bytes", "utf8");
    await applyManagedPostgresCaSecret({
      namespace: "chase-sets-platform",
      certificate,
      resourceVersion: "synthetic-123",
      kubectlPath: "C:/synthetic/kubectl-double.exe",
      spawn,
    });

    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      command: "C:/synthetic/kubectl-double.exe",
      args: ["apply", "--server-side", "--field-manager", "chase-sets-managed-postgres-ca", "-f", "-"],
    });
    const applied = JSON.parse(writes[0]);
    expect(applied.metadata.name).toBe("chase-sets-platform-runtime");
    expect(applied.metadata.namespace).toBe("chase-sets-platform");
    expect(applied.metadata.resourceVersion).toBe("synthetic-123");
    expect(applied.data["managed-postgres-ca.crt"]).toBe(certificate.toString("base64"));
  });

  it("reads only the existing Secret resourceVersion before the one-key server-side apply", async () => {
    const calls = [];
    const certificate = Buffer.from("synthetic-ca-bytes", "utf8");
    const spawn = (command, args, options) => {
      calls.push({ command, args, options });
      const child = new EventEmitter();
      child.stdout = new EventEmitter();
      child.stdin = new Writable({ write: (_chunk, _encoding, callback) => callback() });
      queueMicrotask(() => {
        if (args[0] === "get") child.stdout.emit("data", "synthetic-456");
        child.emit("close", 0);
      });
      return child;
    };

    await applyManagedPostgresCaSecret({
      namespace: "chase-sets-platform",
      certificate,
      kubectlPath: "C:/synthetic/kubectl-double.exe",
      spawn,
    });

    expect(calls.map(({ args }) => args)).toEqual([
      [
        "get",
        "secret",
        "chase-sets-platform-runtime",
        "--namespace",
        "chase-sets-platform",
        "--output",
        "jsonpath={.metadata.resourceVersion}",
      ],
      ["apply", "--server-side", "--field-manager", "chase-sets-managed-postgres-ca", "-f", "-"],
    ]);
  });
});

describe("staging KEDA scaler managed Postgres trust", () => {
  const certificate = Buffer.from("-----BEGIN CERTIFICATE-----\nsynthetic-ca\n-----END CERTIFICATE-----\n", "utf8");
  const digest = createHash("sha256").update(certificate).digest("hex");

  it("adds the scaler connection key to the staging Secret only", () => {
    const stagingKeys = collectPlatformSecretKeys(undefined, { deploymentEnvironment: "staging", env: {} });
    const productionKeys = collectPlatformSecretKeys(undefined, { deploymentEnvironment: "production", env: {} });
    const previewKeys = collectPlatformSecretKeys(undefined, { deploymentEnvironment: "preview", env: {} });

    expect(stagingKeys).toContain(platformWorkSignalScalerDatabaseUrlKey);
    expect(productionKeys).not.toContain(platformWorkSignalScalerDatabaseUrlKey);
    expect(previewKeys).not.toContain(platformWorkSignalScalerDatabaseUrlKey);
    expect(isDatabaseSecretKey(platformWorkSignalScalerDatabaseUrlKey)).toBe(true);
  });

  it("exports the scaler value on the work-signal credentials with KEDA's CA path and no Node-only parameter", () => {
    const databaseEnv = buildManagedPostgresDatabaseEnv({
      terraformState: managedPostgresTerraformState(),
      environment: "staging",
      queryConnectionMode: "pooled",
      secretKeys: ["PLATFORM_WORK_SIGNAL_DATABASE_URL", platformWorkSignalScalerDatabaseUrlKey],
    });
    const application = new URL(databaseEnv.PLATFORM_WORK_SIGNAL_DATABASE_URL);
    const scaler = new URL(databaseEnv[platformWorkSignalScalerDatabaseUrlKey]);

    expect(kedaManagedPostgresCaPath).toBe("/etc/chase-sets/managed-postgres/ca.crt");
    expect(databaseEnv[platformWorkSignalScalerDatabaseUrlKey]).toBe(
      `postgresql://cs_staging_control:control-direct-password@staging-db.example:25060/chase_sets_staging_control?sslmode=verify-full&sslrootcert=${encodeURIComponent(kedaManagedPostgresCaPath)}`,
    );
    for (const field of ["username", "password", "host", "port", "pathname"]) {
      expect(scaler[field]).toBe(application[field]);
    }
    expect([...scaler.searchParams.keys()]).toEqual(["sslmode", "sslrootcert"]);
    expect(scaler.searchParams.get("sslmode")).toBe("verify-full");
    expect(application.searchParams.get("uselibpqcompat")).toBe("true");
    expect(application.searchParams.get("sslrootcert")).toBe(managedPostgresPodCaPath);
  });

  it("copies only the CA certificate to KEDA and owns only its read-only volume on the operator", () => {
    const { configMap, operatorPatch } = buildKedaManagedPostgresCaManifests({
      certificate,
      managedPostgresCaSha256: digest,
    });

    expect(configMap).toMatchObject({
      apiVersion: "v1",
      kind: "ConfigMap",
      metadata: { name: `chase-sets-managed-postgres-ca-${digest}`, namespace: "keda" },
      immutable: true,
    });
    expect(Object.keys(configMap)).not.toContain("binaryData");
    expect(configMap.data).toEqual({ "ca.crt": certificate.toString("utf8") });

    expect(operatorPatch).toEqual({
      apiVersion: "apps/v1",
      kind: "Deployment",
      metadata: { name: "keda-operator", namespace: "keda" },
      spec: {
        template: {
          metadata: { annotations: { "chase-sets.com/managed-postgres-ca-sha256": digest } },
          spec: {
            containers: [
              {
                name: "keda-operator",
                volumeMounts: [
                  {
                    name: "chase-sets-managed-postgres-ca",
                    mountPath: "/etc/chase-sets/managed-postgres",
                    readOnly: true,
                  },
                ],
              },
            ],
            volumes: [
              {
                name: "chase-sets-managed-postgres-ca",
                configMap: {
                  name: `chase-sets-managed-postgres-ca-${digest}`,
                  items: [{ key: "ca.crt", path: "ca.crt" }],
                },
              },
            ],
          },
        },
      },
    });
    expect(JSON.stringify(operatorPatch)).not.toMatch(/secret/i);
  });

  it("refuses a CA that does not match the reconciled digest", () => {
    expect(() => buildKedaManagedPostgresCaManifests({ certificate, managedPostgresCaSha256: "0".repeat(64) })).toThrow(
      "does not match the reconciled digest",
    );
    expect(() =>
      buildKedaManagedPostgresCaManifests({ certificate, managedPostgresCaSha256: digest.toUpperCase() }),
    ).toThrow("lowercase SHA-256");
    expect(() =>
      buildKedaManagedPostgresCaManifests({ certificate: Buffer.alloc(0), managedPostgresCaSha256: digest }),
    ).toThrow("certificate bytes are required");
  });

  it("reads only the CA key of the runtime Secret, then applies under the KEDA field manager", async () => {
    const calls = [];
    const writes = [];
    const spawn = (command, args, options) => {
      calls.push({ command, args, options });
      const child = new EventEmitter();
      child.stdout = new EventEmitter();
      child.stdin = new Writable({
        write(chunk, _encoding, callback) {
          writes.push(JSON.parse(chunk.toString("utf8")));
          callback();
        },
      });
      queueMicrotask(() => {
        if (args[0] === "get") child.stdout.emit("data", certificate.toString("base64"));
        child.emit("close", 0);
      });
      return child;
    };

    const result = await applyKedaManagedPostgresCa({
      namespace: "chase-sets-platform",
      managedPostgresCaSha256: digest,
      kubectlPath: "C:/synthetic/kubectl-double.exe",
      spawn,
    });

    const apply = ["apply", "--server-side", "--field-manager", "chase-sets-keda-managed-postgres-ca", "-f", "-"];
    expect(calls.map(({ args }) => args)).toEqual([
      [
        "get",
        "secret",
        "chase-sets-platform-runtime",
        "--namespace",
        "chase-sets-platform",
        "--output",
        "jsonpath={.data.managed-postgres-ca\\.crt}",
      ],
      apply,
      apply,
    ]);
    expect(writes.map(({ kind, metadata }) => `${kind}/${metadata.namespace}/${metadata.name}`)).toEqual([
      `ConfigMap/keda/chase-sets-managed-postgres-ca-${digest}`,
      "Deployment/keda/keda-operator",
    ]);
    expect(writes[0].data).toEqual({ "ca.crt": certificate.toString("utf8") });
    expect(result).toMatchObject({ caPath: kedaManagedPostgresCaPath, managedPostgresCaSha256: digest });
  });

  it("leaves the operator on its unchanged CA when the switch is rejected, then moves reference and digest together", async () => {
    const previous = Buffer.from("-----BEGIN CERTIFICATE-----\nprevious-ca\n-----END CERTIFICATE-----\n", "utf8");
    const previousDigest = createHash("sha256").update(previous).digest("hex");
    const cluster = new KedaCaCluster();
    cluster.secretCa = previous;
    await applyKedaManagedPostgresCa({
      namespace: "chase-sets-platform",
      managedPostgresCaSha256: previousDigest,
      spawn: cluster.spawn,
    });
    expect(cluster.active()).toEqual({ annotation: previousDigest, bytes: previous.toString("utf8") });

    cluster.secretCa = certificate;
    cluster.rejectDeployment = true;
    await expect(
      applyKedaManagedPostgresCa({
        namespace: "chase-sets-platform",
        managedPostgresCaSha256: digest,
        spawn: cluster.spawn,
      }),
    ).rejects.toThrow("exited with code 1");
    expect(cluster.active()).toEqual({ annotation: previousDigest, bytes: previous.toString("utf8") });

    cluster.rejectDeployment = false;
    await applyKedaManagedPostgresCa({
      namespace: "chase-sets-platform",
      managedPostgresCaSha256: digest,
      spawn: cluster.spawn,
    });
    expect(cluster.active()).toEqual({ annotation: digest, bytes: certificate.toString("utf8") });
    // The previous CA's ConfigMap is still intact for any pod that has not rolled yet.
    expect(cluster.configMaps.get(`chase-sets-managed-postgres-ca-${previousDigest}`).data["ca.crt"]).toBe(
      previous.toString("utf8"),
    );
  });

  it("applies nothing when the Secret's CA differs from the reconciled digest", async () => {
    const calls = [];
    const spawn = (command, args) => {
      calls.push(args);
      const child = new EventEmitter();
      child.stdout = new EventEmitter();
      child.stdin = new Writable({ write: (_chunk, _encoding, callback) => callback() });
      queueMicrotask(() => {
        child.stdout.emit("data", Buffer.from("rotated-ca", "utf8").toString("base64"));
        child.emit("close", 0);
      });
      return child;
    };

    await expect(
      applyKedaManagedPostgresCa({ namespace: "chase-sets-platform", managedPostgresCaSha256: digest, spawn }),
    ).rejects.toThrow("does not match the reconciled digest");
    expect(calls.map((args) => args[0])).toEqual(["get"]);
  });
});

// Models only what the KEDA CA reconciliation relies on: an immutable ConfigMap refuses changed
// data, and a Deployment apply either lands whole or is rejected.
class KedaCaCluster {
  configMaps = new Map();
  deployment = null;
  secretCa = null;
  rejectDeployment = false;

  spawn = (_command, args) => {
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    let input = "";
    child.stdin = new Writable({
      write(chunk, _encoding, callback) {
        input += chunk.toString("utf8");
        callback();
      },
      final: (callback) => {
        callback();
        queueMicrotask(() => child.emit("close", this.apply(JSON.parse(input))));
      },
    });
    if (args[0] === "get") {
      queueMicrotask(() => {
        child.stdout.emit("data", this.secretCa.toString("base64"));
        child.emit("close", 0);
      });
    }
    return child;
  };

  apply(manifest) {
    if (manifest.kind === "ConfigMap") {
      const existing = this.configMaps.get(manifest.metadata.name);
      if (existing?.immutable && JSON.stringify(existing.data) !== JSON.stringify(manifest.data)) return 1;
      this.configMaps.set(manifest.metadata.name, structuredClone(manifest));
      return 0;
    }
    if (this.rejectDeployment) return 1;
    this.deployment = structuredClone(manifest);
    return 0;
  }

  active() {
    const template = this.deployment.spec.template;
    const name = template.spec.volumes[0].configMap.name;
    return {
      annotation: template.metadata.annotations["chase-sets.com/managed-postgres-ca-sha256"],
      bytes: this.configMaps.get(name).data["ca.crt"],
    };
  }
}

function managedPostgresTerraformState() {
  const indexedResource = (type, name, entries) => ({
    type,
    name,
    instances: Object.entries(entries).map(([indexKey, attributes]) => ({ index_key: indexKey, attributes })),
  });

  return {
    resources: [
      {
        type: "digitalocean_database_cluster",
        name: "postgres",
        instances: [{ attributes: { host: "staging-db.example", port: 25060 } }],
      },
      indexedResource("digitalocean_database_db", "contexts", {
        catalog: { name: "chase_sets_staging_catalog" },
        control: { name: "chase_sets_staging_control" },
      }),
      indexedResource("digitalocean_database_user", "contexts", {
        catalog: { name: "cs_staging_catalog", password: "catalog-direct-password" },
        control: { name: "cs_staging_control", password: "control-direct-password" },
      }),
      indexedResource("digitalocean_database_user", "wake_listeners", {
        catalog: { name: "cs_staging_catalog_wake", password: "catalog-wake-password" },
      }),
      indexedResource("digitalocean_database_connection_pool", "contexts", {
        catalog: {
          name: "catalog-runtime",
          mode: "transaction",
          host: "staging-pool.example",
          port: 25061,
          user: "cs_staging_catalog",
          password: "",
        },
        control: {
          name: "control-runtime",
          mode: "transaction",
          host: "staging-pool.example",
          port: 25061,
          user: "cs_staging_control",
          password: "",
        },
      }),
    ],
  };
}
