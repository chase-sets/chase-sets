import { AsyncLocalStorage } from "node:async_hooks";
import { spawn } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { copyFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer as createHttpServer } from "node:http";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { serve, type ServerType } from "@hono/node-server";
import { createGoogleSocialLoginProvider, resolveActorFromRequest } from "@chase-sets/auth/server";
import { refreshProjectionReplaySummary, syncProjectionGroup } from "@chase-sets/bounded-context-runtime";
import { createCertificates, startTlsProxy } from "@chase-sets/event-core-postgres/managed-postgres-tls.test-support";
import { createDiscoverySearchHostPorts } from "@chase-sets/discovery/server";
import { createFakeMoneyMovementGateway } from "@chase-sets/money-movement/test-support";
import { createFakePaymentProcessorGateway } from "@chase-sets/payment-processing/test-support";
import { createPostgresPlatformControlPlane } from "@chase-sets/platform-runtime/control-plane";
import type { RealtimeStreamLimiter } from "@chase-sets/platform-runtime/realtime";
import { createRuntimeLifecycleRegistry } from "@chase-sets/platform-runtime/runtime-lifecycle";
import { createPostgresWorkSignalStore } from "@chase-sets/platform-runtime/work-signal-store";
import { publicUcpBusinessSigningKeys, type UcpBusinessSigningKeySet } from "@chase-sets/platform-runtime/ucp";
import {
  UCP_MCP_CART_REVIEW_RESOURCE_URI,
  UCP_MCP_PRODUCT_CARDS_RESOURCE_URI,
} from "@chase-sets/platform-runtime/ucp-contracts";
import { createStripeConnectMoneyMovementGateway, type StripeConnectAccountsApi } from "@chase-sets/stripe-connect";
import { createStripePaymentProcessorGateway } from "@chase-sets/stripe-payments";
import { buildPlatformApiApp, createOfferLifecycleAdmission, createPlatformApiHost } from "../../src/app";
import { CRITICAL_READ_CONSISTENCY_ROUTE_TUNING, type PlatformApiContextName } from "../../src/config";
import { closePlatformApiPools, createPlatformApiPools } from "../../src/database-pools";
import type { ParityConfig } from "./config";
import type { ContextUrls, Databases } from "./databases";
import { keys } from "./stripe";
import { embeddingWaitMs, voyageKey, type Voyage } from "./voyage";

/** The name both hosts are called by. */
export const publicHost = "api.test";

/** How long a read waits for the projections it names, on both hosts. Some routes have limits of their own. */
export const patience = { timeoutMs: 600, pollIntervalMs: 25 };

/** Where both hosts say the photos of a listing are. */
const photos = "https://photos.example.test";

/** The one company whose logins both hosts take. Nobody is sent to it. */
const google = { clientId: "parity-client", clientSecret: "offline" };

/** What the business signs with, made for each run: the TypeScript API has the key, the native host its public half. */
const signingKeys: UcpBusinessSigningKeySet = {
  current: {
    kid: "merchant-now",
    alg: "ES256",
    privateJwk: generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey.export({ format: "jwk" }),
  },
  previousPublicJwks: [
    {
      ...generateKeyPairSync("ec", { namedCurve: "P-384" }).publicKey.export({ format: "jwk" }),
      kid: "merchant-before",
    },
  ],
};
export const publicSigningKeys = publicUcpBusinessSigningKeys(signingKeys);

/** The widgets that were built. One is empty, and the third was not built at all: neither host has those two. */
const widgets = [
  { uri: UCP_MCP_PRODUCT_CARDS_RESOURCE_URI, file: "product-cards.html", html: "<p>Cards</p>" },
  { uri: UCP_MCP_CART_REVIEW_RESOURCE_URI, file: "cart-review.html", html: " \n" },
];

export type TypeScriptApi = Awaited<ReturnType<typeof startTypeScriptApi>>;

/**
 * The TypeScript API as `main.ts` composes it, on these databases, without its background work. `control`
 * is the context in whose database the control tables are, for a test that has them. `stripe` is where a
 * stand-in for Stripe listens, which it then asks as it would Stripe. `accountsApi` is which of Stripe's interfaces
 * payout accounts are kept with.
 */
