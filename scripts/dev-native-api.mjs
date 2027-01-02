import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { verifiedSandboxDatabaseUrl } from "./dev-system-config.mjs";
import { readEnvFile } from "./lib/env.mjs";
import { nativeApiPreviewContexts } from "./render-platform-helm-values.mjs";

// The API's native host (deployables/platform-api/native) in front of the TypeScript API of the development stack, as
// every deployed environment has it. Without CHASE_SETS_DEV_NATIVE_API the stack has the TypeScript API alone.

const repoRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
// Free in every sandbox, like the ports of the web hosts behind their ingress.
const upstreamPortOffset = 4;

/** What the payment provider's stand-in of the TypeScript API calls its publishable key. */
const offlinePublishableKey = "pk_seed_offline";

/** Answers the API's own health. No preview names it: there the TypeScript API is asked how it is. */
const healthContext = "platform-health";

/**
 * The host to start, or undefined. CHASE_SETS_DEV_NATIVE_API lists the contexts it answers; `preview` stands for all
 * that a preview's host answers. With PLATFORM_API_RELAYS=refused it answers for the API's health too, since the
 * browser tests wait for that.
 */
export function resolveDevNativeApi(environment = process.env, platform = process.platform) {
  const named = (environment.CHASE_SETS_DEV_NATIVE_API ?? "")
    .split(",")
    .map((name) => name.trim())
    .filter(Boolean);
  if (named.length === 0) return undefined;
  const contexts = named.flatMap((name) => (name === "preview" ? Object.keys(nativeApiPreviewContexts) : [name]));
  if (environment.PLATFORM_API_RELAYS?.trim() === "refused") contexts.push(healthContext);
  const configured = environment.PLATFORM_API_NATIVE_BINARY?.trim();
  const built = platform === "win32" ? "chase-sets-platform-api.exe" : "chase-sets-platform-api";
  const binary = configured
    ? path.resolve(configured)
    : path.join(repoRoot, "deployables", "platform-api", "native", "target", "debug", built);
  return { binary, contexts: [...new Set(contexts)].sort() };
}

/** Fails before anything else starts. */
export function requireDevNativeApi(host) {
  if (!host || existsSync(host.binary)) return;
  throw new Error(
    `The API's native host is not built at ${host.binary}. Build it with cargo build in deployables/platform-api/native, or name another build with PLATFORM_API_NATIVE_BINARY.`,
  );
}

/** The settings the TypeScript API reads from its own files, which the host is told too. */
export function readPlatformApiSettings(directory = path.join(repoRoot, "deployables", "platform-api")) {
  const read = (name) => readEnvFile(path.join(directory, name));
  return { ...read(".env.example"), ...read(".env.local") };
}

/** Gives the API's port to the host and moves the TypeScript API behind it. */
export function putNativeApiInFront(definitions, { host, ca, sandbox, settings }) {
  return definitions.flatMap((definition) => {
    if (definition.name !== "platform-api") return [definition];
    const upstreamPort = definition.port + upstreamPortOffset;
    const upstream = { ...definition, env: { ...definition.env, PORT: String(upstreamPort) }, port: upstreamPort };
    const databases = Object.entries(sandbox.contextDatabaseUrls).map(([context, url]) => [
      `DATABASE_URL_${context.toUpperCase().replaceAll("-", "_")}`,
      verifiedSandboxDatabaseUrl(url, ca),
    ]);
    // The host has to be told whether a proxy is in front. Where the API isn't, callers reach both directly.
    const given = { CHASE_SETS_TRUST_FORWARDED_HEADERS: "false", ...settings, ...definition.env };
    const native = {
      name: "platform-api-native",
      command: host.binary,
      args: [],
      env: {
        ...given,
        // The settings file names it without a value.
        STRIPE_PUBLISHABLE_KEY: given.STRIPE_PUBLISHABLE_KEY?.trim() || offlinePublishableKey,
        ...Object.fromEntries(databases),
        PLATFORM_CONTROL_DATABASE_URL: verifiedSandboxDatabaseUrl(sandbox.controlDatabaseUrl, ca),
        CHASE_SETS_DEV_POSTGRES_CA: ca,
        HOST: "127.0.0.1",
        HOSTS: "localhost,127.0.0.1",
        PLATFORM_API_UPSTREAM: `http://127.0.0.1:${upstreamPort}`,
        PLATFORM_API_NATIVE_CONTEXTS: host.contexts.join(","),
      },
      port: definition.port,
    };
    return [upstream, native];
  });
}
