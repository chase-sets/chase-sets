import { generateKeyPairSync, randomBytes, type KeyObject } from "node:crypto";
import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { WorkerRunner } from "@chase-sets/bounded-context-module";
import {
  DEFAULT_RETENTION_SWEEP_RUNNER_INTERVAL_MS,
  RETENTION_SWEEP_RUNNER_NAME,
} from "@chase-sets/platform-runtime/retention-sweep";
import { WORK_SIGNAL_CLEANUP_RUNNER_NAME } from "@chase-sets/platform-runtime/projection-wake-scheduler";
import {
  createJobSocket,
  createWorkerRunnerLoop,
  idleHostFingerprint,
  jobHostFingerprint,
} from "@chase-sets/platform-runtime/worker";
import {
  ebayListingChecksWaitingSql,
  ebayListingLabelsWaitingSql,
  ebayListingPhotosWaitingSql,
  ebayListingStockWaitingSql,
  outboundWorkWaitingSql,
  parseChannelCredentialKeyring,
} from "@chase-sets/channels/server";
import { module as discoveryModule } from "@chase-sets/discovery";
import { createDiscoverySearchHostPorts, searchEmbeddingWaitingSql } from "@chase-sets/discovery/server";
import {
  parseSupportEvidenceCleanupBinding,
  SUPPORT_EVIDENCE_CLEANUP_RUNNER,
  type SupportEvidenceCleanupCapability,
} from "@chase-sets/platform-operations/server";
import {
  admitDiscoveryCategoryStartup,
  categoryHostEnvironment,
  categoryHostTargets,
  createNativeJobDispatch,
  DELIVERY_ADMISSION_LEASE,
  DISCOVERY_CATEGORY_HOST_ADMISSION_LEASE,
  DISCOVERY_CATEGORY_PROJECTION_BINDING,
  NOTIFICATION_DISPATCH_ADMISSION_LEASE,
  startDiscoveryCategoryHost,
  startDiscoveryCategoryNative,
} from "../src/discovery-category-host";
import {
  CATALOG_PICTURE_LIBRARY,
  CATALOG_PICTURE_MAKER,
  nativeCatalogPictures,
  nativeHostImportsCatalog,
  nativeCatalogPromotionEnvironment,
  nativeListingPictureEnvironment,
  nativePictures,
  validNativePictures,
  type NativePictures,
} from "../src/native-catalog-jobs";
import { nativeGoogleMerchant, nativeGoogleShopping, nativeVoyageAccount } from "../src/native-discovery-jobs";
import {
  durableLaneWork,
  loadNativeJobs,
  NATIVE_JOBS,
  nativeEbayEnvironment,
  type NativeEbayListings,
  nativeEbayListingVariables,
  nativeEmail,
  nativeEvidence,
  nativeEvidenceEnvironment,
  nativeJobAsksCatalogProviders,
  nativeJobDelivers,
  nativeJobFurtherContexts,
  nativeJobIncumbent,
  nativeJobSchedules,
  nativeJobSends,
  nativeJobStandsAlone,
  nativeJobVariable,
  nativeJobRunsApart,
  nativeJobWaitsForReaders,
  placeNativeJobs,
  validNativeEasyPostAccount,
  validNativeEbay,
  validNativeEmail,
  validNativeGoogleMerchant,
  validNativeEvidence,
  validNativeGoogleShopping,
  validNativeStripeAccount,
  validNativeVoyageAccount,
  type NativeEasyPostAccount,
  type NativeEbay,
  type NativeEmail,
  type NativeEvidence,
  type NativeGoogleMerchant,
  type NativeGoogleShopping,
  type NativeJobName,
  type NativeJobSchedule,
  type NativeStripeAccount,
  type NativeVoyageAccount,
} from "../src/native-jobs";
import { hostContexts, NATIVE_HOST_CONTEXTS } from "../src/native-shared-groups";
import { workerContextRegistry } from "../src/context-registry";
import { collectNotificationOutboxContextNames } from "@chase-sets/notifications/server";
import { livenessConfig } from "./channels-liveness-config";
import type { RegisteredScheduledRunnerConfig } from "./scheduled-job-test-support";

const RESTORES = "marketplace.seller-availability-restore-sweep";
const STARTS = "marketplace.seller-away-window-start-sweep";
const PUBLICATION = "marketplace.review-opportunity-publication";
const BACKFILL = "marketplace.review-opportunity-backfill";
const UNLISTED = "marketplace.unlisted-stock-work";
const DIGEST = "customer-feedback.attention-digest";
const LIABILITY = "settlement.liability-reconciliation";
const PAYOUTS = "settlement.payout-reconciliation";
const REQUESTED_PAYOUTS = "job:settlement.payout-reconciliation-jobs.lane-1";
const DEADLINES = "ordering.payment-deadline-sweep";
const LOST = "ordering.payment-dispute-lost";
const REFUNDED = "ordering.refunded-order-cancellation";
const INTERRUPTED = "ordering.interrupted-order-release";
const PAYMENTS = "payments.reconciliation";
const FUNDINGS = "payments.wallet-funding-reconciliation";
const DISPATCHER = "settlement.notification-dispatcher";
const REMATCH = "inventory.channel-sku-rematch";
const IMPORTS = "job:inventory.import-batch-jobs.lane-1";
const RECOMMENDATIONS = "job:pricing.recommendation-jobs.lane-1";
const ROUNDS = "job:pricing.repricing-evaluation-jobs.lane-1";
const UPLOADS = "job:pricing.bulk-reprice-jobs.lane-1";
const TRIALS = "job:pricing.repricing-dry-run-jobs.lane-1";
const SWEEP = "fulfillment.return-shipment-deadline-sweep";
const PURCHASES = "fulfillment.return-label-purchase-reconciliation";
const SUPPORT = "fulfillment.support-return-labels";
const VOIDS = "fulfillment.postage-label-void-reconciliation";
const LABELS = "fulfillment.channel-label-purchase-reconciliation";
const OPERATIONS = "fulfillment.postage-operation-reconciliation";
const EMBEDDING = "discovery.search-embedding-enrichment";
const MAINTENANCE = "discovery.google-shopping-maintenance";
const DIAGNOSTICS = "discovery.google-shopping-diagnostics";
const GOOGLE_LANES = [
  "job:discovery.google-shopping-full-sync-jobs.lane-1",
  "job:discovery.google-shopping-incremental-sync-jobs.lane-1",
  "job:discovery.google-shopping-diagnostics-jobs.lane-1",
] as const;
const SCOPES = "catalog.provider-scope-refresh";
const AUTHORING = "job:catalog.authoring-bulk-jobs.lane-1";
const REVIEWS = "job:catalog.source-observation-bulk-jobs.lane-1";
const MORE_REVIEWS = "job:catalog.source-observation-bulk-jobs.lane-2";
const OBSERVATIONS = "job:catalog.source-observation-integration-jobs.lane-1";
const RECOVERY = "auth.agent-grant-revocation-recovery";
const WEBHOOKS = "auth.agent-webhook-dispatcher";
const CLEANUP = "support-evidence-operation-cleanup";
const OUTBOUND = "job:channels.outbound-operations.lane-1";
const LISTING_CHECKS = "job:channels.ebay-listing-checks.lane-1";
const LISTING_LABELS = "job:channels.ebay-listing-labels.lane-1";
const LISTING_STOCK = "job:channels.ebay-listing-stock.lane-1";
const LISTING_PHOTOS = "job:channels.ebay-listing-photos.lane-1";
const SETUP_CHECKS = "channels.ebay-seller-setup-reconciliation";
const COMPARISON = "channels.ebay-listing-comparison";
const ORIGINS = "channels.ebay-card-origins";
// These find their work in Channels' own tables, which know of no parked job.
const QUESTIONS = new Map<string, string>([
  [OUTBOUND, outboundWorkWaitingSql],
  [LISTING_CHECKS, ebayListingChecksWaitingSql],
  [LISTING_LABELS, ebayListingLabelsWaitingSql],
  [LISTING_STOCK, ebayListingStockWaitingSql],
  [LISTING_PHOTOS, ebayListingPhotosWaitingSql],
]);
const EBAY_JOBS = [
  "channels.ebay-credential-refresh",
  SETUP_CHECKS,
  "channels.ebay-account-deletion-consumer",
  "channels-ebay-orders",
  OUTBOUND,
  LISTING_CHECKS,
  LISTING_LABELS,
  LISTING_STOCK,
  LISTING_PHOTOS,
  COMPARISON,
  ORIGINS,
] as const;
/** The jobs that work with the listings a seller has only as far as sellers may ask for it. */
const ON_REQUEST = [
  [LISTING_LABELS, "labels", "NATIVE_EBAY_LISTING_LABELS"],
  [LISTING_STOCK, "stock", "NATIVE_EBAY_LISTING_STOCK"],
  [LISTING_PHOTOS, "photos", "NATIVE_EBAY_LISTING_PHOTOS"],
] as const;
const EBAY = {
  application: {
    environment: "sandbox",
    clientId: "fixture-client",
    clientSecret: "SBX-fixture",
    ruName: "fixture-name",
  },
  keyring: {
    activeKeyId: "new",
    keys: new Map([
      ["old", randomBytes(32)],
      ["new", randomBytes(32)],
    ]),
  },
} as const satisfies NativeEbay;
/** A worker that has neither. */
const NO_EBAY: NativeEbay = { application: null, keyring: null };
const EASYPOST: NativeEasyPostAccount = {
  apiKey: "EZTK_fixture",
  apiBaseUrl: "https://easypost.example.test/v2",
  mode: "test",
};
const VOYAGE: NativeVoyageAccount = {
  apiKey: "pa-fixture",
  model: "voyage-4-lite",
  batchSize: 128,
  timeoutMs: 15_000,
  maxAttempts: 4,
  retryBackoffBaseMs: 500,
  retryBackoffMaxMs: 10_000,
};
const GOOGLE_SHOPPING: NativeGoogleShopping = {
  mode: "dry-run",
  maintenanceBatchSize: 100,
  refreshWindowDays: 25,
  diagnosticsBatchSize: 200,
};
const pem = (key: KeyObject, type: "pkcs8" | "pkcs1" = "pkcs8") => key.export({ type, format: "pem" }).toString();
const SIGNING = generateKeyPairSync("rsa", { modulusLength: 2_048 }).privateKey;
/** The secret of a service account that does not exist, with a key made for this run. */
const serviceAccount = (changes: Readonly<Record<string, unknown>> = {}) =>
  JSON.stringify({ client_email: "sync@fixture.test", private_key: pem(SIGNING), ...changes });
const SERVICE_ACCOUNT = serviceAccount();
const MERCHANT = {
  accountId: "123456",
  dataSourceId: "7890",
  country: "US",
  language: "en",
  feedLabel: "US",
  secretName: "GOOGLE_FIXTURE",
};
const DRY_RUN: NativeGoogleMerchant = { ...MERCHANT, reach: "dry-run", approvalReference: null };
const LIVE = {
  ...MERCHANT,
  reach: "live",
  approvalReference: "OPS-41",
  credential: SERVICE_ACCOUNT,
} as const satisfies NativeGoogleMerchant;
/** The settings of a worker that schedules all three of Discovery's jobs itself. */
const DISCOVERY_SETTINGS: RegisteredScheduledRunnerConfig = {
  ...livenessConfig,
  discoverySearchEmbeddings: { ...livenessConfig.discoverySearchEmbeddings, ...VOYAGE, rolloutValue: null },
  googleMerchant: {
    syncEnabled: true,
    dryRun: true,
    merchantAccountId: MERCHANT.accountId,
    apiDataSourceId: MERCHANT.dataSourceId,
    targetCountry: MERCHANT.country,
    contentLanguage: MERCHANT.language,
    feedLabel: MERCHANT.feedLabel,
    credentialSecretName: MERCHANT.secretName,
    productionSyncApprovalReference: null,
  },
  googleShoppingMaintenanceIntervalMs: 86_400_000,
  googleShoppingMaintenanceBatchSize: GOOGLE_SHOPPING.maintenanceBatchSize,
  googleShoppingRefreshWindowDays: GOOGLE_SHOPPING.refreshWindowDays,
  googleShoppingDiagnosticsIntervalMs: 86_400_000,
  googleShoppingDiagnosticsBatchSize: GOOGLE_SHOPPING.diagnosticsBatchSize,
};
const SES: Extract<NativeEmail, { provider: "amazon-ses" }> = {
  provider: "amazon-ses",
  region: "us-east-1",
  accessKeyId: "key_fixture",
  secretAccessKey: "secret_fixture",
  fromEmail: "Chase Sets <hello@example.test>",
  configurationSetName: "set",
  sourceArn: "arn:aws:ses:us-east-1:1:identity/example.test",
};
const SCOPE = {
  environment: "test",
  deploymentInstance: '["support-deployment-instance/v1","fixture","host"]',
  implementationSha: "0123456789abcdef0123456789abcdef01234567",
};
const declared = JSON.stringify({
  version: 1,
  environment: SCOPE.environment,
  deploymentInstance: SCOPE.deploymentInstance,
  bindingId: "fixture-binding",
  revision: 1,
  active: true,
});
const cleanupBinding = parseSupportEvidenceCleanupBinding(declared, SCOPE) as NativeEvidence["binding"];
const EVIDENCE: NativeEvidence = {
  binding: cleanupBinding,
  bucket: "fixture-evidence",
  region: "us-east-1",
  accessKeyId: "fixture-key",
  secretAccessKey: "fixture-secret",
  pathStyle: false,
};
const PICTURES: NativePictures = {
  bucket: "fixture-catalog",
  region: "us-east-1",
  accessKeyId: "fixture-key",
  secretAccessKey: "fixture-secret",
  pathStyle: false,
  publicBaseUrl: "https://assets.example.test/catalog",
};
const url = (name: string) =>
  `postgresql://cs_production_${name}:s3cret-value@private-db.example.ondigitalocean.com:25060/chase_sets_production_${name}?sslmode=verify-full&sslrootcert=/var/run/ca.crt`;
const urls = { catalog: url("catalog"), discovery: url("discovery"), control: url("control") };
const marketplace = url("marketplace");
const settlement = url("settlement");
const fulfillment = url("fulfillment");
// Every context a job here works on.
const bindings = {
  ...urls,
  marketplace,
  settlement,
  fulfillment,
  notifications: url("notifications"),
  "customer-feedback": url("customer_feedback"),
  identity: url("identity"),
  auth: url("auth"),
  payments: url("payments"),
  "platform-operations": url("platform_operations"),
  channels: url("channels"),
  inventory: url("inventory"),
  pricing: url("pricing"),
  "commercial-terms": url("commercial_terms"),
};
const build = "src-" + "a".repeat(40);
const jobs = [{ name: RESTORES, intervalMs: 60_000 }] as const;
const databasesOf = (listed: readonly NativeJobSchedule[]) =>
  Object.fromEntries(
    Object.entries(categoryHostTargets(bindings, false, [], {}, listed)).map(([name, target]) => [
      name,
      target!.database,
    ]),
  ) as Parameters<typeof jobHostFingerprint>[0]["databases"];
const databases = databasesOf(jobs);
const fingerprint = (overrides: Partial<Parameters<typeof jobHostFingerprint>[0]> = {}) =>
  jobHostFingerprint({
    build,
    job: RESTORES,
    targetContextName: "marketplace",
    intervalMs: 60_000,
    databases,
    ...overrides,
  });