export function composeTypeScriptApi(
  urls: ContextUrls,
  control?: PlatformApiContextName,
  embeddingKey?: string,
  stripe?: string,
  accountsApi?: StripeConnectAccountsApi,
) {
  const pools = createPlatformApiPools({
    runtimeProfile: "public",
    sharedDatabaseUrl: null,
    ...(urls.control ? { controlDatabaseUrl: urls.control } : {}),
    contextDatabaseUrls: urls,
    port: 6182,
  });
  const controlPool = control && pools[control];
  const controlPlane = controlPool && createPostgresPlatformControlPlane(controlPool);
  const workSignalStore = controlPool && createPostgresWorkSignalStore(controlPool);
  const runtimeLifecycle = createRuntimeLifecycleRegistry();
  const processorGateway = stripe
    ? createStripePaymentProcessorGateway({
        secretKey: keys.secret,
        publishableKey: keys.publishable,
        webhookSecret: keys.webhook,
        apiBaseUrl: stripe,
      })
    : createFakePaymentProcessorGateway();
  const delivery = { baseUrl: photos, allowLocal: false };
  const noFiles = () => Promise.reject(new Error("photos are not kept here"));
  const runtime = createPlatformApiHost({
    pools,
    runtimeLifecycle,
    controlPlane,
    workSignalStore,
    hostPorts: {
      capabilityAdministrationAuthority: { kind: "deny-all", diagnostic: "authority_absent" },
      processorGateway,
      paymentProcessorPublicConfiguration: processorGateway.getPublicConfiguration(),
      moneyMovementGateway: stripe
        ? createStripeConnectMoneyMovementGateway({
            secretKey: keys.secret,
            webhookSecret: keys.webhook,
            previousWebhookSecrets: [keys.webhookBefore],
            apiBaseUrl: stripe,
            accountsApi,
          })
        : createFakeMoneyMovementGateway(),
      listingPhotoDelivery: delivery,
      listingPhotoStorage: { getObject: noFiles, putObject: noFiles, publicDelivery: delivery },
      ...createDiscoverySearchHostPorts({ apiKey: embeddingKey, queryTimeoutMs: embeddingWaitMs }),
      socialLoginProviders: [createGoogleSocialLoginProvider(google)],
      offerLifecycleAdmission: createOfferLifecycleAdmission({
        open: process.env.CHASE_SETS_OFFER_LIFECYCLE_OPEN === "true",
        ...(urls.control ? { db: pools.control } : {}),
      }),
    },
  });
  // As the worker does, a tail without an event for the group is saved at once. What only the native
  // worker applies stays as it is.
  const sync = async (context: PlatformApiContextName, only?: readonly string[]) => {
    for (const group of runtime.projectionGroups)
      if (
        group.targetContextName === context &&
        (only?.includes(group.projectionName) ?? true) &&
        !group.subscriptionRunners.some(({ nativeHost }) => nativeHost)
      )
        await syncProjectionGroup(group, { settleIdleCheckpoints: true });
  };
  // Who watched a job has left a listener on a connection of the pools.
  const close = async () => {
    await runtimeLifecycle.stopAll();
    await closePlatformApiPools(pools);
  };
  return { pools, runtime, sync, close, controlPool, controlPlane, workSignalStore };
}

/** Where a TypeScript API that is answering listens itself. */
const answering = new AsyncLocalStorage<() => number>();
const outward = globalThis.fetch;
/**
 * What a TypeScript API asks of another context it asks of itself, under the name its caller used. Nobody
 * finds that name here, so it is led back to where the API listens.
 */
globalThis.fetch = (input, init) => {
  const own = answering.getStore();
  const url = own && URL.parse(input instanceof Request ? input.url : String(input));
  if (!url || url.host !== publicHost) return outward(input, init);
  const there = `http://127.0.0.1:${own()}${url.pathname}${url.search}`;
  return outward(input instanceof Request ? new Request(there, input) : there, init);
};

