#!/usr/bin/env node
// What the TypeScript worker gives its native host, as cases that a worker without Node is held to:
// deployables/platform-worker/native/tests/worker_cases.json.
//
//   node --import tsx ./scripts/__tests__/native-worker-host.mjs           report; exit 1 when something does not hold
//   node --import tsx ./scripts/__tests__/native-worker-host.mjs --write   write the file
import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { channelsServicesMembers } from "../../bounded-contexts/channels/support/runtime-support/services.ts";
import { collectNotificationOutboxContextNames } from "../../bounded-contexts/notifications/server.ts";
import { createTaxQuoteHostPort } from "../../bounded-contexts/ordering/server.ts";
import { createSupportEvidenceCleanupHostPort } from "../../bounded-contexts/platform-operations/server.ts";
import {
  getPlatformWorkerContextsForRuntimeProfile,
  loadConfig,
} from "../../deployables/platform-worker/src/config.ts";
import { workerContextRegistry } from "../../deployables/platform-worker/src/context-registry.ts";
import { startDiscoveryCategoryNative } from "../../deployables/platform-worker/src/discovery-category-host.ts";
import { nativeHostParts } from "../../deployables/platform-worker/src/native-host-parts.ts";
import {
  composedNativeJobs,
  NATIVE_JOBS,
  nativeJobIncumbent,
  nativeJobSchedules,
} from "../../deployables/platform-worker/src/native-jobs.ts";
import { NATIVE_SHARED_GROUPS } from "../../deployables/platform-worker/src/native-shared-groups.ts";
import { createPlatformWorkerJobComposition } from "../../deployables/platform-worker/src/worker-job-composition.ts";
import { repoRoot } from "../lib/repo.mjs";

const casesPath = path.join(repoRoot, "deployables/platform-worker/native/tests/worker_cases.json");
/** Which variables there are is what the reader of the settings is held to. */
const settings = JSON.parse(
  readFileSync(path.join(repoRoot, "infrastructure/platform-runtime/native-worker-settings/tests/cases.json"), "utf8"),
);
const contexts = getPlatformWorkerContextsForRuntimeProfile("public");
const silent = { info() {}, warn() {}, error() {} };

/** A service of which everything is there. Composing the jobs asks which parts a service has and calls none. */
function whole(parts = {}, target = () => whole()) {
  return new Proxy(target, {
    has: () => true,
    get: (_, name) => (typeof name === "symbol" || name === "then" ? undefined : name in parts ? parts[name] : whole()),
  });
}

/** Channels' services, whose members and kinds are looked at one by one. */
function channels(parts) {
  const { closeAccountConnections, projectors, ...members } = Object.fromEntries(
    channelsServicesMembers.map((name) => [name, whole(parts[name], {})]),
  );
  return { ...members, closeAccountConnections: () => {}, projectors: [] };
}

const byBytes = (left, right) => (left < right ? -1 : left > right ? 1 : 0);

/** The jobs this worker runs in TypeScript, as its settings leave them. */
function composed(config, { supportEvidenceCleanup, voyage }) {
  const parts = {
    discovery: { searchEmbeddings: voyage && whole() },
    "platform-operations": { supportRequests: whole({ attachmentCleanup: whole(supportEvidenceCleanup) }) },
  };
  const names = getPlatformWorkerContextsForRuntimeProfile(config.runtimeProfile);
  const services = Object.fromEntries(names.map((name) => [name, whole(parts[name], {})]));
  services.channels = channels({
    ebayConnection: { enabled: config.ebayOAuthConfiguration !== null },
    ebayOutsideChanges: { enabled: config.ebayListingComparisonEnabled },
    channelListingRecheck: { enabled: config.channelListingRecheckEnabled },
  });
  const mountedContexts = names.map((contextName) => ({ contextName, services: whole(), pool: whole() }));
  return createPlatformWorkerJobComposition(
    {
      services,
      runtime: { services, mountedContexts },
      ports: { googleShoppingMerchantClientForMode() {} },
      config,
      controlPlane: whole(),
      logger: silent,
      notification: {
        emailAdapter: whole(),
        mobileMessageAdapters: () => [],
        outboxContextNames: collectNotificationOutboxContextNames(workerContextRegistry),
      },
    },
    { workSignalCleanup: () => ({ workSignalStore: whole(), intervalMs: 1 }), retentionSweep: () => ({ targets: [] }) },
  );
}