const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});
async function scratch() {
  // Short, as the path of a socket below it may have no more than 107 bytes.
  const root = await mkdtemp(join(tmpdir(), "jobs-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const buildFile = join(root, "build");
  await writeFile(buildFile, build + "\n");
  return { root, buildFile };
}
/** Answers each request line on a socket; an undefined answer leaves the request open. */
async function listen(path: string, answer: (line: string) => string | Promise<string> | undefined) {
  const sockets: Socket[] = [];
  const server: Server = createServer({ allowHalfOpen: true }, (socket) => {
    sockets.push(socket);
    socket.on("error", () => {});
    let line = "";
    socket.on("data", (chunk) => (line += chunk.toString("latin1")));
    socket.once("end", () => {
      const reply = answer(line);
      if (reply instanceof Promise) void reply.then((text) => socket.end(text));
      else if (reply !== undefined) socket.end(reply);
    });
  });
  await new Promise<void>((resolve, reject) => server.once("error", reject).listen(path, resolve));
  cleanups.push(() => {
    for (const socket of sockets) socket.destroy();
    return new Promise((resolve) => server.close(resolve));
  });
}

/** What the worker makes of this reply to a job's run. */
async function answered(reply: string) {
  const path = join((await scratch()).root, "job.sock");
  await listen(path, () => reply);
  return createJobSocket(path, RESTORES).run(fingerprint(), new AbortController().signal);
}

describe("native scheduled jobs", () => {
  it("accepts every reply the host writes, whatever a job counts", async () => {
    if (process.platform === "win32") return;
    // The host's own test writes this file (whatever_a_job_counts_its_reply_is_one_the_worker_accepts).
    const replies = readFileSync(new URL("../native/src/projections/job-replies.txt", import.meta.url), "utf8");
    const lines = replies.split("\n").slice(0, -1);
    expect(lines.length).toBeGreaterThan(10);
    for (const line of lines) {
      const kind = line.startsWith("ran ") ? "ran" : line;
      await expect(answered(line + "\n"), line).resolves.toMatchObject({ kind });
    }
    await expect(answered("ran 7 7 33\n")).rejects.toThrow("invalid reply");
  });

  it("registers the jobs the host's registry serves, on the contexts each works on", () => {
    const registry = readFileSync(new URL("../native/src/projections/jobs.rs", import.meta.url), "utf8");
    const listed = [
      ...registry.matchAll(/^ {4}"((?:job:)?[a-z0-9.-]+)" => \w+::\w+, \w+(?:, (?:FURTHER|FEEDBACK|CHARGING))?;$/gmu),
    ].map((match) => match[1]);
    expect(Object.keys(NATIVE_JOBS).sort()).toEqual(listed.sort());
    expect(hostContexts(false, [], [RESTORES, STARTS])).toEqual(["marketplace"]);
    expect(hostContexts(false, [], [])).toEqual([]);
    for (const name of Object.keys(NATIVE_JOBS) as NativeJobName[]) {
      const contexts = [NATIVE_JOBS[name].targetContextName, ...nativeJobFurtherContexts(name)];
      expect(["catalog", "discovery", ...NATIVE_HOST_CONTEXTS]).toEqual(expect.arrayContaining(contexts));
      // Each is bound for it, in this order.
      const bound = contexts.filter((context) => !["catalog", "discovery"].includes(context));
      expect(hostContexts(false, [], [name]), name).toEqual(bound);
    }
    expect(nativeJobVariable(RESTORES, "INTERVAL_MS")).toBe(
      "NATIVE_JOB_MARKETPLACE_SELLER_AVAILABILITY_RESTORE_SWEEP_INTERVAL_MS",
    );
  });

  it("selects registered jobs only beside a native category host", () => {
    expect(loadNativeJobs(undefined, "off")).toEqual([]);
    expect(loadNativeJobs(" ", "off")).toEqual([]);
    expect(loadNativeJobs(` ${STARTS} , ${RESTORES}`, "native")).toEqual([STARTS, RESTORES]);
    expect(() => loadNativeJobs(RESTORES, "off")).toThrow("requires WORKER_DISCOVERY_CATEGORY_HOST=native");
    for (const value of ["sweep", "toString", `${RESTORES},${RESTORES}`, RESTORES.toUpperCase()])
      expect(() => loadNativeJobs(value, "native"), value).toThrow("registered native jobs, each once");
  });

  it("schedules a job at the interval its TypeScript runner claims, or not at all", () => {
    const intervals = {
      sellerAvailabilityRestoreSweepIntervalMs: 60_000,
      sellerAwayWindowStartSweepIntervalMs: null as number | null,
      reviewWindowSweepIntervalMs: null,
      reviewOpportunityReminderSweepIntervalMs: null,
      spendHoldSweepIntervalMs: null,
      sellerFundsReleaseIntervalMs: null,
      settlementAccountLinkageCloserIntervalMs: null,
      liabilityReconciliationIntervalMs: null,
      payoutReconciliationIntervalMs: null,
      paymentDeadlineSweepIntervalMs: null,
      lostDisputeCancellationFrom: null as string | null,
      paymentReconciliationIntervalMs: null,
      marketRollupsCloserIntervalMs: null,
      customerFeedbackAttentionDigestIntervalMs: 900_000,
      customerFeedbackAttentionTeamRecipientUserIds: ["usr_a", "usr_b"],
      supportRequestDeadlineSweepIntervalMs: null,
      supportEvidenceCleanupIntervalMs: null,
      channelsConnectorLivenessSweepIntervalMs: null,
      gmvReconciliationIntervalMs: null,
      workSignalCleanupIntervalMs: 60_000,
      googleShoppingMaintenanceIntervalMs: 86_400_000,
      googleShoppingDiagnosticsIntervalMs: null,
      catalogProviderScopeRefreshIntervalMs: null,
      discoverySearchEmbeddings: { intervalMs: 1_000 },
    };
    expect(nativeJobSchedules([RESTORES, STARTS], intervals)).toEqual([{ name: RESTORES, intervalMs: 60_000 }]);
    const at = (interval: number) =>
      nativeJobSchedules([RESTORES], { ...intervals, sellerAvailabilityRestoreSweepIntervalMs: interval });
    expect(at(1_500.9)).toEqual([{ name: RESTORES, intervalMs: 1_500 }]);
    expect(at(0.2)).toEqual([{ name: RESTORES, intervalMs: 1 }]);
    expect(at(2 ** 31 - 1)).toHaveLength(1);
    // The host would refuse its whole configuration, and every projection with it.
    expect(() => at(2 ** 31)).toThrow("sellerAvailabilityRestoreSweepIntervalMs must be at most");
    expect(nativeJobSchedules([PUBLICATION, BACKFILL], intervals)).toEqual([
      { name: PUBLICATION, intervalMs: 1_000 },
      { name: BACKFILL, intervalMs: 60_000 },
    ]);
    expect(nativeJobSchedules([DIGEST], intervals)).toEqual([
      { name: DIGEST, intervalMs: 900_000, recipients: ["usr_a", "usr_b"] },
    ]);
    expect(nativeJobSchedules([EMBEDDING, MAINTENANCE, DIAGNOSTICS], intervals)).toEqual([
      { name: EMBEDDING, intervalMs: 1_000 },
      { name: MAINTENANCE, intervalMs: 86_400_000 },
    ]);
    // Nobody cancels orders over lost disputes until it is said since when.
    const from = "2027-01-15T00:00:00.000Z";
    expect(nativeJobSchedules([LOST], intervals)).toEqual([]);
    expect(nativeJobSchedules([LOST], { ...intervals, lostDisputeCancellationFrom: from })).toEqual([
      { name: LOST, intervalMs: 300_000, from },
    ]);
    expect(nativeJobSchedules([REFUNDED, INTERRUPTED], intervals)).toEqual([
      { name: REFUNDED, intervalMs: 60_000 },
      { name: INTERRUPTED, intervalMs: 60_000 },
    ]);
    // The refresh runs in neither runtime until it is given an interval; the lane is always due.
    expect(nativeJobSchedules([SCOPES, AUTHORING], intervals)).toEqual([{ name: AUTHORING, intervalMs: 1_000 }]);
  });

  it("tells the host whom the job that addresses people is for, since when lost disputes count, and no other job", () => {
    const environment = (job: Readonly<{ name: string; recipients?: readonly string[]; from?: string }>) => {
      const listed = [{ intervalMs: 60_000, ...job }] as Parameters<typeof categoryHostTargets>[4];
      const targets = categoryHostTargets(
        {
          ...urls,
          marketplace,
          "customer-feedback": url("customer_feedback"),
          ordering: url("ordering"),
          payments: url("payments"),
        },
        false,
        [],
        {},
        listed,
      );
      const served = listed!.map((entry) => ({ ...entry, socket: "/tmp/x/job-0.sock" }));
      return categoryHostEnvironment(
        "/tmp/x/host.sock",
        targets,
        {},
        undefined,
        undefined,
        undefined,
        {},
        undefined,
        () => true,
        served,
      );
    };
    const variable = nativeJobVariable(DIGEST, "RECIPIENTS");
    expect(environment({ name: DIGEST, recipients: ["usr_b", "usr_a"] })).toHaveProperty(variable, "usr_b,usr_a");
    // Nobody is an answer: the digest is recorded without a recipient.
    expect(environment({ name: DIGEST, recipients: [] })).toHaveProperty(variable, "");
    expect(Object.keys(environment({ name: RESTORES })).filter((name) => name.endsWith("_RECIPIENTS"))).toEqual([]);
    const from = "2027-01-15T00:00:00.000Z";
    expect(environment({ name: LOST, from })).toHaveProperty(nativeJobVariable(LOST, "FROM"), from);
    expect(Object.keys(environment({ name: RESTORES })).filter((name) => name.endsWith("_FROM"))).toEqual([]);
    for (const refused of [
      { name: LOST },
      { name: LOST, from: "2027-01-15" },
      { name: RESTORES, from },
      { name: DIGEST },
      { name: DIGEST, recipients: [""] },
      { name: DIGEST, recipients: ["usr_a,usr_b"] },
      { name: RESTORES, recipients: ["usr_a"] },
    ])
      expect(() => environment(refused), JSON.stringify(refused)).toThrow("refused");
  });

  it("gives the host the Stripe account with a job that asks Stripe, and never without one", () => {
    const bound = { ...urls, marketplace, settlement, payments: url("payments"), ordering: url("ordering") };
    const environment = (name: NativeJobName, stripe?: NativeStripeAccount) => {
      const listed = [{ name, intervalMs: 60_000 }];
      return categoryHostEnvironment(
        "/tmp/x/host.sock",
        categoryHostTargets(bound, false, [], {}, listed),
        {},
        undefined,
        undefined,
        undefined,
        {},
        undefined,
        () => true,
        listed.map((job) => ({ ...job, socket: "/tmp/x/job-0.sock" })),
        stripe,
        ...([undefined, undefined, undefined, undefined, undefined, undefined, undefined] as const),
        false,
      );
    };
    const given = (env: Record<string, string>) =>
      Object.fromEntries(Object.entries(env).filter(([name]) => name.includes("STRIPE")));
    const secretKey = "sk_test_fixture";
    const apiBaseUrl = "http://localhost:4010";
    for (const name of [LIABILITY, PAYOUTS, REQUESTED_PAYOUTS, DEADLINES, PAYMENTS, FUNDINGS] as const) {
      expect(given(environment(name, { secretKey }))).toEqual({ NATIVE_STRIPE_SECRET_KEY: secretKey });
      expect(given(environment(name, { secretKey, apiBaseUrl }))).toEqual({
        NATIVE_STRIPE_SECRET_KEY: secretKey,
        NATIVE_STRIPE_API_BASE_URL: apiBaseUrl,
      });
      expect(() => environment(name)).toThrow("refused");
      expect(() => environment(name, { secretKey: "" })).toThrow("refused");
    }
    expect(given(environment(RESTORES, { secretKey, apiBaseUrl }))).toEqual({});
    // The names the host reads them by.
    const registry = readFileSync(new URL("../native/src/projections/jobs.rs", import.meta.url), "utf8");
    expect(registry).toContain('pub const STRIPE_KEY: &str = "NATIVE_STRIPE_SECRET_KEY";');
    expect(registry).toContain('pub const STRIPE_BASE: &str = "NATIVE_STRIPE_API_BASE_URL";');
    const paid = /pub const PAID: &\[&str\] = &\[([^\]]*)\];/u.exec(registry)?.[1];
    expect([...paid!.matchAll(/"([^"]+)"/gu)].map((match) => match[1])).toEqual(
      Object.entries(NATIVE_JOBS).flatMap(([name, job]) => ("asksStripe" in job ? [name] : [])),
    );
  });

  it("tells the host whether this worker holds added funds only with the jobs that work by it", () => {
    const environment = (name: NativeJobName, prepaidBalance?: boolean) => {
      const listed = [{ name, intervalMs: 300_000 }];
      const env = categoryHostEnvironment(
        "/tmp/x/host.sock",
        categoryHostTargets(
          { ...urls, settlement, payments: url("payments"), ordering: url("ordering") },
          false,
          [],
          {},
          listed,
        ),
        {},
        undefined,
        undefined,
        undefined,
        {},
        undefined,
        () => true,
        listed.map((job) => ({ ...job, socket: "/tmp/x/job-0.sock" })),
        { secretKey: "sk_test_fixture" },
        ...([undefined, undefined, undefined, undefined, undefined, undefined, undefined] as const),
        prepaidBalance,
      );
      return Object.fromEntries(Object.entries(env).filter(([key]) => key.includes("PREPAID")));
    };
    for (const name of [PAYOUTS, FUNDINGS] as const) {
      expect(environment(name, true)).toEqual({ NATIVE_PREPAID_BALANCE: "on" });
      expect(environment(name, false)).toEqual({ NATIVE_PREPAID_BALANCE: "off" });
      expect(() => environment(name)).toThrow("refused");
    }
    expect(environment(DEADLINES, true)).toEqual({});
    // The name the host reads it by, and the jobs it is read for.
    const registry = readFileSync(new URL("../native/src/projections/jobs.rs", import.meta.url), "utf8");
    expect(registry).toContain('pub const PREPAID_BALANCE: &str = "NATIVE_PREPAID_BALANCE";');
    const funded = /pub const FUNDED: &\[&str\] = &\[([^\]]*)\];/u.exec(registry)?.[1];
    expect([...funded!.matchAll(/"([^"]+)"/gu)].map((match) => match[1])).toEqual([PAYOUTS, FUNDINGS]);
    expect(Object.entries(NATIVE_JOBS).flatMap(([name, job]) => ("readsPrepaidSetting" in job ? [name] : []))).toEqual([
      PAYOUTS,
      FUNDINGS,
    ]);
  });

  it("gives the host the EasyPost account with a job that asks EasyPost, and never without one", () => {
    const environment = (name: NativeJobName, easyPost?: NativeEasyPostAccount) => {
      const listed = [{ name, intervalMs: 300_000 }];
      const env = categoryHostEnvironment(
        "/tmp/x/host.sock",
        categoryHostTargets(
          { ...urls, marketplace, fulfillment, settlement, payments: url("payments"), identity: url("identity") },
          false,
          [],
          {},
          listed,
        ),
        {},
        undefined,
        undefined,
        undefined,
        {},
        undefined,
        () => true,
        listed.map((job) => ({ ...job, socket: "/tmp/x/job-0.sock" })),
        undefined,
        undefined,
        easyPost,
      );
      return Object.fromEntries(Object.entries(env).filter(([key]) => key.includes("EASYPOST")));
    };
    const { apiKey, apiBaseUrl } = EASYPOST;
    for (const name of [SWEEP, PURCHASES, SUPPORT, VOIDS, LABELS, OPERATIONS] as const) {
      expect(environment(name, EASYPOST)).toEqual({
        NATIVE_EASYPOST_API_KEY: apiKey,
        NATIVE_EASYPOST_MODE: "test",
        NATIVE_EASYPOST_API_BASE_URL: apiBaseUrl,
      });
      expect(environment(name, { apiKey, mode: "production" })).toEqual({
        NATIVE_EASYPOST_API_KEY: apiKey,
        NATIVE_EASYPOST_MODE: "production",
      });
      expect(() => environment(name)).toThrow("refused");
      expect(() => environment(name, { ...EASYPOST, apiKey: "" })).toThrow("refused");
    }
    expect(environment(RESTORES, EASYPOST)).toEqual({});
    // The names the host reads them by.
    const registry = readFileSync(new URL("../native/src/projections/jobs.rs", import.meta.url), "utf8");
    expect(registry).toContain('pub const EASYPOST_KEY: &str = "NATIVE_EASYPOST_API_KEY";');
    expect(registry).toContain('pub const EASYPOST_MODE: &str = "NATIVE_EASYPOST_MODE";');
    expect(registry).toContain('pub const EASYPOST_BASE: &str = "NATIVE_EASYPOST_API_BASE_URL";');
    const postal = /pub const POSTAL: &\[&str\] = &\[([^\]]*)\];/u.exec(registry)?.[1];
    expect([...postal!.matchAll(/"([^"]+)"/gu)].map((match) => match[1])).toEqual(
      Object.entries(NATIVE_JOBS).flatMap(([name, job]) => ("asksEasyPost" in job ? [name] : [])),
    );
  });

  it("gives the host the Voyage account and what goes to Google with their own jobs, and never without them", () => {
    const environment = (
      name: NativeJobName,
      given: Readonly<{
        voyage?: NativeVoyageAccount;
        googleShopping?: NativeGoogleShopping;
        googleMerchant?: NativeGoogleMerchant;
      }>,
    ) => {
      const listed = [{ name, intervalMs: 60_000 }];
      const env = categoryHostEnvironment(
        "/tmp/x/host.sock",
        categoryHostTargets({ ...urls, marketplace }, false, [], {}, listed),
        {},
        undefined,
        undefined,
        undefined,
        {},
        undefined,
        () => true,
        listed.map((job) => ({ ...job, socket: "/tmp/x/job-0.sock" })),
        undefined,
        undefined,
        undefined,
        given.voyage,
        given.googleShopping,
        given.googleMerchant,
      );
      return Object.fromEntries(Object.entries(env).filter(([key]) => /^NATIVE_(?:VOYAGE|GOOGLE)/u.test(key)));
    };
    const all = { voyage: VOYAGE, googleShopping: GOOGLE_SHOPPING, googleMerchant: LIVE };
    const voyage = {
      NATIVE_VOYAGE_API_KEY: "pa-fixture",
      NATIVE_VOYAGE_MODEL: "voyage-4-lite",
      NATIVE_VOYAGE_BATCH_SIZE: "128",
      NATIVE_VOYAGE_TIMEOUT_MS: "15000",
      NATIVE_VOYAGE_MAX_ATTEMPTS: "4",
      NATIVE_VOYAGE_RETRY_BACKOFF_BASE_MS: "500",
      NATIVE_VOYAGE_RETRY_BACKOFF_MAX_MS: "10000",
    };
    const google = {
      NATIVE_GOOGLE_SHOPPING_MODE: "dry-run",
      NATIVE_GOOGLE_SHOPPING_MAINTENANCE_BATCH_SIZE: "100",
      NATIVE_GOOGLE_SHOPPING_REFRESH_WINDOW_DAYS: "25",
      NATIVE_GOOGLE_SHOPPING_DIAGNOSTICS_BATCH_SIZE: "200",
    };
    const merchant = {
      NATIVE_GOOGLE_MERCHANT_ACCOUNT_ID: "123456",
      NATIVE_GOOGLE_MERCHANT_DATA_SOURCE_ID: "7890",
      NATIVE_GOOGLE_MERCHANT_COUNTRY: "US",
      NATIVE_GOOGLE_MERCHANT_LANGUAGE: "en",
      NATIVE_GOOGLE_MERCHANT_FEED_LABEL: "US",
      NATIVE_GOOGLE_MERCHANT_SECRET_NAME: "GOOGLE_FIXTURE",
    };
    expect(environment(EMBEDDING, all)).toEqual(voyage);
    expect(() => environment(EMBEDDING, { ...all, voyage: undefined })).toThrow("refused");
    expect(() => environment(EMBEDDING, { voyage: { ...VOYAGE, apiKey: "" } })).toThrow("refused");
    for (const name of [MAINTENANCE, DIAGNOSTICS] as const) {
      expect(environment(name, all)).toEqual(google);
      expect(environment(name, { googleShopping: { ...GOOGLE_SHOPPING, mode: "live" } })).toEqual({
        ...google,
        NATIVE_GOOGLE_SHOPPING_MODE: "live",
      });
      expect(() => environment(name, { ...all, googleShopping: undefined })).toThrow("refused");
      expect(() => environment(name, { googleShopping: { ...GOOGLE_SHOPPING, refreshWindowDays: 0 } })).toThrow(
        "refused",
      );
    }
    for (const name of GOOGLE_LANES) {
      const lane = (googleMerchant: NativeGoogleMerchant | undefined) => environment(name, { ...all, googleMerchant });
      expect(lane({ reach: "off" })).toEqual({ NATIVE_GOOGLE_MERCHANT_REACH: "off" });
      // Only a live sync comes with what could change a shopper's page.
      for (const [approvalReference, given] of [
        [null, {}],
        [" ", {}],
        [" OPS-41 ", { NATIVE_GOOGLE_MERCHANT_APPROVAL_REFERENCE: "OPS-41" }],
      ] as const)
        expect(lane({ ...MERCHANT, reach: "dry-run", approvalReference })).toEqual({
          ...merchant,
          ...given,
          NATIVE_GOOGLE_MERCHANT_REACH: "dry-run",
        });
      expect(lane(LIVE)).toEqual({
        ...merchant,
        NATIVE_GOOGLE_MERCHANT_REACH: "live",
        NATIVE_GOOGLE_MERCHANT_APPROVAL_REFERENCE: "OPS-41",
        NATIVE_GOOGLE_MERCHANT_CREDENTIAL: SERVICE_ACCOUNT,
      });
      expect(() => lane(undefined)).toThrow("refused");
      expect(() => lane({ ...LIVE, approvalReference: "" })).toThrow("refused");
    }
    expect(environment(RESTORES, all)).toEqual({});
    // The names the host reads them by, in this order.
    const registry = readFileSync(new URL("../native/src/projections/jobs.rs", import.meta.url), "utf8");
    const names = (constant: string) =>
      [
        ...new RegExp(`pub const ${constant} = &?\\[([^\\]]*)\\];`, "u").exec(registry)![1]!.matchAll(/"([^"]+)"/gu),
      ].map((match) => match[1]);
    expect(names("VOYAGE: \\[&str; 7\\]")).toEqual(Object.keys(voyage));
    expect(names("GOOGLE_SHOPPING: \\[&str; 4\\]")).toEqual(Object.keys(google));
    expect(names("MERCHANT: \\[&str; 6\\]")).toEqual(Object.keys(merchant));
    for (const setting of ["REACH", "APPROVAL", "CREDENTIAL"])
      expect(registry).toMatch(
        new RegExp(`pub const MERCHANT_${setting}: &str = "NATIVE_GOOGLE_MERCHANT_${setting}(?:_REFERENCE)?";`, "u"),
      );
    const flagged = (flag: string) => Object.entries(NATIVE_JOBS).flatMap(([name, job]) => (flag in job ? [name] : []));
    expect(registry).toContain(`pub const EMBEDDING: &str = "${EMBEDDING}";`);
    expect(flagged("asksVoyage")).toEqual([EMBEDDING]);
    expect(names("QUEUING: &\\[&str\\]")).toEqual(flagged("queuesForGoogle"));
    expect(names("MERCHANDISING: &\\[&str\\]")).toEqual(flagged("asksGoogle"));
    expect(flagged("asksGoogle")).toEqual(GOOGLE_LANES);
  });

  it("gives the host each stop on asking Catalog's providers with the job that asks them, and never without it", () => {
    const environment = (name: NativeJobName, inherited: Readonly<Record<string, string>> = {}) => {
      const listed = [{ name, intervalMs: 86_400_000 }];
      const env = categoryHostEnvironment(
        "/tmp/x/host.sock",
        categoryHostTargets({ ...urls, marketplace }, false, [], {}, listed),
        inherited,
        undefined,
        undefined,
        undefined,
        {},
        undefined,
        () => true,
        listed.map((job) => ({ ...job, socket: "/tmp/x/job-0.sock" })),
      );
      return Object.fromEntries(Object.entries(env).filter(([key]) => key.startsWith("CATALOG_")));
    };
    const windows = "CATALOG_PROVIDER_SEND_WINDOW_ENABLED";
    // The names the host reads them by.
    const read = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");
    const runner =
      "../../../bounded-contexts/catalog/features/provider-scope-discovery/api/provider-scope-refresh-runner/src";
    const settings = /pub const SETTINGS: \[&str; 9\] = \[([^\]]*)\];/u.exec(read(`${runner}/rollout.rs`))![1]!;
    const stops = [...settings.matchAll(/"([^"]+)"/gu)].map((match) => match[1]!);
    expect(read(`${runner}/postgres.rs`)).toContain(`pub const WINDOWS: &str = "${windows}";`);
    // One that is not set is given as empty, since the host refuses to start without it.
    const unset = { ...Object.fromEntries(stops.map((name) => [name, ""])), [windows]: "false" };
    expect(stops).toHaveLength(9);
    expect(environment(SCOPES)).toEqual(unset);
    // One that is set is given as it is written, and nothing beside them.
    const set = Object.fromEntries(stops.map((name, at) => [name, ` Stop ${at} `]));
    expect(environment(SCOPES, { ...set, CATALOG_INTEGRATION_WORKER_MODE: "disabled" })).toEqual({ ...unset, ...set });
    const armed = { [windows]: "true", DEPLOYMENT_ENVIRONMENT: "staging" };
    expect(environment(SCOPES, armed)).toEqual({ ...unset, [windows]: "true" });
    expect(() => environment(SCOPES, { ...armed, DEPLOYMENT_ENVIRONMENT: "production" })).toThrow("requires staging");
    for (const name of [RESTORES, AUTHORING] as const) expect(environment(name, { ...set, ...armed })).toEqual({});
    expect(read("../native/src/projections/jobs.rs")).toContain(`pub const LISTING: &str = "${SCOPES}";`);
    expect(Object.keys(NATIVE_JOBS).filter((name) => nativeJobAsksCatalogProviders(name as NativeJobName))).toEqual([
      SCOPES,
    ]);
  });

  it("gives the lanes that promote each stop on that, how much they may claim and where their pictures go, and no other job", () => {
    const environment = (
      name: NativeJobName,
      inherited: Readonly<Record<string, string>> = {},
      pictures: NativePictures | undefined = PICTURES,
    ) => {
      const listed = [{ name, intervalMs: 1_000 }];
      const env = categoryHostEnvironment(
        "/tmp/x/host.sock",
        categoryHostTargets(bindings, false, [], {}, listed),
        inherited,
        undefined,
        undefined,
        undefined,
        {},
        undefined,
        () => true,
        listed.map((job) => ({ ...job, socket: "/tmp/x/job-0.sock" })),
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        pictures,
      );
      return Object.fromEntries(Object.entries(env).filter(([key]) => /^(?:CATALOG_|NATIVE_CATALOG_)/u.test(key)));
    };
    // The names the host reads them by, and the values its own tests start from.
    const read = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");
    const strings = (text: string, list: RegExp) =>
      [...list.exec(text)![1]!.matchAll(/"([^"]+)"/gu)].map((match) => match[1]!);
    const [registry, tests] = ["jobs", "tests"].map((file) => read(`../native/src/projections/${file}.rs`));
    const pictures = /const PICTURES: \[&str; 8\] = \[([^\]]*)\];/u;
    const [names, values] = [strings(registry!, pictures), strings(tests!, pictures)];
    const where = Object.fromEntries(names.map((name, at) => [name, values[at]]));
    expect([names.length, values.length]).toEqual([8, 8]);
    const crate = "../../../bounded-contexts/catalog/features/source-observations/api/bulk-review-jobs-runner/src";
    const rollout = read(`${crate}/promotion/rollout.rs`);
    // The names in the crate's own list of what stops a promotion. The file knows the stops of imports too.
    const listed = (name: string) => new RegExp(`const ${name}: [^=]+= \\[([\\s\\S]*?)\\n\\];`, "u").exec(rollout)![1]!;
    const games = [...listed("GAMES").matchAll(/"(CATALOG_INTEGRATION_[A-Z_]+)"/gu)].map((match) => match[1]!);
    const named = (entry: string) => {
      const game = /^GAMES\[(\d)\]\.1$/u.exec(entry);
      if (game) return games[Number(game[1])]!;
      const pair = /^([A-Z_]+)\[(\d)\]$/u.exec(entry);
      if (pair)
        return strings(rollout, new RegExp(`const ${pair[1]}: \\[&str; \\d\\] = \\[([^\\]]*)\\];`, "u"))[
          Number(pair[2])
        ]!;
      return (
        /^"/u.test(entry) ? entry : new RegExp(`const ${entry}: &str =\\s*("[^"]+")`, "u").exec(rollout)![1]!
      ).slice(1, -1);
    };
    const stopsOf = (list: string) =>
      listed(list)
        .split(",")
        .map((entry) => entry.trim())
        .filter(Boolean)
        .map(named);
    const stops = stopsOf("SETTINGS");
    expect(new Set(stops).size).toBe(10);
    // One that is not set is given as empty, since the host refuses to start without it.
    const unset = {
      ...Object.fromEntries(stops.map((name) => [name, ""])),
      ...where,
      NATIVE_CATALOG_PRODUCTION: "off",
      NATIVE_CATALOG_CLAIMS: "1",
      NATIVE_CATALOG_CLAIMS_PER_JOB: "1",
    };
    for (const name of [REVIEWS, MORE_REVIEWS] as const) expect(environment(name)).toEqual(unset);
    const set = Object.fromEntries(stops.map((name, at) => [name, ` Stop ${at} `]));
    expect(environment(REVIEWS, { ...set, CATALOG_INTEGRATION_WORKER_MODE: "disabled" })).toEqual({ ...unset, ...set });
    // Production is what Catalog itself takes for it.
    for (const [deployed, production] of [
      [{ DEPLOYMENT_ENVIRONMENT: " Production " }, "on"],
      [{ NODE_ENV: "production" }, "on"],
      [{ DEPLOYMENT_ENVIRONMENT: " ", NODE_ENV: "production" }, "on"],
      [{ DEPLOYMENT_ENVIRONMENT: "staging", NODE_ENV: "production" }, "off"],
    ] as const)
      expect(environment(REVIEWS, deployed)).toEqual({ ...unset, NATIVE_CATALOG_PRODUCTION: production });
    // What this worker's own lanes may claim counts the host's cards too, so both keep to the same numbers.
    for (const [given, claims] of [
      ["2", "2"],
      ["2.9", "2"],
      ["0.5", "1"],
      ["0", "1"],
      ["", "1"],
      ["many", "1"],
    ] as const) {
      const claimed = (name: string) => ({ [`SOURCE_OBSERVATION_BULK_JOB_${name}`]: given });
      const two = environment(REVIEWS, claimed("WORKFLOW_MAX_ACTIVE_CLAIMS"));
      expect(two, given).toEqual({ ...unset, NATIVE_CATALOG_CLAIMS: claims });
      const ofOne = environment(REVIEWS, claimed("MAX_ACTIVE_CLAIMS_PER_JOB"));
      expect(ofOne, given).toEqual({ ...unset, NATIVE_CATALOG_CLAIMS_PER_JOB: claims });
    }
    const endpoint = "https://objects.example.test";
    expect(environment(REVIEWS, {}, { ...PICTURES, endpoint, pathStyle: true })).toEqual({
      ...unset,
      NATIVE_CATALOG_PICTURE_PATH_STYLE: "on",
      NATIVE_CATALOG_PICTURE_ENDPOINT: endpoint,
    });
    expect(registry).toContain('pub const PICTURES_ENDPOINT: &str = "NATIVE_CATALOG_PICTURE_ENDPOINT";');
    expect(registry).toContain('pub const PROMOTES_IN_PRODUCTION: &str = "NATIVE_CATALOG_PRODUCTION";');
    expect(registry).toContain(
      'pub const CLAIMS: [&str; 2] = ["NATIVE_CATALOG_CLAIMS", "NATIVE_CATALOG_CLAIMS_PER_JOB"];',
    );
    expect(registry).toContain(`pub const PROMOTING: &str = "${REVIEWS}";`);
    expect(registry).toContain(`pub const PROMOTING_TOO: &str = "${MORE_REVIEWS}";`);
    expect(Object.entries(NATIVE_JOBS).flatMap(([name, job]) => ("promotesCatalog" in job ? [name] : []))).toEqual([
      REVIEWS,
      MORE_REVIEWS,
      OBSERVATIONS,
    ]);
    expect((Object.keys(NATIVE_JOBS) as NativeJobName[]).filter(nativeJobWaitsForReaders)).toEqual([
      REVIEWS,
      MORE_REVIEWS,
    ]);
    for (const name of [RESTORES, AUTHORING] as const) expect(environment(name, set)).toEqual({});
    expect(() => environment(REVIEWS, {}, { ...PICTURES, bucket: "" })).toThrow("refused");

    // The lane that imports is given all that, each stop on an import, and whose account it asks for.
    const more = [...new Set([...stopsOf("IMPORT_SETTINGS"), named("WORKER_MODE")])].filter(
      (name) => !stops.includes(name),
    );
    expect(more).toHaveLength(7);
    const windows = "CATALOG_PROVIDER_SEND_WINDOW_ENABLED";
    const ofImports = {
      ...unset,
      ...Object.fromEntries(more.map((name) => [name, ""])),
      [windows]: "false",
      NATIVE_CATALOG_ENVIRONMENT: "runtime",
    };
    expect(environment(OBSERVATIONS)).toEqual(ofImports);
    const further = { ...set, ...Object.fromEntries(more.map((name, at) => [name, ` Stop 1${at} `])) };
    expect(environment(OBSERVATIONS, further)).toEqual({ ...ofImports, ...further });
    for (const [deployed, name, production] of [
      [{ DEPLOYMENT_ENVIRONMENT: " staging ", NODE_ENV: "production" }, "staging", "off"],
      [{ DEPLOYMENT_ENVIRONMENT: " ", NODE_ENV: "production" }, "production", "on"],
    ] as const)
      expect(environment(OBSERVATIONS, deployed)).toEqual({
        ...ofImports,
        NATIVE_CATALOG_ENVIRONMENT: name,
        NATIVE_CATALOG_PRODUCTION: production,
      });
    expect(registry).toContain('pub const IMPORTS_FOR: &str = "NATIVE_CATALOG_ENVIRONMENT";');
    expect(registry).toContain(`pub const IMPORTING: &str = "${OBSERVATIONS}";`);
    expect(Object.entries(NATIVE_JOBS).flatMap(([name, job]) => ("importsCatalog" in job ? [name] : []))).toEqual([
      OBSERVATIONS,
    ]);
    expect(() => environment(OBSERVATIONS, { SCRYDEX_API_KEY: "fixture" })).toThrow("refused");
  });

  it("hands over the lane that imports only where the host serves all that this worker's does", () => {
    const serves = (name: string, value: string) =>
      nativeHostImportsCatalog({ [name]: value, DEPLOYMENT_ENVIRONMENT: "staging" });
    expect(nativeHostImportsCatalog({})).toBe(true);
    // It asks Scrydex nothing, and counts nothing against a send window.
    expect([serves("SCRYDEX_API_KEY", "fixture"), serves("SCRYDEX_API_KEY", " ")]).toEqual([false, true]);
    expect(serves("CATALOG_PROVIDER_SEND_WINDOW_ENABLED", "true")).toBe(false);
    // Each lane sees to the batches before its own jobs, and only one runtime may.
    const lanes = (count: string) => serves("SOURCE_OBSERVATION_INTEGRATION_JOB_LANE_COUNT", count);
    for (const one of ["1", "", "0", "-2", "none"]) expect(lanes(one), one).toBe(true);
    for (const other of ["2", "0.5"]) expect(lanes(other), other).toBe(false);
  });

  it("hands over the lane that promotes only where the host keeps pictures as this worker does", () => {
    const { pathStyle: _, ...bucket } = PICTURES;
    const s3 = { kind: "s3", ...bucket } as const;
    const all = () => true;
    expect(nativeCatalogPictures(s3, {}, all)).toEqual(PICTURES);
    const endpoint = "https://objects.example.test";
    expect(nativeCatalogPictures({ ...s3, endpoint, forcePathStyle: true }, {}, all)).toEqual({
      ...PICTURES,
      endpoint,
      pathStyle: true,
    });
    expect(
      nativeCatalogPictures({ ...s3, accessKeyId: undefined, secretAccessKey: undefined }, {}, all),
    ).toBeUndefined();
    const files = { kind: "filesystem", rootDir: "assets", publicBaseUrl: PICTURES.publicBaseUrl } as const;
    expect(nativeCatalogPictures(files, {}, all)).toBeUndefined();
    // The host counts no picture against a send window.
    const armed = { CATALOG_PROVIDER_SEND_WINDOW_ENABLED: "true", DEPLOYMENT_ENVIRONMENT: "staging" };
    expect(nativeCatalogPictures(s3, armed, all)).toBeUndefined();
    // That is about Catalog's providers. The photos of listings come from elsewhere.
    expect(nativePictures(s3, all)).toEqual(PICTURES);
    expect(nativePictures(files, all)).toBeUndefined();
    // An image without the program or the library, as a development stack's.
    for (const missing of [CATALOG_PICTURE_MAKER, CATALOG_PICTURE_LIBRARY])
      expect(nativeCatalogPictures(s3, {}, (path) => path !== missing)).toBeUndefined();
    const valid = (changes: Partial<NativePictures>) => validNativePictures({ ...PICTURES, ...changes });
    expect([valid({}), valid({ publicBaseUrl: "http://localhost:9000/catalog" })]).toEqual([true, true]);
    for (const publicBaseUrl of ["", "assets.example.test", "ftp://assets.example.test", "https://a.test/?x"])
      expect(valid({ publicBaseUrl }), publicBaseUrl).toBe(false);
    expect(valid({ region: "" })).toBe(false);
  });

  it("tells the host how to send email with a job that sends notifications, and never without one", () => {
    const further = { notifications: url("notifications"), "customer-feedback": url("customer_feedback") };
    const environment = (name: NativeJobName, email?: NativeEmail) => {
      const listed = [{ name, intervalMs: 1_000 }];
      const env = categoryHostEnvironment(
        "/tmp/x/host.sock",
        categoryHostTargets({ ...urls, marketplace, settlement, ...further }, false, [], {}, listed),
        {},
        undefined,
        undefined,
        undefined,
        {},
        undefined,
        () => true,
        listed.map((job) => ({ ...job, socket: "/tmp/x/job-0.sock" })),
        undefined,
        email,
      );
      return Object.fromEntries(Object.entries(env).filter(([key]) => /EMAIL|SES_/u.test(key)));
    };
    expect(environment(DISPATCHER, { provider: "noop" })).toEqual({ NATIVE_EMAIL_PROVIDER: "noop" });
    const given = environment(DISPATCHER, SES);
    expect(given).toEqual({
      NATIVE_EMAIL_PROVIDER: "amazon-ses",
      NATIVE_SES_REGION: SES.region,
      NATIVE_SES_ACCESS_KEY_ID: SES.accessKeyId,
      NATIVE_SES_SECRET_ACCESS_KEY: SES.secretAccessKey,
      NATIVE_SES_FROM_EMAIL: SES.fromEmail,
      NATIVE_SES_CONFIGURATION_SET: SES.configurationSetName,
      NATIVE_SES_SOURCE_ARN: SES.sourceArn,
    });
    expect(environment(RESTORES, SES)).toEqual({});
    expect(() => environment(DISPATCHER)).toThrow("refused");
    expect(() => environment(DISPATCHER, { ...SES, region: "" })).toThrow("refused");
    // The names the host reads them by.
    const registry = readFileSync(new URL("../native/src/projections/jobs.rs", import.meta.url), "utf8");
    expect(registry).toContain('pub const EMAIL_PROVIDER: &str = "NATIVE_EMAIL_PROVIDER";');
    const names = /pub const SES: \[&str; 6\] = \[([^\]]*)\];/u.exec(registry)?.[1];
    expect([...names!.matchAll(/"([^"]+)"/gu)].map((match) => match[1])).toEqual(
      Object.keys(given).filter((name) => name.startsWith("NATIVE_SES_")),
    );
  });

  it("knows a mail account the host would refuse before it is given one", () => {
    expect(validNativeEmail({ provider: "noop" })).toBe(true);
    for (const changes of [{}, { fromEmail: " hello@example.test " }])
      expect(validNativeEmail({ ...SES, ...changes }), JSON.stringify(changes)).toBe(true);
    for (const changes of [
      { region: "US-east-1" },
      { region: "us.east" },
      { accessKeyId: "" },
      { secretAccessKey: "a b" },
      { configurationSetName: "s\u00e9t" },
      { sourceArn: "arn\n" },
      { fromEmail: "hello" },
      { fromEmail: "hello@example.test\r\nBcc: x" },
    ])
      expect(validNativeEmail({ ...SES, ...changes }), JSON.stringify(changes)).toBe(false);
  });

  it("hands over email only when the host can do what this worker does", () => {
    const { provider, ...ses } = SES;
    const localCapture = { filePath: "capture.jsonl" };
    expect(nativeEmail({ provider, ses, localCapture }, { kind: "noop" })).toEqual(SES);
    expect(nativeEmail({ provider: "noop", ses, localCapture }, { kind: "noop" })).toEqual({ provider: "noop" });
    // It sends no texts, captures nothing to a file and needs every setting.
    expect(nativeEmail({ provider, ses, localCapture }, { kind: "twilio" })).toBeUndefined();
    expect(nativeEmail({ provider: "local-capture", ses, localCapture }, { kind: "noop" })).toBeUndefined();
    expect(
      nativeEmail({ provider, ses: { ...ses, sourceArn: undefined }, localCapture }, { kind: "noop" }),
    ).toBeUndefined();
  });

  it("tells the host what allows the evidence cleanup and which bucket it works on, and never without that job", () => {
    const environment = (name: NativeJobName, evidence?: NativeEvidence) => {
      const listed = [{ name, intervalMs: 300_000 }];
      const env = categoryHostEnvironment(
        "/tmp/x/host.sock",
        categoryHostTargets(bindings, false, [], {}, listed),
        {},
        undefined,
        undefined,
        undefined,
        {},
        undefined,
        () => true,
        listed.map((job) => ({ ...job, socket: "/tmp/x/job-0.sock" })),
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        evidence,
      );
      return Object.fromEntries(Object.entries(env).filter(([key]) => key.startsWith("NATIVE_EVIDENCE_")));
    };
    // The names the host reads them by, and the values its own tests start from.
    const source = (file: string) =>
      readFileSync(new URL(`../native/src/projections/${file}.rs`, import.meta.url), "utf8");
    const strings = (file: string, name: string) => {
      const body = new RegExp(`const ${name}: \\[&str; \\d\\] = \\[([^;]*)\\];`, "u").exec(source(file))?.[1];
      return [...body!.matchAll(/r#"(.*?)"#|"([^"]*)"/gu)].map(([, raw, plain]) => raw ?? plain);
    };
    const values = [...strings("tests", "BINDING"), ...strings("tests", "BUCKET")];
    const names = [...strings("jobs", "EVIDENCE_BINDING"), ...strings("jobs", "EVIDENCE_BUCKET")];
    const given = Object.fromEntries(names.map((name, i) => [name, values[i]]));
    expect([names.length, values.length]).toEqual([9, 9]);
    expect(environment(CLEANUP, EVIDENCE)).toEqual(given);
    expect(environment(CLEANUP, { ...EVIDENCE, endpoint: "http://localhost:9000", pathStyle: true })).toEqual({
      ...given,
      NATIVE_EVIDENCE_PATH_STYLE: "on",
      NATIVE_EVIDENCE_ENDPOINT: "http://localhost:9000",
    });
    expect(source("jobs")).toContain('pub const EVIDENCE_ENDPOINT: &str = "NATIVE_EVIDENCE_ENDPOINT";');
    expect(source("jobs")).toContain(`pub const DELETING: &str = "${SUPPORT_EVIDENCE_CLEANUP_RUNNER}";`);
    expect(Object.entries(NATIVE_JOBS).flatMap(([name, job]) => ("deletesEvidence" in job ? [name] : []))).toEqual([
      SUPPORT_EVIDENCE_CLEANUP_RUNNER,
    ]);
    expect(environment(RESTORES, EVIDENCE)).toEqual({});
    expect(() => environment(CLEANUP)).toThrow("refused");
    expect(() => environment(CLEANUP, { ...EVIDENCE, bucket: "" })).toThrow("refused");
  });

  it("gives the host this worker's eBay application and keyring with the jobs that work with eBay, and never without one", () => {
    const environment = (name: NativeJobName, ebay?: NativeEbay) => {
      const listed = [{ name, intervalMs: 60_000 }];
      const env = categoryHostEnvironment(
        "/tmp/x/host.sock",
        categoryHostTargets(bindings, false, [], {}, listed),
        {},
        undefined,
        undefined,
        undefined,
        {},
        undefined,
        () => true,
        listed.map((job) => ({ ...job, socket: "/tmp/x/job-0.sock" })),
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        ebay,
        undefined,
        { labels: false, stock: false, photos: false },
      );
      return Object.fromEntries(Object.entries(env).filter(([key]) => /NATIVE_EBAY_(?!LISTING_)|KEYRING/u.test(key)));
    };
    const neither = { NATIVE_EBAY_ENVIRONMENT: "off", NATIVE_CHANNELS_CREDENTIAL_KEYRING_JSON: "" };
    const application = {
      NATIVE_EBAY_ENVIRONMENT: "sandbox",
      NATIVE_EBAY_CLIENT_ID: "fixture-client",
      NATIVE_EBAY_CLIENT_SECRET: "SBX-fixture",
      NATIVE_EBAY_RUNAME: "fixture-name",
    };
    for (const name of EBAY_JOBS) {
      const { NATIVE_CHANNELS_CREDENTIAL_KEYRING_JSON: keyring, ...given } = environment(name, EBAY);
      expect(given).toEqual(application);
      // The worker's own reader has the same keys back.
      expect(parseChannelCredentialKeyring(keyring)).toEqual(EBAY.keyring);
      expect(environment(name, NO_EBAY)).toEqual(neither);
      expect(environment(name, { ...EBAY, keyring: null })).toEqual({ ...neither, ...application });
      expect(environment(name, { ...EBAY, application: null })).toEqual({
        NATIVE_EBAY_ENVIRONMENT: "off",
        NATIVE_CHANNELS_CREDENTIAL_KEYRING_JSON: keyring,
      });
      expect(() => environment(name)).toThrow("refused");
      expect(() => environment(name, { ...EBAY, application: { ...EBAY.application, ruName: " " } })).toThrow(
        "refused",
      );
    }
    expect(environment(RESTORES, EBAY)).toEqual({});
    // The names the host reads them by, and the jobs it reads them for.
    const registry = readFileSync(new URL("../native/src/projections/jobs.rs", import.meta.url), "utf8");
    const strings = (declared: string) => {
      const body = new RegExp(`pub const ${declared} = &?\\[([^\\]]*)\\];`, "u").exec(registry)?.[1];
      return [...body!.matchAll(/"([^"]+)"/gu)].map((match) => match[1]);
    };
    expect(registry).toContain('pub const EBAY_ENVIRONMENT: &str = "NATIVE_EBAY_ENVIRONMENT";');
    expect(registry).toContain('pub const EBAY_KEYRING: &str = "NATIVE_CHANNELS_CREDENTIAL_KEYRING_JSON";');
    expect(["NATIVE_EBAY_ENVIRONMENT", ...strings("EBAY: \\[&str; 3\\]")]).toEqual(Object.keys(application));
    expect(strings("SELLING: &\\[&str\\]")).toEqual(EBAY_JOBS);
    expect(Object.entries(NATIVE_JOBS).flatMap(([name, job]) => ("usesEbay" in job ? [name] : []))).toEqual(EBAY_JOBS);
  });

  it("tells the host what sellers may do with their eBay listings only with the job that works by it", () => {
    const environment = (
      name: NativeJobName,
      ebayListings?: NativeEbayListings,
      listingPictures: NativePictures | undefined = PICTURES,
    ) => {
      const listed = [{ name, intervalMs: 1_000 }];
      const env = categoryHostEnvironment(
        "/tmp/x/host.sock",
        categoryHostTargets(bindings, false, [], {}, listed),
        {},
        undefined,
        undefined,
        undefined,
        {},
        undefined,
        () => true,
        listed.map((job) => ({ ...job, socket: "/tmp/x/job-0.sock" })),
        ...([undefined, undefined, undefined, undefined, undefined, undefined, undefined] as const),
        EBAY,
        undefined,
        ebayListings,
        ...([undefined, undefined, undefined] as const),
        listingPictures,
      );
      return Object.fromEntries(Object.entries(env).filter(([key]) => /^NATIVE_(?:EBAY_)?LISTING_/u.test(key)));
    };
    const [none, every] = [
      { labels: false, stock: false, photos: false },
      { labels: true, stock: true, photos: true },
    ];
    // Photos also come with a place, while sellers may bring them.
    const place = (name: string) => (name === LISTING_PHOTOS ? nativeListingPictureEnvironment(PICTURES) : {});
    for (const [name, setting, variable] of ON_REQUEST) {
      expect(environment(name, { ...none, [setting]: true })).toEqual({ [variable]: "on", ...place(name) });
      expect(environment(name, { ...every, [setting]: false })).toEqual({ [variable]: "off" });
      expect(() => environment(name)).toThrow("refused");
    }
    expect(environment(LISTING_CHECKS, every)).toEqual({});
    // The name the host reads it by, and the one job it is read for.
    const registry = readFileSync(new URL("../native/src/projections/jobs.rs", import.meta.url), "utf8");
    const asked = [...registry.matchAll(/OnRequest \{\s*job: "([^"]+)",\s*variable: "([^"]+)",/gu)];
    const named = (name: string) => new RegExp(`pub const ${name}: &str = "([^"]+)";`, "u").exec(registry)![1]!;
    expect([
      ...asked.map(([, name, variable]) => [name, variable]),
      [named("PHOTOGRAPHING"), named("BRINGS_PHOTOS")],
    ]).toEqual(ON_REQUEST.map(([name, , variable]) => [name, variable]));
    const photos = /const PHOTOS: \[&str; 8\] = \[([^\]]*)\];/u.exec(registry)![1]!;
    const endpoint = "https://objects.example.test";
    expect([...photos.matchAll(/"([^"]+)"/gu)].map((match) => match[1]).concat(named("PHOTOS_ENDPOINT"))).toEqual(
      Object.keys(nativeListingPictureEnvironment({ ...PICTURES, endpoint })),
    );
    expect(() => environment(LISTING_PHOTOS, every, { ...PICTURES, bucket: "" })).toThrow("refused");
    expect(environment(LISTING_PHOTOS, none, { ...PICTURES, bucket: "" })).toEqual({
      NATIVE_EBAY_LISTING_PHOTOS: "off",
    });
    expect(
      Object.entries(NATIVE_JOBS).flatMap(([name, job]) =>
        "ebayListingSetting" in job
          ? [[name, job.ebayListingSetting, nativeEbayListingVariables[job.ebayListingSetting]]]
          : [],
      ),
    ).toEqual(ON_REQUEST);
  });

  it("knows an eBay application or a keyring the host would refuse before it is given one", () => {
    for (const ebay of [EBAY, NO_EBAY, { ...EBAY, keyring: null }, { ...EBAY, application: null }])
      expect(validNativeEbay(ebay)).toBe(true);
    const application = (changes: Partial<NonNullable<NativeEbay["application"]>>) =>
      validNativeEbay({ ...EBAY, application: { ...EBAY.application, ...changes } });
    expect(application({ environment: "production", clientSecret: "PRD-fixture" })).toBe(true);
    for (const changes of [
      { environment: "production" },
      { environment: "live" as never },
      { clientSecret: "PRD-fixture" },
      { clientId: "" },
      { clientId: "a\nb" },
      { ruName: "a".repeat(2_049) },
    ] as const)
      expect(application(changes), JSON.stringify(changes)).toBe(false);
    const keyring = (activeKeyId: string, keys: readonly (readonly [string, Uint8Array])[]) =>
      validNativeEbay({ ...EBAY, keyring: { activeKeyId, keys: new Map(keys) } });
    const key = randomBytes(32);
    expect(keyring("one", [["one", key]])).toBe(true);
    expect(keyring("two", [["one", key]])).toBe(false);
    expect(keyring("one", [["one", key.subarray(1)]])).toBe(false);
    expect(keyring("one", [])).toBe(false);
    // As many keys as a keyring may have, and one more.
    const many = (count: number) => Array.from({ length: count }, (_, i) => [`key-${i}`, key] as const);
    expect(keyring("key-0", many(32))).toBe(true);
    expect(keyring("key-0", many(33))).toBe(false);
  });

  it("knows a bucket the host would refuse before it is given one", () => {
    const valid = (changes: Partial<NativeEvidence>) => validNativeEvidence({ ...EVIDENCE, ...changes });
    for (const endpoint of [
      undefined,
      "https://nyc3.digitaloceanspaces.com",
      "https://objects.example.test:8443/",
      "http://127.0.0.1:9000",
      "http://[::1]:9000",
      "http://localhost:9000",
    ])
      expect(valid({ endpoint }), endpoint).toBe(true);
    for (const changes of [
      ...[
        "",
        "http://nyc3.digitaloceanspaces.com",
        "http://127.0.0.2:9000",
        "https://user@nyc3.digitaloceanspaces.com",
        "https://nyc3.digitaloceanspaces.com/other",
        "https://nyc3.digitaloceanspaces.com?x",
        "nyc3.digitaloceanspaces.com",
      ].map((endpoint) => ({ endpoint })),
      ...["ab", "b".repeat(64), "dotted.bucket", "Upper-case", "-edge", "edge-", "bucket/other"].map((bucket) => ({
        bucket,
      })),
      { region: "" },
      { region: "example.test/" },
      { accessKeyId: "" },
      { accessKeyId: "a key" },
      { secretAccessKey: "" },
      { secretAccessKey: "a\nb" },
    ])
      expect(valid(changes), JSON.stringify(changes)).toBe(false);
  });

  it("hands over the evidence cleanup only while this worker may run it, on a bucket it was given the keys of", () => {
    const storage = { deleteKeys: vi.fn(), verifyPrivate: vi.fn() };
    const cleanup: SupportEvidenceCleanupCapability = { kind: "available", binding: cleanupBinding, storage };
    const { bucket, region, accessKeyId, secretAccessKey } = EVIDENCE;
    const publicBaseUrl = "https://files.example.test";
    const s3 = { kind: "s3", bucket, region, accessKeyId, secretAccessKey, publicBaseUrl } as const;
    expect(nativeEvidence(cleanup, s3)).toEqual(EVIDENCE);
    expect(nativeEvidence(cleanup, { ...s3, endpoint: "https://objects.example.test", forcePathStyle: true })).toEqual({
      ...EVIDENCE,
      endpoint: "https://objects.example.test",
      pathStyle: true,
    });
    expect(nativeEvidence({ kind: "not-mounted" }, s3)).toBeUndefined();
    expect(nativeEvidence(cleanup, { ...s3, accessKeyId: undefined, secretAccessKey: undefined })).toBeUndefined();
    expect(nativeEvidence(cleanup, { kind: "filesystem", rootDir: "evidence", publicBaseUrl })).toBeUndefined();
    // The host reads back the binding this worker has.
    const env = nativeEvidenceEnvironment(EVIDENCE);
    expect(
      parseSupportEvidenceCleanupBinding(env.NATIVE_EVIDENCE_BINDING_JSON, {
        environment: env.NATIVE_EVIDENCE_ENVIRONMENT!,
        deploymentInstance: env.NATIVE_EVIDENCE_INSTANCE,
        implementationSha: env.NATIVE_EVIDENCE_IMPLEMENTATION,
      }),
    ).toEqual(cleanupBinding);
  });

  it("registers a dispatcher for exactly the contexts whose outbox the worker dispatches", () => {
    const outboxes = collectNotificationOutboxContextNames(workerContextRegistry);
    const sending = (Object.keys(NATIVE_JOBS) as NativeJobName[]).filter(nativeJobSends);
    expect(sending.sort()).toEqual([...outboxes].map((name) => `${name}.notification-dispatcher`).sort());
    for (const name of sending) expect(name).toBe(`${NATIVE_JOBS[name].targetContextName}.notification-dispatcher`);
  });

  it("knows a Stripe account the host would refuse before it is given one", () => {
    const key = "sk_test_fixture";
    for (const apiBaseUrl of [
      undefined,
      "https://api.stripe.com",
      "https://stripe.example.test:8443/",
      "http://localhost:4010",
      "http://127.0.0.1:4010",
      "http://[::1]:4010",
    ])
      expect(validNativeStripeAccount({ secretKey: key, apiBaseUrl }), apiBaseUrl).toBe(true);
    for (const apiBaseUrl of [
      "",
      "stripe",
      "http://stripe.example.test",
      "https://stripe.example.test/v1",
      "https://stripe.example.test?a=b",
      "https://stripe.example.test/?",
      "https://stripe.example.test/#",
      "https://user@stripe.example.test",
      "ftp://localhost",
    ])
      expect(validNativeStripeAccount({ secretKey: key, apiBaseUrl }), apiBaseUrl).toBe(false);
    for (const secretKey of ["", "sk test", "sk:test", "sk\n", "sk\u00e9"])
      expect(validNativeStripeAccount({ secretKey }), secretKey).toBe(false);
  });

  it("knows an EasyPost account the host would refuse before it is given one", () => {
    const valid = (changes: Partial<NativeEasyPostAccount>) => validNativeEasyPostAccount({ ...EASYPOST, ...changes });
    for (const apiBaseUrl of [
      undefined,
      "https://api.easypost.com/v2",
      "https://api.easypost.com/v2/",
      "https://easypost.example.test:8443",
      "http://localhost:4010/v2",
      "http://127.0.0.1:4010",
      "http://[::1]:4010/v2",
    ])
      expect(valid({ apiBaseUrl }), apiBaseUrl).toBe(true);
    for (const apiBaseUrl of [
      "",
      "api.easypost.com/v2",
      "http://api.easypost.com/v2",
      "http://localhost.example.test/v2",
      "https://user@api.easypost.com/v2",
      "https://:word@api.easypost.com/v2",
      "https://api.easypost.com/v2?a=b",
      "https://api.easypost.com/v2?",
      "https://api.easypost.com/v2#a",
      "https://api.easypost.com/v2#",
      "file:///etc/hosts",
    ])
      expect(valid({ apiBaseUrl }), apiBaseUrl).toBe(false);
    for (const apiKey of ["", "a key", "a:key", "key\n", "k\u00e9y"]) expect(valid({ apiKey }), apiKey).toBe(false);
  });

  it("knows a Voyage account the host would refuse before it is given one", () => {
    const valid = (changes: Partial<NativeVoyageAccount>) => validNativeVoyageAccount({ ...VOYAGE, ...changes });
    expect(valid({})).toBe(true);
    for (const apiKey of ["", "a key", "key\n", "k\u00e9y"]) expect(valid({ apiKey }), apiKey).toBe(false);
    for (const model of ["", "a model", "voyage/4", "m".repeat(97)]) expect(valid({ model }), model).toBe(false);
    for (const setting of [
      "batchSize",
      "timeoutMs",
      "maxAttempts",
      "retryBackoffBaseMs",
      "retryBackoffMaxMs",
    ] as const) {
      expect(valid({ [setting]: 1 }), setting).toBe(true);
      for (const value of [0, -1, 1.5, Number.NaN, 2 ** 31])
        expect(valid({ [setting]: value }), `${setting} ${value}`).toBe(false);
    }
    // A batch Voyage takes, and a request that ends within a pass.
    expect([valid({ batchSize: 1_000 }), valid({ batchSize: 1_001 })]).toEqual([true, false]);
    expect([valid({ timeoutMs: 45_000 }), valid({ timeoutMs: 45_001 })]).toEqual([true, false]);
  });

  it("knows what the host would not queue for Google before it is told to", () => {
    const valid = (changes: Partial<NativeGoogleShopping>) =>
      validNativeGoogleShopping({ ...GOOGLE_SHOPPING, ...changes });
    for (const mode of ["dry-run", "live"] as const) expect(valid({ mode }), mode).toBe(true);
    for (const setting of ["maintenanceBatchSize", "refreshWindowDays", "diagnosticsBatchSize"] as const) {
      for (const value of [0.5, 1, 1e21]) expect(valid({ [setting]: value }), `${setting} ${value}`).toBe(true);
      for (const value of [0, -1, Number.NaN, Number.POSITIVE_INFINITY])
        expect(valid({ [setting]: value }), `${setting} ${value}`).toBe(false);
    }
  });

  it("knows a merchant account the host would refuse before it is given one", () => {
    expect(validNativeGoogleMerchant({ reach: "off" })).toBe(true);
    for (const merchant of [DRY_RUN, LIVE]) {
      const valid = (changes: Partial<NativeGoogleMerchant>) =>
        validNativeGoogleMerchant({ ...merchant, ...changes } as NativeGoogleMerchant);
      expect(valid({}), merchant.reach).toBe(true);
      // A right and a wrong value of each setting the worker's own configuration checks.
      for (const [setting, right, wrong] of [
        ["accountId", ["9"], ["", "12/34"]],
        ["dataSourceId", ["a_1-b"], ["", "a b"]],
        ["country", ["CA"], ["", "us", "USA"]],
        ["language", ["de", "en-US"], ["", "EN", "eng", "en-us"]],
        ["feedLabel", ["US-2"], ["", "U S"]],
        ["secretName", ["ANOTHER_CREDENTIAL"], [""]],
        ["approvalReference", [" LAUNCH-2026 "], ["OPS-4", "tbd", "Placeholder", " launch-000 "]],
      ] as const) {
        for (const value of right) expect(valid({ [setting]: value }), `${setting} ${value}`).toBe(true);
        for (const value of wrong) expect(valid({ [setting]: value }), `${setting} ${value}`).toBe(false);
      }
      // Only a dry run goes without an approval.
      for (const approvalReference of ["", " "])
        expect(valid({ approvalReference }), merchant.reach).toBe(merchant.reach === "dry-run");
    }

    const signsIn = (credential: string) => validNativeGoogleMerchant({ ...LIVE, credential });
    for (const [why, credential] of [
      ["line ends written out", serviceAccount({ private_key: pem(SIGNING).replaceAll("\n", "\\n") })],
      ["no address to sign in at", serviceAccount({ token_uri: " " })],
      ["Google's own", serviceAccount({ token_uri: "https://oauth2.googleapis.com/token" })],
      ["a stand-in on this machine", serviceAccount({ token_uri: "http://127.0.0.1:1/token" })],
    ] as const)
      expect(signsIn(credential), why).toBe(true);
    for (const [why, credential] of [
      ["nothing", " "],
      ["no JSON", pem(SIGNING)],
      ["no account", "{}"],
      ["nobody's", serviceAccount({ client_email: " " })],
      ["no key", serviceAccount({ private_key: "" })],
      ["half a key", serviceAccount({ private_key: pem(SIGNING).slice(0, 400) })],
      [
        "a key of a size the host does not read",
        serviceAccount({ private_key: pem(generateKeyPairSync("rsa", { modulusLength: 2_560 }).privateKey) }),
      ],
      [
        "another kind of key",
        serviceAccount({ private_key: pem(generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey) }),
      ],
      // This worker would sign with it; the host reads the one form Google hands out.
      ["another form of key", serviceAccount({ private_key: pem(SIGNING, "pkcs1") })],
      ["an address in the clear", serviceAccount({ token_uri: "http://google.example.test/token" })],
    ] as const)
      expect(signsIn(credential), why).toBe(false);
  });

  it("runs exactly the jobs that are long or wait on another server beside the host's other passes", () => {
    const apart = (Object.keys(NATIVE_JOBS) as NativeJobName[]).filter(nativeJobRunsApart);
    expect(apart.filter((name) => !nativeJobSends(name))).toEqual([
      // A page of a seller's stock, each item listed and put on sale by itself.
      UNLISTED,
      // Asks Stripe about each unsettled payout. The other job that asks Stripe asks it once.
      PAYOUTS,
      // As many of the payouts somebody asked about as fit in its seconds.
      REQUESTED_PAYOUTS,
      // Up to 100 overdue orders a pass, each of which waits on Stripe.
      DEADLINES,
      // Up to 100 orders each, every one of which waits on Payments' database.
      LOST,
      REFUNDED,
      // As many of up to 100 stopped confirms as fit in its seconds.
      INTERRUPTED,
      // Up to 50 waiting refunds of cancelled orders and 50 of support requests.
      "payments.refund-decisions",
      // Likewise up to 100 payments, creations or refunds each, and up to 100 wallet fundings.
      PAYMENTS,
      FUNDINGS,
      // Pricing's, each of which can go through every product.
      "pricing.market-rollups-closer",
      "pricing.repricing-drift-sweep",
      "pricing.repricing-activity-digest",
      "pricing.forecast-grading",
      "pricing.market-estimates-closer",
      "pricing.demand-curve-closer",
      // As many of a seller's listings as fit in its seconds.
      RECOMMENDATIONS,
      // Every seller's listings of one product.
      ROUNDS,
      // As many rows of a seller's upload as fit in its seconds.
      UPLOADS,
      // As many products of a seller's dry run.
      TRIALS,
      CLEANUP,
      SWEEP,
      PURCHASES,
      SUPPORT,
      VOIDS,
      LABELS,
      OPERATIONS,
      // Up to 20 seconds of a carrier's events, one at a time.
      "fulfillment.carrier-event-retry",
      EMBEDDING,
      // Each can ask Google about every row of the feed.
      ...GOOGLE_LANES,
      // Channels', each of which goes through many sellers' connections.
      "channels-tcgplayer-orders",
      "channels-live-export-snapshots",
      "channels-drift-reconciliation",
      ...EBAY_JOBS,
      // Up to 50 of a seller's cards a pass.
      REMATCH,
      // Up to 20 seconds of lapsed holds, one at a time.
      "inventory.checkout-hold-expiry",
      // As many rows of a seller's file as fit in its seconds.
      IMPORTS,
      // Asks up to seven providers for their whole lists.
      SCOPES,
      // As many items as fit in their seconds.
      "catalog.product-measure-sweep",
      "catalog.display-identity-recompute",
      // Up to a minute of an operator's queued changes.
      AUTHORING,
      // Likewise, and it asks providers for pictures.
      REVIEWS,
      MORE_REVIEWS,
      // As many of an import's records as fit in its seconds, for each of which a provider is asked.
      OBSERVATIONS,
      // Up to ten seconds of what the outbox no longer keeps.
      "catalog.realtime-outbox-cleanup",
      "discovery.realtime-outbox-cleanup",
      "marketplace.realtime-outbox-cleanup",
      "platform-operations.realtime-outbox-cleanup",
      "pricing.realtime-outbox-cleanup",
      WEBHOOKS,
      // Up to twenty seconds of sign-ins that ended while Marketplace could not be asked.
      "auth.session-closure-recovery",
    ]);
    expect(apart.filter(nativeJobSends)).toHaveLength(10);
  });

  it("lets exactly the dispatchers of mail and webhooks deliver, all of which run apart", () => {
    const names = Object.keys(NATIVE_JOBS) as NativeJobName[];
    const delivering = names.filter(nativeJobDelivers);
    expect(delivering).toEqual(names.filter((name) => nativeJobSends(name) || name === WEBHOOKS));
    expect(delivering).toHaveLength(11);
    expect(delivering.every(nativeJobRunsApart)).toBe(true);
  });

  it("takes each job's interval from where its context's own schedule does", () => {
    const contexts = new URL("../../../bounded-contexts/", import.meta.url);
    // The worker's own, which no context schedules.
    const {
      [RETENTION_SWEEP_RUNNER_NAME]: retention,
      "durable-jobs.retention": durableJobs,
      [WORK_SIGNAL_CLEANUP_RUNNER_NAME]: workSignals,
      ...owned
    } = NATIVE_JOBS;
    expect(retention.intervalMs).toBe(DEFAULT_RETENTION_SWEEP_RUNNER_INTERVAL_MS);
    expect(durableJobs.intervalMs).toBe(60 * 60 * 1000);
    expect(workSignals.intervalKey).toBe("workSignalCleanupIntervalMs");
    expect(readFileSync(new URL("../src/main.ts", import.meta.url), "utf8")).toContain(
      `intervalMs: config.${workSignals.intervalKey},`,
    );
    for (const [name, job] of Object.entries(owned)) {
      // The worker polls a dispatcher; no context schedules it.
      if (nativeJobSends(name as NativeJobName)) continue;
      // The platform API does this work on a timer of its own (native-realtime-outbox-cleanup.test.ts).
      if (nativeJobStandsAlone(name)) continue;
      // Auth has the recovery, whose work waits in Identity.
      const owner = name === RECOVERY ? "auth" : job.targetContextName;
      const context = JSON.parse(readFileSync(new URL(`${owner}/context.json`, contexts), "utf8")) as Readonly<{
        scheduledJobs: readonly Readonly<{ id: string; schedule: unknown }>[];
      }>;
      const [, workflow, lane] = /^job:(.+)\.lane-([1-9]\d*)$/u.exec(name) ?? [];
      const scheduled = context.scheduledJobs.find(({ id }) => id === (workflow ?? name));
      if (workflow) {
        // One lane of durable work: its workflow has that many, or as many as a setting says.
        const { laneCount } = scheduled?.schedule as Readonly<{ laneCount: number | string }>;
        expect(typeof laneCount === "string" || Number(lane) <= laneCount, name).toBe(true);
        expect(scheduled, name).toMatchObject({
          schedule: { kind: "durable" },
          lockScope: `job:job:${workflow}.lane-{lane}`,
        });
        expect(job, name).toMatchObject({ intervalMs: 1_000, long: true });
        const question = QUESTIONS.get(name) ?? expect.stringContaining(`'parked:${name}'`);
        expect(job, name).toHaveProperty("pendingSql", question);
        expect(nativeJobIncumbent(name)).toBe(name);
        continue;
      }
      if (name === RECOVERY || name === WEBHOOKS || name === SETUP_CHECKS) {
        // Polled as well.
        expect(scheduled?.schedule, name).toEqual({ kind: "dispatch" });
        expect(job, name).toHaveProperty("intervalMs", name === SETUP_CHECKS ? 5_000 : 1_000);
        expect(nativeJobIncumbent(name)).toBe(name);
        continue;
      }
      if ("lane" in job) {
        // The one lane of durable work the host's runner stands in for.
        expect(scheduled, name).toMatchObject({
          schedule: { kind: "durable", laneCount: 1 },
          lockScope: `job:${nativeJobIncumbent(name).replace(/1$/u, "{lane}")}`,
        });
        continue;
      }
      expect(nativeJobIncumbent(name)).toBe(name);
      expect(scheduled?.schedule, name).toEqual(
        "intervalMs" in job
          ? { kind: "interval", intervalMs: job.intervalMs }
          : { kind: "configured-interval", configKey: job.intervalKey },
      );
    }
    expect(nativeJobIncumbent(REMATCH)).toBe("job:inventory.channel-sku-rematch.lane-1");
  });

  it("asks a frequent job's own question before it takes the host", () => {
    const flat = (text: string | undefined) => text?.replace(/\s+/gu, " ");
    const statement = (runner: string, name: string) =>
      flat(
        new RegExp(`const ${name}: &str = "([^"]+)";`, "u").exec(
          readFileSync(
            new URL(`../../../bounded-contexts/marketplace/features/${runner}/src/postgres.rs`, import.meta.url),
            "utf8",
          ),
        )?.[1],
      );
    const pending = statement(
      "reviews/integrations/opportunity-publication/review-opportunity-publication-runner",
      "PENDING",
    );
    expect(pending).toMatch(/ LIMIT \$1$/u);
    expect(NATIVE_JOBS[PUBLICATION].pendingSql).toBe(pending?.replace(/\$1$/u, "1"));
    const candidate = statement("offers/integrations/managed-work-runner", "CANDIDATE");
    expect(NATIVE_JOBS["marketplace.managed-offer-work"].pendingSql).toBe(
      candidate
        ?.replace(/^SELECT .* FROM /u, "SELECT 1 FROM ")
        .replace("$1::text::timestamptz", "now()")
        .replace(/ ORDER BY .* LIMIT /u, " LIMIT "),
    );
    const reviews = statement("unlisted-stock/api/unlisted-stock-runner", "DUE");
    expect(NATIVE_JOBS[UNLISTED].pendingSql).toBe(
      reviews?.replace(/^SELECT .* FROM /u, "SELECT 1 FROM ").replace(/ ORDER BY .* LIMIT /u, " LIMIT "),
    );
    const claim = flat(
      readFileSync(
        new URL(
          "../../../bounded-contexts/inventory/features/channel-sku-links/api/channel-sku-rematch-runner/src/postgres.rs",
          import.meta.url,
        ),
        "utf8",
      ),
    );
    const [, waiting] = /const CLAIM: &str = "[^"]*? AS clock WHERE ([^"]+?) ORDER BY/u.exec(claim!) ?? [];
    expect(NATIVE_JOBS[REMATCH].pendingSql).toBe(
      `SELECT 1 FROM inventory_channel_sku_links WHERE ${waiting?.replace("clock.now", "statement_timestamp()")} LIMIT 1`,
    );
    // The support labels' question is the condition their claim takes work by.
    const support = readFileSync(
      new URL(
        "../../../bounded-contexts/fulfillment/features/return-shipments/api/return-label-runner/src/postgres/support.rs",
        import.meta.url,
      ),
      "utf8",
    );
    const claimed = /CLAIM: &str = r#"WITH due AS \(\s*SELECT [^;]*?(FROM [^;]*?)\s+ORDER BY /u.exec(support)?.[1];
    const tight = (text: string | undefined) => flat(text)?.replace(/\( /gu, "(").replace(/ \)/gu, ")");
    expect(NATIVE_JOBS[SUPPORT].pendingSql).toBe(`SELECT 1 ${tight(claimed)} LIMIT 1`);
    const source = (crate: string, file: string) =>
      flat(readFileSync(new URL(`../../../bounded-contexts/${crate}/src/${file}.rs`, import.meta.url), "utf8"))!;
    // The recovery's own, and nothing before the record its pass looks for.
    const recovery = "auth/features/agent-grants/api/revocation-recovery-runner";
    const [, due] =
      /LEASE: &str = "[^"]*?FROM identity_agent_grant_revocation_work (WHERE [^"]+?) ORDER BY/u.exec(
        source(recovery, "postgres"),
      ) ?? [];
    const [, release] = /RELEASE: &str = "([^"]+)";/u.exec(source(recovery, "lib")) ?? [];
    expect(NATIVE_JOBS[RECOVERY].pendingSql).toBe(
      `SELECT 1 FROM identity_agent_grant_revocation_work ${due}` +
        ` AND EXISTS (SELECT 1 FROM event_store_events WHERE stream_id = '${release}') LIMIT 1`,
    );
    // What the webhooks' claim takes up, with or without attempts left once one was cut short: a pass ends those.
    const webhooks = source("auth/support/ucp-support/agent-webhooks/dispatch-runner", "postgres").replaceAll(
      "$1::text::timestamptz",
      "now()",
    );
    const [, first, again] =
      /CLAIM: &str = "[^"]*? WHERE \( (\(status = 'pending' [^"]+?\)) OR \((status = 'sending' [^"]+?) AND attempt_count < max_attempts\) \)/u.exec(
        webhooks,
      ) ?? [];
    const [, ended] =
      /END: &str = "[^"]*? WHERE (status = 'sending' [^"]+?) AND attempt_count >= max_attempts /u.exec(webhooks) ?? [];
    expect(ended).toBe(again);
    expect(NATIVE_JOBS[WEBHOOKS].pendingSql).toBe(
      `SELECT 1 FROM identity_agent_webhook_deliveries WHERE ${first} OR (${again}) LIMIT 1`,
    );
    // Any setup check the job would find, but for the eBay environment, which only its pass knows.
    const checks = source("channels/features/ebay-connection/api/setup-check-runner", "postgres");
    const [, waits] =
      /DUE: &str = "SELECT [^"]+? AS since (FROM [^"]+?) AND \(\$4::text::timestamptz IS NULL /u.exec(checks) ?? [];
    expect(waits).toContain(" WHERE binding.environment=$1 AND ");
    expect(NATIVE_JOBS[SETUP_CHECKS].pendingSql).toBe(
      `SELECT 1 ${waits?.replace("binding.environment=$1 AND ", "").replace("$2::text::timestamptz", "now()")} LIMIT 1`,
    );
    // Any other job due this often would hold the admission each time too.
    for (const [name, job] of Object.entries(NATIVE_JOBS))
      if ("intervalMs" in job && job.intervalMs < 60_000) expect(job, name).toHaveProperty("pendingSql");
  });

  it("tells the host's own schedule the question of every job that has one", async () => {
    const questions = (Object.keys(NATIVE_JOBS) as NativeJobName[]).flatMap((name) => {
      const job = NATIVE_JOBS[name];
      return "pendingSql" in job ? [[name, { context: job.targetContextName, sql: job.pendingSql }] as const] : [];
    });
    // Text of the build, so no question may hold a value. The host gives one at most, as $1.
    for (const [name, { sql }] of questions) expect(sql, name).not.toMatch(/\$(?!1\b)|\{schema\}/u);
    await expect(JSON.stringify(Object.fromEntries(questions), null, 2) + "\n").toMatchFileSnapshot(
      "../native/src/projections/job_questions.json",
    );
  });

  it("asks whether a search text waits exactly as the embedding job selects them", () => {
    const runner = readFileSync(
      new URL(
        "../../../bounded-contexts/discovery/features/search/read-model/embedding-enrichment-runner/src/postgres.rs",
        import.meta.url,
      ),
      "utf8",
    );
    const selected = /const DIRTY: &str = "[^"]+? (WHERE [^"]+?) ORDER BY [^"]+";/u.exec(
      runner.replace(/\s+/gu, " "),
    )?.[1];
    // Its one parameter is the model, as in the job's own statement.
    expect(selected).toBe(
      "WHERE item.status = 'active'" +
        " AND (item.embedding_updated_at IS NULL OR item.embedding_model IS DISTINCT FROM $1)",
    );
    // Discovery's queries.db.test.ts holds the question to that selection.
    expect(NATIVE_JOBS[EMBEDDING].pendingSql).toBe(searchEmbeddingWaitingSql);
  });

  it("asks whether a Google Shopping lane has work of the kind its jobs are queued as", () => {
    const own = readFileSync(
      new URL(
        "../../../bounded-contexts/discovery/features/google-shopping-operations/api/sync-job.ts",
        import.meta.url,
      ),
      "utf8",
    );
    for (const [i, kind] of ["FULL_SYNC", "INCREMENTAL_SYNC", "DIAGNOSTICS_REFRESH"].entries()) {
      const queued = new RegExp(`const ${kind}_JOB_KIND = "([^"]+)"`, "u").exec(own)![1]!;
      expect(NATIVE_JOBS[GOOGLE_LANES[i]!].pendingSql).toContain(
        `FROM discovery_google_shopping_sync_jobs WHERE job_kind IN ('${queued}') AND `,
      );
    }
  });

  it("asks for bulk authoring work of every kind the TypeScript lane claims, in the question its parity proof asks", () => {
    const support = new URL("../../../bounded-contexts/catalog/support/authoring-support/", import.meta.url);
    const lane = readFileSync(new URL("bulk-authoring-jobs.ts", support), "utf8");
    const kinds = (list: RegExp) =>
      [...list.exec(lane)![1]!.matchAll(/"(catalog\.authoring\.[a-z.-]+)"/gu)].map((match) => match[1]!);
    const whole = kinds(/const CATALOG_AUTHORING_PARENT_CLAIM_KINDS[^=]*= \[([^\]]*)\]/u);
    const inUnits = kinds(/const CATALOG_AUTHORING_WORK_UNIT_KINDS[^=]*= \[([^\]]*)\]/u);
    expect([...whole, ...inUnits].sort()).toEqual(kinds(/type CatalogAuthoringBulkJobKind =([^;]*);/u).sort());
    const { pendingSql } = NATIVE_JOBS[AUTHORING];
    const listed = (names: readonly string[]) => names.map((name) => `'${name}'`).join(", ");
    expect(pendingSql).toContain(`FROM catalog_authoring_bulk_jobs WHERE job_kind IN (${listed(whole)}) AND `);
    expect(pendingSql.split(`job.job_kind IN (${listed(inUnits)}) AND `)).toHaveLength(3);
    // The proof keeps a copy, since a bounded context imports nothing of a deployable.
    const proof = readFileSync(new URL("bulk-authoring-jobs-native-runner-parity.db.test.ts", support), "utf8");
    const asked = /const PENDING =([^;]*);/u.exec(proof)![1]!;
    expect([...asked.matchAll(/"([^"]*)"/gu)].map((match) => match[1]).join("")).toBe(pendingSql);
  });

  it("asks for review work of every kind the TypeScript lane claims, in the question its parity proof asks", () => {
    const api = new URL("../../../bounded-contexts/catalog/features/source-observations/api/", import.meta.url);
    const read = (file: string) => readFileSync(new URL(file, api), "utf8");
    const names = (text: string) => [...text.matchAll(/"([^"]*)"/gu)].map((match) => match[1]!);
    const candidates = read("source-observation-merge-candidate-bulk-job-runtime.ts");
    const observations = read("source-observation-bulk-review-job-runtime.ts");
    const kinds = [
      ...names(/const sourceObservationBulkJobKinds[^=]*= \[([^\]]*)\]/u.exec(observations)![1]!),
      ...[...candidates.matchAll(/const \w*JobKind = ("[^"]+");/gu)].flatMap((match) => names(match[1]!)),
      ...names(/const storedJobKinds[^=]*= \[([^\]]*)\]/u.exec(candidates)![1]!),
    ];
    const { pendingSql } = NATIVE_JOBS[REVIEWS];
    const asked = pendingSql.split(/job\.job_kind IN \(([^)]*)\) AND /u);
    expect(asked).toHaveLength(5);
    expect(asked[3]).toBe(asked[1]);
    expect(asked[1]!.split(", ").sort()).toEqual([...new Set(kinds)].map((kind) => `'${kind}'`).sort());
    // The proof keeps a copy, since a bounded context imports nothing of a deployable.
    const proof = read("bulk-review-jobs-native-runner-parity.test-support.ts");
    expect(names(/const PENDING =([^;]*);/u.exec(proof)![1]!).join("")).toBe(pendingSql);
    // Each lane asks for its own parked work, and both for the same of all else.
    expect(NATIVE_JOBS[MORE_REVIEWS].pendingSql).toBe(pendingSql.replaceAll(REVIEWS, MORE_REVIEWS));
  });

  it("asks for the observations' jobs of every kind the TypeScript lane claims, in the question its parity proofs ask", () => {
    const api = new URL("../../../bounded-contexts/catalog/features/source-observations/api/", import.meta.url);
    const read = (file: string) => readFileSync(new URL(file, api), "utf8");
    const claimed = [...read("source-observation-integration-job-runtime.ts").matchAll(/ jobKinds: \["([^"]+)"\]/gu)];
    expect(claimed.map((match) => match[1])).toEqual(["import", "reapply", "reapply"]);
    const { pendingSql } = NATIVE_JOBS[OBSERVATIONS];
    const jobs = "catalog_source_observation_integration_durable_jobs";
    expect(pendingSql).toContain(`FROM ${jobs} WHERE job_kind IN ('import') AND `);
    expect(pendingSql.split("job.job_kind IN ('reapply') AND ")).toHaveLength(3);
    // The proofs keep a copy, since a bounded context imports nothing of a deployable.
    const proof = read("integration-jobs-native-runner-parity.test-support.ts");
    const asked = /const PENDING =([^;]*);/u.exec(proof)![1]!;
    expect([...asked.matchAll(/"([^"]*)"/gu)].map((match) => match[1]).join("")).toBe(pendingSql);
  });

  it("asks for import work of every kind the TypeScript lane claims, in the question its parity proof asks", () => {
    const imports = new URL("../../../bounded-contexts/inventory/features/import-batches/", import.meta.url);
    const read = (path: string) => readFileSync(new URL(path, imports), "utf8");
    const own = read("domain/job-kinds.ts");
    const makes = /const INVENTORY_IMPORT_CREATE_JOB_KINDS = \[([^\]]*)\]/u.exec(own)![1]!;
    const stocks = /const INVENTORY_IMPORT_COMMIT_JOB_KIND = ("[^"]+")/u.exec(own)![1]!;
    const kinds = [...(makes + stocks).matchAll(/"([^"]+)"/gu)].map((match) => `'${match[1]}'`);
    expect(kinds).toHaveLength(4);
    const { pendingSql } = NATIVE_JOBS[IMPORTS];
    expect(pendingSql).toContain(`FROM inventory_import_batch_jobs WHERE job_kind IN (${kinds.join(", ")}) AND `);
    expect(pendingSql.split(`job.job_kind IN (${kinds.join(", ")}) AND `)).toHaveLength(3);
    // And for a draft listing exactly when its delivery would claim one.
    const delivery = read("api/draft-listing-delivery-runner/src/postgres.rs").replace(/\s+/gu, " ");
    const [, due] = /SELECT message_id (FROM inventory_import_draft_listing_outbox WHERE .+?) ORDER BY/u.exec(
      delivery,
    )!;
    expect(pendingSql).toContain(` OR EXISTS (SELECT 1 ${due}) OR `);
    // The proof keeps a copy, since a bounded context imports nothing of a deployable.
    const asked = /const PENDING =([^;]*);/u.exec(
      read("../../tests/import-batch-jobs-native-parity-test-harness.ts"),
    )![1]!;
    expect([...asked.matchAll(/"([^"]*)"/gu)].map((match) => match[1]).join("")).toBe(pendingSql);
  });

  it("asks for recommendation work of every kind the TypeScript lane claims", () => {
    const own = readFileSync(
      new URL("../../../bounded-contexts/pricing/features/recommendations/api/runtime.ts", import.meta.url),
      "utf8",
    );
    // What each action is queued as. An apply without approved prices has an earlier release's kind.
    const [, queued] = /const JOB_KINDS[^=]*= \{([^}]*)\}/u.exec(own)!;
    const kinds = Object.fromEntries(
      [...queued!.matchAll(/(\w+): "([^"]+)"/gu)].map(([, action, kind]) => [action, kind!]),
    );
    const [, whole] = /jobKinds: \[("refresh"[^\]]*)\]/u.exec(own)!;
    const claimed = whole!.split(", ").map((kind) => (kind === "JOB_KINDS.apply" ? kinds.apply! : JSON.parse(kind)));
    expect(claimed).toEqual(["refresh", "apply", "apply-approved"]);
    expect([...claimed, kinds.dismiss]).toEqual(expect.arrayContaining(Object.values(kinds)));
    const { pendingSql } = NATIVE_JOBS[RECOMMENDATIONS];
    expect(pendingSql).toBe(
      durableLaneWork(RECOMMENDATIONS, {
        jobs: "pricing_recommendation_jobs",
        kinds: claimed,
        units: { table: "pricing_recommendation_work_units", kinds: [kinds.dismiss!] },
      }),
    );
  });

  it("asks for payout checks as the TypeScript lane claims them", () => {
    const own = readFileSync(
      new URL(
        "../../../bounded-contexts/settlement/features/payouts/api/payout-reconciliation-jobs.ts",
        import.meta.url,
      ),
      "utf8",
    );
    const kinds = ["payout-reconciliation"];
    expect(own.match(/jobKinds: \["payout-reconciliation"\]/gu)).toHaveLength(2);
    const jobs = "settlement_payout_reconciliation_jobs";
    const table = "settlement_payout_reconciliation_work_units";
    expect(own).toContain(`jobsTable: "${jobs}"`);
    expect(own).toContain(`workUnitsTable: "${table}"`);
    const { pendingSql } = NATIVE_JOBS[REQUESTED_PAYOUTS];
    expect(pendingSql).toBe(durableLaneWork(REQUESTED_PAYOUTS, { jobs, kinds, units: { table, kinds } }));
  });

  it("asks for repricing rounds as the TypeScript lane claims them", () => {
    const own = readFileSync(
      new URL("../../../bounded-contexts/pricing/features/repricing-engine/api/runtime.ts", import.meta.url),
      "utf8",
    );
    const [, kind] = /const REPRICING_EVALUATION_JOB_KIND = "([^"]+)"/u.exec(own)!;
    expect([...own.matchAll(/jobKinds: \[([^\]]*)\]/gu)].map((match) => match[1])).toEqual([
      "REPRICING_EVALUATION_JOB_KIND",
    ]);
    expect(NATIVE_JOBS[ROUNDS].pendingSql).toBe(
      durableLaneWork(ROUNDS, { jobs: "pricing_repricing_evaluation_jobs", kinds: [kind!] }),
    );
  });

  it("asks for uploads of prices as the TypeScript lane claims them", () => {
    const own = readFileSync(
      new URL("../../../bounded-contexts/pricing/features/bulk-reprice-ingestion/api/runtime.ts", import.meta.url),
      "utf8",
    );
    const [, kind] = /const BULK_REPRICE_JOB_KIND = "([^"]+)"/u.exec(own)!;
    expect([...own.matchAll(/jobKinds: \[([^\]]*)\]/gu)].map((match) => match[1])).toEqual(["BULK_REPRICE_JOB_KIND"]);
    expect(NATIVE_JOBS[UPLOADS].pendingSql).toBe(
      durableLaneWork(UPLOADS, { jobs: "pricing_bulk_reprice_jobs", kinds: [kind!] }),
    );
  });

  it("asks for dry runs of a repricing policy as the TypeScript lane claims them", () => {
    const own = readFileSync(
      new URL("../../../bounded-contexts/pricing/features/repricing-engine/api/dry-run.ts", import.meta.url),
      "utf8",
    );
    const [, jobs] = /const tables = \{ jobsTable: "([^"]+)"/u.exec(own)!;
    const [, kind] = /const jobKind = "([^"]+)"/u.exec(own)!;
    expect([...own.matchAll(/jobKinds: \[([^\]]*)\]/gu)].map((match) => match[1])).toEqual(["jobKind"]);
    expect(NATIVE_JOBS[TRIALS].pendingSql).toBe(durableLaneWork(TRIALS, { jobs: jobs!, kinds: [kind!] }));
  });

  it("gives the host a job's socket, interval and wake decision with its context, or refuses", () => {
    const targets = categoryHostTargets({ ...urls, marketplace }, false, [], {}, jobs);
    expect(Object.keys(targets)).toEqual(["catalog", "discovery", "control", "marketplace"]);
    // Without a job the URL is never read or passed on.
    const without = categoryHostTargets({ ...urls, marketplace });
    expect(without).not.toHaveProperty("marketplace");
    const environment = (wakes: boolean | undefined, served = targets, listed: readonly unknown[] = jobs) =>
      categoryHostEnvironment(
        "/tmp/x/host.sock",
        served,
        {},
        undefined,
        undefined,
        undefined,
        {},
        undefined,
        wakes === undefined ? undefined : (context) => (context === "marketplace" ? wakes : !wakes),
        listed.map((job) => ({ ...(job as (typeof jobs)[0]), socket: "/tmp/x/job-0.sock" })),
      );
    for (const wakes of [true, false])
      expect(environment(wakes)).toEqual({
        ...categoryHostEnvironment("/tmp/x/host.sock", without, {}),
        NATIVE_JOB_MARKETPLACE_SELLER_AVAILABILITY_RESTORE_SWEEP_SOCKET: "/tmp/x/job-0.sock",
        NATIVE_JOB_MARKETPLACE_SELLER_AVAILABILITY_RESTORE_SWEEP_INTERVAL_MS: "60000",
        NATIVE_JOB_MARKETPLACE_SELLER_AVAILABILITY_RESTORE_SWEEP_WAKES: wakes ? "marketplace" : "off",
        DISCOVERY_CATEGORY_MARKETPLACE_URL: marketplace,
        DISCOVERY_CATEGORY_MARKETPLACE_ROLE: "cs_production_marketplace",
        DISCOVERY_CATEGORY_MARKETPLACE_DATABASE: "chase_sets_production_marketplace",
        DISCOVERY_CATEGORY_MARKETPLACE_SCHEMA: "public",
      });
    expect(() => environment(undefined)).toThrow("refused");
    expect(() => environment(true, without)).toThrow("refused");
    expect(() => environment(true, targets, [])).toThrow("refused");
    for (const bad of [
      [{ name: "sweep", intervalMs: 1 }],
      [{ name: RESTORES, intervalMs: 0 }],
      [{ name: RESTORES, intervalMs: 1.5 }],
      [{ name: RESTORES, intervalMs: 2 ** 31 }],
      [...jobs, ...jobs],
    ])
      expect(() => environment(true, targets, bad), JSON.stringify(bad)).toThrow("refused");
  });

  it("names each context of a job whose appends notify the relay", () => {
    const listed = [{ name: RECOVERY, intervalMs: 1_000 }] as const;
    const named = (notifying: readonly string[]) =>
      categoryHostEnvironment(
        "/tmp/x/host.sock",
        categoryHostTargets(bindings, false, [], {}, listed),
        {},
        undefined,
        undefined,
        undefined,
        {},
        undefined,
        (context) => notifying.includes(context),
        listed.map((job) => ({ ...job, socket: "/tmp/x/job-0.sock" })),
      )[nativeJobVariable(RECOVERY, "WAKES")];
    // It appends to Payments as well as to Identity.
    expect(named(["ordering", "payments", "identity"])).toBe("identity,payments");
    expect(named(["payments"])).toBe("payments");
    expect(named([])).toBe("off");
  });
});