export async function startTypeScriptApi(
  urls: ContextUrls,
  handledEventsOnly: boolean,
  hasMarketplace: boolean,
  /** The context in whose database the control tables are, for a test that has them. */
  control?: PlatformApiContextName,
  projectionInlineApplyEnabled = false,
  checkoutClosed = false,
  realtimeStreamLimiter?: RealtimeStreamLimiter,
  embeddingKey?: string,
  stripe?: string,
  accountsApi?: StripeConnectAccountsApi,
) {
  const { pools, runtime, sync, close, controlPool, controlPlane, workSignalStore } = composeTypeScriptApi(
    urls,
    control,
    embeddingKey,
    stripe,
    accountsApi,
  );
  // As `main.ts` does before it takes requests.
  if (hasMarketplace) await runtime.initializeListingAuthority();
  const app = buildPlatformApiApp(runtime, {
    controlPlane,
    projectionInlineApplyEnabled,
    realtimeStreamLimiter,
    // Without one a stream does not wait between two of its reads.
    realtimeObserver: { wakeWaitEnded: () => undefined },
    ucp: { businessSigningKeys: signingKeys },
    // As `main.ts` reads them from the files.
    widgetResources: (uri) => widgets.find((one) => one.uri === uri && one.html.trim())?.html,
    workSignalStore,
    // As `main.ts` has them.
    ...(controlPool
      ? {
          getProjectionReplay: () => refreshProjectionReplaySummary(runtime),
          readinessChecks: [
            { name: "control.database", check: async () => void (await controlPool.query("SELECT 1")) },
          ],
        }
      : {}),
    checkoutClosed,
    readConsistency: { ...patience, routeTuning: CRITICAL_READ_CONSISTENCY_ROUTE_TUNING, handledEventsOnly },
    resolveActor: (request) =>
      resolveActorFromRequest(runtime.services.auth as Parameters<typeof resolveActorFromRequest>[0], request, {
        linkedPlatformAuthorizations: (
          runtime.services.identity as Readonly<{
            linkedPlatformAuthorizations: NonNullable<
              Parameters<typeof resolveActorFromRequest>[2]
            >["linkedPlatformAuthorizations"];
          }>
        ).linkedPlatformAuthorizations,
      }),
  });
  let port = 0;
  const server = await new Promise<ServerType>((resolve) => {
    const asked: typeof app.fetch = (...request) =>
      answering.run(
        () => port,
        () => app.fetch(...request),
      );
    const listening = serve({ fetch: asked, hostname: "127.0.0.1", port: 0 }, () => resolve(listening));
  });
  port = (server.address() as AddressInfo).port;
  return {
    port,
    projectionGroups: runtime.projectionGroups,
    sync,
    close: async () => {
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        if ("closeAllConnections" in server) server.closeAllConnections();
      });
      await controlPlane?.stop?.();
      await close();
    },
  };
}

export type NativeHost = Readonly<{
  port: number;
  /** Everything it has logged. */
  log: () => string;
  /** Ends it as a crash would, or asks it to stop. */
  stop: (signal: "SIGKILL" | "SIGTERM") => Promise<void>;
}>;

export type NativeHosts = Readonly<{
  start: (settings?: Readonly<Record<string, string>>) => Promise<NativeHost>;
  /** The logs of every host started so far. */
  logs: () => string;
  /** The traces, logs and metrics they have sent. Texts are readable in them. */
  exported: () => string;
  close: () => Promise<void>;
}>;