/** Why the worker keeps something from its host, in one word. */
function reason({ type, reason: named }, message) {
  if (named) return named;
  if (message.includes("untaxed")) return "untaxed-orders";
  if (message.includes("Stripe")) return "stripe";
  if (message.includes("binding")) return "binding";
  throw new Error(`${type}: ${message}`);
}

/** The worker's start as far as its host: what that is given, what is refused it, and what the worker does not run. */
async function tell(env) {
  const own = process.env;
  const directory = mkdtempSync(path.join(tmpdir(), "native-worker-host-"));
  const buildFile = path.join(directory, "build");
  writeFileSync(buildFile, `src-${"0".repeat(40)}`);
  // A key is no text for a file: each run makes its own.
  env = Object.fromEntries(Object.entries(env).map(([name, value]) => [name, value === "{keyring}" ? keyring : value]));
  process.env = { ...env };
  try {
    const config = loadConfig();
    const ports = {
      ...createSupportEvidenceCleanupHostPort(config, silent, () => whole()),
      ...createTaxQuoteHostPort(config),
    };
    const parts = nativeHostParts(config, ports, () => true);
    const incumbents = composed(config, { ...ports, ...parts });
    const jobs = composedNativeJobs(nativeJobSchedules(config.nativeJobs, config), incumbents);
    const refused = [];
    let environment;
    const admission = whole();
    await startDiscoveryCategoryNative({
      startup: { mode: "native", admission, dispatchAdmission: admission, deliveryAdmission: admission, end() {} },
      projectionGroups: [],
      control: whole(),
      pools: {},
      shared: config.nativeProjectionGroups,
      jobs,
      ...parts,
      logger: {
        ...silent,
        error(message, fields) {
          const [, part] = /^(?:discovery-)?(.+?)(?:-host)?\.boot_refused$/.exec(fields.type) ?? [];
          if (part && fields.stage !== "dispatcher") refused.push([fields.job ?? part, reason(fields, message)]);
        },
      },
      launch: {
        buildFile,
        socketRoot: directory,
        environment: env,
        spawnProcess(_binary, _parts, options) {
          environment = options.env;
          throw new Error("The host is not started.");
        },
      },
    }).catch(() => {});
    if (!environment) refused.push(["host", "binding"]);
    const names = new Set(jobs.map(({ name }) => name));
    return {
      runs: Object.values(incumbents)
        .flat()
        .map(({ name }) => natives.get(name) ?? name)
        .sort(byBytes),
      leftOut: config.nativeJobs.filter((name) => !names.has(name)),
      ...(refused.length > 0 ? { refused } : { given: settled(environment, env) }),
    };
  } finally {
    process.env = own;
    rmSync(directory, { recursive: true, force: true });
  }
}

/** The native jobs, by the names of the TypeScript runners they stand for. */
const natives = new Map(Object.keys(NATIVE_JOBS).map((name) => [nativeJobIncumbent(name), name]));

/** Every projection group of the worker, as its contexts' contracts have them. */
const projections = [
  ...new Set(
    [...contexts].flatMap((name) => {
      const contract = path.join(repoRoot, "bounded-contexts", name, "tests/worker-graph.contract.json");
      if (!existsSync(contract)) return [];
      const { runners } = JSON.parse(readFileSync(contract, "utf8"));
      return runners.map(({ targetContextName, projectionName }) => `${targetContextName}:${projectionName}`);
    }),
  ),
].sort(byBytes);

const keyring = JSON.stringify({
  activeKeyId: "a",
  keys: [{ keyId: "a", keyBase64: randomBytes(32).toString("base64") }],
});

/** The host's variables, without where its sockets are and without those it has from the worker as they are. */
function settled(environment, env) {
  const directory = path.dirname(environment.DISCOVERY_CATEGORY_SOCKET);
  return Object.fromEntries(
    Object.entries(environment)
      .filter(([name, value]) => env[name] !== value)
      .map(([name, value]) => [name, value.startsWith(directory) ? "socket" : value === keyring ? "{keyring}" : value])
      .sort(([left], [right]) => (left < right ? -1 : 1)),
  );
}

/** What another one has in place of these, with null for what it has not. */
function changes(before, after) {
  const names = [...new Set([...Object.keys(before), ...Object.keys(after)])].sort();
  return Object.fromEntries(
    names.filter((name) => before[name] !== after[name]).map((name) => [name, after[name] ?? null]),
  );
}