describe("a native job's runner", () => {
  const admitted = {
    pass: async <T>(_: AbortSignal, _asker: string, work: () => Promise<T>) => ({
      admitted: true as const,
      value: await work(),
    }),
  };
  const setup = async (
    answer: (line: string) => string | undefined,
    options: Readonly<{
      notDue?: boolean;
      intervalMs?: number;
      name?: NativeJobName;
      admission?: typeof admitted | { pass: () => Promise<{ admitted: false }> };
    }> = {},
  ) => {
    const { name = RESTORES } = options;
    const { root } = await scratch();
    const socket = join(root, "job.sock");
    const lines: string[] = [];
    await listen(socket, (line) => {
      lines.push(line);
      return answer(line);
    });
    const info = vi.fn();
    const warn = vi.fn();
    const error = vi.fn();
    const query = vi.fn(async () => ({ rows: options.notDue ? [{}] : [] }));
    const dispatch = createNativeJobDispatch(name, {
      host: {
        build,
        databases: databasesOf([{ name, intervalMs: 60_000 }]),
        jobs: { [name]: { socket, intervalMs: options.intervalMs ?? 60_000 } },
      },
      control: { query } as never,
      admission: (options.admission ?? admitted) as never,
      logger: { info, warn, error },
    });
    return { dispatch, lines, info, warn, error, query };
  };

  it("runs the job on the host once it is due and admitted, under a lease of its own", async () => {
    if (process.platform === "win32") return;
    const { dispatch, lines, info, query } = await setup(() => "ran 3 2 1\n");
    expect(dispatch.fingerprint).toBe(fingerprint());
    // The host takes the job's own lease, so the runner must not hold it.
    expect(dispatch.runner).toMatchObject({ name: RESTORES, kind: "job", leaseName: `native-job:${RESTORES}` });
    await expect(dispatch.runner.runOnce()).resolves.toEqual({ processed: 2, lastGlobalPosition: "0" });
    expect(lines).toEqual([`${RESTORES}.run ${fingerprint()}`]);
    expect(query).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("platform_scheduled_runners"), [RESTORES]);
    expect(info).toHaveBeenCalledExactlyOnceWith(
      "Native scheduled job completed.",
      expect.objectContaining({ type: RESTORES, runtime: "native", due: 3, ran: 2, acted: 1 }),
    );
  });

  it("reports each item that failed without ending the pass, with a code only if it is a known one", async () => {
    if (process.platform === "win32") return;
    const { dispatch, info, error } = await setup(() => "ran 4 1 1 auth.expired-sessions=57014 a.b=ZZ123 a.c=-\n");
    await expect(dispatch.runner.runOnce()).resolves.toMatchObject({ processed: 1 });
    expect(info).toHaveBeenCalledOnce();
    expect(error.mock.calls.map(([, fields]) => fields)).toEqual(
      [
        ["auth.expired-sessions", "57014"],
        ["a.b", null],
        ["a.c", null],
      ].map(([item, errorCode]) => ({ type: RESTORES, runtime: "native", item, errorCode })),
    );
  });

  it("names a job's own reason for a failed item", async () => {
    if (process.platform === "win32") return;
    const { dispatch, error } = await setup(
      () => "ran 2 0 0 ordering.order.confirmed=ses-refused-429-TooManyRequestsException message=unrenderable\n",
      { name: DISPATCHER },
    );
    await dispatch.runner.runOnce();
    expect(error.mock.calls.map(([, fields]) => [fields.item, fields.errorCode])).toEqual([
      ["ordering.order.confirmed", "ses-refused-429-TooManyRequestsException"],
      ["message", "unrenderable"],
    ]);
    // Every code the provider scope refresh has.
    const refused = { mtgjson: "refresh-failed", tcgdex: "out-of-time", lorcast: "record-refused" };
    const named = { ...refused, scryfall: "record-unavailable", "provider-send-window": "in-force" };
    const listed = Object.entries(named);
    const refresh = await setup(() => `ran 7 0 0 ${listed.map((pair) => pair.join("=")).join(" ")}\n`, {
      name: SCOPES,
    });
    await refresh.dispatch.runner.runOnce();
    expect(refresh.error.mock.calls.map(([, fields]) => [fields.item, fields.errorCode])).toEqual(listed);
    // A seller whose prices wait for Commercial Terms is nowhere else to be seen.
    const waiting = await setup(() => "ran 1 0 0 acc_late=prices-wait-account-terms\n", { name: UNLISTED });
    await waiting.dispatch.runner.runOnce();
    expect(waiting.error.mock.calls.map(([, fields]) => [fields.item, fields.errorCode])).toEqual([
      ["acc_late", "prices-wait-account-terms"],
    ]);
  });

  it("reports an idle pass only of a job that runs a minute apart or more", async () => {
    if (process.platform === "win32") return;
    for (const [intervalMs, reply, reported] of [
      [60_000, "ran 0 0 0\n", 1],
      [59_999, "ran 0 0 0\n", 0],
      [1_000, "ran 0 0 0\n", 0],
      [1_000, "ran 1 1 0\n", 1],
    ] as const) {
      const { dispatch, info, lines } = await setup(() => reply, { intervalMs });
      await dispatch.runner.runOnce();
      expect(lines).toHaveLength(1);
      expect(info, `${intervalMs} ${reply}`).toHaveBeenCalledTimes(reported);
    }
  });

  it("warns of a pass that found something wrong, and only of a job that looks for it", async () => {
    if (process.platform === "win32") return;
    const balance = { providerAvailableAmount: "248.99", driftAmount: "-1.01" };
    for (const [name, reply, amounts, warned] of [
      [LIABILITY, "ran 1 1 1 providerAvailableAmount:248.99 driftAmount:-1.01\n", balance, true],
      [LIABILITY, "ran 1 1 0 providerAvailableAmount:248.99 driftAmount:-1.01\n", balance, false],
      [RESTORES, "ran 1 1 1\n", {}, false],
    ] as const) {
      const { dispatch, info, warn } = await setup(() => reply, { name });
      await dispatch.runner.runOnce();
      const [logged, silent] = warned ? [warn, info] : [info, warn];
      expect(logged, `${name} ${reply}`).toHaveBeenCalledExactlyOnceWith(
        "Native scheduled job completed.",
        expect.objectContaining({ type: name, runtime: "native", ...amounts }),
      );
      expect(silent).not.toHaveBeenCalled();
    }
  });

  it("warns apart from the pass when wallet funding refunds wait for a person", async () => {
    if (process.platform === "win32") return;
    const amounts = (waiting: number, refused: number) =>
      `operatorAttentionAmount:${waiting}.00 refusedCreationsAmount:${refused}.00`;
    for (const [name, reply, warned] of [
      [FUNDINGS, `ran 0 0 0 ${amounts(2, 0)}\n`, true],
      [FUNDINGS, `ran 3 2 1 ${amounts(0, 1)}\n`, true],
      [FUNDINGS, `ran 3 2 1 ${amounts(0, 0)}\n`, false],
      [LIABILITY, "ran 1 1 0 providerAvailableAmount:248.99 driftAmount:1.01\n", false],
    ] as const) {
      const { dispatch, info, warn } = await setup(() => reply, { name });
      await dispatch.runner.runOnce();
      // The pass itself is reported as any other.
      expect(info, reply).toHaveBeenCalledExactlyOnceWith(
        "Native scheduled job completed.",
        expect.objectContaining({ type: name, runtime: "native" }),
      );
      if (!warned) expect(warn, reply).not.toHaveBeenCalled();
      else
        expect(warn, reply).toHaveBeenCalledExactlyOnceWith("Wallet funding refunds need a person to look.", {
          type: "payments.wallet-funding-refund-attention",
          runtime: "native",
          operatorAttentionAmount: expect.stringMatching(/^\d+\.00$/u),
          refusedCreationsAmount: expect.stringMatching(/^\d+\.00$/u),
        });
    }
    // The type an alert watches is the TypeScript runner's.
    const own = readFileSync(
      new URL("../../../bounded-contexts/payments/support/runtime-support/worker-jobs.ts", import.meta.url),
      "utf8",
    );
    expect(own).toContain(`"${NATIVE_JOBS[FUNDINGS].warnsOf.message}", {`);
    expect(own).toContain(`type: "${NATIVE_JOBS[FUNDINGS].warnsOf.type}",`);
  });

  it("warns apart from the pass while payouts wait for a person, whatever the pass did", async () => {
    if (process.platform === "win32") return;
    for (const [reply, underReviewAmount] of [
      ["ran 0 0 0 underReviewAmount:95.00\n", "95.00"],
      ["ran 1 1 1 underReviewAmount:0.00\n", undefined],
    ] as const) {
      const { dispatch, info, warn } = await setup(() => reply, { name: PAYOUTS });
      await dispatch.runner.runOnce();
      expect(info, reply).toHaveBeenCalledExactlyOnceWith(
        "Native scheduled job completed.",
        expect.objectContaining({ type: PAYOUTS, runtime: "native" }),
      );
      expect(warn.mock.calls, reply).toEqual(
        underReviewAmount
          ? [
              [
                "Payouts need a person to look.",
                { type: "settlement.payout-review-attention", runtime: "native", underReviewAmount },
              ],
            ]
          : [],
      );
    }
  });

  it("lets the jobs that are due wait at the host together, and asks no pool while they do", async () => {
    if (process.platform === "win32") return;
    const { root } = await scratch();
    const events: string[] = [];
    const answers = new Map<string, (reply: string) => void>();
    const names = [PUBLICATION, RESTORES, "marketplace.review-window-sweep"] as const;
    const runners = await Promise.all(
      names.map(async (name, index) => {
        const socket = join(root, `job-${index}.sock`);
        await listen(socket, () => {
          events.push(`asked ${index}`);
          return new Promise<string>((resolve) => answers.set(name, resolve));
        });
        const query = async () => {
          events.push(`pool ${index}`);
          return { rows: [] as unknown[] };
        };
        return createNativeJobDispatch(name, {
          host: {
            build,
            databases: databasesOf([{ name, intervalMs: 60_000 }]),
            jobs: { [name]: { socket, intervalMs: 60_000 } },
          },
          control: { query } as never,
          admission: admitted as never,
          logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
        }).runner;
      }),
    );
    const acquired: string[] = [];
    const errors: unknown[] = [];
    let due: readonly string[] = [names[2], names[0], names[1]];
    const loop = createWorkerRunnerLoop({
      workerId: "worker-a",
      controlPlane: {
        acquireLease: async ({ leaseName, ownerId }: { leaseName: string; ownerId: string }) => {
          acquired.push(leaseName);
          return { leaseName, ownerId, fencingToken: "1", expiresAt: new Date(Date.now() + 60_000).toISOString() };
        },
        renewLease: async () => true,
        releaseLease: async () => undefined,
        recordRunnerStatus: async () => undefined,
      } as never,
      runners,
      maxConcurrentRunners: runners.length,
      leaseTtlMs: 60_000,
      leaseRenewIntervalMs: 60_000,
      pollIntervalMs: 5,
      dueRunners: async () => due,
      onError: (error) => errors.push(error),
    });
    try {
      loop.start();
      await vi.waitFor(() => expect(answers.size).toBe(3), 5_000);
      // Each has asked its pools before the next one begins to.
      expect(events.filter((event) => event.startsWith("pool"))).toEqual(["pool 2", "pool 0", "pool 1"]);
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(events).toHaveLength(6);
      expect(acquired).toEqual([names[2], names[0], names[1]].map((name) => `native-job:${name}`));
      due = [];
      answers.get(names[0])!("ran 1 1 1\n");
      await vi.waitFor(() => expect(loop.status().activeRunnerCount).toBe(2), 5_000);
    } finally {
      await loop.stop();
    }
    // Neither waited for its answer once the worker stopped, and that is no failure of theirs.
    expect(loop.status().activeRunnerCount).toBe(0);
    expect(errors).toEqual([]);
  });

  it("takes the host for a frequent job only while its own pool finds work waiting", async () => {
    if (process.platform === "win32") return;
    const { root } = await scratch();
    const socket = join(root, "job.sock");
    let runs = 0;
    await listen(socket, () => {
      runs += 1;
      return "ran 1 1 1\n";
    });
    const pass = vi.fn(admitted.pass);
    const waiting = vi.fn(async () => ({ rows: [] as unknown[] }));
    const { runner } = createNativeJobDispatch(PUBLICATION, {
      host: { build, databases, jobs: { [PUBLICATION]: { socket, intervalMs: 1_000 } } },
      control: { query: async () => ({ rows: [] }) } as never,
      target: { query: waiting } as never,
      admission: { pass } as never,
      logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    });
    await expect(runner.runOnce()).resolves.toMatchObject({ processed: 0 });
    expect(waiting).toHaveBeenCalledExactlyOnceWith(NATIVE_JOBS[PUBLICATION].pendingSql);
    expect([pass.mock.calls.length, runs]).toEqual([0, 0]);
    waiting.mockResolvedValue({ rows: [{}] });
    await expect(runner.runOnce()).resolves.toMatchObject({ processed: 1 });
    expect([pass.mock.calls.length, runs]).toEqual([1, 1]);
    // A pool that cannot answer never keeps the job from running.
    waiting.mockRejectedValue(new Error("canceling statement due to statement timeout"));
    await expect(runner.runOnce()).resolves.toMatchObject({ processed: 1 });
    expect([pass.mock.calls.length, runs]).toEqual([2, 2]);
    // A job without such a question never asks its context's pool.
    const target = vi.fn();
    const other = createNativeJobDispatch(RESTORES, {
      host: { build, databases, jobs: { [RESTORES]: { socket, intervalMs: 60_000 } } },
      control: { query: async () => ({ rows: [] }) } as never,
      target: { query: target } as never,
      admission: { pass } as never,
      logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    });
    await other.runner.runOnce();
    expect(target).not.toHaveBeenCalled();
    expect(runs).toBe(3);
    // One whose question compares rows with a setting asks it with this worker's own.
    const compared = vi.fn(async () => ({ rows: [] as unknown[] }));
    const embedding = createNativeJobDispatch(EMBEDDING, {
      host: { build, databases, jobs: { [EMBEDDING]: { socket, intervalMs: 1_000 } } },
      control: { query: async () => ({ rows: [] }) } as never,
      target: { query: compared } as never,
      pendingParameters: [VOYAGE.model],
      admission: { pass } as never,
      logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    });
    await expect(embedding.runner.runOnce()).resolves.toMatchObject({ processed: 0 });
    expect(compared).toHaveBeenCalledExactlyOnceWith(NATIVE_JOBS[EMBEDDING].pendingSql, [VOYAGE.model]);
    expect(runs).toBe(3);
  });

  it("asks nothing of the host while the job is not due or the host is not admitted", async () => {
    if (process.platform === "win32") return;
    const pass = vi.fn(async () => ({ admitted: false as const }));
    const early = await setup(() => "ran 1 1 1\n", { notDue: true, admission: { pass } });
    await expect(early.dispatch.runner.runOnce()).resolves.toEqual({ processed: 0, lastGlobalPosition: "0" });
    expect(pass).not.toHaveBeenCalled();
    const waiting = await setup(() => "ran 1 1 1\n", { admission: { pass } });
    await expect(waiting.dispatch.runner.runOnce()).resolves.toEqual({ processed: 0, lastGlobalPosition: "0" });
    expect(pass).toHaveBeenCalledOnce();
    expect([early.lines, waiting.lines]).toEqual([[], []]);
  });

  it("reports no work when the job was claimed or leased elsewhere, and fails when it failed or went unanswered", async () => {
    if (process.platform === "win32") return;
    for (const reply of ["not-due\n", "contended\n"]) {
      const { dispatch, info } = await setup(() => reply);
      await expect(dispatch.runner.runOnce()).resolves.toEqual({ processed: 0, lastGlobalPosition: "0" });
      expect(info).not.toHaveBeenCalled();
    }
    const failed = await setup(() => "failed\n");
    await expect(failed.dispatch.runner.runOnce()).rejects.toThrow(`Native job failed: ${RESTORES}.`);
    const silent = await setup(() => undefined);
    const stop = new AbortController();
    const running = silent.dispatch.runner.runOnce({ signal: stop.signal });
    await vi.waitFor(() => expect(silent.lines).toHaveLength(1));
    stop.abort();
    await expect(running).rejects.toThrow("unavailable");
  });
});

