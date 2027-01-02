import path from "node:path";
import { describe, expect, it } from "vitest";
import { buildPlatformChildEnvironment, createPlatformApiDevProcessDefinition } from "./dev-system-config.mjs";
import { createProviderStandIns, patternOf, providerSettings } from "./dev-provider-stand-ins.mjs";
import {
  contextsInNoPreview,
  putNativeApiInFront,
  readPlatformApiSettings,
  requireDevNativeApi,
  resolveDevNativeApi,
} from "./dev-native-api.mjs";
import { resolveWorktreeSandbox } from "./lib/sandbox.mjs";
import { nativeApiPreviewContexts } from "./render-platform-helm-values.mjs";

const sandbox = resolveWorktreeSandbox({ rootDir: process.cwd(), env: {} });
const ca = path.resolve("artifacts", "dev-postgres", "test", "ca.crt");
const binary = path.resolve("chase-sets-platform-api");

describe("the API's native host in the development stack", () => {
  it("is there only when it is asked for", () => {
    expect(resolveDevNativeApi({})).toBeUndefined();
    expect(resolveDevNativeApi({ CHASE_SETS_DEV_NATIVE_API: " , " })).toBeUndefined();
    const named = { CHASE_SETS_DEV_NATIVE_API: "preview, local-files,catalog", PLATFORM_API_NATIVE_BINARY: binary };
    const contexts = [...Object.keys(nativeApiPreviewContexts), "local-files"].sort();
    expect(resolveDevNativeApi(named)).toEqual({ binary, contexts, isWhole: false, isAlone: false });
  });

  it("answers all that it can where it is asked to", () => {
    const named = { CHASE_SETS_DEV_NATIVE_API: "all", PLATFORM_API_NATIVE_BINARY: binary };
    const contexts = [...Object.keys(nativeApiPreviewContexts), ...contextsInNoPreview];
    expect(new Set(contexts).size).toBe(contexts.length);
    expect(resolveDevNativeApi(named)).toEqual({ binary, contexts: contexts.sort(), isWhole: true, isAlone: false });
    expect(resolveDevNativeApi({ ...named, PLATFORM_API_RELAYS: "refused" }).isAlone).toBe(true);
  });

  it("answers for the API's health where it may ask the TypeScript API nothing", () => {
    const named = { CHASE_SETS_DEV_NATIVE_API: "preview", PLATFORM_API_NATIVE_BINARY: binary };
    expect(resolveDevNativeApi(named).contexts).not.toContain("platform-health");
    const alone = resolveDevNativeApi({ ...named, PLATFORM_API_RELAYS: "refused" });
    expect(alone.isAlone).toBe(false);
    expect(alone.contexts).toEqual([...Object.keys(nativeApiPreviewContexts), "platform-health"].sort());
    expect(resolveDevNativeApi({ PLATFORM_API_RELAYS: "refused" })).toBeUndefined();
  });

  it("has to be built before anything starts", () => {
    expect(() => requireDevNativeApi(undefined)).not.toThrow();
    expect(() => requireDevNativeApi({ binary })).toThrow("is not built at");
    expect(() => requireDevNativeApi({ binary: process.execPath })).not.toThrow();
  });

  it("takes the API's port, and the TypeScript API moves to a port no other service has", () => {
    const given = createPlatformApiDevProcessDefinition(sandbox, { DATABASE_URL: "", SHARED: "given" });
    const worker = { name: "platform-worker", env: {} };
    const settings = { ...readPlatformApiSettings(), SHARED: "file", ONLY_FILE: "file" };
    const all = putNativeApiInFront([given, worker], { host: { binary, contexts: ["auth"] }, ca, sandbox, settings });
    expect(all.map(({ name }) => name)).toEqual(["platform-api", "platform-api-native", "platform-worker"]);
    const [upstream, native] = all;
    expect(native.port).toBe(sandbox.ports.platformApi);
    expect(Object.values(sandbox.ports)).not.toContain(upstream.port);
    const front = `http://localhost:${native.port}`;
    const pictures = {
      CATALOG_ASSET_PUBLIC_BASE_URL: `${front}/catalog-assets`,
      MARKETPLACE_LISTING_PHOTO_PUBLIC_BASE_URL: `${front}/marketplace-listing-photos`,
    };
    expect(upstream.env).toEqual({ ...given.env, ...pictures, PORT: String(upstream.port) });
    expect(native.env).toMatchObject(pictures);
    expect(native.env).toMatchObject({
      PORT: String(sandbox.ports.platformApi),
      PLATFORM_API_UPSTREAM: `http://127.0.0.1:${upstream.port}`,
      PLATFORM_API_NATIVE_CONTEXTS: "auth",
      SHARED: "given",
      ONLY_FILE: "file",
      DATABASE_URL: "",
    });
  });

  it("is told its databases, verified, in spite of the filter for a child's settings", () => {
    const given = createPlatformApiDevProcessDefinition(sandbox, { DATABASE_URL: "" });
    const [, native] = putNativeApiInFront([given], {
      host: { binary, contexts: [] },
      ca,
      sandbox,
      settings: readPlatformApiSettings(),
    });
    const told = buildPlatformChildEnvironment({}, native.env);
    const names = Object.keys(sandbox.contextDatabaseUrls).map(
      (context) => `DATABASE_URL_${context.toUpperCase().replaceAll("-", "_")}`,
    );
    for (const name of [...names, "PLATFORM_CONTROL_DATABASE_URL"])
      expect(new URL(told[name]).searchParams.get("sslrootcert"), name).toBe(ca);
    expect(told.CHASE_SETS_DEV_POSTGRES_CA).toBe(ca);
    expect(told.DEPLOYMENT_ENVIRONMENT).toBe("local");
    // Streams are counted in the same place by both hosts, as in a preview.
    expect(told.REALTIME_STREAM_LIMITER).toBe("postgres");
    // It doesn't start without this one, and nobody has to add it.
    expect(told.CHASE_SETS_TRUST_FORWARDED_HEADERS).toBe("false");
    expect(told.STRIPE_PUBLISHABLE_KEY).toMatch(/^pk_/u);
  });

  it("searches by words alone without a key, as the TypeScript API does", () => {
    const given = createPlatformApiDevProcessDefinition(sandbox, { DATABASE_URL: "" });
    const told = (settings) =>
      putNativeApiInFront([given], { host: { binary, contexts: [] }, ca, sandbox, settings })[1].env
        .DISCOVERY_SEARCH_EMBEDDINGS;
    expect(told({ DISCOVERY_SEARCH_EMBEDDINGS: "enabled", VOYAGE_API_KEY: "" })).toBe("off");
    expect(told({ DISCOVERY_SEARCH_EMBEDDINGS: "enabled", VOYAGE_API_KEY: "given" })).toBe("enabled");
  });

  it("says that the business signs with no key where none is given", () => {
    const given = createPlatformApiDevProcessDefinition(sandbox, { DATABASE_URL: "" });
    const settings = { UCP_BUSINESS_SIGNING_PRIVATE_JWK: "" };
    const native = putNativeApiInFront([given], { host: { binary, contexts: [] }, ca, sandbox, settings })[1];
    expect(native.env.UCP_BUSINESS_SIGNING_PUBLIC_JWKS).toBe("[]");
    expect(native.env).not.toHaveProperty("UCP_BUSINESS_SIGNING_PRIVATE_JWK");
  });

  it("says where there is no key for Scrydex", () => {
    const given = createPlatformApiDevProcessDefinition(sandbox, { DATABASE_URL: "" });
    const told = (settings) =>
      putNativeApiInFront([given], { host: { binary, contexts: [] }, ca, sandbox, settings })[1].env
        .NATIVE_SCRYDEX_CREDENTIALS;
    expect(told({ SCRYDEX_API_KEY: "", SCRYDEX_TEAM_ID: "" })).toBe("missing");
    expect(told({ SCRYDEX_API_KEY: "given" })).toBe("missing");
    expect(told({ SCRYDEX_API_KEY: "given", SCRYDEX_TEAM_ID: "given" })).toBeUndefined();
  });

  it("asks stand-ins for the providers where it answers the whole API, whatever keys are given", () => {
    const given = createPlatformApiDevProcessDefinition(sandbox, { DATABASE_URL: "" });
    const settings = { ...readPlatformApiSettings(), EASYPOST_API_KEY: "somebody's" };
    const host = { binary, contexts: [], isWhole: true };
    const [providers, , native] = putNativeApiInFront([given], { host, ca, sandbox, settings });
    expect(Object.values(sandbox.ports)).not.toContain(providers.port);
    expect(native.env).toMatchObject(providerSettings(`http://127.0.0.1:${providers.port}`));
    const alone = putNativeApiInFront([given], { host: { ...host, isAlone: true }, ca, sandbox, settings });
    expect(alone).toEqual([providers, native]);
  });
});