const token = (context) => context.replaceAll("-", "_").toUpperCase();
const role = (context) => `${context.replaceAll("-", "_")}_app`;
const urls = (prefix, url) =>
  Object.fromEntries([...contexts].map((context) => [`${prefix}_${token(context)}`, url(context)]));
const pooled = (context) => `postgresql://${role(context)}:a@pool.example:25061/${context}-pool?sslmode=verify-full`;
const direct = (context) => `postgresql://${role(context)}:a@db.example:25060/${context.replaceAll("-", "_")}`;
const deployed = {
  DEPLOYMENT_ENVIRONMENT: "staging",
  WORKER_ID: "worker-1",
  STRIPE_CONNECT_WEBHOOK_SECRET: "b",
  ...urls("DATABASE_URL", pooled),
  ...urls("BOOTSTRAP_DATABASE_URL", direct),
  PLATFORM_CONTROL_DATABASE_URL: pooled("control"),
  BOOTSTRAP_PLATFORM_CONTROL_DATABASE_URL: direct("control"),
  ...Object.fromEntries(
    [
      "WORKER_DISCOVERY_CATEGORY_HOST",
      "WORKER_DISCOVERY_SEARCH_HOST",
      "WORKER_DISCOVERY_PICKER_HOST",
      "WORKER_NATIVE_IDLE_CHECK",
      "WORKER_NATIVE_SCHEDULER",
    ].map((name) => [name, "native"]),
  ),
};
const bucket = (prefix) => ({
  [`${prefix}_STORAGE_KIND`]: "s3",
  [`${prefix}_S3_BUCKET`]: "files",
  [`${prefix}_S3_REGION`]: "nyc3",
  [`${prefix}_S3_ENDPOINT`]: "https://nyc3.example",
  [`${prefix}_S3_ACCESS_KEY_ID`]: "a",
  [`${prefix}_S3_SECRET_ACCESS_KEY`]: "b",
  [`${prefix}_PUBLIC_BASE_URL`]: "https://files.example",
});
const stripe = {
  STRIPE_SECRET_KEY: "sk_test_a",
  STRIPE_PUBLISHABLE_KEY: "pk_test_a",
  STRIPE_WEBHOOK_SECRET: "a",
};
const accounts = {
  ...stripe,
  ...bucket("CATALOG_ASSET"),
  ...bucket("MARKETPLACE_LISTING_PHOTO"),
  EASYPOST_API_KEY: "a",
  VOYAGE_API_KEY: "a",
  NOTIFICATION_EMAIL_PROVIDER: "amazon-ses",
  SES_AWS_REGION: "us-east-1",
  SES_AWS_ACCESS_KEY_ID: "a",
  SES_AWS_SECRET_ACCESS_KEY: "b",
  SES_FROM_EMAIL: "hello@example.com",
  SES_CONFIGURATION_SET_NAME: "c",
  SES_SOURCE_ARN: "d",
  GOOGLE_MERCHANT_SYNC_ENABLED: "true",
  GOOGLE_MERCHANT_ACCOUNT_ID: "1",
  GOOGLE_MERCHANT_API_DATA_SOURCE_ID: "2",
  GOOGLE_MERCHANT_CREDENTIAL_SECRET_NAME: "GOOGLE_KEY",
  EBAY_APPLICATION_CLIENT_ID: "a",
  EBAY_APPLICATION_CLIENT_SECRET: "SBX-b",
  EBAY_OAUTH_RUNAME: "c",
  CHANNELS_CREDENTIAL_KEYRING_JSON: "{keyring}",
};
const instance = JSON.stringify(["support-deployment-instance/v1", "staging", "a"]);
const evidence = {
  CHASE_SETS_DEPLOYMENT_INSTANCE: instance,
  CHASE_SETS_IMPLEMENTATION_SHA: "0123456789abcdef0123456789abcdef01234567",
  SUPPORT_EVIDENCE_CLEANUP_BINDING_JSON: JSON.stringify({
    version: 1,
    environment: "staging",
    deploymentInstance: instance,
    bindingId: "binding-1",
    revision: 1,
    active: true,
  }),
};
const groups = Object.keys(NATIVE_SHARED_GROUPS);
const jobs = Object.keys(NATIVE_JOBS);
/** What each scheduled job's interval is read from. */
const intervals = Object.keys(settings.defaults)
  .filter((name) => name.startsWith("intervals."))
  .map((name) => name.slice("intervals.".length));