class FakeChild extends EventEmitter {
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  pid: number | undefined = 4242;
  constructor(readonly env: Record<string, string>) {
    super();
  }
  kill() {
    queueMicrotask(() => {
      this.exitCode = 0;
      this.emit("exit", 0, null);
    });
    return true;
  }
}

describe("a job on the native host at boot", () => {
  const binding = DISCOVERY_CATEGORY_PROJECTION_BINDING;
  const category = {
    targetContextName: binding.targetContextName,
    projectionName: binding.projectionName,
    projectionRevision: binding.projectionRevision,
    sourceContextNames: [binding.sourceContextName],
    subscriptionRunners: [
      {
        ...binding,
        handlerKind: "projection",
        handlers: Object.fromEntries(binding.eventTypes.map((type) => [type, async () => {}])),
      },
    ],
    targetPool: { query: async () => ({ rows: [] }), connect: async () => ({}) },
  };
  const start = async (
    options: Readonly<{
      attests?: string;
      silent?: boolean;
      /** Bindings other than the usual ones. */
      urls?: Readonly<Record<string, string | undefined>>;
      commitWakes?: boolean;
      jobs?: readonly NativeJobSchedule[];
      stripe?: NativeStripeAccount;
      easyPost?: NativeEasyPostAccount;
      voyage?: NativeVoyageAccount;
      googleShopping?: NativeGoogleShopping;
      googleMerchant?: NativeGoogleMerchant;
      email?: NativeEmail;
      evidence?: NativeEvidence;
      catalogPictures?: NativePictures;
      /** Whether caught-up groups rest on the host's idle check. */
      idle?: boolean;
      listingPictures?: NativePictures;
      ebay?: NativeEbay;
      prepaidBalance?: boolean;
      ebayListings?: NativeEbayListings;
      pools?: Parameters<typeof startDiscoveryCategoryNative>[0]["pools"];
      /** What the host answers a pass of a job; without it a pass is answered as an attestation. */
      passes?: (name: NativeJobName) => string | Promise<string>;
    }>,
  ) => {
    const listed = options.jobs ?? jobs;
    const { root, buildFile } = await scratch();
    const children: FakeChild[] = [];
    const errors: unknown[][] = [];
    const acquired: string[] = [];
    const logger = { info: () => {}, warn: () => {}, error: (...args: unknown[]) => void errors.push(args) };
    const startup = await admitDiscoveryCategoryStartup({
      mode: "native",
      control: {} as never,
      ownerId: "worker-a",
      logger,
      startWaiting: async () => false,
      leases: {
        acquireLease: async (lease: { leaseName: string; ownerId: string }) => {
          acquired.push(lease.leaseName);
          return { ...lease, fencingToken: "1", expiresAt: "" };
        },
        renewLease: async () => true,
        releaseLease: async () => {},
      } as never,
    });
    const starting = startDiscoveryCategoryNative({
      startup,
      projectionGroups: [category as never],
      urls: { ...bindings, ...options.urls },
      control: { query: async () => ({ rows: [] }) } as never,
      logger,
      jobs: listed,
      ...(options.stripe ? { stripe: options.stripe } : {}),
      ...(options.easyPost ? { easyPost: options.easyPost } : {}),
      ...(options.voyage ? { voyage: options.voyage } : {}),
      ...(options.googleShopping ? { googleShopping: options.googleShopping } : {}),
      ...(options.googleMerchant ? { googleMerchant: options.googleMerchant } : {}),
      ...(options.email ? { email: options.email } : {}),
      ...(options.evidence ? { evidence: options.evidence } : {}),
      ...(options.catalogPictures ? { catalogPictures: options.catalogPictures } : {}),
      ...(options.idle ? { idle: bindings } : {}),
      ...(options.listingPictures ? { listingPictures: options.listingPictures } : {}),
      ...(options.ebay ? { ebay: options.ebay } : {}),
      ...(options.prepaidBalance === undefined ? {} : { prepaidBalance: options.prepaidBalance }),
      ...(options.ebayListings ? { ebayListings: options.ebayListings } : {}),
      ...(options.pools ? { pools: options.pools } : {}),
      ...(options.commitWakes === false ? {} : { commitWakes: () => true }),
      launch: {
        spawnProcess: ((_binary: string, _args: string[], spawned: { env: Record<string, string> }) => {
          const child = new FakeChild(spawned.env);
          children.push(child);
          return child;
        }) as never,
        socketRoot: root,
        buildFile,
        readyTimeoutMs: 5_000,
        sharedAttest: options.silent
          ? { attemptMs: 250, budgetMs: 1_000, leastMs: 50, retryMs: 10 }
          : { attemptMs: 1_500, budgetMs: 30_000, leastMs: 50, retryMs: 10 },
      },
    });
    await vi.waitFor(() => expect(children).toHaveLength(1), 5_000);
    const env = children[0]!.env;
    for (const { name, intervalMs } of listed) {
      const jobSocket = env[nativeJobVariable(name, "SOCKET")];
      const attests = () =>
        options.attests ??
        fingerprint({
          job: name,
          targetContextName: NATIVE_JOBS[name].targetContextName,
          furtherContextNames: nativeJobFurtherContexts(name),
          intervalMs,
          databases: databasesOf(listed.filter((job) => env[nativeJobVariable(job.name, "SOCKET")])),
        });
      if (jobSocket)
        await listen(jobSocket, (line) => {
          if (options.passes && line.startsWith(name + ".run ")) return options.passes(name);
          return options.silent ? undefined : attests();
        });
    }
    await listen(env.DISCOVERY_CATEGORY_SOCKET!, () => undefined);
    if (env.DISCOVERY_IDLE_SOCKET) {
      const hosted = databasesOf(listed.filter((job) => env[nativeJobVariable(job.name, "SOCKET")]));
      const pool = ({ server, database }: (typeof hosted)["control"]) => ({ server, pool: database });
      const pools = { catalog: pool(hosted.catalog!), discovery: pool(hosted.discovery!) };
      await listen(env.DISCOVERY_IDLE_SOCKET, () => idleHostFingerprint({ build, pools, databases: hosted }));
    }
    const started = await starting;
    if (started.state !== "native") throw new Error("expected native");
    cleanups.push(() => started.host.stop());
    return { started, env, errors, acquired };
  };
  const refusal = (stage: string, reason: string, job: NativeJobName = RESTORES) => [
    [
      "Native job refused at boot; the TypeScript runner keeps the job.",
      { type: "native-job-host.boot_refused", job, stage, reason },
    ],
  ];

  it("takes the job over once its socket attests this worker's build, interval and databases", async () => {
    if (process.platform === "win32") return;
    const { started, env, errors } = await start({});
    expect(errors).toEqual([]);
    expect(Object.keys(started.jobRunners)).toEqual([RESTORES]);
    expect(started.jobRunners[RESTORES]).toMatchObject({ name: RESTORES, kind: "job" });
    expect(env).toMatchObject({
      [nativeJobVariable(RESTORES, "INTERVAL_MS")]: "60000",
      [nativeJobVariable(RESTORES, "WAKES")]: "marketplace",
    });
    expect(started.host.jobs[RESTORES]?.socket).toBe(env[nativeJobVariable(RESTORES, "SOCKET")]);
  });

  it("leaves the job to its TypeScript runner when its host attests anything else or nothing", async () => {
    if (process.platform === "win32") return;
    for (const [options, reason] of [
      [{ attests: fingerprint({ build: "src-" + "b".repeat(40) }) }, "contract"],
      [{ attests: fingerprint({ intervalMs: 30_000 }) }, "contract"],
      [{ silent: true }, "unanswered"],
    ] as const) {
      const { started, errors } = await start(options);
      expect(started.jobRunners).toEqual({});
      expect(errors).toEqual(refusal("dispatcher", reason));
    }
  });

  it("says of a refused job without a TypeScript runner that nothing in the worker does its work", async () => {
    if (process.platform === "win32") return;
    const job = "discovery.realtime-outbox-cleanup";
    const { started, errors } = await start({ jobs: [{ name: job, intervalMs: 60_000 }], commitWakes: false });
    expect(started.jobRunners).toEqual({});
    expect(errors).toEqual([
      [
        "Native job refused at boot; this worker does not run the job.",
        { type: "native-job-host.boot_refused", job, stage: "host", reason: "wakes" },
      ],
    ]);
  });

  it("takes over a job that asks Stripe only beside an account the host accepts, and leaves the others alone", async () => {
    if (process.platform === "win32") return;
    const both = [...jobs, { name: LIABILITY, intervalMs: 60_000 }] as const;
    const stripe = { secretKey: "sk_test_fixture", apiBaseUrl: "https://stripe.example.test" };
    const served = await start({ jobs: both, stripe });
    expect(served.errors).toEqual([]);
    expect(Object.keys(served.started.jobRunners)).toEqual([RESTORES, LIABILITY]);
    expect(served.env).toMatchObject({
      NATIVE_STRIPE_SECRET_KEY: stripe.secretKey,
      NATIVE_STRIPE_API_BASE_URL: stripe.apiBaseUrl,
    });
    for (const refused of [undefined, { ...stripe, apiBaseUrl: "http://stripe.example.test" }]) {
      const { started, env, errors } = await start({ jobs: both, ...(refused ? { stripe: refused } : {}) });
      expect(Object.keys(started.jobRunners)).toEqual([RESTORES]);
      expect(Object.keys(env).filter((name) => /STRIPE|SETTLEMENT/u.test(name))).toEqual([]);
      expect(errors).toEqual(refusal("host", "stripe", LIABILITY));
      expect(JSON.stringify(errors)).not.toContain("sk_test");
    }
  });

  it.each([PAYOUTS, FUNDINGS] as const)(
    "takes over %s only once it knows whether added funds are held",
    async (name) => {
      if (process.platform === "win32") return;
      const both = [...jobs, { name, intervalMs: 300_000 }] as const;
      const stripe = { secretKey: "sk_test_fixture" };
      for (const prepaidBalance of [true, false]) {
        const { started, env, errors } = await start({ jobs: both, stripe, prepaidBalance });
        expect(errors).toEqual([]);
        expect(Object.keys(started.jobRunners)).toEqual([RESTORES, name]);
        expect(env.NATIVE_PREPAID_BALANCE).toBe(prepaidBalance ? "on" : "off");
      }
      const { started, env, errors } = await start({ jobs: both, stripe });
      expect(Object.keys(started.jobRunners)).toEqual([RESTORES]);
      expect(Object.keys(env).filter((name) => /STRIPE|PREPAID|PAYMENTS|SETTLEMENT/u.test(name))).toEqual([]);
      expect(errors).toEqual(refusal("host", "prepaid-balance", name));
    },
  );

  it("takes over a job that asks EasyPost only beside an account the host accepts, apart from the other passes", async () => {
    if (process.platform === "win32") return;
    const both = [...jobs, { name: SWEEP, intervalMs: 300_000 }] as const;
    const served = await start({ jobs: both, easyPost: EASYPOST });
    expect(served.errors).toEqual([]);
    expect(Object.keys(served.started.jobRunners)).toEqual([RESTORES, SWEEP]);
    expect(served.env).toMatchObject({
      NATIVE_EASYPOST_API_KEY: EASYPOST.apiKey,
      NATIVE_EASYPOST_MODE: EASYPOST.mode,
      NATIVE_EASYPOST_API_BASE_URL: EASYPOST.apiBaseUrl,
    });
    // A pass that waits on EasyPost holds back no pass of another job, and the other way round.
    await served.started.jobRunners[SWEEP]!.runOnce().catch(() => undefined);
    await served.started.jobRunners[RESTORES]!.runOnce().catch(() => undefined);
    const passes = served.acquired.slice(-2);
    expect(passes).toEqual([NOTIFICATION_DISPATCH_ADMISSION_LEASE, DISCOVERY_CATEGORY_HOST_ADMISSION_LEASE]);
    for (const refused of [undefined, { ...EASYPOST, apiBaseUrl: "http://easypost.example.test" }]) {
      const { started, env, errors } = await start({ jobs: both, ...(refused ? { easyPost: refused } : {}) });
      expect(Object.keys(started.jobRunners)).toEqual([RESTORES]);
      expect(Object.keys(env).filter((name) => /EASYPOST|FULFILLMENT/u.test(name))).toEqual([]);
      expect(errors).toEqual(refusal("host", "easypost", SWEEP));
      expect(JSON.stringify(errors)).not.toContain("fixture");
    }
  });

  it("takes over the job that asks Voyage only beside an account the host accepts, apart from the other passes", async () => {
    if (process.platform === "win32") return;
    const both = [...jobs, { name: EMBEDDING, intervalMs: 1_000 }] as const;
    const waiting = vi.fn(async () => ({ rows: [{}] }));
    const served = await start({ jobs: both, voyage: VOYAGE, pools: { discovery: { query: waiting } as never } });
    expect(served.errors).toEqual([]);
    expect(Object.keys(served.started.jobRunners)).toEqual([RESTORES, EMBEDDING]);
    expect(served.env).toMatchObject({
      NATIVE_VOYAGE_API_KEY: VOYAGE.apiKey,
      NATIVE_VOYAGE_MODEL: VOYAGE.model,
    });
    // It asks Discovery's own pool for texts without a vector of the model the host is given.
    await served.started.jobRunners[EMBEDDING]!.runOnce().catch(() => undefined);
    expect(waiting).toHaveBeenCalledExactlyOnceWith(NATIVE_JOBS[EMBEDDING].pendingSql, [VOYAGE.model]);
    // A pass that waits on Voyage holds back no pass of another job, and the other way round.
    await served.started.jobRunners[RESTORES]!.runOnce().catch(() => undefined);
    const passes = served.acquired.slice(-2);
    expect(passes).toEqual([NOTIFICATION_DISPATCH_ADMISSION_LEASE, DISCOVERY_CATEGORY_HOST_ADMISSION_LEASE]);
    for (const refused of [undefined, { ...VOYAGE, timeoutMs: 45_001 }]) {
      const { started, env, errors } = await start({ jobs: both, ...(refused ? { voyage: refused } : {}) });
      expect(Object.keys(started.jobRunners)).toEqual([RESTORES]);
      expect(Object.keys(env).filter((name) => /VOYAGE|EMBEDDING/u.test(name))).toEqual([]);
      expect(errors).toEqual(refusal("host", "voyage", EMBEDDING));
      expect(JSON.stringify(errors)).not.toContain("fixture");
    }
  });

  it("takes over the jobs that queue work for Google only when told what to queue", async () => {
    if (process.platform === "win32") return;
    const three = [
      ...jobs,
      { name: MAINTENANCE, intervalMs: 86_400_000 },
      { name: DIAGNOSTICS, intervalMs: 86_400_000 },
    ] as const;
    const served = await start({ jobs: three, googleShopping: GOOGLE_SHOPPING });
    expect(served.errors).toEqual([]);
    expect(Object.keys(served.started.jobRunners)).toEqual([RESTORES, MAINTENANCE, DIAGNOSTICS]);
    expect(served.env).toMatchObject({ NATIVE_GOOGLE_SHOPPING_MODE: "dry-run" });
    // They reach no service, so they pass where the other short jobs do.
    await served.started.jobRunners[MAINTENANCE]!.runOnce().catch(() => undefined);
    expect(served.acquired.at(-1)).toBe(DISCOVERY_CATEGORY_HOST_ADMISSION_LEASE);
    for (const refused of [undefined, { ...GOOGLE_SHOPPING, diagnosticsBatchSize: 0 }]) {
      const { started, env, errors } = await start({ jobs: three, ...(refused ? { googleShopping: refused } : {}) });
      expect(Object.keys(started.jobRunners)).toEqual([RESTORES]);
      expect(Object.keys(env).filter((name) => name.includes("GOOGLE"))).toEqual([]);
      expect(errors).toEqual([
        ...refusal("host", "google-shopping", MAINTENANCE),
        ...refusal("host", "google-shopping", DIAGNOSTICS),
      ]);
    }
  });

  it("takes over the lanes that ask Google only beside a merchant account the host accepts, apart from the other passes", async () => {
    if (process.platform === "win32") return;
    const listed = [...jobs, ...GOOGLE_LANES.map((name) => ({ name, intervalMs: 1_000 }))];
    const waiting = vi.fn(async () => ({ rows: [{}] }));
    const served = await start({
      jobs: listed,
      googleMerchant: LIVE,
      pools: { discovery: { query: waiting } as never },
    });
    expect(served.errors).toEqual([]);
    expect(Object.keys(served.started.jobRunners)).toEqual([RESTORES, ...GOOGLE_LANES]);
    expect(served.env).toMatchObject({
      NATIVE_GOOGLE_MERCHANT_REACH: "live",
      NATIVE_GOOGLE_MERCHANT_APPROVAL_REFERENCE: "OPS-41",
      NATIVE_GOOGLE_MERCHANT_CREDENTIAL: SERVICE_ACCOUNT,
    });
    // Each asks Discovery's own pool whether it has work, then passes apart from the short jobs.
    for (const [i, name] of GOOGLE_LANES.entries()) {
      await served.started.jobRunners[name]!.runOnce().catch(() => undefined);
      expect(waiting).toHaveBeenNthCalledWith(i + 1, NATIVE_JOBS[name].pendingSql);
      expect(served.acquired.at(-1)).toBe(NOTIFICATION_DISPATCH_ADMISSION_LEASE);
    }
    for (const refused of [undefined, { ...LIVE, approvalReference: "tbd" }, { ...LIVE, credential: "{}" }]) {
      const { started, env, errors } = await start({ jobs: listed, ...(refused ? { googleMerchant: refused } : {}) });
      expect(Object.keys(started.jobRunners)).toEqual([RESTORES]);
      expect(Object.keys(env).filter((name) => name.includes("GOOGLE"))).toEqual([]);
      expect(errors).toEqual(GOOGLE_LANES.flatMap((name) => refusal("host", "google-merchant", name)));
      expect(JSON.stringify(errors)).not.toMatch(/fixture|OPS-41|tbd/iu);
    }
  });

  it("takes over the job that asks Catalog's providers with the stops this worker runs under", async () => {
    if (process.platform === "win32") return;
    vi.stubEnv("CATALOG_INTEGRATION_PROVIDER_OPTION_QUERY_PROVIDERS_DISABLED", "scrydex");
    vi.stubEnv("CATALOG_INTEGRATION_PROVIDER_API_EMERGENCY_STOP", undefined);
    cleanups.push(async () => vi.unstubAllEnvs());
    const both = [...jobs, { name: SCOPES, intervalMs: 86_400_000 }] as const;
    const { started, env, errors, acquired } = await start({ jobs: both });
    expect(errors).toEqual([]);
    expect(Object.keys(started.jobRunners)).toEqual([RESTORES, SCOPES]);
    expect(env).toMatchObject({
      CATALOG_INTEGRATION_PROVIDER_OPTION_QUERY_PROVIDERS_DISABLED: "scrydex",
      CATALOG_INTEGRATION_PROVIDER_API_EMERGENCY_STOP: "",
    });
    // A pass that waits on a provider holds back no pass of another job.
    await started.jobRunners[SCOPES]!.runOnce().catch(() => undefined);
    expect(acquired.at(-1)).toBe(NOTIFICATION_DISPATCH_ADMISSION_LEASE);
  });

  it("takes over a job that sends notifications only beside a mail account the host accepts", async () => {
    if (process.platform === "win32") return;
    const both = [...jobs, { name: DISPATCHER, intervalMs: 1_000 }] as const;
    const served = await start({ jobs: both, email: SES });
    expect(served.errors).toEqual([]);
    expect(Object.keys(served.started.jobRunners)).toEqual([RESTORES, DISPATCHER]);
    // A pass of the dispatcher waits for no pass of another job, and the other way round.
    await served.started.jobRunners[DISPATCHER]!.runOnce().catch(() => undefined);
    await served.started.jobRunners[RESTORES]!.runOnce().catch(() => undefined);
    const passes = served.acquired.slice(-2);
    expect(passes).toEqual([DELIVERY_ADMISSION_LEASE, DISCOVERY_CATEGORY_HOST_ADMISSION_LEASE]);
    for (const refused of [undefined, { ...SES, fromEmail: "nobody" }]) {
      const { started, env, errors } = await start({ jobs: both, ...(refused ? { email: refused } : {}) });
      expect(Object.keys(started.jobRunners)).toEqual([RESTORES]);
      expect(Object.keys(env).filter((name) => /EMAIL|SES_|SETTLEMENT/u.test(name))).toEqual([]);
      expect(errors).toEqual(refusal("host", "email", DISPATCHER));
      expect(JSON.stringify(errors)).not.toContain("fixture");
    }
  });

  it("sends a mail while a job of a minute runs on the same worker", async () => {
    if (process.platform === "win32") return;
    const CLOSER = "pricing.market-rollups-closer";
    let endLong!: (reply: string) => void;
    const minute = new Promise<string>((resolve) => (endLong = resolve));
    const ran: string[] = [];
    let waiting = false;
    const { started, errors, acquired } = await start({
      jobs: [
        { name: CLOSER, intervalMs: 60_000 },
        { name: DISPATCHER, intervalMs: 1_000 },
      ],
      email: SES,
      pools: { settlement: { query: async () => ({ rows: waiting ? [{}] : [] }) } as never },
      passes: (name) => {
        ran.push(name);
        if (name === CLOSER) return minute;
        waiting = false;
        return "ran 1 1 1\n";
      },
    });
    expect(errors).toEqual([]);
    const incumbent = (name: string) => ({ name }) as WorkerRunner;
    const { groups, native } = placeNativeJobs(
      {
        jobs: [],
        "inventory-jobs": [],
        "outbound-jobs": [],
        scheduled: [incumbent(CLOSER)],
        dispatch: [incumbent(DISPATCHER)],
      },
      Object.values(started.jobRunners),
    );
    // The worker's groups of one slot each, as main.ts makes them.
    const loops = [groups.dispatch, native].map((runners) =>
      createWorkerRunnerLoop({
        workerId: "worker-a",
        controlPlane: {
          acquireLease: async ({ leaseName, ownerId }: { leaseName: string; ownerId: string }) => ({
            leaseName,
            ownerId,
            fencingToken: "1",
            expiresAt: new Date(Date.now() + 60_000).toISOString(),
          }),
          renewLease: async () => true,
          releaseLease: async () => undefined,
          recordRunnerStatus: async () => undefined,
        } as never,
        runners,
        maxConcurrentRunners: 1,
        leaseTtlMs: 60_000,
        leaseRenewIntervalMs: 60_000,
        pollIntervalMs: 5,
      }),
    );
    try {
      for (const loop of loops) loop.start();
      await vi.waitFor(() => expect(ran).toEqual([CLOSER]), 5_000);
      waiting = true;
      await vi.waitFor(() => expect(ran).toEqual([CLOSER, DISPATCHER]), 5_000);
      // The long one still holds its own admission.
      expect(acquired.slice(-2)).toEqual([NOTIFICATION_DISPATCH_ADMISSION_LEASE, DELIVERY_ADMISSION_LEASE]);
    } finally {
      endLong("ran 1 1 1\n");
      await Promise.all(loops.map((loop) => loop.stop()));
    }
  });

  it("takes over the lanes that promote only beside a bucket for their pictures that the host accepts", async () => {
    if (process.platform === "win32") return;
    vi.stubEnv("CATALOG_INTEGRATION_PROMOTION_DISABLED", "scrydex");
    cleanups.push(async () => vi.unstubAllEnvs());
    const lanes = [REVIEWS, MORE_REVIEWS] as const;
    const listed = [...jobs, ...lanes.map((name) => ({ name, intervalMs: 1_000 }))];
    const served = await start({ jobs: listed, catalogPictures: PICTURES, idle: true });
    expect(served.errors).toEqual([]);
    expect(Object.keys(served.started.jobRunners)).toEqual([RESTORES, ...lanes]);
    expect(served.env).toMatchObject(nativeCatalogPromotionEnvironment(PICTURES, process.env));
    expect(served.env.CATALOG_INTEGRATION_PROMOTION_DISABLED).toBe("scrydex");
    for (const refused of [undefined, { ...PICTURES, endpoint: "http://objects.example.test" }]) {
      const { started, env, errors } = await start({
        jobs: listed,
        idle: true,
        ...(refused ? { catalogPictures: refused } : {}),
      });
      expect(Object.keys(started.jobRunners)).toEqual([RESTORES]);
      expect(Object.keys(env).filter((name) => /PICTURE|CATALOG_INTEGRATION/u.test(name))).toEqual([]);
      expect(errors).toEqual(lanes.flatMap((name) => refusal("host", "catalog-pictures", name)));
      expect(JSON.stringify(errors)).not.toContain("fixture");
    }
  });

  it("takes over the lanes that promote only beside the idle check, by whose URLs they read how far behind the pages are", async () => {
    if (process.platform === "win32") return;
    const lanes = [REVIEWS, MORE_REVIEWS] as const;
    const listed = [...jobs, ...lanes.map((name) => ({ name, intervalMs: 1_000 }))];
    const { started, env, errors } = await start({ jobs: listed, catalogPictures: PICTURES });
    expect(Object.keys(started.jobRunners)).toEqual([RESTORES]);
    expect(Object.keys(env).filter((name) => /CATALOG_INTEGRATION|NATIVE_CATALOG/u.test(name))).toEqual([]);
    expect(errors).toEqual(lanes.flatMap((name) => refusal("host", "idle-check", name)));
  });

  it("takes over the lane that imports only where it asks nothing of Scrydex", async () => {
    if (process.platform === "win32") return;
    vi.stubEnv("SCRYDEX_API_KEY", "");
    vi.stubEnv("CATALOG_INTEGRATION_WORKER_MODE", "disabled");
    cleanups.push(async () => vi.unstubAllEnvs());
    const both = [...jobs, { name: OBSERVATIONS, intervalMs: 1_000 }] as const;
    const served = await start({ jobs: both, catalogPictures: PICTURES });
    expect(served.errors).toEqual([]);
    expect(Object.keys(served.started.jobRunners)).toEqual([RESTORES, OBSERVATIONS]);
    expect(served.env.CATALOG_INTEGRATION_WORKER_MODE).toBe("disabled");
    const without = await start({ jobs: both });
    expect(Object.keys(without.started.jobRunners)).toEqual([RESTORES]);
    expect(without.errors).toEqual(refusal("host", "catalog-pictures", OBSERVATIONS));
    vi.stubEnv("SCRYDEX_API_KEY", "fixture");
    const { started, env, errors } = await start({ jobs: both, catalogPictures: PICTURES });
    expect(Object.keys(started.jobRunners)).toEqual([RESTORES]);
    expect(Object.keys(env).filter((name) => /PICTURE|CATALOG_INTEGRATION|SCRYDEX/u.test(name))).toEqual([]);
    expect(errors).toEqual(refusal("host", "catalog-imports", OBSERVATIONS));
    expect(JSON.stringify(errors)).not.toContain("fixture");
  });

  it("takes over the evidence cleanup only beside what allows it and a bucket the host accepts", async () => {
    if (process.platform === "win32") return;
    const both = [...jobs, { name: CLEANUP, intervalMs: 300_000 }] as const;
    const served = await start({ jobs: both, evidence: EVIDENCE });
    expect(served.errors).toEqual([]);
    expect(Object.keys(served.started.jobRunners)).toEqual([RESTORES, CLEANUP]);
    expect(served.env).toMatchObject(nativeEvidenceEnvironment(EVIDENCE));
    // A pass that waits on the bucket holds back no pass of another job, and the other way round.
    await served.started.jobRunners[CLEANUP]!.runOnce().catch(() => undefined);
    await served.started.jobRunners[RESTORES]!.runOnce().catch(() => undefined);
    const passes = served.acquired.slice(-2);
    expect(passes).toEqual([NOTIFICATION_DISPATCH_ADMISSION_LEASE, DISCOVERY_CATEGORY_HOST_ADMISSION_LEASE]);
    for (const refused of [undefined, { ...EVIDENCE, endpoint: "http://objects.example.test" }]) {
      const { started, env, errors } = await start({ jobs: both, ...(refused ? { evidence: refused } : {}) });
      expect(Object.keys(started.jobRunners)).toEqual([RESTORES]);
      expect(Object.keys(env).filter((name) => /EVIDENCE|PLATFORM_OPERATIONS/u.test(name))).toEqual([]);
      expect(errors).toEqual(refusal("host", "evidence", CLEANUP));
      expect(JSON.stringify(errors)).not.toContain("fixture");
    }
  });

  it("takes over the jobs that work with eBay only beside an application and a keyring the host accepts, or neither", async () => {
    if (process.platform === "win32") return;
    const selling = EBAY_JOBS.map((name) => ({ name, intervalMs: NATIVE_JOBS[name].intervalMs }));
    const listed: readonly NativeJobSchedule[] = [...jobs, ...selling];
    for (const ebay of [EBAY, NO_EBAY]) {
      const { started, env, errors, acquired } = await start({
        jobs: listed,
        ebay,
        ebayListings: { labels: false, stock: false, photos: false },
      });
      expect(errors).toEqual([]);
      expect(Object.keys(started.jobRunners)).toEqual([RESTORES, ...EBAY_JOBS]);
      expect(env).toMatchObject(nativeEbayEnvironment(ebay));
      // A pass that waits on eBay holds back no projection.
      for (const name of EBAY_JOBS) {
        await started.jobRunners[name]!.runOnce().catch(() => undefined);
        expect(acquired.at(-1), name).toBe(NOTIFICATION_DISPATCH_ADMISSION_LEASE);
      }
    }
    const mislabelled = { ...EBAY, application: { ...EBAY.application, environment: "production" } } as const;
    for (const refused of [undefined, mislabelled]) {
      const { started, env, errors } = await start({ jobs: listed, ...(refused ? { ebay: refused } : {}) });
      expect(Object.keys(started.jobRunners)).toEqual([RESTORES]);
      expect(Object.keys(env).filter((name) => /EBAY|KEYRING|CHANNELS/u.test(name))).toEqual([]);
      expect(errors).toEqual(EBAY_JOBS.flatMap((name) => refusal("host", "ebay", name)));
      expect(JSON.stringify(errors)).not.toContain("fixture");
    }
  });

  it("takes over a job sellers ask for with their eBay listings only once it knows whether they may", async () => {
    if (process.platform === "win32") return;
    for (const [name, setting, variable] of ON_REQUEST) {
      const both = [...jobs, { name, intervalMs: 1_000 }] as const;
      for (const allowed of [true, false]) {
        const waiting = vi.fn(async () => ({ rows: [{}] }));
        const pools = { channels: { query: waiting } as never };
        const ebayListings = { labels: !allowed, stock: !allowed, photos: !allowed, [setting]: allowed };
        const listed = { jobs: both, ebay: EBAY, ebayListings, listingPictures: PICTURES, pools };
        const { started, env, errors } = await start(listed);
        expect(errors).toEqual([]);
        expect(Object.keys(started.jobRunners)).toEqual([RESTORES, name]);
        expect(env[variable]).toBe(allowed ? "on" : "off");
        // Turned off, it is asked for only while something it began or has to forget is left.
        await started.jobRunners[name]!.runOnce().catch(() => undefined);
        expect(waiting).toHaveBeenCalledExactlyOnceWith(QUESTIONS.get(name), [String(allowed)]);
      }
      const { started, env, errors } = await start({ jobs: both, ebay: EBAY });
      expect(Object.keys(started.jobRunners)).toEqual([RESTORES]);
      expect(Object.keys(env).filter((name) => /EBAY|KEYRING|CHANNELS|INVENTORY/u.test(name))).toEqual([]);
      expect(errors).toEqual(refusal("host", "ebay-listings", name));
      expect(JSON.stringify(errors)).not.toContain("fixture");
    }
  });

  it("takes over the job that brings photos only where the host keeps them as this worker does", async () => {
    if (process.platform === "win32") return;
    const both = [...jobs, { name: LISTING_PHOTOS, intervalMs: 1_000 }] as const;
    const brings = (photos: boolean) => ({ labels: false, stock: false, photos });
    const served = await start({ jobs: both, ebay: EBAY, ebayListings: brings(true), listingPictures: PICTURES });
    expect(served.errors).toEqual([]);
    expect(served.env).toMatchObject(nativeListingPictureEnvironment(PICTURES));
    for (const refused of [undefined, { ...PICTURES, endpoint: "http://objects.example.test" }]) {
      const place = refused ? { listingPictures: refused } : {};
      const { started, env, errors } = await start({ jobs: both, ebay: EBAY, ebayListings: brings(true), ...place });
      expect(Object.keys(started.jobRunners)).toEqual([RESTORES]);
      expect(Object.keys(env).filter((name) => /PICTURE|EBAY/u.test(name))).toEqual([]);
      expect(errors).toEqual(refusal("host", "listing-pictures", LISTING_PHOTOS));
      expect(JSON.stringify(errors)).not.toContain("fixture");
      // Without photos to bring it needs no place, and still forgets.
      const off = await start({ jobs: both, ebay: EBAY, ebayListings: brings(false), ...place });
      expect([Object.keys(off.started.jobRunners), off.errors]).toEqual([[RESTORES, LISTING_PHOTOS], []]);
      expect(off.env.NATIVE_EBAY_LISTING_PHOTOS).toBe("off");
      expect(Object.keys(off.env).filter((name) => name.includes("PICTURE"))).toEqual([]);
    }
  });

  it("runs the webhook dispatcher apart from the other passes and the revocation recovery among them", async () => {
    if (process.platform === "win32") return;
    const listed = [RECOVERY, WEBHOOKS].map((name) => ({ name, intervalMs: 1_000 }) as NativeJobSchedule);
    const { started, errors, acquired } = await start({ jobs: listed });
    expect(errors).toEqual([]);
    expect(Object.keys(started.jobRunners)).toEqual([RECOVERY, WEBHOOKS]);
    await started.jobRunners[WEBHOOKS]!.runOnce().catch(() => undefined);
    await started.jobRunners[RECOVERY]!.runOnce().catch(() => undefined);
    expect(acquired.slice(-2)).toEqual([DELIVERY_ADMISSION_LEASE, DISCOVERY_CATEGORY_HOST_ADMISSION_LEASE]);
  });

  it("leaves a job on TypeScript unless every context it works on is bound", async () => {
    if (process.platform === "win32") return;
    for (const name of [RECOVERY, WEBHOOKS] as const) {
      const contexts = [NATIVE_JOBS[name].targetContextName, ...nativeJobFurtherContexts(name)];
      expect(contexts).toEqual(
        name === RECOVERY ? ["identity", "auth", "marketplace", "payments"] : ["auth", "identity"],
      );
      const listed = [{ name, intervalMs: 1_000 }];
      const served = await start({ jobs: listed });
      expect(served.errors).toEqual([]);
      expect(Object.keys(served.started.jobRunners)).toEqual([name]);
      for (const context of contexts) {
        expect(served.env).toHaveProperty(`DISCOVERY_CATEGORY_${context.toUpperCase()}_URL`, url(context));
        const { started, env, errors } = await start({ jobs: listed, urls: { [context]: undefined } });
        expect(started.jobRunners, context).toEqual({});
        expect(Object.keys(env).filter((key) => /NATIVE_JOB|AUTH|IDENTITY|MARKETPLACE|PAYMENTS/u.test(key))).toEqual(
          [],
        );
        expect(errors, context).toEqual(refusal("host", "binding", name));
      }
    }
  });

  /** Which of these Discovery jobs this worker runs itself under these settings, and what becomes of them all on the host's list. */
  const handOverDiscovery = async (
    listed: readonly NativeJobName[],
    changes: Partial<RegisteredScheduledRunnerConfig>,
    secret: (name: string) => string | undefined = () => undefined,
  ) => {
    const settings = { ...DISCOVERY_SETTINGS, ...changes };
    const input = {
      services: {
        discovery: discoveryModule.createServices(
          { query: async () => ({ rows: [] }), connect: async () => ({}) } as never,
          createDiscoverySearchHostPorts(settings.discoverySearchEmbeddings),
        ),
      },
      config: { ...settings, googleShoppingDiagnosticsPreviousIssueChunkSize: 100 },
      ports: { googleShoppingMerchantClientForMode: () => ({}) },
      controlPlane: {} as never,
      logger: { info: () => {}, warn: () => {}, error: () => {} },
    };
    const { workerJobFactories: own } = discoveryModule;
    const incumbents = [
      ...own.createDiscoverySearchEmbeddingEnrichmentRunners(input),
      ...own.createGoogleShoppingScheduledRunners(input),
      ...own.createGoogleShoppingJobRunners(input),
    ];
    const voyage = nativeVoyageAccount(settings.discoverySearchEmbeddings);
    const googleShopping = nativeGoogleShopping(settings);
    const googleMerchant = nativeGoogleMerchant(settings.googleMerchant, secret);
    const { started, env, errors } = await start({
      jobs: nativeJobSchedules(listed, {
        ...settings,
        workSignalCleanupIntervalMs: 60_000,
        lostDisputeCancellationFrom: null,
      }),
      ...(voyage ? { voyage } : {}),
      ...(googleShopping ? { googleShopping } : {}),
      ...(googleMerchant ? { googleMerchant } : {}),
    });
    const names = incumbents.map(({ name }) => name).filter((name) => listed.some((job) => job === name));
    return { incumbents: names, native: Object.keys(started.jobRunners), env, errors };
  };

  it("embeds search texts on the host only where this worker would, and gives it no key otherwise", async () => {
    if (process.platform === "win32") return;
    const settings = DISCOVERY_SETTINGS.discoverySearchEmbeddings;
    for (const [changes, embeds] of [
      [{}, true],
      [{ rolloutValue: "on" }, true],
      // The key is set and the job is listed, but the enrichment is switched off.
      [{ rolloutValue: " Off " }, false],
      [{ apiKey: null }, false],
    ] as const) {
      const { incumbents, native, env, errors } = await handOverDiscovery([EMBEDDING, MAINTENANCE], {
        discoverySearchEmbeddings: { ...settings, ...changes },
      });
      const why = JSON.stringify(changes);
      expect(incumbents, why).toEqual([...(embeds ? [EMBEDDING] : []), MAINTENANCE]);
      expect(native, why).toEqual(incumbents);
      expect(Object.values(env).includes(VOYAGE.apiKey), why).toBe(embeds);
      expect(errors, why).toEqual(embeds ? [] : refusal("host", "voyage", EMBEDDING));
    }
  });

  it("queues work for Google on the host only where this worker would", async () => {
    if (process.platform === "win32") return;
    const both = [MAINTENANCE, DIAGNOSTICS] as const;
    const refusedBoth = both.flatMap((name) => refusal("host", "google-shopping", name));
    for (const [changes, queued, refusals] of [
      [{}, both, []],
      // Both schedules are set and listed, but the merchant sync is off.
      [{ googleMerchant: { syncEnabled: false, dryRun: true } }, [], refusedBoth],
      [{ googleMerchant: { syncEnabled: false, dryRun: false } }, [], refusedBoth],
      [{ googleShoppingMaintenanceIntervalMs: null }, [DIAGNOSTICS], []],
    ] as const) {
      const { incumbents, native, env, errors } = await handOverDiscovery([EMBEDDING, ...both], changes);
      const why = JSON.stringify(changes);
      expect(incumbents, why).toEqual([EMBEDDING, ...queued]);
      expect(native, why).toEqual(incumbents);
      // Without a socket for a job nobody can ask the host for it, so it queues nothing.
      expect(
        Object.keys(env).some((name) => name.includes("GOOGLE")),
        why,
      ).toBe(queued.length > 0);
      expect(errors, why).toEqual(refusals);
    }
  });

  it("asks Google on the host only as far as this worker would, and with its credential only for a live sync", async () => {
    if (process.platform === "win32") return;
    const dryRun = DISCOVERY_SETTINGS.googleMerchant;
    const live = { ...dryRun, dryRun: false, productionSyncApprovalReference: "OPS-41" } as const;
    const secret = (name: string) => (name === MERCHANT.secretName ? SERVICE_ACCOUNT : undefined);
    for (const [googleMerchant, kept, reach] of [
      // This worker runs the lanes while the sync is off too: they fail what a person queued.
      [{ syncEnabled: false, dryRun: true }, secret, "off"],
      [{ syncEnabled: false, dryRun: false }, secret, "off"],
      [dryRun, secret, "dry-run"],
      [{ ...live, dryRun: true }, secret, "dry-run"],
      [live, secret, "live"],
      // Without its credential this worker fails row by row, and goes on doing so itself.
      [live, () => undefined, undefined],
    ] as const) {
      const { incumbents, native, env, errors } = await handOverDiscovery(GOOGLE_LANES, { googleMerchant }, kept);
      const why = `${reach} ${JSON.stringify(googleMerchant)}`;
      expect(incumbents, why).toEqual(GOOGLE_LANES);
      expect(native, why).toEqual(reach ? incumbents : []);
      expect(env.NATIVE_GOOGLE_MERCHANT_REACH, why).toBe(reach);
      expect(Object.values(env).includes(SERVICE_ACCOUNT), why).toBe(reach === "live");
      expect(errors, why).toEqual(
        reach ? [] : GOOGLE_LANES.flatMap((name) => refusal("host", "google-merchant", name)),
      );
    }
  });

  it("never configures the host for a job without its binding or wake decision", async () => {
    if (process.platform === "win32") return;
    for (const [options, reason] of [
      // Marketplace shares Catalog's role, which the host would refuse for every service.
      [{ urls: { marketplace: urls.catalog } }, "binding"],
      [{ commitWakes: false }, "wakes"],
    ] as const) {
      const { started, env, errors } = await start(options);
      expect(Object.keys(env).filter((name) => /NATIVE_JOB|MARKETPLACE/u.test(name))).toEqual([]);
      expect(started.jobRunners).toEqual({});
      expect(errors).toEqual(refusal("host", reason));
      expect(JSON.stringify(errors)).not.toContain("s3cret");
    }
    const { root, buildFile } = await scratch();
    await expect(
      startDiscoveryCategoryHost({
        urls: { ...urls, marketplace },
        logger: { info: () => {}, warn: () => {}, error: () => {} },
        socketRoot: root,
        buildFile,
        jobs,
      }),
    ).rejects.toThrow("refused");
  });
});

