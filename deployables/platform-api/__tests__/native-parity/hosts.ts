import { AsyncLocalStorage } from "node:async_hooks";
import { spawn } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { copyFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer as createHttpServer } from "node:http";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { serve, type ServerType } from "@hono/node-server";
import {
  createFacebookSocialLoginProvider,
  createGoogleSocialLoginProvider,
  resolveActorFromRequest,
} from "@chase-sets/auth/server";
import { refreshProjectionReplaySummary, syncProjectionGroup } from "@chase-sets/bounded-context-runtime";
import type { PostageLabelProvider, PostageProviderWebhookGateway } from "@chase-sets/postage-labels";
import { createCertificates, startTlsProxy } from "@chase-sets/event-core-postgres/managed-postgres-tls.test-support";
import { createDiscoverySearchHostPorts } from "@chase-sets/discovery/server";
import { parseCapabilityAdministrationAuthority } from "@chase-sets/identity/server";
import { createFakeMoneyMovementGateway } from "@chase-sets/money-movement/test-support";
import { createFakePaymentProcessorGateway } from "@chase-sets/payment-processing/test-support";
import {
  createNullEvidenceWindowCorrelation,
  createPostgresPlatformControlPlane,
} from "@chase-sets/platform-runtime/control-plane";
import { createTwilioMessagingWebhookGateway } from "@chase-sets/twilio-messaging";
import { createPostgresAgentGrantConsentDirectory } from "@chase-sets/platform-runtime/agent-guardrails";
import { createPostgresMcpAuditLog } from "@chase-sets/platform-runtime/mcp-audit-log";
import { createAgentGrantRateLimiter } from "@chase-sets/platform-runtime/agent-guardrails";
import { createMcpToolCallLimiterFromRealtime } from "@chase-sets/platform-runtime/mcp-tool-call-limiter";
import type { RealtimeStreamLimiter } from "@chase-sets/platform-runtime/realtime";
import { resolvePlatformInternalAuthSecret } from "@chase-sets/platform-runtime/http";
import { createRuntimeLifecycleRegistry } from "@chase-sets/platform-runtime/runtime-lifecycle";
import { createPostgresWorkSignalStore } from "@chase-sets/platform-runtime/work-signal-store";
import {
  createUcpProfileKeyResolver,
  createUcpProfileResolver,
  publicUcpBusinessSigningKeys,
  type UcpBusinessSigningKeySet,
} from "@chase-sets/platform-runtime/ucp";
import {
  UCP_MCP_CART_REVIEW_RESOURCE_URI,
  UCP_MCP_CHECKOUT_HANDOFF_RESOURCE_URI,
  UCP_MCP_PRODUCT_CARDS_RESOURCE_URI,
} from "@chase-sets/platform-runtime/ucp-contracts";
import { createStripeConnectMoneyMovementGateway, type StripeConnectAccountsApi } from "@chase-sets/stripe-connect";
import { createStripePaymentProcessorGateway } from "@chase-sets/stripe-payments";
import { buildPlatformApiApp, createOfferLifecycleAdmission, createPlatformApiHost } from "../../src/app";
import { CRITICAL_READ_CONSISTENCY_ROUTE_TUNING, type PlatformApiContextName } from "../../src/config";
import { openPlatformSupportEvidenceCanonicalizer } from "../../src/bootstrap-storage";
import { closePlatformApiPools, createPlatformApiRuntimePools } from "../../src/database-pools";
import type { CallsKept } from "./agent-call-logs";
import { askACompany, companies, isOfACompany, startCompanies } from "./companies";
import type { ParityConfig } from "./config";
import type { ContextUrls, Databases, Side } from "./databases";
import type { EbayPorts } from "./ebay-notices";
import { evidenceStorage, pictureSettings, pictureStorage } from "./pictures";
import { keys } from "./stripe";
import { embeddingWaitMs, voyageKey, type Voyage } from "./voyage";
import { emailWebhooks, startSns, twilioToken } from "./webhook-providers";

/** The name both hosts are called by. */
export const publicHost = "api.test";

/** How long a read waits for the projections it names, on both hosts. Some routes have limits of their own. */
export const patience = { timeoutMs: 600, pollIntervalMs: 25 };

/** Where both hosts say the photos of a listing are. */
const photos = "https://photos.example.test";

/** What both hosts sign with what somebody agrees to who registers. It is a secret of nobody. */
export const consentKeys = { current: "parity-consent", previous: "parity-consent-before" } as const;
const consentSettings = {
  REGISTRATION_CONSENT_SIGNING_SECRET: consentKeys.current,
  REGISTRATION_CONSENT_PREVIOUS_SIGNING_SECRETS: `other, ${consentKeys.previous} `,
};
// The TypeScript API reads them whenever it needs them.
Object.assign(process.env, consentSettings);

