import { spawnSync } from "node:child_process";
import { globSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { parseAllDocuments, stringify } from "yaml";
import { buildHelmUpgradeArgs } from "./platform-kubernetes-deployment.mjs";
import {
  buildPlatformHelmPreviewValues,
  buildPlatformHelmProductionValues,
  buildPlatformHelmStagingValues,
  ebaySignInRoutes,
  nativeApiContexts,
  nativeApiDrillSettings,
  nativeApiHostOf,
  nativeApiPreviewContexts,
  nativeApiPreviewExcept,
  nativeApiPreviewHost,
  nativeApiProductionContexts,
  nativeApiProductionExcept,
  nativeApiProductionHost,
  nativeApiReadByChanges,
  nativeApiReads,
  nativeApiRelay,
  nativeApiStagingCarrier,
  nativeApiStagingExcept,
  nativeApiStagingHost,
  socialSignInRoutes,
  nativeApiStreamRoutes,
} from "./render-platform-helm-values.mjs";

const chart = "infrastructure/helm/platform";
const helmImage =
  "ghcr.io/chase-sets/ci-mirror-helm:3.15.4@sha256:105741fa6621ed9a3ea944066de78bb27d4b9bb93a56ce8e7cb4d621e1e4bbf2";
const nativeHelm = spawnSync("helm", ["version", "--short"], { encoding: "utf8" }).status === 0;
const scratch = mkdtempSync(path.join(tmpdir(), "native-api-host-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

const image = `registry.example.invalid/app@sha256:${"a".repeat(64)}`;
const platformImage = `registry.digitalocean.com/chase-sets/chase-sets-platform:${"b".repeat(40)}@sha256:${"a".repeat(64)}`;

/** The chart with an environment's values. The pipeline fills in the image digests and the ingress. */
function render(values) {
  const components = Object.fromEntries(
    Object.entries(values.components).map(([name, component]) => [
      name,
      "image" in component ? { ...component, image } : component,
    ]),
  );
  const file = path.join(scratch, "values.yaml");
  writeFileSync(file, stringify({ ...values, components, doksIngress: { ...values.doksIngress, enabled: true } }));
  const args = (at) => ["template", "native-host", chart, "-f", at];
  return nativeHelm
    ? spawnSync("helm", args(file), { encoding: "utf8", maxBuffer: 8 * 1024 * 1024 })
    : spawnSync(
        "docker",
        [
          ...["run", "--rm", "-w", "/repo", "-v", `${process.cwd()}:/repo:ro`, "-v", `${scratch}:/values:ro`],
          helmImage,
          ...args("/values/values.yaml"),
        ],
        { encoding: "utf8", maxBuffer: 8 * 1024 * 1024 },
      );
}

function documents(rendered) {
  expect(rendered.status, rendered.stderr).toBe(0);
  return parseAllDocuments(rendered.stdout)
    .map((document) => document.toJS())
    .filter(Boolean);
}

const isApi = (document) => document.metadata.labels?.["app.kubernetes.io/component"] === "platform-api";
const workload = (all) => all.find((one) => ["Deployment", "Rollout"].includes(one.kind) && isApi(one));
const withApi = (values, change) => ({
  ...values,
  components: { ...values.components, "platform-api": { ...values.components["platform-api"], ...change } },
});

const crates = {
  "agent-documents": "infrastructure/platform-runtime/native-agent-documents",
  "agent-tools": "deployables/platform-api/native",
  auth: "bounded-contexts/auth/support/runtime-support/auth-api",
  catalog: "bounded-contexts/catalog/support/authoring-support/catalog-api",
  "catalog-promotions": "bounded-contexts/catalog/support/authoring-support/catalog-promotions-api",
  "channel-connector": "bounded-contexts/channels/features/connections/api/channels-api",
  channels: "bounded-contexts/channels/features/connections/api/channels-api",
  checkout: "bounded-contexts/checkout/features/sessions/api/checkout-api",
  collections: "bounded-contexts/collections/features/saved-lists/api/collections-api",
  "commercial-terms": "bounded-contexts/commercial-terms/features/home/api/commercial-terms-api",
  "customer-feedback": "bounded-contexts/customer-feedback/features/csat/api/customer-feedback-api",
  discovery: "bounded-contexts/discovery/features/item-detail/api/discovery-api",
  "ebay-account-deletion": "bounded-contexts/channels/features/ebay-account-deletion/api/ebay-deletion-api",
  "ebay-sellers": "bounded-contexts/channels/features/ebay-connection/api/ebay-seller-api",
  fulfillment: "bounded-contexts/fulfillment/features/shipments/api/fulfillment-api",
  identity: "bounded-contexts/identity/features/accounts/api/identity-api",
  inventory: "bounded-contexts/inventory/features/inventory-items/api/inventory-api",
  marketplace: "bounded-contexts/marketplace/features/listings/api/marketplace-api",
  notifications: "bounded-contexts/notifications/features/notification-center/api/notifications-api",
  "operator-session": "bounded-contexts/catalog/features/operator-session/api/operator-session-api",
  ordering: "bounded-contexts/ordering/features/orders/api/ordering-api",
  payments: "bounded-contexts/payments/features/payments/api/payments-api",
  "platform-control": "bounded-contexts/platform-operations/features/projection-operations/api/platform-control-api",
  "platform-operations": "bounded-contexts/platform-operations/support/runtime-support/platform-operations-api",
  "policy-console": "bounded-contexts/platform-operations/support/runtime-support/platform-operations-api",
  pricing: "bounded-contexts/pricing/features/repricing-policies/api/pricing-api",
  "public-presence": "bounded-contexts/public-presence/support/runtime-support/public-presence-api",
  realtime: "deployables/platform-api/native",
  settlement: "bounded-contexts/settlement/features/payouts/api/settlement-api",
};
/** The file of a mount, where it is not the `routes.rs` of its crate. */
const mountFiles = {
  "agent-documents": "lib.rs",
  "agent-tools": "agent_tools.rs",
  "channel-connector": "connector.rs",
  "ebay-account-deletion": "lib.rs",
  "ebay-sellers": "lib.rs",
  "operator-session": "lib.rs",
  "policy-console": "policy_console.rs",
  realtime: "realtime/mod.rs",
};
/** A mount of the host itself has one file and no crate. */
const hostFiles = { authenticity: "deployables/platform-api/native/src/authenticity_cases.rs" };
/** The sources of the mounts of the host itself that are more than one file. */
const parts = { "agent-tools": ["agent_tools.rs", "agent_tools/**/*.rs"], realtime: ["realtime/*.rs"] };
/** The sources of a mount without its tests. */
const sourcesOf = (context) =>
  context in hostFiles
    ? [hostFiles[context]]
    : globSync((parts[context] ?? ["**/*.rs"]).map((files) => `${crates[context]}/src/${files}`)).filter(
        (file) => !file.endsWith("tests.rs"),
      );
const mountFileOf = (context) => hostFiles[context] ?? `${crates[context]}/src/${mountFiles[context] ?? "routes.rs"}`;
/** The context whose projections the reads of a mount that is no context wait for, or null where none waits. */
const waited = {
  "agent-documents": null,
  "agent-tools": null,
  authenticity: null,
  "catalog-promotions": "catalog",
  "channel-connector": "channels",
  "ebay-account-deletion": "channels",
  "ebay-sellers": "channels",
  "operator-session": "catalog",
  "platform-control": "platform-operations",
  "policy-console": "platform-operations",
  realtime: null,
};
const waitsAs = (context) => (context in waited ? waited[context] : context);
const waiting = (answered) => Object.keys(answered).filter((context) => waitsAs(context) !== null);
/**
 * Where open streams and the calls of agents' tools are counted, and how. The host leaves all of them to the
 * TypeScript API unless it has the database and counts them there too.
 */
const streams = ["PLATFORM_CONTROL_DATABASE_URL", "REALTIME_STREAM_LIMITER"];
const isCountedTogether = (contexts) => "agent-tools" in contexts || "realtime" in contexts;
/**
 * The account that labels are bought and addresses checked with, and what its reports are signed with. Without its key
 * the host leaves all of it to the TypeScript API, and without the secret the reports. Only staging's host has the account.
 */
const carrier = ["EASYPOST_API_BASE_URL", "EASYPOST_API_KEY", "EASYPOST_MODE", "EASYPOST_WEBHOOK_SECRET"];
/**
 * What the host asks Stripe with. It asks nothing without a secret key of its own, which no environment gives it, and
 * then reads none of these for that, so giving it the key is what turns those requests on.
 */
const stripeKey = "NATIVE_STRIPE_SECRET_KEY";
// What a preview's host asks Stripe with when it runs alone: its name for each setting, then the component's.
const stripeSettings = {
  NATIVE_STRIPE_API_BASE_URL: "STRIPE_API_BASE_URL",
  [stripeKey]: "STRIPE_SECRET_KEY",
  STRIPE_CONNECT_ACCOUNTS_API: "STRIPE_CONNECT_ACCOUNTS_API",
  STRIPE_CONNECT_WEBHOOK_SECRET: "STRIPE_CONNECT_WEBHOOK_SECRET",
  STRIPE_WEBHOOK_SECRET: "STRIPE_WEBHOOK_SECRET",
};
const stripe = [
  "STRIPE_PUBLISHABLE_KEY",
  "STRIPE_CONNECT_ACCOUNTS_API",
  "STRIPE_CONNECT_WEBHOOK_SECRET",
  "STRIPE_WEBHOOK_SECRET",
  "STRIPE_WEBHOOK_SECRET_PREVIOUS",
];
/** The public keys the business signs with. No host is given the private one. */
const signingKeys = "UCP_BUSINESS_SIGNING_PUBLIC_JWKS";
const settings = (container) => Object.fromEntries(container.env.map(({ name, ...from }) => [name, from]));

describe("the platform API's native host in its pod", () => {
  it.each([
    ["staging", buildPlatformHelmStagingValues],
    ["preview", buildPlatformHelmPreviewValues],
    ["production", buildPlatformHelmProductionValues],
  ])("stands in front of the TypeScript API in %s", (_environment, build) => {
    const all = documents(render(build()));
    const { containers, terminationGracePeriodSeconds } = workload(all).spec.template.spec;
    expect(containers.map(({ name }) => name)).toEqual(["platform-api", "platform-api-native"]);
    const [api, native] = containers;

    // The Service and the ingress keep the name and number they had, which are now the native host's.
    for (const service of all.filter((one) => one.kind === "Service" && isApi(one))) {
      expect(service.spec.ports).toEqual([{ name: "http", port: 8080, targetPort: "http", protocol: "TCP" }]);
    }
    expect(native.ports).toEqual([{ name: "http", containerPort: 8080, protocol: "TCP" }]);
    expect(native.image).toBe(api.image);
    expect(native.command).toEqual(["/usr/local/bin/chase-sets-platform-api"]);
    expect(native.env.slice(0, 3)).toEqual([
      { name: "HOST", value: "0.0.0.0" },
      { name: "PORT", value: "8080" },
      { name: "PLATFORM_API_UPSTREAM", value: "http://127.0.0.1:8081" },
    ]);
    expect(native.resources.requests).toEqual({ cpu: "25m", memory: "32Mi" });

    // The TypeScript API is still asked for itself, so the pod is ready only when its database is.
    expect(api.ports).toEqual([{ name: "upstream", containerPort: 8081, protocol: "TCP" }]);
    expect(api.env.filter(({ name }) => name === "PORT")).toEqual([{ name: "PORT", value: "8081" }]);
    expect(api.readinessProbe.httpGet).toEqual({ path: "/health/ready", port: "upstream" });
    expect(api.startupProbe.httpGet).toEqual({ path: "/health/live", port: "upstream" });
    expect(api.livenessProbe.httpGet).toEqual({ path: "/health/live", port: "upstream" });
    expect(native.readinessProbe.httpGet).toEqual({ path: "/native-host/ready", port: "http" });
    expect(native.livenessProbe.httpGet).toEqual({ path: "/native-host/live", port: "http" });

    // node replaces the shell, so the TypeScript API hears SIGTERM and drains.
    const { scripts } = JSON.parse(readFileSync("deployables/platform-api/package.json", "utf8"));
    expect(api.args).toEqual([`cd deployables/platform-api && exec ${scripts["start:production"]}`]);

    // The host stops taking requests first, and the TypeScript API's own 30 s drain still fits.
    const delay = (container) => Number(container.lifecycle.preStop.exec.command[1]);
    expect(delay(native)).toBeGreaterThan(0);
    expect(delay(api)).toBeGreaterThan(delay(native));
    expect(terminationGracePeriodSeconds).toBeGreaterThanOrEqual(delay(api) + 30);
  });

  it.each([
    ["staging", buildPlatformHelmStagingValues, nativeApiContexts, "managed-postgres"],
    ["preview", buildPlatformHelmPreviewValues, nativeApiPreviewContexts, "preview-postgres"],
  ])("answers its contexts in %s with the TypeScript API's own settings", (environment, build, contexts, authority) => {
    const values = build();
    const hosts = [
      { host: "api.example.test", paths: [{ path: "/", service: "platform-api" }] },
      {
        host: "shop.example.test",
        paths: [
          { path: "/api", service: "platform-api" },
          { path: "/mcp", service: "platform-api" },
        ],
      },
    ];
    // Another service's host is not one of the API's names. A preview has no other service.
    const others = values.components["public-corten"]
      ? [{ host: "elsewhere.example.test", paths: [{ path: "/", service: "public-corten" }] }]
      : [];
    expect(others).toHaveLength(environment === "staging" ? 1 : 0);
    const all = documents(
      render({
        ...values,
        global: {
          ...values.global,
          managedPostgresCaSha256: environment === "staging" ? "b".repeat(64) : "",
          envOverrides: { ...values.global?.envOverrides, DEPLOYMENT_ENVIRONMENT: environment },
        },
        previewPostgres: { ...values.previewPostgres, enabled: environment === "preview" },
        doksIngress: { ...values.doksIngress, hosts: [...hosts, ...others] },
      }),
    );
    const { containers, volumes } = workload(all).spec.template.spec;
    const [api, native] = containers.map(settings);
    const except = environment === "staging" ? nativeApiStagingExcept : nativeApiPreviewExcept;
    expect(native.PLATFORM_API_NATIVE_CONTEXTS).toEqual({ value: Object.keys(contexts).sort().join(",") });
    const service = all.find((one) => one.kind === "Service" && isApi(one) && !one.metadata.name.endsWith("-canary"));
    expect(native.HOSTS).toEqual({ value: `${service.metadata.name},api.example.test,shop.example.test` });
    expect(native.DEPLOYMENT_ENVIRONMENT).toEqual({ value: environment });

    // A value and a secret have one source: every other setting is the TypeScript API's.
    const own = [
      ...["HOST", "PORT", "PLATFORM_API_UPSTREAM", "PLATFORM_API_NATIVE_CONTEXTS", "HOSTS"],
      ...(except.length > 0 ? ["PLATFORM_API_NATIVE_EXCEPT"] : []),
      // Staging keeps fewer connections than the TypeScript API, as production does.
      ...(environment === "staging" ? ["DATABASE_POOL_MAX"] : []),
      ...(isCountedTogether(contexts) ? [] : ["REALTIME_STREAM_LIMITER"]),
      // A preview has no key that the business signs with, and staging's public ones are in the Secret.
      ...(environment === "preview" ? [signingKeys] : []),
    ];
    const secretKeyRef = { name: expect.any(String), key: signingKeys, optional: true };
    expect(native[signingKeys]).toEqual(environment === "preview" ? { value: "[]" } : { valueFrom: { secretKeyRef } });
    expect(Object.keys(native).filter((name) => name.startsWith("UCP_"))).toEqual([signingKeys]);
    expect(native.PLATFORM_API_NATIVE_EXCEPT?.value).toBe(except.length > 0 ? except.join(",") : undefined);
    const shared = Object.entries(native).filter(([name]) => !own.includes(name));
    expect(Object.fromEntries(shared)).toEqual(Object.fromEntries(shared.map(([name]) => [name, api[name]])));
    expect(native.DATABASE_URL_NOTIFICATIONS.valueFrom.secretKeyRef.key).toBe("DATABASE_URL_NOTIFICATIONS");
    // Discovery's search asks Voyage with the key the TypeScript API has, from the same Secret.
    expect(native.VOYAGE_API_KEY.valueFrom.secretKeyRef.key).toBe("VOYAGE_API_KEY");
    // Both say the same of Prepaid Balance, and only staging says that it is on.
    expect(native.SETTLEMENT_PREPAID_BALANCE_ENABLED?.value).toBe(environment === "staging" ? "true" : undefined);

    // It connects verified only, so it needs the authority of the server it reaches.
    const mount = { name: `${authority}-ca`, mountPath: `/var/run/secrets/chase-sets/${authority}`, readOnly: true };
    expect(containers[1].volumeMounts).toEqual([mount]);
    expect(volumes.map(({ name }) => name)).toEqual([mount.name]);
  });

  it("makes the changes of these contexts alone in staging, and of all it answers in a preview", () => {
    const changed = [
      "agent-documents",
      // Its one POST runs the tools, and a tool that changes something only where its route does here.
      "agent-tools",
      "authenticity",
      "catalog",
      "catalog-promotions",
      "channel-connector",
      "channels",
      "checkout",
      "collections",
      "commercial-terms",
      "customer-feedback",
      "discovery",
      "ebay-account-deletion",
      "ebay-sellers",
      "fulfillment",
      "identity",
      "inventory",
      "marketplace",
      "notifications",
      "operator-session",
      "ordering",
      "payments",
      "platform-control",
      "platform-operations",
      "policy-console",
      "pricing",
      "public-presence",
      "settlement",
    ];
    const others = Object.keys(nativeApiContexts).filter((context) => !changed.includes(context));
    const writes = others.sort().map((context) => `${context}:writes`);
    const photos = [
      "POST {id}/photos",
      "POST {id}/photos/{photoId}/replace",
      "GET {id}/photos/{photoId}/jpeg",
      "POST {id}/photos/views",
    ].map((route) => route.replace(" ", " /api/marketplace/account/listings/"));
    const confirm = "POST /api/marketplace/account/checkout-sessions/{sessionId}/confirm";
    const stock = ["", "/batch"].map((path) => `POST /api/inventory/checkout-reservations${path}`);
    const payouts = ["", "/preview"].map((path) => `POST /api/settlement/payouts${path}`);
    const signIn = [...socialSignInRoutes, "GET /api/auth/registration-consent"];
    const imports = ["catalog-sync-scope/runs", "integration-jobs"].map(
      (what) => `POST /api/catalog/source-observations/${what}`,
    );
    const kept = [confirm, ...stock, ...payouts, ...signIn, ...nativeApiStreamRoutes];
    const except = [...photos, ...ebaySignInRoutes, ...imports, ...kept, ...writes];
    expect(nativeApiStagingExcept).toEqual(except);
    expect(nativeApiPreviewHost.nativeHost.env).not.toHaveProperty("PLATFORM_API_NATIVE_EXCEPT");
  });

  it("knows every stream of a context, for an environment that answers agents' calls before it has streams", () => {
    const streams = readFileSync("deployables/platform-api/native/src/streams.rs", "utf8");
    const [, listed] = /^pub const ROUTES: \[&str; \d+\] = \[([^\]]*)\];$/mu.exec(streams);
    const routes = [...listed.matchAll(/"([^"]+)"/gu)].map(([, route]) => `GET ${route}`);
    expect(nativeApiStreamRoutes).toEqual(routes);
  });

  it("tells pages of changes in previews only, and nowhere in production pairs a seller's extension", () => {
    const { realtime, ...others } = nativeApiPreviewContexts;
    expect(realtime).toBeDefined();
    // Nobody signs in at eBay in a preview, and eBay sends it no notices.
    const { "ebay-account-deletion": deletions, "ebay-sellers": sellers, ...tried } = nativeApiContexts;
    expect([deletions, sellers]).toEqual([["channels"], ["channels", "inventory", "marketplace"]]);
    expect(others).toEqual(tried);
    expect(nativeApiProductionContexts).not.toHaveProperty("channel-connector");
  });

  it("asks eBay's sandbox in staging with the TypeScript API's own application, and nothing elsewhere", () => {
    const secrets = {
      EBAY_APPLICATION_CLIENT_ID: "EBAY_SANDBOX_APP_ID",
      EBAY_APPLICATION_CLIENT_SECRET: "EBAY_SANDBOX_CERT_ID",
      EBAY_OAUTH_RUNAME: "EBAY_SANDBOX_RUNAME",
    };
    const values = buildPlatformHelmStagingValues();
    const envOverrides = { ...values.global?.envOverrides, DEPLOYMENT_ENVIRONMENT: "staging" };
    const staging = documents(render({ ...values, global: { ...values.global, envOverrides } }));
    for (const given of workload(staging).spec.template.spec.containers.map(settings)) {
      for (const [name, key] of Object.entries(secrets)) expect(given[name].valueFrom.secretKeyRef.key).toBe(key);
      // Both ask the live eBay only where this says production.
      expect(given.DEPLOYMENT_ENVIRONMENT).toEqual({ value: "staging" });
      expect(given).not.toHaveProperty("EBAY_PRODUCTION_CONNECTION_ENABLED");
    }
    for (const { nativeHost } of [nativeApiPreviewHost, nativeApiProductionHost]) {
      expect(nativeHost.componentEnv.filter((name) => /EBAY|KEYRING/u.test(name))).toEqual([]);
      expect(nativeHost.env.PLATFORM_API_NATIVE_CONTEXTS).not.toContain("ebay");
    }
  });

  it("signs people in and registers them in previews only, and tells staging's who they are", () => {
    const consent = "GET /api/auth/registration-consent";
    for (const left of ["auth:writes", consent, ...socialSignInRoutes]) expect(nativeApiStagingExcept).toContain(left);
    expect(nativeApiPreviewContexts).toHaveProperty("auth");
    expect(nativeApiProductionContexts).not.toHaveProperty("auth");
    expect(nativeApiProductionContexts).not.toHaveProperty("agent-tools");
    expect(nativeApiProductionContexts).not.toHaveProperty("realtime");
  });

  it("answers its contexts in production with the TypeScript API's own settings and no others", () => {
    const values = buildPlatformHelmProductionValues();
    const envOverrides = { ...values.global?.envOverrides, DEPLOYMENT_ENVIRONMENT: "production" };
    const hosts = [{ host: "api.example.test", paths: [{ path: "/", service: "platform-api" }] }];
    const all = documents(
      render({
        ...values,
        global: { ...values.global, managedPostgresCaSha256: "b".repeat(64), envOverrides },
        doksIngress: { ...values.doksIngress, hosts },
      }),
    );
    const { containers } = workload(all).spec.template.spec;
    const [api, native] = containers.map(settings);
    const service = all.find((one) => one.kind === "Service" && isApi(one) && !one.metadata.name.endsWith("-canary"));
    const { componentEnv } = nativeApiProductionHost.nativeHost;
    const answered = [
      ...["checkout", "collections", "commercial-terms", "customer-feedback", "identity", "inventory"],
      ...["notifications", "ordering", "payments", "platform-operations", "settlement"],
    ];
    expect(native).toStrictEqual({
      HOST: { value: "0.0.0.0" },
      PORT: { value: "8080" },
      PLATFORM_API_UPSTREAM: { value: "http://127.0.0.1:8081" },
      HOSTS: { value: `${service.metadata.name},api.example.test` },
      PLATFORM_API_NATIVE_CONTEXTS: { value: answered.join(",") },
      PLATFORM_API_NATIVE_EXCEPT: { value: answered.map((context) => `${context}:writes`).join(",") },
      DATABASE_POOL_MAX: { value: "3" },
      ...Object.fromEntries(componentEnv.map((name) => [name, api[name]])),
    });
    expect(native.DATABASE_URL_SETTLEMENT.valueFrom.secretKeyRef.key).toBe("DATABASE_URL_SETTLEMENT");
    // Both of the pod's containers wait for the events a projection handles, not for its checkpoint.
    expect(native.READ_CONSISTENCY_HANDLED_EVENTS_ENABLED).toEqual({ value: "true" });
    const mountPath = "/var/run/secrets/chase-sets/managed-postgres";
    expect(containers[1].volumeMounts).toEqual([{ name: "managed-postgres-ca", mountPath, readOnly: true }]);
  });

  it("answers in production only what it answers in staging, and makes no change there", () => {
    expect(nativeApiContexts).toEqual(expect.objectContaining(nativeApiProductionContexts));
    expect(nativeApiProductionExcept).toEqual(
      Object.keys(nativeApiProductionContexts).map((context) => `${context}:writes`),
    );
  });

  it.each([
    ["staging", nativeApiContexts, nativeApiStagingHost],
    ["production", nativeApiProductionContexts, nativeApiProductionHost],
    ["preview", nativeApiPreviewContexts, nativeApiPreviewHost],
  ])("has the memory that what it answers takes in %s", (_environment, answered, { nativeHost }) => {
    // Auth compares one password at a time, which takes 32 MiB beside everything else the host has room for.
    const least = "auth" in answered ? 160 : 128;
    const [, limit] = /^(\d+)Mi$/u.exec(nativeHost.resources.limits.memory);
    expect(Number(limit)).toBeGreaterThanOrEqual(least);
  });

  it.each([
    ["staging", nativeApiContexts, nativeApiStagingHost, nativeApiStagingExcept],
    ["production", nativeApiProductionContexts, nativeApiProductionHost, nativeApiProductionExcept],
    ["preview", nativeApiPreviewContexts, nativeApiPreviewHost, nativeApiPreviewExcept],
  ])("is given the database of every context it reads in %s", (_environment, answered, { nativeHost }, except) => {
    for (const [context, reads] of Object.entries(answered)) {
      const source = sourcesOf(context)
        .map((file) => readFileSync(file, "utf8"))
        .join("\n");
      // A crate may have another mount beside its context's.
      const mount = readFileSync(mountFileOf(context), "utf8");
      const [, listed] =
        /^ {4}reads: &\[([^\]]*)\],$/mu.exec(mount) ??
        /^pub(?:\(crate\))? const (?:READS|OWNERS): &\[&str\] = &\[([^\]]*)\];$/mu.exec(mount);
      const [, byChanges = ""] = /^pub const READ_BY_CHANGES: &\[&str\] = &\[([^\]]*)\];$/mu.exec(mount) ?? [];
      // A route names a context by its text or by a constant of its crate.
      const constants = source.matchAll(/^(?:pub(?:\(crate\))? )?const ([A-Z_]+): &str = "([a-z-]+)";$/gmu);
      const named = new Map([...constants].map(([, name, value]) => [name, value]));
      // The policy console calls the context of its crate by another name than its own.
      named.set("PLATFORM_OPERATIONS", "platform-operations");
      if (context === "channel-connector") named.set("CHANNELS", "channels");
      // It adds cards to stock by Inventory's crate, and that says which databases it does it in.
      if (context === "ebay-sellers") {
        const adding = readFileSync(`${crates.inventory}/src/for_ebay.rs`, "utf8");
        expect(adding).toContain("const READS: [&'static str; 2] = [NAME, routes::MARKETPLACE];");
        for (const name of ["inventory", "marketplace"]) named.set(name.toUpperCase(), name);
      }
      const namesIn = (list) =>
        [...list.matchAll(/"([^"]+)"|([A-Z_]+)/gu)].map(([, text, name]) => text ?? named.get(name));
      expect(namesIn(listed)).toEqual(reads);
      expect(namesIn(byChanges)).toEqual(nativeApiReadByChanges[context] ?? []);
    }
    const databases = nativeHost.componentEnv.filter((name) => name.startsWith("DATABASE_URL_"));
    const all = nativeApiReads(answered, except);
    // The platform's own database has a setting of its own.
    const contexts = [...all].filter((name) => name !== "control");
    expect(nativeHost.componentEnv.includes("PLATFORM_CONTROL_DATABASE_URL")).toBe(all.has("control"));
    expect(databases.map((name) => name.slice(13).toLowerCase().replaceAll("_", "-"))).toEqual(contexts.sort());
  });

  it("is given what only the changes of a context read once one of them is made here", () => {
    const { checkout } = nativeApiContexts;
    // The platform's own database has a setting of its own.
    const urlOf = (name) =>
      name === "control" ? "PLATFORM_CONTROL_DATABASE_URL" : `DATABASE_URL_${name.toUpperCase()}`;
    const byChanges = nativeApiReadByChanges.checkout.map(urlOf).sort();
    expect(byChanges).not.toEqual([]);
    const given = (except, contexts = { checkout }) =>
      nativeApiHostOf(contexts, { except })
        .nativeHost.componentEnv.filter((name) => byChanges.includes(name))
        .sort();
    expect(given(["checkout:writes"])).toEqual([]);
    // All of them, and all but one.
    expect(given([])).toEqual(byChanges);
    expect(given(["POST /api/marketplace/account/checkout-sessions"])).toEqual(byChanges);
    // Another context reads one of them whether or not it makes changes.
    const both = { checkout, collections: nativeApiContexts.collections };
    expect(both.collections).toContain("pricing");
    expect(given(["checkout:writes", "collections:writes"], both)).toEqual([urlOf("pricing")]);
  });

  // Without the database of a source, a read that follows a change there waits for a checkpoint, and may be 503
  // where the TypeScript API sees that nothing of the change concerns it.
  it.each([
    ["staging", nativeApiContexts, nativeApiStagingHost],
    ["production", nativeApiProductionContexts, nativeApiProductionHost],
    ["preview", nativeApiPreviewContexts, nativeApiPreviewHost],
  ])(
    "is given the database of every context whose changes its reads wait for in %s",
    (_environment, answered, host) => {
      const mounts = "infrastructure/bounded-context-runtime/native-api-mounts";
      const handled = JSON.parse(readFileSync(`${mounts}/handled-events.json`, "utf8"));
      const { componentEnv } = host.nativeHost;
      const unread = waiting(answered).flatMap((context) =>
        Object.entries(handled[waitsAs(context)] ?? {})
          // A reaction keeps to its checkpoint in both.
          .filter(([, events]) => events !== null)
          .map(([checkpoint]) => checkpoint.split(":").at(-2))
          .filter((source) => !componentEnv.includes(`DATABASE_URL_${source.replaceAll("-", "_").toUpperCase()}`))
          .map((source) => `${context} of ${source}`),
      );
      expect([...new Set(unread)]).toEqual([]);
      // Each of them, so that none of these passes for want of a list.
      expect(waiting(answered).filter((context) => !(waitsAs(context) in handled))).toEqual([]);
    },
  );

  it("can open no more connections in production than was decided, also while two pods run", () => {
    const { env, componentEnv } = nativeApiProductionHost.nativeHost;
    const databases = componentEnv.filter((name) => name.includes("DATABASE_URL"));
    // Nobody has told us how many clients production's PgBouncer takes. Raise this only with a reason for it, and
    // with docs/architecture/push-wake-connection-budget.md.
    expect(databases.length * Number(env.DATABASE_POOL_MAX) * 2).toBeLessThanOrEqual(96);
    // Staging never has more of them than production, or it would not show that production has enough.
    const staging = Number(nativeApiStagingHost.nativeHost.env.DATABASE_POOL_MAX);
    expect(staging).toBeGreaterThan(0);
    expect(staging).toBeLessThanOrEqual(Number(env.DATABASE_POOL_MAX));
  });

  // Labels are bought and addresses checked with it, so the host may have it only where it is a test account.
  it.each([
    ["staging", buildPlatformHelmStagingValues, nativeApiStagingCarrier],
    ["preview", buildPlatformHelmPreviewValues, []],
    ["production", buildPlatformHelmProductionValues, []],
  ])("is given the carrier's account in %s only by reference and as a test account", (_environment, build, names) => {
    const values = build();
    const [api, native] = workload(documents(render(values))).spec.template.spec.containers.map(settings);
    const given = Object.entries(native).filter(([name]) => name.startsWith("EASYPOST_"));
    expect(Object.fromEntries(given)).toEqual(Object.fromEntries(names.map((name) => [name, api[name]])));
    if (names.length === 0) return;
    expect(native.EASYPOST_MODE).toEqual({ value: "test" });
    expect(native.EASYPOST_API_KEY).toEqual({
      valueFrom: { secretKeyRef: { name: expect.any(String), key: "EASYPOST_API_KEY" } },
    });
    // Nothing that is set for a whole environment may say otherwise.
    const overrides = [values.global?.envOverrides, values.components["platform-api"].envOverrides];
    for (const own of overrides) expect(own ?? {}).not.toHaveProperty("EASYPOST_MODE");
  });

  // The digest of the secret that the connector's drill signs in with, in staging alone. Without the key in its Secret
  // a container starts all the same, and has no such sign-in.
  const drill = "CONNECTOR_STAGING_PERSONA_MAGIC_LINK_VERIFIER_SHA256";
  it("has the sign-in of the connector's drill only where staging makes the changes of Auth", () => {
    const entry = (container) => container.env.filter(({ name }) => name === drill);
    const secretKeyRef = { name: expect.any(String), key: drill, optional: true };
    const contexts = { auth: nativeApiPreviewContexts.auth };
    for (const [except, isGiven] of [
      [[], true],
      [["auth:writes"], false],
    ]) {
      const more = nativeApiDrillSettings(contexts, except);
      const values = withApi(buildPlatformHelmStagingValues(), nativeApiHostOf(contexts, { except, more }));
      const [api, native] = workload(documents(render(values))).spec.template.spec.containers;
      expect(entry(api)).toEqual([{ name: drill, valueFrom: { secretKeyRef } }]);
      expect(entry(native)).toEqual(isGiven ? entry(api) : []);
    }
    expect(nativeApiDrillSettings(nativeApiProductionContexts, nativeApiProductionExcept)).toEqual([]);
  });

  it.each([
    ["production", buildPlatformHelmProductionValues],
    ["preview", buildPlatformHelmPreviewValues],
  ])("gives no container in %s the sign-in of the connector's drill", (_environment, build) => {
    const all = documents(render(build()));
    const pods = all.map((one) => one?.spec?.template?.spec ?? one?.spec?.jobTemplate?.spec?.template?.spec);
    const containers = pods.flatMap((pod) => [...(pod?.initContainers ?? []), ...(pod?.containers ?? [])]);
    const names = containers.map(({ name }) => name);
    expect(names).toEqual(expect.arrayContaining(["platform-api", "platform-api-native", "platform-worker"]));
    expect(JSON.stringify(all)).not.toContain(drill);
  });

  const ofOrders = ["CATALOG_ASSET_PUBLIC_BASE_URL", "STRIPE_PUBLISHABLE_KEY"];
  const ofSomeContexts = ["CATALOG_ASSET_PUBLIC_BASE_URL", "DISCOVERY_SEARCH_EMBEDDINGS", "STRIPE_PUBLISHABLE_KEY"];
  it.each([
    ["staging", nativeApiContexts, buildPlatformHelmStagingValues, ofSomeContexts, nativeApiStagingExcept],
    ["production", nativeApiProductionContexts, buildPlatformHelmProductionValues, ofOrders, nativeApiProductionExcept],
    ["preview", nativeApiPreviewContexts, buildPlatformHelmPreviewValues, ofSomeContexts, nativeApiPreviewExcept],
  ])(
    "is given every setting it reads that the TypeScript API has in %s",
    (environment, answered, build, some, except) => {
      const crated = Object.keys(answered).filter((context) => !(context in hostFiles));
      const gallery = "bounded-contexts/marketplace/features/listings/domain/native-public-gallery";
      const usesGallery = (context) =>
        readFileSync(`${crates[context]}/Cargo.toml`, "utf8").includes(path.basename(gallery));
      // What stops an import or a promotion is read by the crate of the Catalog's review jobs.
      const reviews = "bounded-contexts/catalog/features/source-observations/api/bulk-review-jobs-runner";
      const usesReviews = (context) =>
        readFileSync(`${crates[context]}/Cargo.toml`, "utf8").includes(path.basename(reviews));
      const sources = [
        "deployables/platform-api/native/src/config.rs",
        "deployables/platform-api/native/src/wakes.rs",
        "infrastructure/observability/native/src/lib.rs",
        ...(crated.some(usesGallery) ? [`${gallery}/src/lib.rs`] : []),
        ...(crated.some(usesReviews) ? globSync(`${reviews}/src/promotion/{rollout.rs,rollout/*.rs}`) : []),
        // Wherever its crate names one.
        ...Object.keys(answered).flatMap(sourcesOf),
      ].map((file) => readFileSync(file, "utf8").split("#[cfg(test)]\nmod tests")[0]);
      const read = new Set(
        sources.flatMap((source) => [...source.matchAll(/"([A-Z][A-Z0-9_]+)"/gu)].map(([, name]) => name)),
      );
      // What the TypeScript API does not set has the same default in both.
      expect([...read]).toEqual(
        expect.arrayContaining(["DATABASE_POOL_MAX", "READ_CONSISTENCY_TIMEOUT_MS", "NODE_ENV"]),
      );
      const { containers } = workload(documents(render(build()))).spec.template.spec;
      const given = settings(containers[1]);
      const [api, native] = containers.map((container) => Object.keys(settings(container)));
      const shared = api.filter((name) => read.has(name));
      expect(shared).toEqual(
        expect.arrayContaining([
          "PLATFORM_PROJECTION_WAKE_SOURCE_CONTEXTS",
          "READ_CONSISTENCY_HANDLED_EVENTS_ENABLED",
          ...some,
        ]),
      );
      expect(shared).toEqual(expect.arrayContaining(streams));
      // Some contexts tell a browser the publishable key whether or not Stripe is asked.
      const ofCarrier = environment === "staging" ? nativeApiStagingCarrier : [];
      const withheld = [...carrier, ...stripe].filter((name) => ![...some, ...ofCarrier].includes(name));
      // The sign-in of the connector's drill is one of Auth's changes.
      const ofDrill = nativeApiDrillSettings(answered, except);
      const apart = [...streams, ...withheld, ...(ofDrill.length > 0 ? [] : [drill])];
      expect(native).toEqual(expect.arrayContaining(shared.filter((name) => !apart.includes(name))));
      expect(native.filter((name) => [...withheld, stripeKey].includes(name))).toEqual([]);
      // Streams stay with the TypeScript API, which counts them in that database. Where streams or agents' calls are
      // counted here too, both are told the same.
      const isControlRead = nativeApiReads(answered, except).has("control");
      expect(native.filter((name) => streams.includes(name)).sort()).toEqual(isControlRead ? streams : []);
      const ofApi = settings(containers[0]).REALTIME_STREAM_LIMITER;
      const counted = isCountedTogether(answered) ? ofApi : { value: "memory" };
      expect(given.REALTIME_STREAM_LIMITER).toEqual(isControlRead ? counted : undefined);
    },
  );

  // Whether accounts can add money, in both containers alike: as the values stand, and as a release fills them in.
  const funding = ["APPROVED", "REFERENCE", "ACCOUNT_ALLOWLIST"].map((what) => `PRODUCTION_WALLET_FUNDING_${what}`);
  const prepaid = "SETTLEMENT_PREPAID_BALANCE_ENABLED";
  const off = { [prepaid]: "false", ...Object.fromEntries(funding.map((name) => [name, ""])), [funding[0]]: "false" };
  const approved = { [funding[0]]: "true", [funding[1]]: "synthetic reference", [funding[2]]: "acc_synthetic" };
  it.each([
    ["staging", buildPlatformHelmStagingValues, {}, { [prepaid]: "true" }],
    ["preview", buildPlatformHelmPreviewValues, {}, {}],
    ["production", buildPlatformHelmProductionValues, {}, off],
    ["an approved production", buildPlatformHelmProductionValues, approved, { ...off, ...approved }],
  ])("tells both containers of %s the same about adding money", (_environment, build, released, expected) => {
    const files = [`${crates.payments}/src/availability.rs`, `${crates.settlement}/src/routes.rs`];
    const sources = files.map((file) => readFileSync(file, "utf8"));
    // All the settings the host reads for it, so that a new one has to be added here.
    const read = sources.flatMap((source) =>
      [...source.matchAll(/"((?:SETTLEMENT_PREPAID|PRODUCTION_WALLET)\w+)"/gu)].map(([, name]) => name),
    );
    expect([...new Set(read)].sort()).toEqual([prepaid, ...funding].sort());
    const values = build();
    const envOverrides = { ...values.global?.envOverrides, ...released };
    const all = documents(render({ ...values, global: { ...values.global, envOverrides } }));
    for (const { name, env } of workload(all).spec.template.spec.containers) {
      const told = env.filter((entry) => [prepaid, ...funding].includes(entry.name));
      expect(Object.fromEntries(told.map((entry) => [entry.name, entry.value])), name).toEqual(expected);
    }
  });

  it("refuses a setting its component does not have", () => {
    const nativeHost = { ...nativeApiStagingHost.nativeHost, componentEnv: ["DATABASE_URL_NOWHERE"] };
    const refused = render(withApi(buildPlatformHelmStagingValues(), { nativeHost }));
    expect(refused.status).not.toBe(0);
    expect(refused.stderr).toContain("nativeHost.componentEnv names DATABASE_URL_NOWHERE, which platform-api does not");
  });

  it("gives a setting under the name the host knows it by, from the same place as its component", () => {
    const names = { [stripeKey]: "STRIPE_SECRET_KEY", NATIVE_STRIPE_API_BASE_URL: "STRIPE_API_BASE_URL" };
    const staging = nativeApiStagingHost.nativeHost;
    const values = (nativeHost) => {
      const all = buildPlatformHelmStagingValues();
      const global = {
        ...all.global,
        envOverrides: { ...all.global?.envOverrides, STRIPE_API_BASE_URL: "https://synthetic.test" },
      };
      return withApi({ ...all, global }, { nativeHost: { ...staging, ...nativeHost } });
    };
    const { containers } = workload(documents(render(values({ componentEnvAs: names })))).spec.template.spec;
    const [api, native] = containers.map(settings);
    for (const [as, setting] of Object.entries(names)) {
      expect(native[as], as).toEqual(api[setting]);
      expect(native, as).not.toHaveProperty(setting);
    }
    expect(native[stripeKey].valueFrom.secretKeyRef.key).toBe("STRIPE_SECRET_KEY");
    expect(native.NATIVE_STRIPE_API_BASE_URL).toEqual({ value: "https://synthetic.test" });

    const refused = (nativeHost) => render(values(nativeHost)).stderr;
    expect(refused({ componentEnvAs: { [stripeKey]: "STRIPE_NOWHERE" } })).toContain(
      "nativeHost.componentEnvAs names STRIPE_NOWHERE, which platform-api does not set",
    );
    const twice = { componentEnvAs: { NODE_ENV: "STRIPE_SECRET_KEY" } };
    expect(refused(twice)).toContain("nativeHost.componentEnv and nativeHost.componentEnvAs both name NODE_ENV");
    for (const given of ["HOSTS", "PORT", "PLATFORM_API_NATIVE_CONTEXTS"]) {
      expect(refused({ componentEnvAs: { [given]: "STRIPE_SECRET_KEY" } })).toContain(
        `nativeHost.componentEnvAs names ${given}, which the host is given already`,
      );
    }
  });

  it("leaves every path under /health to the TypeScript API, which the ingress and a canary's analysis ask", () => {
    const analysis = documents(render(buildPlatformHelmStagingValues())).find((one) => one.kind === "AnalysisTemplate");
    expect(analysis.spec.metrics[0].provider.web.url).toMatch(/:8080\/health\/ready$/);
    const relay = readFileSync("deployables/platform-api/native/src/relay.rs", "utf8");
    expect([...relay.matchAll(/^ {4}\("([^"]+)", "\/health\/\w+"\),$/gm)].map(([, asked]) => asked)).toEqual([
      "/native-host/live",
      "/native-host/ready",
    ]);
  });

  it("only relays where it is named no context, with no database or host name", () => {
    const relaying = withApi(buildPlatformHelmProductionValues(), nativeApiRelay);
    const { containers } = workload(documents(render(relaying))).spec.template.spec;
    expect(containers[1].env.map(({ name }) => name)).toEqual(["HOST", "PORT", "PLATFORM_API_UPSTREAM"]);
    expect(containers[1].volumeMounts).toBeUndefined();
    expect(nativeApiRelay.nativeHost).not.toHaveProperty("env");
  });

  it("runs alone in a preview that asks for it, and then says itself how the API is", () => {
    const preview = buildPlatformHelmPreviewValues();
    const args = buildHelmUpgradeArgs({
      image: platformImage,
      nativeApiAlone: true,
      envOverrides: { DEPLOYMENT_ENVIRONMENT: "preview", PREVIEW_IDENTIFIER: "gate-1-1" },
    });
    const given = args.filter((arg) => arg.startsWith("components.platform-api.nativeHost."));
    const contexts = [...Object.keys(nativeApiPreviewContexts), "platform-health"].sort().join(",");
    expect(given).toEqual([
      "components.platform-api.nativeHost.alone=true",
      `components.platform-api.nativeHost.env.PLATFORM_API_NATIVE_CONTEXTS=${contexts.replaceAll(",", "\\,")}`,
      ...Object.entries(stripeSettings).map(
        ([as, setting]) => `components.platform-api.nativeHost.componentEnvAs.${as}=${setting}`,
      ),
      `components.platform-api.nativeHost.env.${prepaid}=true`,
    ]);
    // The worker holds added money too. Its setting comes behind the whole list that every preview's worker has.
    const workerEnv = preview.components["platform-worker"].env;
    expect(workerEnv.map(({ name }) => name)).not.toContain(prepaid);
    const entry = `components.platform-worker.env[${workerEnv.length}]`;
    expect(args.filter((arg) => arg.startsWith("components.platform-worker.env"))).toEqual([
      `${entry}.name=${prepaid}`,
      `${entry}.value=true`,
    ]);

    const nativeHost = {
      ...nativeApiPreviewHost.nativeHost,
      alone: true,
      componentEnvAs: stripeSettings,
      env: { ...nativeApiPreviewHost.nativeHost.env, PLATFORM_API_NATIVE_CONTEXTS: contexts, [prepaid]: "true" },
    };
    const global = { ...preview.global, envOverrides: { DEPLOYMENT_ENVIRONMENT: "preview" } };
    const both = workload(documents(render({ ...preview, global }))).spec.template.spec;
    const alone = workload(documents(render({ ...withApi(preview, { nativeHost }), global }))).spec.template.spec;
    // The host is the one of every preview. It differs in three settings and in what it asks Stripe with, which is the
    // component's own: the key and the secrets by their place in the preview's Secret.
    const [component, native] = both.containers;
    const taken = Object.entries(stripeSettings).map(([as, setting]) => {
      const one = component.env.find(({ name }) => name === setting);
      const isSecret = /SECRET/u.test(setting);
      expect(Object.keys(one), setting).toEqual(["name", isSecret ? "valueFrom" : "value"]);
      if (isSecret) expect(one.valueFrom.secretKeyRef.key).toBe(setting);
      return { ...one, name: as };
    });
    const upstream = native.env.findIndex(({ name }) => name === "PLATFORM_API_UPSTREAM");
    const env = native.env.map((one) =>
      one.name === "PLATFORM_API_NATIVE_CONTEXTS" ? { ...one, value: contexts } : one,
    );
    env.splice(upstream + 1, 0, { name: "PLATFORM_API_RELAYS", value: "refused" }, { name: prepaid, value: "true" });
    const [{ env: aloneEnv, ...aloneHost }, ...rest] = alone.containers;
    expect(rest).toEqual([]);
    const byName = (one, other) => one.name.localeCompare(other.name);
    expect(aloneEnv.toSorted(byName)).toEqual([...env, ...taken].toSorted(byName));
    const { env: _env, ...host } = native;
    expect({ ...alone, containers: [aloneHost] }).toEqual({ ...both, containers: [host] });
    // `platform-health` reads the databases that `platform-control` reads, so it needs no others.
    expect(Object.keys(nativeApiPreviewContexts)).toContain("platform-control");
    const health = `${crates["platform-control"]}/src/health.rs`;
    expect(readFileSync(health, "utf8")).toMatch(/name: NAME,[^]*?reads: READS,\n {4}settings: &\[\],/u);
  });

  it.each([
    ["staging", buildPlatformHelmStagingValues],
    ["production", buildPlatformHelmProductionValues],
  ])("never runs alone in %s", (environment, build) => {
    const values = build();
    expect(JSON.stringify(values)).not.toMatch(/"alone"|PLATFORM_API_RELAYS/u);
    const nativeHost = { ...values.components["platform-api"].nativeHost, alone: true };
    const refused = render(withApi(values, { nativeHost }));
    expect(refused.status).not.toBe(0);
    expect(refused.stderr).toContain("nativeHost.alone is for previews only");
    const envOverrides = { DEPLOYMENT_ENVIRONMENT: environment };
    expect(() => buildHelmUpgradeArgs({ image: platformImage, nativeApiAlone: true, envOverrides })).toThrow(
      "--native-api-alone is for previews only",
    );
  });

  it("changes nothing where it is off", () => {
    const staging = buildPlatformHelmStagingValues();
    const { nativeHost: _host, terminationGracePeriodSeconds: _grace, ...api } = staging.components["platform-api"];
    const without = { ...staging, components: { ...staging.components, "platform-api": api } };
    const off = withApi(without, { nativeHost: { ...nativeApiStagingHost.nativeHost, enabled: false } });
    const before = render(without);
    expect(documents(before)).not.toHaveLength(0);
    expect(render(off).stdout).toBe(before.stdout);
  });

  it.each([
    [
      "its own port",
      { nativeHost: { ...nativeApiStagingHost.nativeHost, upstreamPort: 8080 } },
      "an upstreamPort other than",
    ],
    [
      "no upstream port",
      { nativeHost: { ...nativeApiStagingHost.nativeHost, upstreamPort: null } },
      "an upstreamPort other",
    ],
    [
      "both draining at once",
      { nativeHost: { ...nativeApiStagingHost.nativeHost, upstreamDrainDelaySeconds: 5 } },
      "upstreamDrainDelaySeconds must be longer",
    ],
    ["no resources", { nativeHost: { ...nativeApiStagingHost.nativeHost, resources: null } }, "resources is required"],
  ])("refuses %s", (_what, change, reason) => {
    const refused = render(withApi(buildPlatformHelmStagingValues(), change));
    expect(refused.status).not.toBe(0);
    expect(refused.stderr).toContain(reason);
  });

  it("refuses the default grace period, which its drain would outlast", () => {
    const staging = buildPlatformHelmStagingValues();
    const { terminationGracePeriodSeconds: _grace, ...api } = staging.components["platform-api"];
    const refused = render({ ...staging, components: { ...staging.components, "platform-api": api } });
    expect(refused.status).not.toBe(0);
    expect(refused.stderr).toContain("nativeHost requires terminationGracePeriodSeconds");
  });
});