describe("platform-worker native job wiring", () => {
  const flat = readFileSync(new URL("../src/main.ts", import.meta.url), "utf8").replace(/\s+/gu, "");
  /** What the settings give the host. */
  const parts = readFileSync(new URL("../src/native-host-parts.ts", import.meta.url), "utf8").replace(/\s+/gu, "");

  it("checks the schedules before it waits for the host and hands them over only when listed", () => {
    const checked = flat.indexOf("constlistedNativeJobs=nativeJobSchedules(config.nativeJobs,config);");
    expect(checked).toBeGreaterThan(0);
    expect(checked).toBeLessThan(flat.indexOf("awaitadmitDiscoveryCategoryStartup("));
    expect(flat).toContain("...(nativeJobs.length>0?{jobs:nativeJobs}:{}),");
    expect(flat).toContain("control:pools.control,pools,logger,");
    expect(parts).toContain(
      '...(config.moneyMovement.kind==="stripe"&&config.paymentProcessor.kind==="stripe"?{stripe:{secretKey:config.moneyMovement.secretKey,',
    );
    expect(parts).toContain('...(config.postage.kind==="easypost"?{easyPost:{apiKey:config.postage.apiKey,');
    // By the setting this worker's own Payments is given.
    expect(parts).toContain("prepaidBalance:createSettlementPrepaidBalanceSwitch().acceptsFunding(),");
    expect(flat).toContain("prepaidBalanceSwitch:createSettlementPrepaidBalanceSwitch(),");
    // By the setting this worker's own Channels is given.
    expect(parts).toContain(
      "ebayListings:{labels:config.ebayListingLabelsEnabled,stock:config.ebayListingStockEnabled,photos:config.ebayListingPhotosEnabled,},",
    );
    expect(flat).toContain("ebayListingLabelsEnabled:config.ebayListingLabelsEnabled,");
    // In the bucket this worker's own Marketplace keeps them.
    expect(parts).toContain("constlistingPictures=nativePictures(config.supportEvidenceStorage,exists);");
    expect(parts).toContain("...(listingPictures?{listingPictures}:{}),");
    expect(flat).toContain("listingPhotoStorage:createCatalogAssetStorage(config.supportEvidenceStorage),");
    // What Discovery's jobs need is given only where this worker would schedule them.
    expect(parts).toContain("constvoyage=nativeVoyageAccount(config.discoverySearchEmbeddings);");
    expect(parts).toContain("...(voyage?{voyage}:{}),");
    expect(parts).toContain("constgoogleShopping=nativeGoogleShopping(config);");
    expect(parts).toContain("...(googleShopping?{googleShopping}:{}),");
    // The credential is the one this worker's own client signs in with.
    const secret = "(secretName)=>process.env[secretName]";
    expect(parts).toContain(`constgoogleMerchant=nativeGoogleMerchant(config.googleMerchant,${secret});`);
    expect(flat).toContain(`createGoogleShoppingMerchantClient(config.googleMerchant,mode,logger,${secret},)`);
    expect(parts).toContain("...(googleMerchant?{googleMerchant}:{}),");
    // The mode is the one this worker's own Google Shopping schedules queue.
    const own = readFileSync(
      new URL(
        "../../../bounded-contexts/discovery/support/runtime-support/google-shopping-worker-jobs.ts",
        import.meta.url,
      ),
      "utf8",
    ).replace(/\s+/gu, "");
    expect(own.split('mode:input.googleMerchant.dryRun?"dry-run":"live",').length).toBeGreaterThan(2);
    for (const dryRun of [true, false])
      expect(
        nativeGoogleShopping({
          ...DISCOVERY_SETTINGS,
          googleMerchant: { ...DISCOVERY_SETTINGS.googleMerchant, dryRun },
        }),
      ).toEqual({ ...GOOGLE_SHOPPING, mode: dryRun ? "dry-run" : "live" });
  });

  it("tells the host how to send email only once it knows how", () => {
    expect(parts).toContain("constemail=nativeEmail(config.notificationEmail,config.mobileMessaging);");
    expect(parts).toContain("...(email?{email}:{}),");
  });

  it("tells the host what allows this worker's own evidence cleanup, and only while something does", () => {
    expect(flat).toContain("...supportEvidenceCleanupHostPort,");
    expect(parts).toContain(
      "constevidence=nativeEvidence(hostPorts.supportEvidenceCleanup,config.supportEvidenceStorage);",
    );
    expect(parts).toContain("...(evidence?{evidence}:{}),");
  });

  it("tells the host of the eBay application and the keyring this worker's own jobs have", () => {
    expect(parts).toContain(
      "ebay:{application:config.ebayOAuthConfiguration,keyring:config.channelCredentialKeyring},",
    );
    expect(flat).toContain(
      "channelCredentialKeyring:config.channelCredentialKeyring,ebayOAuthConfiguration:config.ebayOAuthConfiguration,",
    );
  });

  it("tells the host only of jobs this worker composed", () => {
    const steps = [
      // A composition that fails frees the startup admission as well.
      "jobComposition=composeJobs(runtime);}catch(error){",
      "constnativeJobs=composedNativeJobs(listedNativeJobs,jobComposition);",
      "awaitstartDiscoveryCategoryNative({",
    ].map((step) => flat.indexOf(step));
    expect(Math.min(...steps)).toBeGreaterThan(0);
    expect(steps).toEqual([...steps].sort((a, b) => a - b));
  });

  it("runs a job in one place only, apart from the TypeScript jobs and the pool budget", () => {
    // Every group of TypeScript runners is what the native ones left of it.
    expect(flat).toContain(
      "const{groups:jobRunners,native:nativeJobRunners}=placeNativeJobs(jobComposition,hostedJobRunners);",
    );
    expect(flat).toContain('createRunnerGroup("jobs",jobRunners.jobs,');
    // One slot no other job can hold, for the lanes that send listing changes.
    expect(flat).toContain(
      'createRunnerGroup("outbound-jobs",jobRunners["outbound-jobs"],1,undefined,undefined,createDueListingSendersRead(pools.channels,',
    );
    expect(flat).toContain('createRunnerGroup("inventory-jobs",jobRunners["inventory-jobs"],');
    expect(flat).toContain('createRunnerGroup("scheduled",jobRunners.scheduled,');
    expect(flat.match(/\bjobComposition\b/gu)).toHaveLength(3);
    // Those that take turns with the projections wait for theirs together at a host with a schedule,
    // and in one slot of this worker without one.
    expect(flat).toContain(
      "constturnTakingJobRunners=nativeJobRunners.filter((runner)=>!nativeJobRunsApart(runner.nameasNativeJobName));",
    );
    expect(flat).toContain(
      ":turnTakingJobRunners,nativeSchedule?turnTakingJobRunners.length:1,undefined,undefined,nativeSchedule?dueJobs:undefined,),",
    );
    expect(flat).toContain("constreadDueJobs=createDueScheduledRunnersRead(pools.control,config.workerId,");
    expect(flat).toContain("dueRunners:group.dueRunners,");
    // One slot for the admission of the long ones, so a long pass holds back no short job.
    expect(flat).toContain(
      "constapartJobRunners=nativeJobRunners.filter((runner)=>nativeJobRunsApart(runner.nameasNativeJobName));",
    );
    expect(flat).toContain(
      "runnerGroupCapacityInputs(runnerGroups.filter((group)=>group.name!==NATIVE_JOBS_RUNNER_GROUP&&group.name!==APART_NATIVE_JOBS_RUNNER_GROUP,),),",
    );
    // A lane goes on with its next slice as soon as every other had a turn, as it does in TypeScript.
    expect(flat).toContain(
      'skipIdleWaitAfterWork:["jobs","inventory-jobs","outbound-jobs",APART_NATIVE_JOBS_RUNNER_GROUP].includes(group.name,),',
    );
  });
});