/** What a proxy says the public site is called. */
export const proxiedHost = "shop.example.test";
/** What a proxy says that agents called. */
export const agentsHost = "shop.example";
/** Where the TypeScript API that answers a request listens. */
const answering = new AsyncLocalStorage<number>();
const beyond = globalThis.fetch;
/**
 * One context asks another of the same API over HTTP, by the name it was called by, or by the one a proxy says.
 * Nothing has that name here, so such a request goes back to the API it comes from, of which one process runs
 * several. What it asks a company whose logins it takes is answered here.
 */
globalThis.fetch = async (input, init) => {
  const port = answering.getStore();
  const url = new URL(input instanceof Request ? input.url : input);
  if (port !== undefined && isOfACompany(url.host)) {
    const asked = new Request(input, init);
    const { status, body } = askACompany(`${url.host}${url.pathname}${url.search}`, {
      method: asked.method,
      authorization: asked.headers.get("authorization"),
      type: asked.headers.get("content-type"),
      body: await asked.text(),
    });
    return new Response(body, { status });
  }
  const isOurs = [publicHost, proxiedHost, agentsHost].includes(url.host);
  if (port === undefined || !isOurs || input instanceof Request) return beyond(input, init);
  // A page over TLS has the API ask itself over TLS too.
  url.protocol = "http:";
  url.host = `127.0.0.1:${port}`;
  return beyond(url, init);
};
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
let hasSigningKeys = true;
/** Has the TypeScript API answer as one that was given no key, which it is asked for with every document. */
export async function withoutSigningKeys(ask: () => Promise<void>) {
  hasSigningKeys = false;
  try {
    await ask();
  } finally {
    hasSigningKeys = true;
  }
}

/** The widgets that were built. One is empty, so neither host has it. */
const widgets = [
  {
    uri: UCP_MCP_PRODUCT_CARDS_RESOURCE_URI,
    file: "product-cards.html",
    html: '<meta name="chase-sets-public-origins" content="" /><p>Cards</p>',
  },
  { uri: UCP_MCP_CART_REVIEW_RESOURCE_URI, file: "cart-review.html", html: "<p>Cart</p>" },
  { uri: UCP_MCP_CHECKOUT_HANDOFF_RESOURCE_URI, file: "checkout-handoff.html", html: " \n" },
];

export type TypeScriptApi = Awaited<ReturnType<typeof startTypeScriptApi>>;

/** What the TypeScript API asks of whoever registers. The host says it by settings. */
export type Admission = NonNullable<
  NonNullable<Parameters<typeof createPlatformApiHost>[0]["hostPorts"]>["registrationAdmission"]
>;

/** What the TypeScript API asks a carrier with, and what it takes from it. */
type CarrierPorts = Readonly<{
  postageLabelProvider: PostageLabelProvider;
  postageWebhookGateway: PostageProviderWebhookGateway;
}>;

/** Whose logins are taken besides Google's, and the workspaces whose people the admin site is for. */
export type Logins = Readonly<{ facebook?: true; workspaces?: readonly string[] }>;