async function freePort() {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

/** Stands in for the collector. A native host traces, and stores the ids of traces, only with one. */
async function startCollector() {
  const received: Buffer[] = [];
  const server = createHttpServer((request, response) => {
    request.on("data", (chunk: Buffer) => received.push(chunk));
    request.on("end", () => response.end());
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    received: () => Buffer.concat(received).toString("utf8"),
    close: async () => {
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
    },
  };
}

/** Starts native hosts for `contexts` in front of a TypeScript API, on the native side's databases. */
export async function nativeHosts(
  config: ParityConfig,
  databases: Databases,
  upstreamPort: number,
  contexts: string,
  voyage: Voyage,
  /** As for the TypeScript API. */
  control?: PlatformApiContextName,
): Promise<NativeHosts> {
  const dir = await mkdtemp(join(tmpdir(), "platform-api-native-parity-"));
  const running = new Set<NativeHost>();
  const logs: string[] = [];
  const built = join(dir, "deployables/agent-apps/build");
  await mkdir(built, { recursive: true });
  for (const { file, html } of widgets) await writeFile(join(built, file), html);
  const certificates = await createCertificates(dir);
  const proxy = await startTlsProxy(certificates.serverA, { host: "127.0.0.1", port: Number(config.url.port) });
  // A host that is told it is in production trusts no CA of a development stack, only one where a CI runner has it.
  const ca = join(dir, "digitalocean-managed-postgres-ca.pem");
  await copyFile(certificates.caA, ca);
  const collector = await startCollector();
  const addresses = databases.nativeUrls(proxy.port, ca);
  const controlAddress = control && addresses[`DATABASE_URL_${control.replaceAll("-", "_").toUpperCase()}`];
  const start = async (settings: Readonly<Record<string, string>> = {}): Promise<NativeHost> => {
    const port = await freePort();
    const index = logs.push("") - 1;
    const child = spawn(config.binary, [], {
      // It finds the widgets from where it was started, as in the image.
      cwd: dir,
      stdio: ["ignore", "pipe", "pipe"],
      env: {
        PATH: process.env.PATH,
        PORT: String(port),
        HOSTS: publicHost,
        RUST_LOG: "info",
        DEPLOYMENT_ENVIRONMENT: "test",
        OTEL_EXPORTER_OTLP_ENDPOINT: collector.url,
        CHASE_SETS_DEV_POSTGRES_CA: ca,
        GITHUB_ACTIONS: "true",
        RUNNER_TEMP: dir,
        PLATFORM_API_UPSTREAM: `http://127.0.0.1:${upstreamPort}`,
        PLATFORM_API_NATIVE_CONTEXTS: contexts,
        MARKETPLACE_LISTING_PHOTO_PUBLIC_BASE_URL: photos,
        GOOGLE_SOCIAL_LOGIN_CLIENT_ID: google.clientId,
        // What the stand-in for the payment provider calls its own.
        STRIPE_PUBLISHABLE_KEY: "pk_seed_offline",
        CHASE_SETS_CHECKOUT_CLOSED: "false",
        DISCOVERY_SEARCH_EMBEDDINGS: "enabled",
        // It has to be told this. Others go by what the TypeScript API was told: nothing.
        ...(contexts.split(",").includes("realtime") ? { CHASE_SETS_TRUST_FORWARDED_HEADERS: "true" } : {}),
        UCP_BUSINESS_SIGNING_PUBLIC_JWKS: JSON.stringify(publicSigningKeys),
        DISCOVERY_QUERY_EMBEDDING_STAND_IN: voyage.address,
        DISCOVERY_QUERY_EMBEDDING_TIMEOUT_MS: String(embeddingWaitMs),
        VOYAGE_API_KEY: voyageKey,
        READ_CONSISTENCY_TIMEOUT_MS: String(patience.timeoutMs),
        READ_CONSISTENCY_POLL_INTERVAL_MS: String(patience.pollIntervalMs),
        ...addresses,
        ...(controlAddress ? { PLATFORM_CONTROL_DATABASE_URL: controlAddress } : {}),
        ...settings,
      },
    });
    const record = (chunk: Buffer) => {
      logs[index] += chunk.toString("utf8");
    };
    child.stdout.on("data", record);
    child.stderr.on("data", record);
    const ended = new Promise<void>((resolve) => {
      child.once("exit", () => resolve());
      child.once("error", (error) => {
        record(Buffer.from(String(error)));
        resolve();
      });
    });
    const host: NativeHost = {
      port,
      log: () => logs[index] ?? "",
      stop: async (signal) => {
        running.delete(host);
        child.kill(signal);
        await ended;
      },
    };
    running.add(host);
    const deadline = Date.now() + 20_000;
    for (;;) {
      const ready = await fetch(`http://127.0.0.1:${port}/native-host/ready`).then(
        ({ ok }) => ok,
        () => false,
      );
      if (ready) return host;
      if (Date.now() > deadline || child.exitCode !== null)
        throw new Error(`the native host did not start: ${host.log().slice(-2_000)}`);
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  };
  return {
    start,
    logs: () => logs.join("\n"),
    exported: collector.received,
    close: async () => {
      for (const host of [...running]) await host.stop("SIGKILL");
      await collector.close();
      await proxy.close();
      await rm(dir, { recursive: true, force: true });
    },
  };
}