/** A staging worker with every group and job there is, all their accounts, and every switch that lets one run. */
const everything = {
  ...deployed,
  ...accounts,
  ...evidence,
  WORKER_NATIVE_PROJECTION_GROUPS: groups.join(","),
  WORKER_NATIVE_JOBS: jobs.join(","),
  CATALOG_DISPLAY_IDENTITY_RECOMPUTE_ENABLED: "true",
  EBAY_LISTING_COMPARISON_ENABLED: "true",
  EBAY_LISTING_PHOTOS_ENABLED: "true",
  LOST_DISPUTE_CANCELLATION_FROM: "2027-01-15T00:00:00.000Z",
  SOURCE_OBSERVATION_BULK_JOB_LANE_COUNT: "2",
};
const none = (env, pattern = /./) =>
  Object.fromEntries(Object.keys(env).flatMap((name) => (pattern.test(name) ? [[name, null]] : [])));
const at = (environment, others = {}) => ({
  DEPLOYMENT_ENVIRONMENT: environment,
  SUPPORT_EVIDENCE_CLEANUP_BINDING_JSON: evidence.SUPPORT_EVIDENCE_CLEANUP_BINDING_JSON.replace(
    '"environment":"staging"',
    `"environment":"${environment}"`,
  ),
  ...others,
});
const production = at("production", {
  STRIPE_SECRET_KEY: "sk_live_a",
  STRIPE_PUBLISHABLE_KEY: "pk_live_a",
  EBAY_PRODUCTION_CONNECTION_ENABLED: "true",
  EBAY_APPLICATION_CLIENT_SECRET: "PRD-b",
});
const previewed = (context) =>
  `postgresql://${role(context)}:a@preview-db:5432/${context.replaceAll("-", "_")}?sslmode=disable`;
const scrydex = { SCRYDEX_API_KEY: "a", SCRYDEX_TEAM_ID: "b" };
const each = (names, value) => Object.fromEntries(names.map((name, i) => [name, value(i)]));

