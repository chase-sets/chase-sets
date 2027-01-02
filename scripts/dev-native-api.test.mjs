import path from "node:path";
import { describe, expect, it } from "vitest";
import { buildPlatformChildEnvironment, createPlatformApiDevProcessDefinition } from "./dev-system-config.mjs";
import {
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
    expect(resolveDevNativeApi(named)).toEqual({ binary, contexts });
  });

  it("answers for the API's health where it may ask the TypeScript API nothing", () => {
    const named = { CHASE_SETS_DEV_NATIVE_API: "preview", PLATFORM_API_NATIVE_BINARY: binary };
    expect(resolveDevNativeApi(named).contexts).not.toContain("platform-health");
    const alone = resolveDevNativeApi({ ...named, PLATFORM_API_RELAYS: "refused" });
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
    expect(upstream.env).toEqual({ ...given.env, PORT: String(upstream.port) });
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
});
