import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { providerSettings } from "./dev-provider-stand-ins.mjs";
import { verifiedSandboxDatabaseUrl } from "./dev-system-config.mjs";
import { readEnvFile } from "./lib/env.mjs";
import { publicSigningKeys, publicSigningKeysName } from "./lib/ucp-public-signing-keys.mjs";
import { nativeApiPreviewContexts } from "./render-platform-helm-values.mjs";

// The API's native host (deployables/platform-api/native) in front of the TypeScript API of the development stack, as
// every deployed environment has it. Without CHASE_SETS_DEV_NATIVE_API the stack has the TypeScript API alone.

const repoRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
// Free in every sandbox, like the ports of the web hosts behind their ingress.
const upstreamPortOffset = 4;
const providersPortOffset = 5;

/** What the payment provider's stand-in of the TypeScript API calls its publishable key. */
const offlinePublishableKey = "pk_seed_offline";

/** Answers the API's own health. No preview names it: there the TypeScript API is asked how it is. */
const healthContext = "platform-health";

/** What the host can answer besides all that a preview's host does. The host's own tests hold this to what it has. */
export const contextsInNoPreview = [
  "agent-authorizations",
  "agent-commerce",
  "catalog-providers",
  "ebay-account-deletion",
  "ebay-sellers",
  "local-files",
  "notification-webhooks",
  healthContext,
  "seller-desk",
];

/**
 * The host to start, or undefined. CHASE_SETS_DEV_NATIVE_API lists the contexts it answers; `preview` stands for all
 * that a preview's host answers, and `all` for all that it can, with stand-ins for providers. With
 * PLATFORM_API_RELAYS=refused it answers for the API's health too, since the browser tests wait for that. With both it
 * is alone: the TypeScript API isn't started, so nothing leans on what that does beside answering either.
 */
export function resolveDevNativeApi(environment = process.env, platform = process.platform) {
  const named = (environment.CHASE_SETS_DEV_NATIVE_API ?? "")
    .split(",")
    .map((name) => name.trim())
    .filter(Boolean);
  if (named.length === 0) return undefined;
  const isWhole = named.includes("all");
  const inPreviews = Object.keys(nativeApiPreviewContexts);
  const meant = { preview: inPreviews, all: [...inPreviews, ...contextsInNoPreview] };
  const contexts = named.flatMap((name) => meant[name] ?? [name]);
  const isRefusing = environment.PLATFORM_API_RELAYS?.trim() === "refused";
  if (isRefusing) contexts.push(healthContext);
  const configured = environment.PLATFORM_API_NATIVE_BINARY?.trim();
  const built = platform === "win32" ? "chase-sets-platform-api.exe" : "chase-sets-platform-api";
  const binary = configured
    ? path.resolve(configured)
    : path.join(repoRoot, "deployables", "platform-api", "native", "target", "debug", built);
  return { binary, contexts: [...new Set(contexts)].sort(), isWhole, isAlone: isWhole && isRefusing };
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

/** The stand-ins for the providers, beside an API at this port. */
export function providerStandIns(apiPort) {
  const port = apiPort + providersPortOffset;
  return {
    name: "provider-stand-ins",
    command: process.execPath,
    args: [path.join(repoRoot, "scripts", "dev-provider-stand-ins.mjs")],
    env: { PORT: String(port) },
    port,
  };
}

/** Gives the API's port to the host and moves the TypeScript API behind it, or leaves that out. */
export function putNativeApiInFront(definitions, { host, ca, sandbox, settings }) {
  return definitions.flatMap((definition) => {
    if (definition.name !== "platform-api") return [definition];
    const upstreamPort = definition.port + upstreamPortOffset;
    // Pictures are asked for where everything else of the API is.
    const front = `http://localhost:${definition.port}`;
    const pictures = {
      CATALOG_ASSET_PUBLIC_BASE_URL: `${front}/catalog-assets`,
      MARKETPLACE_LISTING_PHOTO_PUBLIC_BASE_URL: `${front}/marketplace-listing-photos`,
    };
    const env = { ...pictures, ...settings, ...definition.env };
    const told = Object.fromEntries(Object.keys(pictures).map((name) => [name, env[name]]));
    const upstream = {
      ...definition,
      env: { ...definition.env, ...told, PORT: String(upstreamPort) },
      port: upstreamPort,
    };
    const databases = Object.entries(sandbox.contextDatabaseUrls).map(([context, url]) => [
      `DATABASE_URL_${context.toUpperCase().replaceAll("-", "_")}`,
      verifiedSandboxDatabaseUrl(url, ca),
    ]);
    // The host has to be told whether a proxy is in front. Where the API isn't, callers reach both directly.
    const given = { CHASE_SETS_TRUST_FORWARDED_HEADERS: "false", ...env };
    const providers = providerStandIns(definition.port);
    const hasScrydexKey = ["SCRYDEX_API_KEY", "SCRYDEX_TEAM_ID"].every((name) => given[name]?.trim());
    const native = {
      name: "platform-api-native",
      command: host.binary,
      args: [],
      // The settings name folders from here, as the TypeScript API is started.
      cwd: path.join("deployables", "platform-api"),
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
        // Without a key the TypeScript API searches by words alone. The host is told to, or it leaves the search.
        ...(given.VOYAGE_API_KEY?.trim() ? {} : { DISCOVERY_SEARCH_EMBEDDINGS: "off" }),
        // None, unless somebody gave the TypeScript API a key to sign with.
        [publicSigningKeysName]: publicSigningKeys(given),
        // Without a key nobody asks Scrydex. The host is told so, or it leaves the Catalog's provider pages.
        ...(hasScrydexKey ? {} : { NATIVE_SCRYDEX_CREDENTIALS: "missing" }),
        ...(host.isWhole ? providerSettings(`http://127.0.0.1:${providers.port}`) : {}),
      },
      port: definition.port,
    };
    if (!host.isWhole) return [upstream, native];
    return host.isAlone ? [providers, native] : [providers, upstream, native];
  });
}