let drawing: ReturnType<typeof openPlatformSupportEvidenceCanonicalizer> | undefined;
/** Draws evidence as in production. It is opened once somebody sends a picture, which takes a while. */
const canonicalizer = {
  canonicalize: async (input: Parameters<Awaited<NonNullable<typeof drawing>>["canonicalize"]>[0]) =>
    (await (drawing ??= openPlatformSupportEvidenceCanonicalizer(true))).canonicalize(input),
};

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
  registrationAdmission?: Admission,
  logins: Logins = {},
  carrier?: CarrierPorts,
  ebay?: EbayPorts,
  /** Whose pictures of support cases it keeps. */
  evidence: Side = "typescript",
  /** What it is told of the secret of the connector's drill, which only staging's is. */
  drill?: string,
) {
  const runtimePools = createPlatformApiRuntimePools({
    runtimeProfile: "public",
    sharedDatabaseUrl: null,
    ...(urls.control ? { controlDatabaseUrl: urls.control } : {}),
    contextDatabaseUrls: urls,
    port: 6182,
  });
  const { pendingRegistrationLocks, pendingRegistrationLockRefusal: _, ...pools } = runtimePools;
  const controlPool = control && pools[control];
  const controlPlane = controlPool && createPostgresPlatformControlPlane(controlPool);
  const workSignalStore = controlPool && createPostgresWorkSignalStore(controlPool);
  const runtimeLifecycle = createRuntimeLifecycleRegistry();
  const evidenceWindowCorrelation = createNullEvidenceWindowCorrelation();
  const processorGateway = stripe
    ? createStripePaymentProcessorGateway({
        evidenceWindowCorrelation,
        secretKey: keys.secret,
        publishableKey: keys.publishable,
        webhookSecret: keys.webhook,
        previousWebhookSecrets: [keys.webhookBefore],
        apiBaseUrl: stripe,
      })
    : createFakePaymentProcessorGateway();
  const delivery = { baseUrl: photos, allowLocal: false };
  const runtime = createPlatformApiHost({
    pools,
    runtimeLifecycle,
    controlPlane,
    workSignalStore,
    hostPorts: {
      // As the native host is told.
      deploymentEnvironment: "test",
      capabilityAdministrationAuthority: parseCapabilityAdministrationAuthority(
        process.env.SUPPORT_EVIDENCE_CAPABILITY_ADMIN_AUTHORITY_JSON,
        {
          environment: "test",
          deploymentInstance: process.env.CHASE_SETS_DEPLOYMENT_INSTANCE,
          implementationSha: process.env.CHASE_SETS_IMPLEMENTATION_SHA,
        },
      ),
      evidenceWindowCorrelation,
      processorGateway,
      paymentProcessorPublicConfiguration: processorGateway.getPublicConfiguration(),
      providerModeObservation: {
        mode: stripe ? "test" : "unconfigured",
        paymentProcessorKind: stripe ? "stripe" : "fake",
        moneyMovementKind: stripe ? "stripe" : "fake",
        deploymentEnvironment: "test",
      },
      moneyMovementGateway: stripe
        ? createStripeConnectMoneyMovementGateway({
            evidenceWindowCorrelation,
            secretKey: keys.secret,
            webhookSecret: keys.webhook,
            previousWebhookSecrets: [keys.webhookBefore],
            apiBaseUrl: stripe,
            accountsApi,
          })
        : createFakeMoneyMovementGateway(),
      listingPhotoDelivery: delivery,
      listingPhotoStorage: { ...pictureStorage(photos), publicDelivery: delivery },
      returnIntakeEvidenceStorage: pictureStorage(),
      returnIntakeEvidenceCanonicalizer: canonicalizer,
      supportEvidenceAttachmentStorage: evidenceStorage(evidence),
      supportEvidenceCanonicalizer: canonicalizer,
      ...createDiscoverySearchHostPorts({ apiKey: embeddingKey, queryTimeoutMs: embeddingWaitMs }),
      socialLoginProviders: [
        createGoogleSocialLoginProvider(companies.google),
        ...(logins.facebook ? [createFacebookSocialLoginProvider(companies.facebook)] : []),
      ],
      ...(logins.workspaces ? { adminGoogleWorkspaceSso: { allowedHostedDomains: logins.workspaces } } : {}),
      registrationAdmission,
      stagingPersonaMagicLinkVerifierSha256: drill,
      pendingRegistrationLocks: pendingRegistrationLocks ?? undefined,
      emailWebhookGateway: emailWebhooks,
      mobileMessageWebhookGateway: createTwilioMessagingWebhookGateway({ authToken: twilioToken }),
      offerLifecycleAdmission: createOfferLifecycleAdmission({
        open: process.env.CHASE_SETS_OFFER_LIFECYCLE_OPEN === "true",
        ...(urls.control ? { db: pools.control } : {}),
      }),
      ...(carrier ? { ...carrier, addressVerificationProvider: carrier.postageLabelProvider } : {}),
      ...ebay,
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
    await closePlatformApiPools(runtimePools);
  };
  return { pools, runtime, sync, close, controlPool, controlPlane, workSignalStore };
}

export async function startTypeScriptApi(
  urls: ContextUrls,
  handledEventsOnly: boolean,
  hasMarketplace: boolean,
  /** The context in whose database the control tables are, for a test that has them. */
  control?: PlatformApiContextName,
  checkoutClosed = false,
  realtimeStreamLimiter?: RealtimeStreamLimiter,
  embeddingKey?: string,
  stripe?: string,
  accountsApi?: StripeConnectAccountsApi,
  registrationAdmission?: Admission,
  logins?: Logins,
  /** Where it keeps what agents called. */
  callsKept?: CallsKept,
  carrier?: CarrierPorts,
  /** What it has of eBay, whose notices it then takes. */
  ebay?: EbayPorts,
  evidence?: Side,
  drill?: string,
) {
  const { pools, runtime, sync, close, controlPool, controlPlane, workSignalStore } = composeTypeScriptApi(
    urls,
    control,
    embeddingKey,
    stripe,
    accountsApi,
    registrationAdmission,
    logins,
    carrier,
    ebay,
    evidence,
    drill,
  );
  // As `main.ts` does before it takes requests.
  if (hasMarketplace) await runtime.initializeListingAuthority();
  const profileResolver = urls.control ? createUcpProfileResolver({ db: pools.control }) : undefined;
  const agentGrantRateLimiter = createAgentGrantRateLimiter();
  const toolCallLimiter =
    callsKept && realtimeStreamLimiter ? createMcpToolCallLimiterFromRealtime(realtimeStreamLimiter) : undefined;
  const app = buildPlatformApiApp(runtime, {
    controlPlane,
    realtimeStreamLimiter,
    // Without one a stream does not wait between two of its reads.
    realtimeObserver: { wakeWaitEnded: () => undefined },
    ucp: {
      get businessSigningKeys() {
        return hasSigningKeys ? signingKeys : undefined;
      },
      ...(profileResolver ? { profileResolver } : {}),
      ...(callsKept && profileResolver
        ? {
            idempotencyStore: callsKept.checkoutsKept,
            signatureVerification: { keyResolver: createUcpProfileKeyResolver(profileResolver) },
            agentGrantRateLimiter,
            mcpToolCallLimiter: toolCallLimiter,
          }
        : {}),
    },
    // As `main.ts` reads them from the files.
    widgetResources: (uri) => widgets.find((one) => one.uri === uri && one.html.trim())?.html,
    workSignalStore,
    // As `main.ts` has them.
    ...(controlPool
      ? {
          agentGrantConsent: createPostgresAgentGrantConsentDirectory(controlPool),
          agentGrantActivity: createPostgresMcpAuditLog(controlPool),
          getProjectionReplay: () => refreshProjectionReplaySummary(runtime),
          readinessChecks: [
            { name: "control.database", check: async () => void (await controlPool.query("SELECT 1")) },
          ],
        }
      : {}),
    ...(callsKept && toolCallLimiter
      ? {
          mcp: {
            ...callsKept,
            toolCallLimiter,
            agentGrantRateLimiter,
          },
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
  const server = await new Promise<ServerType>((resolve) => {
    const own: Parameters<typeof serve>[0]["fetch"] = (request, env) => {
      const { port } = listening.address() as AddressInfo;
      return answering.run(port, () => app.fetch(request, env));
    };
    const listening = serve({ fetch: own, hostname: "127.0.0.1", port: 0 }, () => resolve(listening));
  });
  return {
    port: (server.address() as AddressInfo).port,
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
  /** Ends every connection to PostgreSQL, which finishes what it was told by then. */
  cut: () => void;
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
  const sns = contexts === "notification-webhooks" ? await startSns() : undefined;
  const standIn = await startCompanies();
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
        ...pictureSettings(),
        GOOGLE_SOCIAL_LOGIN_CLIENT_ID: companies.google.clientId,
        GOOGLE_SOCIAL_LOGIN_CLIENT_SECRET: companies.google.clientSecret,
        NATIVE_SOCIAL_LOGIN_BASE_URL: standIn.url,
        // What the stand-in for the payment provider calls its own.
        STRIPE_PUBLISHABLE_KEY: "pk_seed_offline",
        CHASE_SETS_CHECKOUT_CLOSED: "false",
        DISCOVERY_SEARCH_EMBEDDINGS: "enabled",
        // As the TypeScript API has it unless it is told otherwise.
        REGISTRATION_ADMISSION_MODE: "invitation",
        ...consentSettings,
        // The TypeScript API has one of its own where it is told none.
        PLATFORM_INTERNAL_AUTH_SECRET: resolvePlatformInternalAuthSecret(),
        // These have to be told this. Others go by what the TypeScript API was told: nothing.
        ...(["auth", "realtime"].some((context) => contexts.split(",").includes(context))
          ? { CHASE_SETS_TRUST_FORWARDED_HEADERS: "true" }
          : {}),
        MOBILE_MESSAGING_PROVIDER: "twilio",
        TWILIO_AUTH_TOKEN: twilioToken,
        ...(sns ? { SNS_STAND_IN_ORIGIN: sns.url } : {}),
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
      child.once("exit", (code, signal) => {
        // Nobody stopped it, so what it said last is the only trace of why.
        if (running.has(host))
          console.error(`the native host ended by itself (${signal ?? code}): ${host.log().slice(-3_000)}`);
        resolve();
      });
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
    cut: proxy.cut,
    close: async () => {
      for (const host of [...running]) await host.stop("SIGKILL");
      await collector.close();
      await standIn.close();
      await proxy.close();
      await rm(dir, { recursive: true, force: true });
    },
  };
}