/** What each case has in place of the variables of everything; null for none. */
const written = {
  "no groups and no jobs": { WORKER_NATIVE_PROJECTION_GROUPS: null, WORKER_NATIVE_JOBS: null },
  "no accounts": none({ ...accounts, ...evidence }),
  "no switches": {
    CATALOG_DISPLAY_IDENTITY_RECOMPUTE_ENABLED: null,
    EBAY_LISTING_COMPARISON_ENABLED: null,
    LOST_DISPUTE_CANCELLATION_FROM: null,
    GOOGLE_MERCHANT_SYNC_ENABLED: null,
    DISCOVERY_SEARCH_EMBEDDINGS: "off",
  },
  "other decisions": {
    DISCOVERY_ALIAS_SEARCH: "off",
    CHASE_SETS_MARKETPLACE_INDEXING: "off",
    SETTLEMENT_PREPAID_BALANCE_ENABLED: "true",
    EBAY_LISTING_LABELS_ENABLED: "true",
    EBAY_LISTING_STOCK_ENABLED: "true",
    EBAY_LISTING_PHOTOS_ENABLED: "false",
    CUSTOMER_FEEDBACK_ATTENTION_TEAM_RECIPIENT_USER_IDS: "usr_b,usr_a",
  },
  "commits that wake nobody": { PLATFORM_EVENT_STORE_WAKE_NOTIFICATIONS_ENABLED: "off" },
  "commits of two contexts that wake": { PLATFORM_PROJECTION_WAKE_SOURCE_CONTEXTS: "marketplace,auth,payments" },
  "intervals of their own": each(intervals, (i) => `${2_001 + i}.5`),
  "intervals under a millisecond": each(intervals, () => "0.25"),
  "no intervals": each(intervals, () => "0"),
  "stops for the providers": {
    CATALOG_INTEGRATION_CONTROL_PLANE_MODE: " Read-Only ",
    CATALOG_INTEGRATION_DISABLED_PROVIDER_ADAPTERS: "tcgdex",
    CATALOG_INTEGRATION_POKEMON_PRODUCTION_SIGNOFF_REFERENCE: "record-1",
    CATALOG_INTEGRATION_PROMOTION_DISABLED: "true",
  },
  "a second lane of each but the imports": Object.fromEntries(
    Object.keys(settings.defaults)
      .filter((name) => name.startsWith("lanes.") && !name.includes("SOURCE_OBSERVATION_INTEGRATION"))
      .map((name) => [name.slice("lanes.".length), "2"]),
  ),
  "a second lane of imports": { SOURCE_OBSERVATION_INTEGRATION_JOB_LANE_COUNT: "2" },
  "a number of import lanes that is none": { SOURCE_OBSERVATION_INTEGRATION_JOB_LANE_COUNT: "" },
  "one lane of promotions": { SOURCE_OBSERVATION_BULK_JOB_LANE_COUNT: "1" },
  "a number of promotion lanes that is none": { SOURCE_OBSERVATION_BULK_JOB_LANE_COUNT: "" },
  "promotions that claim more at once": {
    SOURCE_OBSERVATION_BULK_JOB_WORKFLOW_MAX_ACTIVE_CLAIMS: "4",
    SOURCE_OBSERVATION_BULK_JOB_MAX_ACTIVE_CLAIMS_PER_JOB: "2",
  },
  "a key for Scrydex": { SCRYDEX_API_KEY: "a" },
  "an account at Scrydex in staging": scrydex,
  "an account at Scrydex in production": { ...production, ...scrydex },
  "listings that are checked again": { CHANNEL_LISTING_RECHECK_ENABLED: "true" },
  "services at other addresses": {
    STRIPE_API_BASE_URL: "http://127.0.0.1:1",
    EASYPOST_API_BASE_URL: "http://localhost:2/v2",
    EASYPOST_MODE: "production",
    ...none(accounts, /_S3_ENDPOINT$/),
    CATALOG_ASSET_S3_FORCE_PATH_STYLE: "true",
    MARKETPLACE_LISTING_PHOTO_S3_FORCE_PATH_STYLE: "true",
  },
  "services where none may be": {
    STRIPE_API_BASE_URL: "http://stripe.example",
    EASYPOST_API_BASE_URL: "https://easypost.example/?a",
    CATALOG_ASSET_PUBLIC_BASE_URL: "https://files.example/?a",
    MARKETPLACE_LISTING_PHOTO_S3_ENDPOINT: "https://nyc3.example/files",
  },
  "Stripe at a path": { STRIPE_API_BASE_URL: "https://stripe.example/v1" },
  "keys no header can carry": {
    STRIPE_SECRET_KEY: "sk_test_a:b",
    EASYPOST_API_KEY: "a b",
    VOYAGE_API_KEY: "a b",
    SES_AWS_SECRET_ACCESS_KEY: "a b",
    CATALOG_ASSET_S3_SECRET_ACCESS_KEY: "a b",
    MARKETPLACE_LISTING_PHOTO_S3_ACCESS_KEY_ID: "\u00e4",
  },
  "names no address can carry": {
    VOYAGE_EMBEDDING_MODEL: "voyage 4",
    SES_AWS_REGION: "US",
    CATALOG_ASSET_S3_BUCKET: "Files",
    MARKETPLACE_LISTING_PHOTO_S3_BUCKET: "a_b",
    GOOGLE_MERCHANT_ACCOUNT_ID: "1/2",
  },
  "buckets without keys": none(accounts, /_S3_(SECRET_ACCESS_KEY|ACCESS_KEY_ID)$/),
  "photos without keys while nobody may bring them": {
    ...none(accounts, /^MARKETPLACE_LISTING_PHOTO_S3_(SECRET_ACCESS_KEY|ACCESS_KEY_ID)$/),
    EBAY_LISTING_PHOTOS_ENABLED: null,
  },
  "a sender without an address": { SES_FROM_EMAIL: "hello" },
  "a sender by name": { SES_FROM_EMAIL: "Chase Sets <hello@example.com>" },
  "no email": { NOTIFICATION_EMAIL_PROVIDER: "noop" },
  "text messages": {
    MOBILE_MESSAGING_PROVIDER: "twilio",
    TWILIO_ACCOUNT_SID: "a",
    TWILIO_AUTH_TOKEN: "b",
    TWILIO_MESSAGING_SERVICE_SID: "c",
  },
  "large batches for Voyage": { VOYAGE_EMBEDDING_BATCH_SIZE: "1001" },
  "a long wait for Voyage": { VOYAGE_EMBEDDING_TIMEOUT_MS: "45001" },
  "part of a millisecond for Voyage": { VOYAGE_EMBEDDING_RETRY_BACKOFF_BASE_MS: "0.5" },
  "other words with Voyage": {
    VOYAGE_EMBEDDING_BATCH_SIZE: "1000",
    VOYAGE_EMBEDDING_TIMEOUT_MS: "45000",
    VOYAGE_EMBEDDING_MAX_ATTEMPTS: "2",
    VOYAGE_EMBEDDING_RETRY_BACKOFF_BASE_MS: "1",
    VOYAGE_EMBEDDING_RETRY_BACKOFF_MAX_MS: "3",
  },
  "part of a day for Google": {
    GOOGLE_SHOPPING_REFRESH_WINDOW_DAYS: "2.5",
    GOOGLE_SHOPPING_MAINTENANCE_BATCH_SIZE: "7",
  },
  "a shop with an approval": { GOOGLE_MERCHANT_PRODUCTION_SYNC_APPROVAL_REFERENCE: "record-17" },
  "a live shop without its key": {
    GOOGLE_MERCHANT_DRY_RUN: "false",
    GOOGLE_MERCHANT_PRODUCTION_SYNC_APPROVAL_REFERENCE: "record-17",
  },
  "no eBay application": none(accounts, /^EBAY_/),
  "no keyring": { CHANNELS_CREDENTIAL_KEYRING_JSON: null },
  "a binding for elsewhere": { CHASE_SETS_IMPLEMENTATION_SHA: "b" },
  production,
  "production with taxes from a provider": { ...production, TAX_PROVIDER_BACKED_QUOTES_REQUIRED: "true" },
  "taxes from a provider elsewhere": { TAX_PROVIDER_BACKED_QUOTES_REQUIRED: "true" },
  preview: at("preview", {
    CHASE_SETS_PREVIEW_POSTGRES_HOST: "preview-db",
    PLATFORM_CONTROL_DATABASE_URL: previewed("control"),
    BOOTSTRAP_PLATFORM_CONTROL_DATABASE_URL: previewed("control"),
    ...urls("DATABASE_URL", previewed),
    ...urls("BOOTSTRAP_DATABASE_URL", previewed),
  }),
  "a preview with its databases elsewhere": at("preview", { CHASE_SETS_PREVIEW_POSTGRES_HOST: "preview-db" }),
  "a development stack": at("local", {
    WORKER_DISCOVERY_HOST_BINARY: "/home/dev/host",
    CHASE_SETS_DEV_POSTGRES_CA: "/home/dev/ca.crt",
  }),
  "a pool that is the database": { DATABASE_URL_PRICING: direct("pricing") },
  "a control pool that is the database": { PLATFORM_CONTROL_DATABASE_URL: direct("control") },
  "a pool of another role": { DATABASE_URL_PRICING: pooled("pricing").replace("pricing_app", "other_app") },
  "a context without an address": { BOOTSTRAP_DATABASE_URL_CHANNELS: null },
  "no address for the picker": { BOOTSTRAP_DATABASE_URL_COLLECTIONS: null },
  "a context that is another": { BOOTSTRAP_DATABASE_URL_PAYMENTS: direct("settlement") },
  "a role in capitals": { BOOTSTRAP_DATABASE_URL_AUTH: direct("auth").replace("auth_app", "Auth") },
  "a role without a password": { BOOTSTRAP_DATABASE_URL_AUTH: direct("auth").replace(":a@", "@") },
  "no address for Discovery": { BOOTSTRAP_DATABASE_URL_DISCOVERY: "mysql://discovery_app:a@db.example/discovery" },
};

const changed = (env, others) =>
  Object.fromEntries(Object.entries({ ...env, ...others }).filter(([, value]) => value !== null));
const base = await tell(everything);
if (base.leftOut.length > 0 || base.refused)
  throw new Error(`Not everything runs with everything: ${JSON.stringify([base.leftOut, base.refused])}`);
const cases = [];
for (const [name, others] of Object.entries(written)) {
  const { given, runs, ...answer } = await tell(changed(everything, others));
  cases.push({
    name,
    env: others,
    begins: runs.filter((job) => !base.runs.includes(job)),
    ends: base.runs.filter((job) => !runs.includes(job)),
    ...answer,
    ...(given && { given: changes(base.given, given) }),
  });
}
const file = { projections, everything: { env: everything, ...base }, cases };
const text = `${JSON.stringify(file, null, 2)}\n`;
if (process.argv.includes("--write")) {
  writeFileSync(casesPath, text);
  console.log(`${cases.length} cases`);
} else if (!isDeepStrictEqual(JSON.parse(readFileSync(casesPath, "utf8")), file)) {
  console.error("worker_cases.json is out of date. Write it with --write, then run the tests of the host's crate.");
  process.exitCode = 1;
}