describe("the stand-ins for the providers", () => {
  it("name what they were asked without an id", () => {
    expect(patternOf("/v1/payment_intents/pi_3Nabc/confirm?expand[]=x")).toBe("/v1/payment_intents/:id/confirm");
    expect(patternOf("/v2/core/accounts/acct_1")).toBe("/v2/core/accounts/:id");
    expect(patternOf("/easypost/v2/shipments/shp_12ab/buy")).toBe("/easypost/v2/shipments/:id/buy");
    expect(patternOf("//?a=1")).toBe("//");
  });

  it("refuse, and say who was asked", async () => {
    const lines = [];
    const server = createProviderStandIns((line) => lines.push(line));
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = `http://127.0.0.1:${server.address().port}`;
    const told = providerSettings(address);
    const asked = [
      `${address}/v1/customers`,
      `${told.EASYPOST_API_BASE_URL}/addresses`,
      `${told.NATIVE_TCGDEX_API_BASE_URL}/v2/en/sets`,
      `${told.NATIVE_CATALOG_PROVIDERS_BASE_URL}/provider.example/sets`,
      `${told.NATIVE_SCRYDEX_ACCOUNT_BASE_URL}/usage`,
      `${told.NATIVE_SOCIAL_LOGIN_BASE_URL}/token`,
    ];
    for (const url of asked) expect((await fetch(url, { method: "POST", body: "{}" })).status).toBe(503);
    await new Promise((resolve) => server.close(resolve));
    expect(lines).toEqual([
      "stripe was asked POST /v1/customers",
      "easypost was asked POST /easypost/v2/addresses",
      "tcgdex was asked POST /tcgdex/v2/en/sets",
      "catalog-provider was asked POST /catalog-providers/provider.example/sets",
      "scrydex was asked POST /scrydex/usage",
      "social-sign-in was asked POST /social-sign-in/token",
    ]);
  });
});
