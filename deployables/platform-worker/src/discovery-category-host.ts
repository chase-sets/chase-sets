import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { rmSync } from "node:fs";
import { mkdtemp, readFile, rm, stat, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DiscoveryLocalHost } from "./config";
import {
  nativeCatalogImportEnvironment,
  nativeCatalogPromotionEnvironment,
  nativeHostImportsCatalog,
  nativeListingPictureEnvironment,
  nativeCatalogProviderEnvironment,
  validNativePictures,
  type NativePictures,
} from "./native-catalog-jobs";
import { nativeHostLines } from "./native-host-lines";
import {
  isNativeJobName,
  isNativeJobReason,
  NATIVE_JOBS,
  nativeEbayEnvironment,
  type NativeEbayListings,
  nativeEbayListingVariables,
  nativeEmailEnvironment,
  nativeGoogleMerchantEnvironment,
  nativeEvidenceEnvironment,
  nativeGoogleShoppingEnvironment,
  nativeJobAlarms,
  nativeJobAsksCatalogProviders,
  nativeJobAsksEasyPost,
  nativeJobAsksGoogle,
  nativeJobAsksStripe,
  nativeJobDeletesEvidence,
  nativeJobAsksVoyage,
  nativeJobEbayListingSetting,
  nativeJobFurtherContexts,
  nativeJobQueuesForGoogle,
  nativeJobImportsCatalog,
  nativeJobPromotesCatalog,
  nativeJobSends,
  nativeJobReadsPrepaidSetting,
  nativeJobUsesEbay,
  nativeJobWarning,
  nativeJobVariable,
  nativeJobDelivers,
  nativeJobRunsApart,
  nativeJobStandsAlone,
  nativeJobWaitsForReaders,
  nativeVoyageEnvironment,
  validNativeEasyPostAccount,
  validNativeEbay,
  validNativeEmail,
  validNativeGoogleMerchant,
  validNativeEvidence,
  validNativeGoogleShopping,
  validNativeJobInterval,
  validNativeJobFrom,
  validNativeJobRecipients,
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
} from "./native-jobs";
import {
  contextEnvironmentToken,
  hostContexts,
  isMultiSourceGroup,
  sharedGroupCascadeBudget,
  sharedGroupCascadesNatively,
  sharedGroupFurtherContexts,
  sharedGroupMemberCascadeBudget,
  isNativeSharedGroupName,
  NATIVE_SHARED_GROUPS,
  projectionContexts,
  sharedGroupIndexingVariable,
  sharedGroupAppends,
  sharedGroupAppliesInline,
  sharedGroupAsksStripe,
  sharedGroupUnhandledEventTypes,
  sharedGroupCreatesZeroTaxOrders,
  sharedGroupReacts,
  sharedGroupReadsIndexing,
  sharedGroupReadsPrepaidSetting,
  sharedGroupSocketVariable,
  sharedGroupSources,
  sharedGroupWakesVariable,
  type NativeSharedGroupName,
} from "./native-shared-groups";
import type { ContextProjectionGroup } from "@chase-sets/bounded-context-runtime";
import { isTransactionPooledDatabaseUrl, type PgQueryable } from "@chase-sets/event-core-postgres";
import {
  createLeaseHeldByOtherProbe,
  createProjectionLeaseProbe,
  createProjectionReceiptPublisher,
  createScheduledRunnerDueProbe,
} from "@chase-sets/platform-runtime/control-plane";
import { isDeclaredNativeHostGroup } from "@chase-sets/platform-runtime/native-host-projections";
import { isLoggableFailureCode } from "@chase-sets/platform-runtime/retention-sweep";
import {
  createCategoryProjectionSocket,
  createGroupProjectionDispatch,
  createGroupProjectionSocket,
  createIdleSocket,
  createJobSocket,
  createNativeJobSchedule,
  createNativeProjectionSchedule,
  createProjectionDispatch,
  createProjectionIdleCheck,
  createProjectionSocket,
  createProjectionGroupRunnerName,
  createScheduleSocket,
  idleHostFingerprint,
  jobHostFingerprint,
  ProjectionReplyRefusedError,
  ProjectionRequestNotRunError,
  scheduleHostFingerprint,
  type CategoryHostDatabase,
  type GroupBinding,
  type GroupHostSetting,
  type GroupProjectionPort,
  type HostDatabases,
  type HostPool,
  type HostProjection,
  type HostSetting,
  type JobReply,
  type LateAttestation,
  type NativeProjectionSchedule,
  type ProjectionBinding,
  type ProjectionDispatch,
  type ProjectionIdleCheck,
  type ProjectionPort,
  type ProjectionReply,
  type RecoveryRequest,
  type ScheduleHold,
  type SchedulePort,
  type WorkerRunner,
  type WorkerRunnerLoop,
} from "@chase-sets/platform-runtime/worker";
import {
  createPostgresWorkerLeasePort,
  type PlatformLease,
  type WorkerLeasePort,
} from "@chase-sets/platform-runtime/worker-lease";

/** Where the platform image installs the native host and its build id (see the root Dockerfile). */
export const DISCOVERY_CATEGORY_HOST_BINARY = "/usr/local/bin/chase-sets-discovery-projections";
export const DISCOVERY_CATEGORY_HOST_BUILD_FILE = "/usr/local/share/chase-sets/discovery-projections.build";

/**
 * The TypeScript projection group the native host replaces. createProjectionDispatch
 * holds the live group to every field, and the host attests the same contract.
 */
export const DISCOVERY_CATEGORY_PROJECTION_BINDING: ProjectionBinding = Object.freeze({
  targetContextName: "discovery",
  projectionName: "discovery-category-projection",
  projectionRevision: 1,
  subscriptionName: "discovery.catalog-category-projection",
  sourceContextName: "catalog",
  subscriptionVersion: 2,
  checkpointKey: "discovery-category-projection:catalog:v2",
  order: 10,
  eventTypes: Object.freeze([
    "catalog.category.created",
    "catalog.category.revised",
    "catalog.category.published",
    "catalog.category.deprecated",
    "catalog.category.archived",
    "catalog.catalog-item.created",
    "catalog.catalog-item.category-assigned",
    "catalog.catalog-item.category-removed",
    "catalog.catalog-item.published",
    "catalog.catalog-item.retired",
    "catalog.catalog-item.archived",
  ]),
});

/**
 * The search-item group the same host serves on its second socket when selected.
 * Its documents depend on the alias setting, which the host attests.
 */
export const DISCOVERY_SEARCH_PROJECTION_BINDING: ProjectionBinding = Object.freeze({
  targetContextName: "discovery",
  projectionName: "discovery-search-item-projection",
  projectionRevision: 2,
  subscriptionName: "discovery.catalog-search-projection",
  sourceContextName: "catalog",
  subscriptionVersion: 9,
  checkpointKey: "discovery-search-item-projection:catalog:v9",
  order: 10,
  // A pass may stop partway through one event's cascade, committing up to one chunk.
  cascadeBudget: 500,
  eventTypes: Object.freeze([
    "catalog.category.created",
    "catalog.category.revised",
    "catalog.category.published",
    "catalog.category.deprecated",
    "catalog.category.archived",
    "catalog.catalog-item.created",
    "catalog.catalog-item.blueprint-assigned",
    "catalog.catalog-item.field-value-set",
    "catalog.catalog-item.field-value-cleared",
    "catalog.catalog-item.category-assigned",
    "catalog.catalog-item.category-removed",
    "catalog.catalog-item.published",
    "catalog.catalog-item.metadata-revised",
    "catalog.catalog-item.display-identity-resolved",
    "catalog.catalog-item.aliases-resolved",
    "catalog.catalog-item.tags-set",
    "catalog.catalog-item.image-urls-set",
    "catalog.catalog-item.product-asset-sets-set",
    "catalog.catalog-item.image-fallback-set",
    "catalog.catalog-item.image-fallback-cleared",
    "catalog.catalog-item.retired",
    "catalog.catalog-item.archived",
    "catalog.blueprint.created",
    "catalog.blueprint.revised",
    "catalog.blueprint.dimensions-set",
    "catalog.field.created",
    "catalog.field.configured",
    "catalog.reference-record.created",
    "catalog.reference-record.revised",
    "catalog.reference-record.published",
    "catalog.reference-record.deprecated",
    "catalog.reference-record.archived",
    "catalog.dimension.created",
    "catalog.dimension.revised",
    "catalog.dimension.option-added",
    "catalog.dimension.option-revised",
    "catalog.dimension.options-reordered",
    "catalog.product-contents.resolved",
  ]),
});

/**
 * The Saved List picker group the same host serves on its third socket when
 * selected. It reads Collections, so it brings a fourth binding.
 */
export const DISCOVERY_PICKER_PROJECTION_BINDING: ProjectionBinding = Object.freeze({
  targetContextName: "discovery",
  projectionName: "discovery-saved-list-picker-projection",
  projectionRevision: 1,
  subscriptionName: "discovery.collections-saved-list-picker-projection",
  sourceContextName: "collections",
  subscriptionVersion: 1,
  checkpointKey: "discovery-saved-list-picker-projection:collections:v1",
  order: 6,
  eventTypes: Object.freeze([
    "collections.saved-list.created",
    "collections.saved-list.details-changed",
    "collections.saved-list.archived",
    "collections.saved-list.visibility-changed",
    "collections.saved-list.cover-changed",
    "collections.saved-list.line-added",
    "collections.saved-list.line-changed",
    "collections.saved-list.line-removed",
    "collections.saved-list.line-reordered",
  ]),
});

/**
 * A registered shared group's binding, taken from the worker's own group: the
 * host attests its runner's replay contract (revision, subscription, checkpoint,
 * events and streams) in its fingerprint, so a subscription that drifted from
 * the native runner refuses rather than misapplies. A shared group reads its one
 * registered source through one subscription, cascades only by the budget its
 * registry entry declares, which the subscription's chunk size must equal, and is
 * a reaction, or also applied by the API as it commits, exactly when its entry
 * says so.
 */
export function sharedGroupBinding(
  projectionGroups: readonly ContextProjectionGroup[],
  name: NativeSharedGroupName,
): ProjectionBinding {
  const registered = NATIVE_SHARED_GROUPS[name];
  const sources = sharedGroupSources(name);
  const source = sources.length === 1 ? sources[0] : undefined;
  const cascadeBudget = sharedGroupCascadeBudget(name);
  const cascadesNatively = sharedGroupCascadesNatively(name);
  const reacts = sharedGroupReacts(name);
  const further = sharedGroupFurtherContexts(name);
  const inline = sharedGroupAppliesInline(name);
  const unhandled = sharedGroupUnhandledEventTypes(name);
  const found = projectionGroups.filter(
    (group) =>
      group.targetContextName === registered.targetContextName && group.projectionName === registered.projectionName,
  );
  const group = found.length === 1 ? found[0] : undefined;
  const subscription = group?.subscriptionRunners.length === 1 ? group.subscriptionRunners[0] : undefined;
  if (
    !source ||
    !group ||
    !subscription ||
    group.sourceContextNames.length !== 1 ||
    group.sourceContextNames[0] !== source ||
    subscription.sourceContextName !== source ||
    subscription.targetContextName !== registered.targetContextName ||
    subscription.projectionName !== registered.projectionName ||
    subscription.projectionCascadeChunkSize !== (cascadesNatively ? undefined : cascadeBudget) ||
    subscription.handlerKind !== (reacts ? "reaction" : "projection") ||
    (subscription.inlineApply === true) !== inline ||
    !subscription.eventTypes?.length
  )
    throw new Error("Native shared group binding refused.");
  return Object.freeze({
    targetContextName: registered.targetContextName,
    projectionName: registered.projectionName,
    projectionRevision: group.projectionRevision,
    subscriptionName: subscription.subscriptionName,
    sourceContextName: source,
    subscriptionVersion: subscription.subscriptionVersion,
    checkpointKey: subscription.checkpointKey,
    order: subscription.order,
    ...(cascadeBudget === undefined ? {} : { cascadeBudget }),
    ...(cascadesNatively ? { cascadesNatively: true as const } : {}),
    eventTypes: Object.freeze([...subscription.eventTypes]),
    ...(unhandled.length ? { unhandledEventTypes: unhandled } : {}),
    ...(subscription.streamPrefixes ? { streamPrefixes: Object.freeze([...subscription.streamPrefixes]) } : {}),
    ...(reacts ? { handlerKind: "reaction" as const } : {}),
    ...(inline ? { inlineApply: true as const } : {}),
    ...(further.length ? { furtherContextNames: further } : {}),
  });
}

/**
 * The binding of a registered group that reads several sources: one member per
 * subscription, in the worker's subscription order, which must name the
 * registered sources in the host's binding order. Each member is bound as a
 * single-source group's one subscription is, cascades only by the budget the
 * registry entry declares for its source, which its chunk size must equal, and is
 * a reaction exactly when the entry says the group is.
 */
export function sharedGroupMultiBinding(
  projectionGroups: readonly ContextProjectionGroup[],
  name: NativeSharedGroupName,
): GroupBinding {
  const registered = NATIVE_SHARED_GROUPS[name];
  const sources = sharedGroupSources(name);
  const reacts = sharedGroupReacts(name);
  const further = sharedGroupFurtherContexts(name);
  const found = projectionGroups.filter(
    (group) =>
      group.targetContextName === registered.targetContextName && group.projectionName === registered.projectionName,
  );
  const group = found.length === 1 ? found[0] : undefined;
  const runners = group?.subscriptionRunners ?? [];
  if (
    sources.length < 2 ||
    !group ||
    runners.length !== sources.length ||
    group.sourceContextNames.length !== sources.length ||
    !sources.every((source) => group.sourceContextNames.includes(source)) ||
    !runners.every(
      (subscription, i) =>
        subscription.sourceContextName === sources[i] &&
        subscription.targetContextName === registered.targetContextName &&
        subscription.projectionName === registered.projectionName &&
        subscription.projectionCascadeChunkSize === sharedGroupMemberCascadeBudget(name, sources[i]!) &&
        subscription.handlerKind === (reacts ? "reaction" : "projection") &&
        !!subscription.eventTypes?.length,
    )
  )
    throw new Error("Native shared group binding refused.");
  return Object.freeze({
    targetContextName: registered.targetContextName,
    projectionName: registered.projectionName,
    projectionRevision: group.projectionRevision,
    ...(reacts ? { handlerKind: "reaction" as const } : {}),
    ...(further.length ? { furtherContextNames: further } : {}),
    members: Object.freeze(
      runners.map((subscription) =>
        Object.freeze({
          targetContextName: registered.targetContextName,
          projectionName: registered.projectionName,
          projectionRevision: group.projectionRevision,
          subscriptionName: subscription.subscriptionName,
          sourceContextName: subscription.sourceContextName,
          subscriptionVersion: subscription.subscriptionVersion,
          checkpointKey: subscription.checkpointKey,
          order: subscription.order,
          ...(subscription.projectionCascadeChunkSize === undefined
            ? {}
            : { cascadeBudget: subscription.projectionCascadeChunkSize }),
          eventTypes: Object.freeze([...subscription.eventTypes!]),
          ...(subscription.streamPrefixes ? { streamPrefixes: Object.freeze([...subscription.streamPrefixes]) } : {}),
        }),
      ),
    ),
  });
}

const DEPLOYED_BUILD = /^src-[0-9a-f]{40}$/u;
// What the host's fingerprint admits for a database or role name. A DigitalOcean
// transaction pool URL names its pool ("catalog-runtime"), never the database.
const IDENTIFIER = /^(?!pg_)[a-z0-9_]{1,63}$/u;
const POOL = /^[a-z0-9_-]{1,63}$/u;
const SCHEMA = "public";
// The host drains an admitted pass (75 s envelope) before it exits on SIGTERM.
const STOP_GRACE_MS = 85_000;
/**
 * How long the worker waits for host.stop(). The host is stopped after the wake,
 * push and pump steps of the drain, so the pod's termination grace must cover
 * that whole sequence plus this, not this alone.
 */
export const DISCOVERY_CATEGORY_HOST_STOP_TIMEOUT_MS = STOP_GRACE_MS + 5_000;
/** The host verifies its three bindings (with retries) before it binds its socket. */
const READY_TIMEOUT_MS = 90_000;
/**
 * A ready host answers its fingerprint at once, but a worker short of CPU or
 * memory can miss the answer. A shared group's boot check asks again while it has
 * no valid answer, for as long as all the groups' checks together have left; a
 * group reached after that is asked once, briefly. Those brief checks count too:
 * with 60 groups they add 15 s, which still fits beside
 * STARTUP_ADMISSION_DEADLINE_MS and READY_TIMEOUT_MS in the startup probe's 300 s.
 * The socket itself ends an unanswered request after 5 s.
 */
const SHARED_ATTEST: SharedAttestTiming = Object.freeze({
  attemptMs: 5_000,
  budgetMs: 40_000,
  leastMs: 250,
  retryMs: 500,
});
type SharedAttestTiming = Readonly<{ attemptMs: number; budgetMs: number; leastMs: number; retryMs: number }>;
const RESTART_MIN_MS = 1_000;
const RESTART_MAX_MS = 60_000;
// A host that ran this long before exiting starts its backoff over.
const HEALTHY_RUN_MS = 300_000;
/**
 * Inherited only to select the Postgres CA the way the host's connector does (a
 * pod, a CI runner, or a preview release's own Postgres), or to make it refuse
 * (disabled TLS checks).
 */
const TRUST_ENVIRONMENT = [
  "KUBERNETES_SERVICE_HOST",
  "GITHUB_ACTIONS",
  "RUNNER_TEMP",
  "DEPLOYMENT_ENVIRONMENT",
  "CHASE_SETS_PREVIEW_POSTGRES_HOST",
  "NODE_TLS_REJECT_UNAUTHORIZED",
] as const;
/** Where the chart mounts a preview release's own Postgres CA into its worker. */
export const PREVIEW_POSTGRES_CA = "/var/run/secrets/chase-sets/preview-postgres/ca.crt";

type HostLogger = Readonly<{
  info: (message: string, fields?: Record<string, unknown>) => void;
  warn: (message: string, fields?: Record<string, unknown>) => void;
  error: (message: string, fields?: Record<string, unknown>) => void;
}>;

function refused(): never {
  // Never echo a URL: it carries credentials.
  throw new Error("Discovery category host configuration refused.");
}

type HostTarget = Readonly<{ url: string; database: CategoryHostDatabase }>;

function databaseUrl(url: string | undefined) {
  // The host receives the raw string, so refuse what URL parsing would silently trim.
  if (!url || !/^[\x21-\x7e]+$/u.test(url)) refused();
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    refused();
  }
  if (!["postgres:", "postgresql:"].includes(parsed.protocol) || !parsed.password) refused();
  return { url, parsed, server: `${parsed.hostname}:${parsed.port || "5432"}` };
}

/** The identity the host will verify for one context URL, derived without exposing it. */
export function categoryHostTarget(configured: string | undefined): HostTarget {
  const { url, parsed, server } = databaseUrl(configured);
  let role: string;
  let database: string;
  try {
    role = decodeURIComponent(parsed.username);
    database = decodeURIComponent(parsed.pathname.slice(1));
  } catch {
    refused();
  }
  if (!IDENTIFIER.test(role) || !IDENTIFIER.test(database)) refused();
  return {
    url,
    database: { database, schema: SCHEMA, role, server },
  };
}

/**
 * Direct URLs by context: Catalog, Discovery and control always; Collections
 * only when the picker projection is selected, and each other context only when
 * a selected shared group or scheduled job reads or writes it.
 */
export type DiscoveryCategoryHostUrls = Readonly<Record<string, string | undefined>>;

type HostTargets = Readonly<
  { catalog: HostTarget; discovery: HostTarget; control: HostTarget } & Partial<Record<string, HostTarget>>
>;

/** Registered shared groups, each once; anything else is refused. */
function sharedGroups(names: readonly string[] | undefined): readonly NativeSharedGroupName[] {
  const groups = names ?? [];
  if (!groups.every((name, i) => isNativeSharedGroupName(name) && groups.indexOf(name) === i)) refused();
  return groups as readonly NativeSharedGroupName[];
}

/** Registered scheduled jobs, each once and with an interval, recipients and a time the host accepts; anything else is refused. */
function scheduledJobs(jobs: readonly NativeJobSchedule[] | undefined): readonly NativeJobSchedule[] {
  const listed = jobs ?? [];
  const names = listed.map((job) => job.name);
  if (
    !listed.every(
      (job, i) =>
        isNativeJobName(job.name) &&
        names.indexOf(job.name) === i &&
        validNativeJobInterval(job.intervalMs) &&
        validNativeJobRecipients(job) &&
        validNativeJobFrom(job),
    )
  )
    refused();
  return listed;
}

/**
 * A preview release's worker reaches its own in-cluster Postgres in plaintext,
 * while the host connects only verified. For exactly that release's preview host,
 * the host gets the same target over TLS, verified against the CA the chart
 * issued for the release. Every other URL is passed through unchanged.
 */
export function previewHostUrl(url: string | undefined, inherited: Readonly<Record<string, string | undefined>>) {
  const host = inherited.CHASE_SETS_PREVIEW_POSTGRES_HOST;
  if (!url || inherited.DEPLOYMENT_ENVIRONMENT !== "preview" || !host) return url;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return url;
  }
  if (parsed.hostname !== host || parsed.search !== "?sslmode=disable") return url;
  parsed.search = "";
  parsed.searchParams.set("sslmode", "verify-full");
  parsed.searchParams.set("sslrootcert", PREVIEW_POSTGRES_CA);
  parsed.searchParams.set("uselibpqcompat", "true");
  return parsed.href;
}

/**
 * The host's bindings: Catalog, Discovery and control, Collections only when it
 * also serves the picker projection, the contexts each selected shared group
 * reads, writes and settles requests on, and every context each selected job works on.
 */
export function categoryHostTargets(
  urls: DiscoveryCategoryHostUrls,
  picker = false,
  shared: readonly NativeSharedGroupName[] = [],
  inherited: Readonly<Record<string, string | undefined>> = {},
  jobs: readonly NativeJobSchedule[] = [],
): HostTargets {
  const target = (context: string) => categoryHostTarget(previewHostUrl(urls[context], inherited));
  const jobNames = scheduledJobs(jobs).map((job) => job.name);
  const targets: HostTargets = {
    catalog: target("catalog"),
    discovery: target("discovery"),
    control: target("control"),
    ...Object.fromEntries(
      hostContexts(picker, sharedGroups(shared), jobNames).map((context) => [context, target(context)]),
    ),
  };
  const all = Object.values(targets).map((bound) => bound!.database);
  // The host refuses shared roles or a shared database schema; fail here first.
  if (
    new Set(all.map((d) => d.role)).size !== all.length ||
    new Set(all.map((d) => `${d.database}.${d.schema}`)).size !== all.length
  )
    refused();
  return targets;
}

/** How the host's idle check reaches each context it reads: the URL, and what the host attests of it. */
export type HostPools = Readonly<Record<string, Readonly<{ url: string; pool: HostPool }>>>;

/**
 * The idle check's bindings: every context the host's projections read or write, as
 * the role of its passes, through its transaction pool. A staging or production worker
 * is refused a direct URL, whose session would stand outside the connection budget;
 * elsewhere there may be no pooler. Refused here is whatever the host would stop at.
 */
export function categoryHostPools(
  urls: DiscoveryCategoryHostUrls,
  targets: HostTargets,
  picker = false,
  shared: readonly NativeSharedGroupName[] = [],
  inherited: Readonly<Record<string, string | undefined>> = {},
): HostPools {
  const pools = Object.fromEntries(
    projectionContexts(picker, sharedGroups(shared)).map((context) => [
      context,
      hostPool(urls[context], targets[context]?.database.role, inherited),
    ]),
  );
  // The host never starts with a line too long to attest, whatever its build id.
  idleFingerprint("0".repeat(64), pools, targets);
  return pools;
}

function hostPool(
  configured: string | undefined,
  role: string | undefined,
  inherited: Readonly<Record<string, string | undefined>>,
): HostPools[string] {
  const { url, parsed, server } = databaseUrl(previewHostUrl(configured, inherited));
  const pool = parsed.pathname.slice(1);
  if (!POOL.test(pool) || parsed.username !== role) refused();
  const pooled = ["staging", "production"].includes(inherited.DEPLOYMENT_ENVIRONMENT ?? "");
  if (pooled && !isTransactionPooledDatabaseUrl(url)) refused();
  return { url, pool: { server, pool } };
}

const namedPools = (pools: HostPools) =>
  Object.fromEntries(Object.entries(pools).map(([context, { pool }]) => [context, pool]));

function idleFingerprint(build: string, pools: HostPools, targets: HostTargets) {
  return idleHostFingerprint({ build, pools: namedPools(pools), databases: hostDatabases(targets) });
}

/** What the host needs to schedule its own groups, beside its idle check. */
export type HostSchedule = Readonly<{
  /** This worker's lease owner id, under which the host admits its passes. */
  ownerId: string;
  /** The control plane as this worker's own queries reach it. */
  controlUrl: string | undefined;
}>;

/** The schedule's own binding, refused by the same rules as the idle check's. */
export function categoryHostSchedule(
  schedule: HostSchedule,
  pools: HostPools,
  targets: HostTargets,
  jobs: readonly NativeJobSchedule[] = [],
  inherited: Readonly<Record<string, string | undefined>> = {},
) {
  const { ownerId, controlUrl } = schedule;
  const control = hostPool(controlUrl, targets.control.database.role, inherited);
  const apart = jobs.map(({ name }) => name).filter(nativeJobRunsApart);
  const deliveries = apart.filter(nativeJobDelivers);
  const fingerprint = (build: string) =>
    scheduleHostFingerprint({
      build,
      ownerId,
      apart,
      deliveries,
      pools: namedPools(pools),
      control: control.pool,
      databases: hostDatabases(targets),
    });
  fingerprint("0".repeat(64));
  return { ownerId, apart, deliveries, controlUrl: control.url, fingerprint };
}

function hostDatabases(targets: HostTargets) {
  return Object.freeze(
    Object.fromEntries(Object.entries(targets).map(([context, bound]) => [context, bound!.database])),
  ) as HostDatabases;
}

/** Whether the host could not keep the photos this job brings: sellers may bring them, and it has no place for them. */
function lacksListingPictures(
  name: NativeJobName,
  { ebayListings, listingPictures }: Readonly<{ ebayListings?: NativeEbayListings; listingPictures?: NativePictures }>,
) {
  const brings = nativeJobEbayListingSetting(name) === "photos" && ebayListings?.photos === true;
  return brings && !(listingPictures && validNativePictures(listingPictures));
}

/**
 * Whether an append to this context's event store notifies the wake relay, as the
 * worker's own event stores decide it. A reaction's or a job's host appends by the same rule.
 */
export type CommitWakes = (contextName: string) => boolean;

/**
 * The host's whole environment: its socket (and the search socket with its alias
 * setting, the picker socket with its Collections binding and each selected
 * shared group's socket with the bindings of the contexts it reads and writes,
 * the worker's marketplace indexing decision for a group that reads it, and
 * whether an appending group's appends notify the wake relay, and each selected
 * job's socket with its interval and the same wake decision for every context it works
 * on), the Stripe account a selected group or job asks, the EasyPost or Voyage account a
 * selected job asks, what one that queues
 * work for Google queues, the merchant account of one that asks Google and how far it may
 * go, how one that sends notifications sends email, what the operator set about asking
 * Catalog's providers for the job that does, what stops the lane that promotes their records and
 * where it keeps their pictures, what allows one to delete evidence files and
 * the bucket they are in, the application at eBay and the keyring of one that works with
 * sellers' eBay accounts, whether this worker holds added funds as Prepaid Balance for the
 * job that settles wallet fundings, what sellers may do with their eBay listings for the jobs
 * that work by it and where the photos of those go, the idle check's socket and pooled bindings,
 * the schedule's socket, owner, apart jobs and pooled control plane, its bindings and the CA
 * selectors, nothing else.
 */
export function categoryHostEnvironment(
  socket: string,
  targets: HostTargets,
  inherited: Readonly<Record<string, string | undefined>> = process.env,
  search?: Readonly<{ socket: string; aliases: boolean }>,
  local?: DiscoveryLocalHost,
  picker?: Readonly<{ socket: string }>,
  shared: Readonly<Partial<Record<NativeSharedGroupName, string>>> = {},
  indexing?: boolean,
  commitWakes?: CommitWakes,
  jobs: readonly (NativeJobSchedule & Readonly<{ socket: string }>)[] = [],
  stripe?: NativeStripeAccount,
  email?: NativeEmail,
  easyPost?: NativeEasyPostAccount,
  voyage?: NativeVoyageAccount,
  googleShopping?: NativeGoogleShopping,
  googleMerchant?: NativeGoogleMerchant,
  evidence?: NativeEvidence,
  ebay?: NativeEbay,
  prepaidBalance?: boolean,
  ebayListings?: NativeEbayListings,
  idle?: Readonly<{ socket: string; pools: HostPools }>,
  schedule?: Readonly<{
    socket: string;
    ownerId: string;
    apart: readonly string[];
    deliveries: readonly string[];
    controlUrl: string;
  }>,
  catalogPictures?: NativePictures,
  listingPictures?: NativePictures,
) {
  const env: Record<string, string> = { DISCOVERY_CATEGORY_SOCKET: socket };
  if (search) {
    env.DISCOVERY_SEARCH_SOCKET = search.socket;
    env.DISCOVERY_SEARCH_ALIASES = search.aliases ? "on" : "off";
  }
  if (picker) env.DISCOVERY_PICKER_SOCKET = picker.socket;
  const groups = sharedGroups(Object.keys(shared));
  for (const name of groups) {
    env[sharedGroupSocketVariable(name)] = shared[name]!;
    // A group that reads the indexing decision is served only with it; the host
    // refuses the setting for any other group.
    if (sharedGroupReadsIndexing(name)) {
      if (indexing === undefined) refused();
      env[sharedGroupIndexingVariable(name)] = indexing ? "on" : "off";
    }
    // Likewise a group that appends, with whether its target's appends notify the relay.
    if (sharedGroupAppends(name)) {
      if (!commitWakes) refused();
      env[sharedGroupWakesVariable(name)] = commitWakes(NATIVE_SHARED_GROUPS[name].targetContextName) ? "on" : "off";
    }
  }
  // The public site waitlist emails link to, as the group here reads it too.
  const publicOrigin = inherited.CHASE_SETS_PUBLIC_ORIGIN;
  if (groups.includes("waitlist-email") && publicOrigin !== undefined) env.CHASE_SETS_PUBLIC_ORIGIN = publicOrigin;
  scheduledJobs(jobs);
  for (const { name, intervalMs, recipients, from, socket: path } of jobs) {
    if (!commitWakes) refused();
    env[nativeJobVariable(name, "SOCKET")] = path;
    env[nativeJobVariable(name, "INTERVAL_MS")] = String(intervalMs);
    if (recipients) env[nativeJobVariable(name, "RECIPIENTS")] = recipients.join(",");
    if (from) env[nativeJobVariable(name, "FROM")] = from;
    // A job may append to its further contexts too, each by that context's own decision.
    const contexts = [NATIVE_JOBS[name].targetContextName, ...nativeJobFurtherContexts(name)];
    env[nativeJobVariable(name, "WAKES")] = contexts.filter(commitWakes).join(",") || "off";
  }
  // The host is given the account only with a group or a job that asks Stripe, and refuses it otherwise.
  if (groups.some(sharedGroupAsksStripe) || jobs.some(({ name }) => nativeJobAsksStripe(name))) {
    if (!stripe || !validNativeStripeAccount(stripe)) refused();
    env.NATIVE_STRIPE_SECRET_KEY = stripe.secretKey;
    if (stripe.apiBaseUrl !== undefined) env.NATIVE_STRIPE_API_BASE_URL = stripe.apiBaseUrl;
  }
  // Likewise the account of a job that asks EasyPost.
  if (jobs.some(({ name }) => nativeJobAsksEasyPost(name))) {
    if (!easyPost || !validNativeEasyPostAccount(easyPost)) refused();
    env.NATIVE_EASYPOST_API_KEY = easyPost.apiKey;
    env.NATIVE_EASYPOST_MODE = easyPost.mode;
    if (easyPost.apiBaseUrl !== undefined) env.NATIVE_EASYPOST_API_BASE_URL = easyPost.apiBaseUrl;
  }
  // And that of the job that asks Voyage.
  if (jobs.some(({ name }) => nativeJobAsksVoyage(name))) {
    if (!voyage || !validNativeVoyageAccount(voyage)) refused();
    Object.assign(env, nativeVoyageEnvironment(voyage));
  }
  // What to queue, with a job that queues work for Google.
  if (jobs.some(({ name }) => nativeJobQueuesForGoogle(name))) {
    if (!googleShopping || !validNativeGoogleShopping(googleShopping)) refused();
    Object.assign(env, nativeGoogleShoppingEnvironment(googleShopping));
  }
  // The merchant account and how far it may be used, with a lane that asks Google.
  if (jobs.some(({ name }) => nativeJobAsksGoogle(name))) {
    if (!googleMerchant || !validNativeGoogleMerchant(googleMerchant)) refused();
    Object.assign(env, nativeGoogleMerchantEnvironment(googleMerchant));
  }
  // What this worker's operator set about asking Catalog's providers, with the job that asks them.
  if (jobs.some(({ name }) => nativeJobAsksCatalogProviders(name)))
    Object.assign(env, nativeCatalogProviderEnvironment(inherited));
  // And what they set about promoting the providers' records, with where their pictures go.
  if (jobs.some(({ name }) => nativeJobPromotesCatalog(name))) {
    if (!catalogPictures || !validNativePictures(catalogPictures)) refused();
    Object.assign(env, nativeCatalogPromotionEnvironment(catalogPictures, inherited));
  }
  // And about importing them, with the lane that does.
  if (jobs.some(({ name }) => nativeJobImportsCatalog(name))) {
    if (!nativeHostImportsCatalog(inherited)) refused();
    Object.assign(env, nativeCatalogImportEnvironment(inherited));
  }
  // And how to send email, with a job that sends notifications.
  if (jobs.some(({ name }) => nativeJobSends(name))) {
    if (!email || !validNativeEmail(email)) refused();
    Object.assign(env, nativeEmailEnvironment(email));
  }
  // And what allows the job that deletes evidence files to do so, with their bucket.
  if (jobs.some(({ name }) => nativeJobDeletesEvidence(name))) {
    if (!evidence || !validNativeEvidence(evidence)) refused();
    Object.assign(env, nativeEvidenceEnvironment(evidence));
  }
  // The application at eBay and the keyring this worker has, or that it has none, with a job
  // that works with sellers' eBay accounts.
  if (jobs.some(({ name }) => nativeJobUsesEbay(name))) {
    if (!ebay || !validNativeEbay(ebay)) refused();
    Object.assign(env, nativeEbayEnvironment(ebay));
  }
  // Whether this worker holds added funds as Prepaid Balance, with the job that settles wallet
  // fundings, the group that turns them into it and the job that applies those it kept.
  if (jobs.some(({ name }) => nativeJobReadsPrepaidSetting(name)) || groups.some(sharedGroupReadsPrepaidSetting)) {
    if (prepaidBalance === undefined) refused();
    env.NATIVE_PREPAID_BALANCE = prepaidBalance ? "on" : "off";
  }
  // What sellers may do with the eBay listings they have, each with the job that works by it.
  for (const { name } of jobs) {
    const setting = nativeJobEbayListingSetting(name);
    if (!setting) continue;
    if (!ebayListings) refused();
    env[nativeEbayListingVariables[setting]] = ebayListings[setting] ? "on" : "off";
    // Photos also need a place, and only while sellers may bring them.
    if (setting !== "photos" || !ebayListings.photos) continue;
    if (!listingPictures || !validNativePictures(listingPictures)) refused();
    Object.assign(env, nativeListingPictureEnvironment(listingPictures));
  }
  // The host serves each service only with both its socket and its bindings, and
  // refuses a binding no selected service reads or writes.
  const contexts = hostContexts(
    picker !== undefined,
    groups,
    jobs.map((job) => job.name),
  );
  const bound = Object.keys(targets).filter((name) => !["catalog", "discovery", "control"].includes(name));
  if (bound.length !== contexts.length || !contexts.every((context) => targets[context] !== undefined)) refused();
  for (const name of TRUST_ENVIRONMENT) {
    const value = inherited[name];
    if (value !== undefined) env[name] = value;
  }
  // The host trusts the development CA only for these environments and localhost.
  if (local) {
    env.DEPLOYMENT_ENVIRONMENT = local.deploymentEnvironment;
    env.CHASE_SETS_DEV_POSTGRES_CA = local.ca;
  }
  for (const [name, target] of [
    ["CATALOG", targets.catalog],
    ["DISCOVERY", targets.discovery],
    ["CONTROL", targets.control],
    ...contexts.map((context) => [contextEnvironmentToken(context), targets[context]!] as const),
  ] as const) {
    env[`DISCOVERY_CATEGORY_${name}_URL`] = target.url;
    env[`DISCOVERY_CATEGORY_${name}_ROLE`] = target.database.role;
    env[`DISCOVERY_CATEGORY_${name}_DATABASE`] = target.database.database;
    env[`DISCOVERY_CATEGORY_${name}_SCHEMA`] = target.database.schema;
  }
  if (idle) {
    env.DISCOVERY_IDLE_SOCKET = idle.socket;
    for (const [context, { url }] of Object.entries(idle.pools))
      env[`DISCOVERY_CATEGORY_${contextEnvironmentToken(context)}_POOLED_URL`] = url;
  }
  if (schedule) {
    if (!idle) refused();
    env.DISCOVERY_SCHEDULE_SOCKET = schedule.socket;
    env.DISCOVERY_SCHEDULE_OWNER = schedule.ownerId;
    env.DISCOVERY_SCHEDULE_APART = schedule.apart.join(",");
    env.DISCOVERY_SCHEDULE_DELIVERIES = schedule.deliveries.join(",");
    env.DISCOVERY_CATEGORY_CONTROL_POOLED_URL = schedule.controlUrl;
  }
  return env;
}

/** What a host built without an image build id attests; only a development stack runs one. */
export const LOCAL_HOST_BUILD = "unversioned";

/** Only an image build id is accepted; a local "unversioned" host never serves a deployed worker. */
export async function readDeployedCategoryHostBuild(path = DISCOVERY_CATEGORY_HOST_BUILD_FILE, read = readFile) {
  const build = (await read(path, "utf8")).trim();
  if (!DEPLOYED_BUILD.test(build)) refused();
  return build;
}

export type DiscoveryCategoryHostOptions = Readonly<{
  urls: DiscoveryCategoryHostUrls;
  logger: HostLogger;
  binary?: string;
  buildFile?: string;
  spawnProcess?: typeof spawn;
  socketRoot?: string;
  environment?: Readonly<Record<string, string | undefined>>;
  /** Where the worker's own exit is observed; the process unless a test substitutes it. */
  processEvents?: Pick<NodeJS.EventEmitter, "once" | "removeListener">;
  /** Holds fleet-wide admission while a restarted host verifies its bindings. */
  admission?: Pick<HostAdmission, "start" | "exited">;
  readyTimeoutMs?: number;
  /** Also serve the search-item projection, with this alias setting. */
  search?: Readonly<{ aliases: boolean }>;
  /** Also serve the Saved List picker projection, binding Collections. */
  picker?: boolean;
  /** Also serve these registered shared groups, each binding the contexts it reads and writes. */
  shared?: readonly NativeSharedGroupName[];
  /** Also serve these registered scheduled jobs, each binding the context it works on. */
  jobs?: readonly NativeJobSchedule[];
  /**
   * The worker's marketplace indexing decision (CHASE_SETS_MARKETPLACE_INDEXING),
   * required when a selected group reads it.
   */
  indexing?: boolean;
  /** Which contexts' appends notify the wake relay; required when a selected group appends, or for any job. */
  commitWakes?: CommitWakes;
  /** The account the worker moves money on; required when a selected group or job asks Stripe. */
  stripe?: NativeStripeAccount;
  /** The account the worker buys labels on; required when a selected job asks EasyPost. */
  easyPost?: NativeEasyPostAccount;
  /** The account the worker embeds with; required when a selected job asks Voyage. */
  voyage?: NativeVoyageAccount;
  /** What the worker queues for Google; required when a selected job queues it. */
  googleShopping?: NativeGoogleShopping;
  /** The merchant account the worker syncs with, and how far; required when a selected lane asks Google. */
  googleMerchant?: NativeGoogleMerchant;
  /** How the worker sends email; required when a selected job sends notifications. */
  email?: NativeEmail;
  /** Where the worker keeps Catalog's pictures; required when a selected job promotes the providers' records. */
  catalogPictures?: NativePictures;
  /** What allows the worker to delete evidence files, and their bucket; required when a selected job deletes them. */
  evidence?: NativeEvidence;
  /** The worker's application at eBay and its keyring, as far as it has them; required when a selected job uses them. */
  ebay?: NativeEbay;
  /** Whether the worker holds added funds as Prepaid Balance; required when a selected job works by it. */
  prepaidBalance?: boolean;
  /** What sellers may do with the eBay listings they have; required when a selected job works by it. */
  ebayListings?: NativeEbayListings;
  /** Where the worker keeps the photos of listings; required when a selected job brings those of eBay listings and sellers may ask for them. */
  listingPictures?: NativePictures;
  /** Also serve the idle check, which reads the projections' contexts through these pooled URLs. */
  idle?: DiscoveryCategoryHostUrls;
  /** Also serve the schedule of its own groups, which reads through the idle check's URLs. */
  schedule?: HostSchedule;
  /** What the host sends its own log lines by (see nativeHostTelemetry); without it, it sends none. */
  telemetry?: Readonly<Record<string, string>>;
  /** A development stack's own host build and Postgres CA (see loadDiscoveryLocalHost). */
  local?: DiscoveryLocalHost;
  /** The platform a development stack's host runs on; the worker's own unless a test substitutes it. */
  platform?: NodeJS.Platform;
}>;

type SocketNames = Readonly<{
  socket: string;
  searchSocket: string;
  pickerSocket: string;
  /** Each selected shared group's socket, by group. */
  shared: Readonly<Partial<Record<NativeSharedGroupName, string>>>;
  /** Each selected scheduled job's socket, by job. */
  jobs: Readonly<Partial<Record<NativeJobName, string>>>;
  idleSocket: string;
  scheduleSocket: string;
}>;

/** Fresh random pipe names: any local user can list pipes, so a name is never reused. */
function pipeNames(shared: readonly NativeSharedGroupName[], jobs: readonly NativeJobSchedule[]): SocketNames {
  const suffix = randomBytes(16).toString("hex");
  return {
    socket: `\\\\.\\pipe\\chase-sets-category-${suffix}`,
    searchSocket: `\\\\.\\pipe\\chase-sets-search-${suffix}`,
    pickerSocket: `\\\\.\\pipe\\chase-sets-picker-${suffix}`,
    shared: Object.fromEntries(shared.map((name) => [name, `\\\\.\\pipe\\chase-sets-group-${name}-${suffix}`])),
    jobs: Object.fromEntries(jobs.map(({ name }, i) => [name, `\\\\.\\pipe\\chase-sets-job-${i}-${suffix}`])),
    idleSocket: `\\\\.\\pipe\\chase-sets-idle-${suffix}`,
    scheduleSocket: `\\\\.\\pipe\\chase-sets-schedule-${suffix}`,
  };
}

/**
 * Where the host listens. A deployed host, and a development stack's on Linux or
 * macOS, binds Unix sockets in a private directory. A development stack's on
 * Windows binds owner-only named pipes under fresh random names, new for every
 * launch so no other user can claim a name while a restarted host is down; it
 * stops when its standard input closes, since Windows has no SIGTERM.
 */
async function hostEndpoints(
  options: DiscoveryCategoryHostOptions,
  shared: readonly NativeSharedGroupName[],
  jobs: readonly NativeJobSchedule[],
) {
  if (options.local && (options.platform ?? process.platform) === "win32") {
    return { directory: undefined, names: pipeNames(shared, jobs), pipes: true };
  }
  // mkdtemp creates the directory 0700 for this uid, which the host requires.
  const directory = await mkdtemp(join(options.socketRoot ?? tmpdir(), "chase-sets-category-"));
  const names: SocketNames = {
    socket: join(directory, "host.sock"),
    searchSocket: join(directory, "search.sock"),
    pickerSocket: join(directory, "picker.sock"),
    // By position, not name: a group name can be 40 characters, and a socket path is
    // limited to about 104 bytes. Prefixed, so none takes a dedicated service's name.
    shared: Object.fromEntries(shared.map((name, i) => [name, join(directory, `group-${i}.sock`)])),
    jobs: Object.fromEntries(jobs.map(({ name }, i) => [name, join(directory, `job-${i}.sock`)])),
    idleSocket: join(directory, "idle.sock"),
    scheduleSocket: join(directory, "schedule.sock"),
  };
  return { directory, names, pipes: false };
}

/** Whether a named pipe answers a liveness probe; a pipe has no file to stat. */
function pipeAnswers(path: string) {
  return createProjectionSocket(path, "category")
    .probe("live", AbortSignal.timeout(1_000))
    .then(
      () => true,
      () => false,
    );
}

/**
 * Runs the native category host as a supervised child on a private socket. An
 * unexpected exit restarts it with backoff; the fenced lease keeps a restarted
 * or duplicate host from overlapping a pass. stop() asks it to drain and exit.
 */
export async function startDiscoveryCategoryHost(options: DiscoveryCategoryHostOptions) {
  const picking = options.picker === true;
  const shared = sharedGroups(options.shared);
  const jobs = scheduledJobs(options.jobs);
  const inherited = options.environment ?? process.env;
  const targets = categoryHostTargets(options.urls, picking, shared, inherited, jobs);
  const pools = options.idle && categoryHostPools(options.idle, targets, picking, shared, inherited);
  if (options.schedule && !pools) refused();
  const schedule = options.schedule && pools && categoryHostSchedule(options.schedule, pools, targets, jobs, inherited);
  const indexing = options.indexing;
  if (indexing === undefined && shared.some(sharedGroupReadsIndexing)) refused();
  if (!options.commitWakes && (jobs.length > 0 || shared.some(sharedGroupAppends))) refused();
  const { stripe, easyPost, voyage, googleShopping, googleMerchant, email, evidence, ebay } = options;
  const { prepaidBalance, ebayListings, catalogPictures, listingPictures } = options;
  if (
    (shared.some(sharedGroupAsksStripe) || jobs.some(({ name }) => nativeJobAsksStripe(name))) &&
    !(stripe && validNativeStripeAccount(stripe))
  )
    refused();
  if (jobs.some(({ name }) => nativeJobAsksEasyPost(name)) && !(easyPost && validNativeEasyPostAccount(easyPost)))
    refused();
  if (jobs.some(({ name }) => nativeJobAsksVoyage(name)) && !(voyage && validNativeVoyageAccount(voyage))) refused();
  if (
    jobs.some(({ name }) => nativeJobQueuesForGoogle(name)) &&
    !(googleShopping && validNativeGoogleShopping(googleShopping))
  )
    refused();
  if (
    jobs.some(({ name }) => nativeJobAsksGoogle(name)) &&
    !(googleMerchant && validNativeGoogleMerchant(googleMerchant))
  )
    refused();
  if (jobs.some(({ name }) => nativeJobSends(name)) && !(email && validNativeEmail(email))) refused();
  if (
    jobs.some(({ name }) => nativeJobPromotesCatalog(name)) &&
    !(catalogPictures && validNativePictures(catalogPictures))
  )
    refused();
  if (!pools && jobs.some(({ name }) => nativeJobWaitsForReaders(name))) refused();
  if (jobs.some(({ name }) => nativeJobDeletesEvidence(name)) && !(evidence && validNativeEvidence(evidence)))
    refused();
  if (jobs.some(({ name }) => nativeJobUsesEbay(name)) && !(ebay && validNativeEbay(ebay))) refused();
  if (
    prepaidBalance === undefined &&
    (jobs.some(({ name }) => nativeJobReadsPrepaidSetting(name)) || shared.some(sharedGroupReadsPrepaidSetting))
  )
    refused();
  if (!ebayListings && jobs.some(({ name }) => nativeJobEbayListingSetting(name))) refused();
  if (jobs.some(({ name }) => lacksListingPictures(name, options))) refused();
  // What each indexing group's host attests, so its dispatcher never trusts a pass
  // computed under another decision.
  const setting = (name: NativeSharedGroupName): GroupHostSetting | undefined =>
    sharedGroupReadsIndexing(name) ? (indexing ? "indexing=on" : "indexing=off") : undefined;
  const build = options.local ? LOCAL_HOST_BUILD : await readDeployedCategoryHostBuild(options.buildFile);
  const idleAttests = pools && idleFingerprint(build, pools, targets);
  const scheduleAttests = schedule?.fingerprint(build);
  const binary = options.local?.binary ?? options.binary ?? DISCOVERY_CATEGORY_HOST_BINARY;
  const launch = options.spawnProcess ?? spawn;
  const endpoints = await hostEndpoints(options, shared, jobs);
  const { directory, pipes } = endpoints;
  // The endpoints the running host serves. A pipe host's names are retired when it exits.
  let names = endpoints.names;
  const removeDirectory = () => (directory ? rm(directory, { recursive: true, force: true }) : Promise.resolve());
  const aliases = options.search?.aliases;
  const searching = aliases !== undefined;
  const environment = () =>
    categoryHostEnvironment(
      names.socket,
      targets,
      options.environment,
      searching ? { socket: names.searchSocket, aliases } : undefined,
      options.local,
      picking ? { socket: names.pickerSocket } : undefined,
      names.shared,
      indexing,
      options.commitWakes,
      jobs.map((job) => ({ ...job, socket: names.jobs[job.name]! })),
      stripe,
      email,
      easyPost,
      voyage,
      googleShopping,
      googleMerchant,
      evidence,
      ebay,
      prepaidBalance,
      ebayListings,
      pools ? { socket: names.idleSocket, pools } : undefined,
      schedule ? { ...schedule, socket: names.scheduleSocket } : undefined,
      catalogPictures,
      listingPictures,
    );
  // Every socket this host binds, in its bind order.
  const sockets = () => [
    names.socket,
    ...(searching ? [names.searchSocket] : []),
    ...(picking ? [names.pickerSocket] : []),
    ...shared.map((name) => names.shared[name]!),
    ...jobs.map(({ name }) => names.jobs[name]!),
    ...(pools ? [names.idleSocket] : []),
    ...(schedule ? [names.scheduleSocket] : []),
  ];
  // The host binds all of its sockets or none, so it is ready only once every one exists.
  const bound = async () => {
    for (const path of sockets()) {
      if (pipes ? !(await pipeAnswers(path)) : !(await stat(path).catch(() => undefined))?.isSocket()) return false;
    }
    return true;
  };
  let child: ChildProcess | undefined;
  let exited: Promise<number | null> = Promise.resolve(null);
  let stopping = false;
  let failures = 0;
  let restarts = 0;
  let restartTimer: ReturnType<typeof setTimeout> | undefined;
  // If the worker exits without stop() (a later startup failure, for example),
  // do not leave the host running unsupervised or its directory behind.
  const onProcessExit = () => {
    child?.kill("SIGKILL");
    if (directory) rmSync(directory, { recursive: true, force: true });
  };
  const processEvents = options.processEvents ?? process;
  processEvents.once("exit", onProcessExit);

  const run = () => {
    // A pipe host drains and exits once its standard input closes.
    const current = launch(binary, [], {
      env: { ...options.telemetry, ...environment() },
      stdio: [pipes ? "pipe" : "ignore", "ignore", "pipe"],
      windowsHide: true,
    });
    const lines = nativeHostLines(options.logger);
    current.stderr?.setEncoding("utf8").on("data", lines.read).on("end", lines.end).on("error", lines.end);
    // A host that already exited closes its end; the write side then errors, not the worker.
    current.stdin?.on("error", () => {});
    const startedAt = Date.now();
    child = current;
    exited = new Promise((resolve) => {
      // After a successful spawn an error (a failed kill, say) is not an exit;
      // only a spawn that never produced a process ends this child here.
      current.on("error", () => {
        if (current.pid === undefined) resolve(-1);
      });
      current.once("exit", (code) => resolve(code));
    });
    void exited.then(async (code) => {
      if (stopping || child !== current) return;
      child = undefined;
      // Another local user may have seen the freed names; until the next host binds
      // fresh ones, connections fail rather than reach whoever creates the old ones.
      if (pipes) names = pipeNames(shared, jobs);
      await options.admission?.exited();
      if (Date.now() - startedAt >= HEALTHY_RUN_MS) failures = 0;
      failures += 1;
      restarts += 1;
      // Only this child could have bound here, and it has exited. A pipe left with it.
      if (!pipes) for (const path of sockets()) await unlink(path).catch(() => {});
      const delay = restartDelay();
      options.logger.error("Discovery category host exited; restarting.", {
        type: "discovery-category-host.exited",
        exitCode: code,
        restartInMs: delay,
      });
      scheduleRun(delay);
    });
  };
  const restartDelay = () => Math.min(RESTART_MAX_MS, RESTART_MIN_MS * 2 ** Math.min(6, failures - 1));
  const readyTimeoutMs = options.readyTimeoutMs ?? READY_TIMEOUT_MS;
  // A restarted host verifies its bindings under admission, so its sessions never
  // sit beside another host's pass. A host that never gets ready is killed.
  const holdUntilReady = async (current: ChildProcess, end: () => Promise<void>) => {
    const deadline = Date.now() + readyTimeoutMs;
    while (!stopping && child === current) {
      if (await bound()) break;
      if (Date.now() >= deadline) {
        current.kill("SIGKILL");
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    await end();
  };
  const scheduleRun = (delay: number) => {
    restartTimer = setTimeout(() => {
      restartTimer = undefined;
      void respawn();
    }, delay);
    restartTimer.unref?.();
  };
  const respawn = async () => {
    if (stopping) return;
    const end = options.admission ? await options.admission.start(() => stopping) : null;
    if (stopping) {
      await end?.();
      return;
    }
    try {
      run();
      if (end && child) void holdUntilReady(child, end);
    } catch {
      await end?.();
      // A respawn that throws synchronously must not crash the worker from a
      // timer; its message can echo the environment, so log a fixed event.
      failures += 1;
      restarts += 1;
      const retryIn = restartDelay();
      options.logger.error("Discovery category host could not be respawned; retrying.", {
        type: "discovery-category-host.respawn_failed",
        restartInMs: retryIn,
      });
      scheduleRun(retryIn);
    }
  };
  try {
    run();
  } catch {
    // A spawn that throws synchronously (its message can echo the environment).
    processEvents.removeListener("exit", onProcessExit);
    await removeDirectory();
    throw new Error("Discovery category host could not be spawned.");
  }
  options.logger.info("Discovery category host started.", { type: "discovery-category-host.started", build });

  return {
    build,
    /** The running host's category socket; a pipe host's changes when it restarts. */
    get socket() {
      return names.socket;
    },
    /** A development stack's own build (see loadDiscoveryLocalHost); never true for a deployed worker. */
    development: options.local !== undefined,
    /** The search socket and the setting its passes attest, when selected. */
    search: searching
      ? {
          get socket() {
            return names.searchSocket;
          },
          setting: (aliases ? "aliases=on" : "aliases=off") as HostSetting,
        }
      : undefined,
    /** The picker socket, when selected. */
    picker: picking
      ? {
          get socket() {
            return names.pickerSocket;
          },
        }
      : undefined,
    /** Each selected shared group's socket, and any setting its host attests, by group. */
    shared: Object.freeze(
      Object.fromEntries(
        shared.map((name) => {
          const attested = setting(name);
          return [
            name,
            {
              get socket() {
                return names.shared[name]!;
              },
              ...(attested === undefined ? {} : { setting: attested }),
            },
          ];
        }),
      ),
    ) as Readonly<Partial<Record<NativeSharedGroupName, Readonly<{ socket: string; setting?: GroupHostSetting }>>>>,
    /** Each selected scheduled job's socket and the interval its host attests, by job. */
    jobs: Object.freeze(
      Object.fromEntries(
        jobs.map(({ name, intervalMs }) => [
          name,
          {
            get socket() {
              return names.jobs[name]!;
            },
            intervalMs,
          },
        ]),
      ),
    ) as Readonly<Partial<Record<NativeJobName, Readonly<{ socket: string; intervalMs: number }>>>>,
    /** The idle check's socket and what it attests, when selected. */
    idle:
      idleAttests === undefined
        ? undefined
        : {
            get socket() {
              return names.idleSocket;
            },
            fingerprint: idleAttests,
          },
    /** The schedule's socket and what it attests, when selected. */
    schedule:
      scheduleAttests === undefined
        ? undefined
        : {
            get socket() {
              return names.scheduleSocket;
            },
            fingerprint: scheduleAttests,
          },
    /** Every database the host binds, by context. */
    databases: hostDatabases(targets),
    /** Resolves once the host has bound its sockets, or false at the deadline. */
    async waitForSocket(timeoutMs: number) {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline && !stopping) {
        if (await bound()) return true;
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      return false;
    },
    /** Whether a host process is running now, and how often it has been restarted. */
    status() {
      return { running: child !== undefined && !stopping, restarts };
    },
    /**
     * Resolves true only when the running host exited 0 within its drain grace.
     * A host that had already crashed, or was killed, is not a clean handback.
     */
    async stop() {
      stopping = true;
      clearTimeout(restartTimer);
      const current = child;
      let clean = false;
      if (current) {
        if (current.exitCode === null && current.signalCode === null) {
          if (pipes) current.stdin?.end();
          else current.kill("SIGTERM");
          const timer = setTimeout(() => current.kill("SIGKILL"), STOP_GRACE_MS);
          timer.unref?.();
          clean = (await exited) === 0;
          clearTimeout(timer);
        } else {
          clean = current.exitCode === 0;
        }
      }
      child = undefined;
      // No pipe name outlives the host that bound it, even after a requested stop.
      if (pipes) names = pipeNames(shared, jobs);
      // The host has exited, so an unanswered pass no longer holds sessions.
      await options.admission?.exited();
      processEvents.removeListener("exit", onProcessExit);
      await removeDirectory();
      return clean;
    },
  };
}

export type DiscoveryCategoryHost = Awaited<ReturnType<typeof startDiscoveryCategoryHost>>;

/** A host run call at least this long is logged with its duration. */
export const SLOW_HOST_PASS_MS = 10_000;

type HostRun = Readonly<{ outcome: ProjectionReply["kind"] | "error"; runMs: number; processed: number }>;

/**
 * Logs host requests that failed, threw or took at least SLOW_HOST_PASS_MS, so
 * pass latency on the deployed topology is visible without logging every pass.
 * The outcome is the host's reply, before the dispatcher verifies it.
 */
export function hostPassTimingObserver(logger: HostLogger | undefined, projection: HostProjection) {
  if (!logger) return undefined;
  return (run: HostRun) => {
    if (run.outcome !== "failed" && run.outcome !== "error" && run.runMs < SLOW_HOST_PASS_MS) return;
    logger.warn(`Discovery ${projection} host pass was slow or did not apply.`, {
      type: `discovery-${projection}-host.pass_timing`,
      outcome: run.outcome,
      runMs: Math.round(run.runMs),
      processed: run.processed,
    });
  };
}

/**
 * Times each host request. Wrapped inside the admission, it measures only the
 * host's own work, never a wait for admission or a cancelled wait. An observer
 * that throws never changes the reply.
 */
export function timedHostPort(
  port: ProjectionPort,
  observe: ((run: HostRun) => void) | undefined,
  now: () => number = () => performance.now(),
): ProjectionPort {
  if (!observe) return port;
  const report = (run: HostRun) => {
    try {
      observe(run);
    } catch {
      // Observation never changes a pass.
    }
  };
  return {
    ...port,
    run: async (fingerprint, signal) => {
      const startedAt = now();
      try {
        const reply = await port.run(fingerprint, signal);
        report({
          outcome: reply.kind,
          runMs: Math.max(0, now() - startedAt),
          processed: reply.kind === "applied" ? reply.processed : 0,
        });
        return reply;
      } catch (error) {
        report({ outcome: "error", runMs: Math.max(0, now() - startedAt), processed: 0 });
        throw error;
      }
    },
  };
}

/** Only a development stack's own host may attest the unversioned build. */
function developmentBuild(host: Readonly<{ build: string; development?: boolean }>) {
  return host.development === true && host.build === LOCAL_HOST_BUILD ? { allowUnversioned: true } : {};
}

/** The dispatcher that hands the category group to the native host. */
export function createDiscoveryCategoryDispatch(
  input: Readonly<{
    projectionGroups: readonly ContextProjectionGroup[];
    host: Pick<DiscoveryCategoryHost, "build" | "socket" | "databases"> &
      Partial<Pick<DiscoveryCategoryHost, "development">>;
    control: PgQueryable;
    admission: Pick<HostAdmission, "pass">;
    /** Present while the host schedules the group itself. */
    hold?: ScheduleHold;
    logger?: HostLogger;
  }>,
): ProjectionDispatch {
  const observe = hostPassTimingObserver(input.logger, "category");
  return createProjectionDispatch({
    projectionGroups: input.projectionGroups,
    binding: DISCOVERY_CATEGORY_PROJECTION_BINDING,
    port: admittedHostPort(
      timedHostPort(
        createCategoryProjectionSocket(() => input.host.socket),
        observe,
      ),
      input.admission,
      "category",
    ),
    publish: createProjectionReceiptPublisher(input.control),
    host: { build: input.host.build, databases: input.host.databases, ...developmentBuild(input.host) },
    leaseHeld: discoveryCategoryLeaseHeld(input.control),
    ...(input.hold ? { hold: input.hold } : {}),
  });
}

/**
 * The dispatcher that hands the search-item group to the same host's search
 * socket. Passes share the host's fleet-wide admission with category passes, so
 * the connection budget still counts one admitted pass.
 */
export function createDiscoverySearchDispatch(
  input: Readonly<{
    projectionGroups: readonly ContextProjectionGroup[];
    host: Pick<DiscoveryCategoryHost, "build" | "search" | "databases"> &
      Partial<Pick<DiscoveryCategoryHost, "development">>;
    control: PgQueryable;
    admission: Pick<HostAdmission, "pass">;
    /** Present while the host schedules the group itself. */
    hold?: ScheduleHold;
    logger?: HostLogger;
  }>,
): ProjectionDispatch {
  const search = input.host.search;
  if (!search) throw new Error("Discovery search host not configured.");
  const observe = hostPassTimingObserver(input.logger, "search");
  return createProjectionDispatch({
    projectionGroups: input.projectionGroups,
    binding: DISCOVERY_SEARCH_PROJECTION_BINDING,
    port: admittedHostPort(
      timedHostPort(
        createProjectionSocket(() => search.socket, "search"),
        observe,
      ),
      input.admission,
      "search",
    ),
    publish: createProjectionReceiptPublisher(input.control),
    host: {
      build: input.host.build,
      databases: input.host.databases,
      setting: search.setting,
      ...developmentBuild(input.host),
    },
    leaseHeld: projectionLeaseHeld(input.control, DISCOVERY_SEARCH_PROJECTION_BINDING),
    ...(input.hold ? { hold: input.hold } : {}),
  });
}

/**
 * The dispatcher that hands the Saved List picker group to the same host's
 * picker socket. It attests the Collections binding in place of Catalog, and
 * shares the fleet-wide admission: a picker pass also opens three sessions.
 */
export function createDiscoveryPickerDispatch(
  input: Readonly<{
    projectionGroups: readonly ContextProjectionGroup[];
    host: Pick<DiscoveryCategoryHost, "build" | "picker" | "databases"> &
      Partial<Pick<DiscoveryCategoryHost, "development">>;
    control: PgQueryable;
    admission: Pick<HostAdmission, "pass">;
    /** Present while the host schedules the group itself. */
    hold?: ScheduleHold;
    logger?: HostLogger;
  }>,
): ProjectionDispatch {
  const picker = input.host.picker;
  if (!picker || !input.host.databases.collections) throw new Error("Discovery picker host not configured.");
  const observe = hostPassTimingObserver(input.logger, "picker");
  return createProjectionDispatch({
    projectionGroups: input.projectionGroups,
    binding: DISCOVERY_PICKER_PROJECTION_BINDING,
    port: admittedHostPort(
      timedHostPort(
        createProjectionSocket(() => picker.socket, "picker"),
        observe,
      ),
      input.admission,
      "picker",
    ),
    publish: createProjectionReceiptPublisher(input.control),
    host: { build: input.host.build, databases: input.host.databases, ...developmentBuild(input.host) },
    leaseHeld: projectionLeaseHeld(input.control, DISCOVERY_PICKER_PROJECTION_BINDING),
    ...(input.hold ? { hold: input.hold } : {}),
  });
}

/**
 * The dispatcher that hands a registered shared group to the same host's socket
 * for it. It attests the group's source and target bindings, and shares the
 * fleet-wide admission: a shared group's pass also opens three sessions.
 */
export function createSharedGroupDispatch(
  name: NativeSharedGroupName,
  input: Readonly<{
    projectionGroups: readonly ContextProjectionGroup[];
    host: Pick<DiscoveryCategoryHost, "build" | "shared" | "databases"> &
      Partial<Pick<DiscoveryCategoryHost, "development">>;
    control: PgQueryable;
    admission: Pick<HostAdmission, "pass">;
    /** Present while the host schedules the group itself. */
    hold?: ScheduleHold;
    logger?: HostLogger;
  }>,
): ProjectionDispatch {
  const served = input.host.shared[name];
  const registered = NATIVE_SHARED_GROUPS[name];
  if (
    !served ||
    !sharedGroupSources(name).every((source) => input.host.databases[source]) ||
    !input.host.databases[registered.targetContextName]
  )
    throw new Error("Native shared group host not configured.");
  const observe = hostPassTimingObserver(input.logger, name);
  if (isMultiSourceGroup(name)) {
    const binding = sharedGroupMultiBinding(input.projectionGroups, name);
    return createGroupProjectionDispatch({
      projectionGroups: input.projectionGroups,
      binding,
      port: admittedGroupPort(
        timedGroupPort(
          createGroupProjectionSocket(
            () => served.socket,
            name,
            binding.members.length,
            binding.members.map((member) => member.cascadeBudget ?? 0),
          ),
          observe,
        ),
        input.admission,
        name,
      ),
      publish: createProjectionReceiptPublisher(input.control),
      host: {
        build: input.host.build,
        databases: input.host.databases,
        ...developmentBuild(input.host),
        ...(served.setting === undefined ? {} : { setting: served.setting }),
      },
      leaseHeld: projectionLeaseHeld(input.control, binding),
      ...(input.hold ? { hold: input.hold } : {}),
    });
  }
  const binding = sharedGroupBinding(input.projectionGroups, name);
  return createProjectionDispatch({
    projectionGroups: input.projectionGroups,
    binding,
    port: admittedHostPort(
      timedHostPort(
        createProjectionSocket(() => served.socket, name, binding.cascadeBudget ?? 0),
        observe,
      ),
      input.admission,
      name,
    ),
    publish: createProjectionReceiptPublisher(input.control),
    host: {
      build: input.host.build,
      databases: input.host.databases,
      ...developmentBuild(input.host),
      ...(served.setting === undefined ? {} : { setting: served.setting }),
    },
    leaseHeld: projectionLeaseHeld(input.control, binding),
    ...(input.hold ? { hold: input.hold } : {}),
  });
}

/** A job more frequent than this logs a pass only when it found something due. */
const QUIET_JOB_INTERVAL_MS = 60_000;

async function findsRow(db: PgQueryable, sql: string, parameters?: readonly string[]) {
  return (await (parameters ? db.query(sql, [...parameters]) : db.query(sql))).rows.length > 0;
}

/** The worker's lines of one pass of a native job, whoever asked for it. */
function reportNativeJob(
  logger: HostLogger,
  name: NativeJobName,
  intervalMs: number,
  reply: Extract<JobReply, { kind: "ran" }>,
  runMs: number,
) {
  for (const { item, code } of reply.failed ?? [])
    logger.error("Native scheduled job item failed; the job runs again when it is next due.", {
      type: name,
      runtime: "native",
      item,
      errorCode: code !== null && (isLoggableFailureCode(code) || isNativeJobReason(code)) ? code : null,
    });
  // A job that runs every few seconds reports only the passes that found work.
  if (reply.due > 0 || intervalMs >= QUIET_JOB_INTERVAL_MS)
    logger[reply.acted > 0 && nativeJobAlarms(name) ? "warn" : "info"]("Native scheduled job completed.", {
      type: name,
      runtime: "native",
      due: reply.due,
      ran: reply.ran,
      acted: reply.acted,
      runMs,
      // What the pass measured, such as a shortfall, which nothing else shows.
      ...reply.amounts,
    });
  // What waits for a person never ends by itself, so it is logged apart for an alert to watch.
  const warning = nativeJobWarning(name);
  if (warning && Object.values(reply.amounts ?? {}).some((amount) => Number(amount) > 0))
    logger.warn(warning.message, { type: warning.type, runtime: "native", ...reply.amounts });
}

/** What a hosted job's socket must attest, and the runner that polls it. */
export type NativeJobDispatch = Readonly<{ name: NativeJobName; fingerprint: string; runner: WorkerRunner }>;

/**
 * The runner that takes a scheduled job's place in this worker. It asks the
 * schedule row whether the job is due before it opens anything, then runs it on
 * the host under the fleet-wide admission. The host takes the job's own lease and
 * claims its schedule, as the TypeScript runner does, so this runner leases
 * another name: it only keeps the fleet's workers from asking the host at once.
 * The admission's turn and the socket each bound their own wait.
 *
 * A job that is due every second also names what it waits for. This worker's own
 * pool is asked for that first, so an idle second takes no admission; the host does
 * not run then, and the schedule row stays due. If the pool cannot answer, the host
 * is asked: this question only saves idle passes, it never decides against one.
 */
export function createNativeJobDispatch(
  name: NativeJobName,
  input: Readonly<{
    host: Pick<DiscoveryCategoryHost, "build" | "jobs" | "databases">;
    control: PgQueryable;
    /** This worker's own pool for the job's context. */
    target?: PgQueryable;
    /** What this worker compares rows with to see whether they wait, for a job whose question asks. */
    pendingParameters?: readonly string[];
    admission: Pick<HostAdmission, "pass">;
    logger: HostLogger;
  }>,
): NativeJobDispatch {
  const served = input.host.jobs[name];
  if (!served) throw new Error("Native job host not configured.");
  const fingerprint = jobHostFingerprint({
    build: input.host.build,
    job: name,
    targetContextName: NATIVE_JOBS[name].targetContextName,
    furtherContextNames: nativeJobFurtherContexts(name),
    intervalMs: served.intervalMs,
    databases: input.host.databases,
  });
  const port = createJobSocket(() => served.socket, name);
  const due = createScheduledRunnerDueProbe(input.control);
  const job = NATIVE_JOBS[name];
  const pendingSql = "pendingSql" in job ? job.pendingSql : undefined;
  const { target, pendingParameters } = input;
  const waiting = async () =>
    pendingSql === undefined || !target || (await findsRow(target, pendingSql, pendingParameters).catch(() => true));
  const result = (processed: number) => ({ processed, lastGlobalPosition: "0" as never });
  return {
    name,
    fingerprint,
    runner: {
      name,
      kind: "job",
      leaseName: `native-job:${name}`,
      runOnce: async (context) => {
        if (!(await due(name)) || !(await waiting())) return result(0);
        const signal = context?.signal ?? new AbortController().signal;
        // What follows is the host's: this worker's pools are not asked again before the answer.
        context?.waiting?.();
        const pass = await input.admission.pass(signal, `job:${name}`, async () => {
          const startedAt = performance.now();
          const reply = await port.run(fingerprint, signal);
          return { reply, runMs: Math.round(performance.now() - startedAt) };
        });
        // Not admitted, already claimed, or leased by another worker: it stays due and is asked again.
        if (!pass.admitted) return result(0);
        const { reply, runMs } = pass.value;
        if (reply.kind === "failed") throw new Error(`Native job failed: ${name}.`);
        if (reply.kind !== "ran") return result(0);
        reportNativeJob(input.logger, name, served.intervalMs, reply, runMs);
        return result(reply.ran);
      },
    },
  };
}

export type DiscoveryCategoryNative =
  | Readonly<{ state: "off" }>
  | Readonly<{
      state: "native";
      host: DiscoveryCategoryHost;
      dispatch: ProjectionDispatch;
      /** The search-item dispatcher: absent when search is not selected. */
      searchDispatch?: ProjectionDispatch;
      /**
       * The Saved List picker dispatcher: absent when not selected, or when it refused at boot,
       * in which case its TypeScript runner keeps that group.
       */
      pickerDispatch?: ProjectionDispatch;
      /**
       * Each selected shared group's dispatcher, by group: absent when it refused at boot,
       * in which case its TypeScript runner keeps that group.
       */
      sharedDispatches: Readonly<Partial<Record<NativeSharedGroupName, ProjectionDispatch>>>;
      /** How to ask again for the contract of a dispatched group that only the host can run and that it did not answer for. */
      unattested: Readonly<Partial<Record<NativeSharedGroupName, LateAttestation>>>;
      /**
       * Each selected scheduled job's runner, by job: absent when it refused at boot, in which
       * case its TypeScript runner, where it has one, keeps the job.
       */
      jobRunners: Readonly<Partial<Record<NativeJobName, WorkerRunner>>>;
      /** The host's idle check: absent when not selected, or when it refused at boot. */
      idleCheck?: ProjectionIdleCheck;
      /** The host's schedule of its own groups: absent when not selected, or when it refused at boot. */
      schedule?: NativeProjectionSchedule;
      /** Lets that schedule run these jobs too, in the place of a loop over their runners. */
      jobSchedule?: (options: NativeJobScheduleOptions) => WorkerRunnerLoop;
    }>;

type NativeJobScheduleOptions = Omit<
  Parameters<typeof createNativeJobSchedule>[0],
  "port" | "fingerprint" | "onRan" | "onConnection"
>;

/**
 * Admits one native category pass, and with it the host's three direct database
 * sessions, at a time across the fleet. The connection budget counts exactly one
 * admitted pass. It is a resource bound only: the host's own lease and receipt
 * fences still decide which writes count.
 */
export const DISCOVERY_CATEGORY_HOST_ADMISSION_LEASE =
  "projection-host-admission:" + createProjectionGroupRunnerName(DISCOVERY_CATEGORY_PROJECTION_BINDING);
/**
 * Admits one pass at a time across the fleet of the jobs that can take a minute, except
 * those that deliver: the ones that wait on a server outside our databases (the label jobs
 * on EasyPost, the search embeddings on Voyage, the evidence cleanup on a bucket) and the
 * long ones. They run beside the host's other passes, so that they hold back no projection.
 * The connection budget counts it as a second holder. It is named after the dispatchers,
 * which had it first: a new name would let a new worker's pass run beside an old one's.
 */
export const NOTIFICATION_DISPATCH_ADMISSION_LEASE = "projection-host-admission:notification-dispatch";
/**
 * Admits one pass at a time across the fleet of the jobs that deliver: the notification
 * dispatchers, which wait on a mail provider, and the webhook dispatcher, which waits on
 * agents. They run beside the long jobs too, and the connection budget counts a third holder.
 */
export const DELIVERY_ADMISSION_LEASE = "projection-host-admission:delivery";
/**
 * How often a delivery asks again while another worker's has that admission. The dispatch
 * lane visits its runners one a second, so a dispatcher that was refused would come back
 * only after all the others, perhaps to be refused again.
 */
export const DELIVERY_RETRY_MS = 250;
/**
 * Outlasts the longest a host can hold sessions without this worker renewing:
 * one pass (the socket's 75 s envelope, a statement finishing and socket I/O)
 * or one startup verification. A worker that stalls cannot let a pass overlap.
 */
export const HOST_ADMISSION_TTL_MS = 90_000;
/** How long after a request without a reply the host may still hold its sessions. */
export const HOST_UNANSWERED_PASS_MS = 90_000;
const HOST_ADMISSION_RENEW_MS = 10_000;
const HOST_ADMISSION_RETRY_MS = 2_000;
/**
 * The longest a pass waits, in arrival order, behind this worker's passes of the
 * host's other projections. One pass ends within the host's 75 s envelope; waiting
 * no longer leaves the waiter's own reads and pass (envelope plus I/O) inside the
 * dispatcher's 165 s limit. A wait that ends here without a turn keeps its place.
 */
export const HOST_TURN_WAIT_MS = 75_000;
/**
 * Held by one start (a starting worker or a host restart) while it waits for the
 * admission. Other owners' passes yield while it is held, so passes back to back
 * through a backlog cannot starve a start; with no start waiting they never pause.
 */
export const DISCOVERY_CATEGORY_HOST_ADMISSION_WAIT_LEASE =
  "projection-host-admission-wait:" + createProjectionGroupRunnerName(DISCOVERY_CATEGORY_PROJECTION_BINDING);
/** Outlasts a waiting start's retry interval; a start that dies stops holding passes back. */
export const HOST_ADMISSION_WAIT_TTL_MS = 10_000;

/** Whether another owner's start is waiting for the admission, by the database clock. */
export function createHostAdmissionWaitProbe(control: PgQueryable, ownerId: string) {
  const heldByOther = createLeaseHeldByOtherProbe(control);
  return () => heldByOther(DISCOVERY_CATEGORY_HOST_ADMISSION_WAIT_LEASE, ownerId);
}

export type HostAdmission = Readonly<{
  /**
   * Runs one host pass while holding the fleet-wide admission. Reports
   * {admitted: false} when another replica holds it, or while this host may still
   * be running an earlier request that got no reply: disconnecting does not
   * cancel a host pass, and the host would queue a second request behind it.
   *
   * `asker` names the projection or job. One that was not admitted keeps its place
   * and is ahead of every later arrival when it asks again, so each asker of this
   * worker gets a turn before any other gets a second one.
   */
  pass: <T>(signal: AbortSignal, asker: string, work: () => Promise<T>) => Promise<HostAdmissionResult<T>>;
  /**
   * Waits for admission before a supervised restart verifies its bindings: one
   * attempt, then retries until admitted or stopping() is true. The returned
   * function ends the hold.
   */
  start: (stopping: () => boolean) => Promise<(() => Promise<void>) | null>;
  /** The host process exited, so none of its sessions remain. */
  exited: () => Promise<void>;
}>;
/** For a host with a schedule, which takes the admission itself for whatever it is asked. */
const HOST_ADMITS: Pick<HostAdmission, "pass"> = {
  pass: async (_signal, _asker, work) => ({ admitted: true, value: await work() }),
};
export type HostAdmissionResult<T> = Readonly<{ admitted: true; value: T }> | Readonly<{ admitted: false }>;

/**
 * Admits one holder of direct sessions at a time across the fleet: a host pass
 * (three sessions), a restart's verification (one at a time), or a starting
 * worker's Settlement bootstrap and its host's first verification (one at a time).
 */
export function createHostAdmission(
  leases: WorkerLeasePort,
  ownerId: string,
  options: Readonly<{
    ttlMs?: number;
    renewIntervalMs?: number;
    unansweredMs?: number;
    retryMs?: number;
    /** How long a pass waits for its turn behind passes of the host's other projections. */
    turnWaitMs?: number;
    /** Whether another owner's start is waiting; passes yield while it is. */
    startWaiting?: () => Promise<boolean>;
    /** The lease that is the admission; the host's own unless its passes run beside those. */
    leaseName?: string;
    /**
     * How often a pass asks again, for as long as it may wait for its turn, while another
     * replica holds the admission. Without it that is reported as contention at once.
     */
    elsewhereRetryMs?: number;
    logger?: HostLogger;
  }> = {},
): HostAdmission {
  const leaseName = options.leaseName ?? DISCOVERY_CATEGORY_HOST_ADMISSION_LEASE;
  const ttlMs = options.ttlMs ?? HOST_ADMISSION_TTL_MS;
  const renewIntervalMs = options.renewIntervalMs ?? HOST_ADMISSION_RENEW_MS;
  const unansweredMs = options.unansweredMs ?? HOST_UNANSWERED_PASS_MS;
  const retryMs = options.retryMs ?? HOST_ADMISSION_RETRY_MS;
  const turnWaitMs = options.turnWaitMs ?? HOST_TURN_WAIT_MS;
  const { elsewhereRetryMs } = options;
  const startWaiting = options.startWaiting ?? (async () => false);
  let lease: PlatformLease | null = null;
  let busy: "idle" | "pass" | "unanswered" | "starting" = "idle";
  // The host process exited while a pass was outstanding: its sessions are gone.
  let exitedDuringPass = false;
  let renewTimer: ReturnType<typeof setTimeout> | undefined;
  let unansweredTimer: ReturnType<typeof setTimeout> | undefined;
  // The passes waiting for this worker's admitted one to end, so that one of the host's
  // other projections takes the next turn instead of backing off behind a backlog.
  const waiters = new Set<{ place: number; attempt: () => void }>();
  // When each asker without a turn first asked. After a failover every group rebuilds at
  // once and most waits end before their turn. Without its place a group that needs a
  // second returned behind those that take 20 s a step, each time.
  const places = new Map<string, number>();
  let arrivals = 0;
  // Attempts run in the order they are made, so the one that asked first goes first.
  const passEnded = () => {
    const woken = [...waiters].sort((a, b) => a.place - b.place);
    waiters.clear();
    for (const waiter of woken) waiter.attempt();
  };
  // Every change to the lease and busy state runs in order.
  let chain: Promise<unknown> = Promise.resolve();
  const serial = <T>(step: () => Promise<T>): Promise<T> => {
    const next = chain.then(step);
    chain = next.catch(() => undefined);
    return next;
  };

  const renew = (held: PlatformLease) => {
    renewTimer = setTimeout(() => {
      leases.renewLease(held, ttlMs).then(
        // Lost to expiry: nothing is held any more, so stop renewing.
        (renewed) => {
          if (renewed && lease === held) renew(held);
        },
        // A transient failure (a busy pool, say) retries; the TTL covers the gap.
        () => {
          if (lease === held) renew(held);
        },
      );
    }, renewIntervalMs);
    renewTimer.unref?.();
  };
  const acquire = async () => {
    const acquired = await leases.acquireLease({ leaseName, ownerId, ttlMs });
    if (!acquired) return false;
    lease = acquired;
    renew(acquired);
    return true;
  };
  const release = async () => {
    busy = "idle";
    passEnded();
    clearTimeout(unansweredTimer);
    clearTimeout(renewTimer);
    const held = lease;
    lease = null;
    if (held) await leases.releaseLease(held).catch(() => undefined);
  };

  return {
    async pass<T>(signal: AbortSignal, asker: string, work: () => Promise<T>): Promise<HostAdmissionResult<T>> {
      type Attempt = boolean | Readonly<{ after: Promise<void> }>;
      const place = places.get(asker) ?? ++arrivals;
      places.set(asker, place);
      let waiter: { place: number; attempt: () => void } | undefined;
      const attempt = () =>
        serial(async (): Promise<Attempt> => {
          if (signal.aborted) return false;
          // Another projection's pass in this worker: wait for it to end.
          if (busy === "pass") {
            const after = new Promise<void>((resolve) => {
              waiter = { place, attempt: resolve };
              waiters.add(waiter);
            });
            return { after };
          }
          if (busy !== "idle") return false;
          // A probe that cannot answer does not hold passes back.
          if (await startWaiting().catch(() => false)) return false;
          if (!(await acquire())) {
            if (elsewhereRetryMs === undefined) return false;
            return { after: new Promise((resolve) => setTimeout(resolve, elsewhereRetryMs).unref?.()) };
          }
          busy = "pass";
          exitedDuringPass = false;
          // It has its turn: the next time it asks, it is the last to arrive.
          if (places.get(asker) === place) places.delete(asker);
          return true;
        });
      let turn = await attempt();
      if (typeof turn !== "boolean") {
        let expired = false;
        let stopWaiting!: () => void;
        const stopped = new Promise<void>((resolve) => {
          stopWaiting = resolve;
        });
        // Past this a waiter's own pass could outrun its pass limit; it reports
        // contention instead.
        const timer = setTimeout(() => {
          expired = true;
          stopWaiting();
        }, turnWaitMs);
        timer.unref?.();
        if (signal.aborted) stopWaiting();
        else signal.addEventListener("abort", stopWaiting, { once: true });
        try {
          // Each turn that ends admits the waiter that asked first and the others wait
          // for the next one, so every projection of the host gets its turn. A pass that
          // ends unanswered, or another replica's, still reports contention.
          while (typeof turn !== "boolean" && !expired) {
            await Promise.race([turn.after, stopped]);
            if (waiter) waiters.delete(waiter);
            turn = await attempt();
          }
        } finally {
          if (waiter) waiters.delete(waiter);
          clearTimeout(timer);
          signal.removeEventListener("abort", stopWaiting);
        }
      }
      const admitted = turn === true;
      if (!admitted) {
        if (signal.aborted) throw new Error("Discovery category host admission cancelled.");
        return { admitted: false };
      }
      if (signal.aborted) {
        // Nothing was sent, so the host holds nothing for this pass.
        await serial(async () => {
          if (busy === "pass") await release();
        });
        throw new Error("Discovery category host admission cancelled.");
      }
      let value: T;
      try {
        value = await work();
      } catch (error) {
        // Without a reply the host may still be running this pass, unless it never got it. One
        // that this worker refuses ended the pass as any other reply does.
        await serial(async () => {
          if (busy !== "pass") return;
          if (
            exitedDuringPass ||
            error instanceof ProjectionRequestNotRunError ||
            error instanceof ProjectionReplyRefusedError
          ) {
            await release();
            return;
          }
          busy = "unanswered";
          // The waiting pass then reports contention rather than wait out this one.
          passEnded();
          unansweredTimer = setTimeout(() => {
            void serial(async () => {
              if (busy === "unanswered") await release();
            });
          }, unansweredMs);
          unansweredTimer.unref?.();
        });
        throw error;
      }
      await serial(async () => {
        if (busy === "pass") await release();
      });
      return { admitted: true, value };
    },
    async start(stopping) {
      const startedAt = Date.now();
      let waiting = false;
      let unavailable = false;
      let marker: PlatformLease | null = null;
      try {
        for (;;) {
          const admitted = await serial(async () => {
            if (busy !== "idle") return false;
            try {
              if (!(await acquire())) return false;
            } catch {
              // A fixed event: a database error can echo connection details.
              if (!unavailable)
                options.logger?.warn("Discovery category host admission could not be read; retrying.", {
                  type: "discovery-category-host.admission_unavailable",
                });
              unavailable = true;
              return false;
            }
            busy = "starting";
            return true;
          });
          if (admitted) {
            if (waiting)
              options.logger?.info("Discovery category host admission granted after waiting.", {
                type: "discovery-category-host.admission_granted",
                waitedMs: Date.now() - startedAt,
              });
            // Ends only this start's hold, never a later one.
            const mine = lease;
            return () =>
              serial(async () => {
                if (busy === "starting" && lease === mine) await release();
              });
          }
          if (!waiting)
            options.logger?.info("Discovery category host admission is not free; waiting.", {
              type: "discovery-category-host.admission_waiting",
            });
          waiting = true;
          // Ask other owners' passes to yield until this start is admitted. One
          // start holds the marker at a time; reacquiring by the same owner renews it.
          marker = await leases
            .acquireLease({
              leaseName: DISCOVERY_CATEGORY_HOST_ADMISSION_WAIT_LEASE,
              ownerId,
              ttlMs: HOST_ADMISSION_WAIT_TTL_MS,
            })
            .catch(() => marker);
          if (stopping()) return null;
          await new Promise((resolve) => setTimeout(resolve, retryMs));
        }
      } finally {
        if (marker) await leases.releaseLease(marker).catch(() => undefined);
      }
    },
    exited() {
      return serial(async () => {
        if (busy === "pass") exitedDuringPass = true;
        else if (busy === "unanswered" || busy === "starting") await release();
      });
    },
  };
}

/**
 * Runs each host pass only once admitted; an unadmitted pass reports contention.
 * `group` holds the projection's place in the admission across its passes and steps.
 */
export function admittedHostPort(
  port: ProjectionPort,
  admission: Pick<HostAdmission, "pass">,
  group: string,
): ProjectionPort {
  const { recover, retry } = port;
  return {
    ...port,
    run: async (fingerprint, signal) => {
      const result = await admission.pass(signal, group, () => port.run(fingerprint, signal));
      return result.admitted ? result.value : { kind: "contended" };
    },
    // A recovery step opens the same three sessions as a pass.
    ...(recover
      ? {
          recover: async (fingerprint: string, signal: AbortSignal, request?: RecoveryRequest) => {
            const result = await admission.pass(signal, group, () => recover(fingerprint, signal, request));
            return result.admitted ? result.value : { kind: "contended" as const };
          },
        }
      : {}),
    // So does an operator's retry of one blocked stream.
    ...(retry
      ? {
          retry: async (fingerprint: string, signal: AbortSignal, streamId: string) => {
            const result = await admission.pass(signal, group, () => retry(fingerprint, signal, streamId));
            return result.admitted ? result.value : { kind: "contended" as const };
          },
        }
      : {}),
  };
}

/**
 * A multi-source group's socket under the same admission. Each of its passes,
 * recovery steps and retries opens a session per source as well as the target
 * and control sessions, more than the three the fleet-wide connection budget
 * counts per admitted pass: no multi-source group is enabled until that budget
 * counts them.
 */
export function admittedGroupPort(
  port: GroupProjectionPort,
  admission: Pick<HostAdmission, "pass">,
  group: string,
): GroupProjectionPort {
  return {
    ...port,
    run: async (fingerprint, signal) => {
      const result = await admission.pass(signal, group, () => port.run(fingerprint, signal));
      return result.admitted ? result.value : { kind: "contended" };
    },
    recover: async (fingerprint, signal, request) => {
      const result = await admission.pass(signal, group, () => port.recover(fingerprint, signal, request));
      return result.admitted ? result.value : { kind: "contended" };
    },
    retry: async (fingerprint, signal, member, streamId) => {
      const result = await admission.pass(signal, group, () => port.retry(fingerprint, signal, member, streamId));
      return result.admitted ? result.value : { kind: "contended" };
    },
  };
}

/** Times each pass of a multi-source group, as timedHostPort; processed counts every member's events. */
export function timedGroupPort(
  port: GroupProjectionPort,
  observe: ((run: HostRun) => void) | undefined,
  now: () => number = () => performance.now(),
): GroupProjectionPort {
  if (!observe) return port;
  const report = (run: HostRun) => {
    try {
      observe(run);
    } catch {
      // Observation never changes a pass.
    }
  };
  return {
    ...port,
    run: async (fingerprint, signal) => {
      const startedAt = now();
      try {
        const reply = await port.run(fingerprint, signal);
        report({
          outcome: reply.kind,
          runMs: Math.max(0, now() - startedAt),
          processed: reply.kind === "applied" ? reply.members.reduce((sum, member) => sum + member.processed, 0) : 0,
        });
        return reply;
      } catch (error) {
        report({ outcome: "error", runMs: Math.max(0, now() - startedAt), processed: 0 });
        throw error;
      }
    },
  };
}

/**
 * Whether another owner holds a hosted group's lease, so a pass can skip the
 * host and its direct sessions. The dispatcher holds the live group to the
 * binding's names, so they name the same lease.
 */
function projectionLeaseHeld(
  control: PgQueryable,
  binding: Pick<ProjectionBinding, "targetContextName" | "projectionName">,
) {
  const probe = createProjectionLeaseProbe(control);
  const runnerName = createProjectionGroupRunnerName(binding);
  return () => probe(runnerName);
}

export function discoveryCategoryLeaseHeld(control: PgQueryable) {
  return projectionLeaseHeld(control, DISCOVERY_CATEGORY_PROJECTION_BINDING);
}

/**
 * How long after the process started a worker may still wait for admission. The
 * startup probe allows 300 s (10 s period, 30 failures) before the HTTP listener
 * that follows the rest of startup must answer.
 */
export const STARTUP_ADMISSION_DEADLINE_MS = 150_000;

export type DiscoveryCategoryStartup =
  | Readonly<{
      mode: "off";
      /** Ends the startup hold, if one was granted; idempotent. */
      end: () => Promise<void>;
    }>
  | Readonly<{
      mode: "native";
      admission: HostAdmission;
      /** The admission of the jobs that run apart, which no start waits for or holds. */
      dispatchAdmission: Pick<HostAdmission, "pass" | "exited">;
      /** The admission of those among them that deliver, which waits for none of the others. */
      deliveryAdmission: Pick<HostAdmission, "pass" | "exited">;
      /** Ends the startup hold; later holds (passes, restarts) are untouched. */
      end: () => Promise<void>;
    }>;

/**
 * A starting worker holds the fleet-wide admission from before it opens its
 * direct Settlement bootstrap pool until its host is ready or refused (or, with
 * the host off, until that bootstrap is over). The connection budget then counts
 * one admitted holder across the fleet instead of every starting worker beside a
 * pass, including while a rollout turns the host off. A native worker not
 * admitted by the deadline fails startup and restarts rather than exceed that
 * bound; a worker with the host off starts anyway and logs it.
 */
export async function admitDiscoveryCategoryStartup(
  input: Readonly<{
    mode: "off" | "native";
    control: PgQueryable;
    /** This worker's lease owner id. */
    ownerId: string;
    logger: HostLogger;
    /** Test seams only. */
    leases?: WorkerLeasePort;
    deadlineMs?: number;
    retryMs?: number;
    startWaiting?: () => Promise<boolean>;
    /** Milliseconds since the process started. */
    uptimeMs?: () => number;
  }>,
): Promise<DiscoveryCategoryStartup> {
  const leases = input.leases ?? createPostgresWorkerLeasePort(input.control);
  const admission = createHostAdmission(leases, input.ownerId, {
    ...(input.retryMs === undefined ? {} : { retryMs: input.retryMs }),
    startWaiting: input.startWaiting ?? createHostAdmissionWaitProbe(input.control, input.ownerId),
    logger: input.logger,
  });
  const uptimeMs = input.uptimeMs ?? (() => process.uptime() * 1_000);
  const deadlineMs = input.deadlineMs ?? STARTUP_ADMISSION_DEADLINE_MS;
  const startedAt = Date.now();
  const end = await admission.start(() => uptimeMs() >= deadlineMs);
  const waitedMs = Date.now() - startedAt;
  if (!end) {
    if (input.mode === "native")
      throw new Error("Discovery category host admission was not granted before the startup deadline.");
    input.logger.warn("Starting without the Discovery category host admission after its deadline.", {
      type: "discovery-category-host.startup_unadmitted",
      waitedMs,
    });
    return { mode: "off", end: async () => {} };
  }
  input.logger.info("Discovery category host admission granted for worker startup.", {
    type: "discovery-category-host.startup_admitted",
    mode: input.mode,
    waitedMs,
  });
  if (input.mode !== "native") return { mode: "off", end };
  const dispatchAdmission = createHostAdmission(leases, input.ownerId, {
    leaseName: NOTIFICATION_DISPATCH_ADMISSION_LEASE,
    logger: input.logger,
  });
  const deliveryAdmission = createHostAdmission(leases, input.ownerId, {
    leaseName: DELIVERY_ADMISSION_LEASE,
    elsewhereRetryMs: DELIVERY_RETRY_MS,
    logger: input.logger,
  });
  return { mode: "native", admission, dispatchAdmission, deliveryAdmission, end };
}

/**
 * The fingerprint a shared group's or job's socket attests, or undefined when it has given
 * no valid one by `deadline` (on the monotonic clock). Only that is asked for
 * again: whatever the host does attest is its answer.
 */
async function attestSharedGroup(
  socket: Pick<ProjectionPort, "attest">,
  deadline: number,
  timing: SharedAttestTiming,
): Promise<string | undefined> {
  for (;;) {
    const left = deadline - performance.now();
    try {
      return await socket.attest(AbortSignal.timeout(Math.max(timing.leastMs, Math.min(timing.attemptMs, left))));
    } catch {
      if (performance.now() + timing.retryMs >= deadline) return undefined;
      await new Promise((resolve) => setTimeout(resolve, timing.retryMs));
    }
  }
}

/** Logs what the idle check stops or resumes reading. The groups there are polled as without it. */
function reportIdleCheck(logger: HostLogger, contexts: readonly string[] | undefined) {
  if (contexts?.length === 0)
    logger.info("Native idle check reads every context again.", { type: "native-idle-check.read" });
  else
    logger.warn("Native idle check left contexts unread; their caught-up groups are polled without it.", {
      type: "native-idle-check.unread",
      contexts: contexts ?? "all",
    });
}

type ScheduleOptions = Parameters<typeof createNativeProjectionSchedule>[0];

/** Logs what only the host's schedule knows; each group's passes and recoveries go through its pump. */
function scheduleReports(
  logger: HostLogger,
): Pick<ScheduleOptions, "onRan" | "onRefused" | "onUnread" | "onConnection"> {
  const observers = new Map<string, NonNullable<ReturnType<typeof hostPassTimingObserver>>>();
  const contextsChanged = (type: string, failing: string, again: string, report: "warn" | "error") => {
    let known: readonly string[] = [];
    return (contexts: readonly string[], misconfigured?: readonly string[]) => {
      if (contexts.length > 0) logger[report](failing, { type, contexts, ...(misconfigured ? { misconfigured } : {}) });
      else if (known.length > 0) logger.info(again, { type: `${type}_ended` });
      known = contexts;
    };
  };
  return {
    onRan: (group, run) => {
      const observe = observers.get(group) ?? hostPassTimingObserver(logger, group as HostProjection)!;
      observers.set(group, observe);
      observe(run);
    },
    onRefused: contextsChanged(
      "native-schedule.refused",
      "Databases refuse the native host; the groups and jobs that use them wait until they answer.",
      "Every database answers the native host again.",
      "error",
    ),
    onUnread: contextsChanged(
      "native-schedule.unread",
      "The native schedule left contexts unread; the groups that use them wait.",
      "The native schedule reads every context again.",
      "warn",
    ),
    onConnection: (state, group) => {
      if (state === "refused")
        logger.error("The native host refused the schedule; no group is polled until it takes it.", {
          type: "native-schedule.refused_groups",
          group: group ?? null,
        });
      else if (state === "lost")
        logger.warn("The native schedule ended; no group is polled until it starts again.", {
          type: "native-schedule.lost",
        });
      else logger.info("The native schedule started.", { type: "native-schedule.started" });
    },
  };
}

/** The host's schedule of its jobs, with this worker's lines of what they did. */
function jobSchedule(
  logger: HostLogger,
  { jobs }: Pick<DiscoveryCategoryHost, "jobs">,
  scheduler: Readonly<{ port: SchedulePort; fingerprint: string }>,
) {
  return (options: NativeJobScheduleOptions) =>
    createNativeJobSchedule({
      ...options,
      ...scheduler,
      onRan: (job, reply, runMs) => {
        const name = job as NativeJobName;
        reportNativeJob(logger, name, jobs[name]!.intervalMs, reply, runMs);
      },
      onConnection: (state, job) => {
        if (state === "refused")
          logger.error("The native host refused the schedule of its jobs; none of them runs until it takes it.", {
            type: "native-job-schedule.refused_jobs",
            job: job ?? null,
          });
        else if (state === "lost")
          logger.warn("The native schedule of jobs ended; none of them runs until it starts again.", {
            type: "native-job-schedule.lost",
          });
        else logger.info("The native schedule of jobs started.", { type: "native-job-schedule.started" });
      },
    });
}

/**
 * Starts the native host and its dispatcher when selected. When the host cannot
 * start or verify its bindings, or the live projection groups refuse the
 * category or search dispatcher, it stops the host and fails the worker's
 * startup: the TypeScript runners for these groups are retired in deployed
 * workers, so a refused host restarts the pod (and stalls a rollout) instead of
 * serving on TypeScript. No native pass has run in this process.
 */
export async function startDiscoveryCategoryNative(
  input: Readonly<{
    /** Held since before the worker's direct Settlement bootstrap; ended here. */
    startup: DiscoveryCategoryStartup;
    projectionGroups: readonly ContextProjectionGroup[];
    urls: DiscoveryCategoryHostUrls;
    control: PgQueryable;
    logger: HostLogger;
    /**
     * Also hand the search-item group to the host, with the alias setting the
     * TypeScript projection would apply. Category must be native for this.
     */
    search?: Readonly<{ aliases: boolean }>;
    /**
     * Also hand the Saved List picker group to the host, binding Collections.
     * Category must be native for this.
     */
    picker?: boolean;
    /**
     * Also hand these registered shared groups to the host, each binding the
     * contexts it reads and writes. Category must be native for this.
     */
    shared?: readonly NativeSharedGroupName[];
    /**
     * Also hand these registered scheduled jobs to the host, each binding every
     * context it works on. Category must be native for this.
     */
    jobs?: readonly NativeJobSchedule[];
    /** This worker's own pool for a job's context, which a frequent job asks for work before the host. */
    pools?: Readonly<Partial<Record<(typeof NATIVE_JOBS)[NativeJobName]["targetContextName"], PgQueryable>>>;
    /**
     * The worker's marketplace indexing decision, attested by the host of a group
     * that reads it (the market group).
     */
    indexing?: boolean;
    /** Which contexts' appends notify the wake relay, for the host of a job or a group that appends. */
    commitWakes?: CommitWakes;
    /** The Stripe account this worker moves money on, for the host of a group or a job that asks Stripe; absent without one. */
    stripe?: NativeStripeAccount;
    /** The EasyPost account this worker buys labels on, for the host of a job that asks EasyPost; absent without one. */
    easyPost?: NativeEasyPostAccount;
    /** The Voyage account this worker embeds with, for the host of the job that asks Voyage; absent without one. */
    voyage?: NativeVoyageAccount;
    /** What this worker queues for Google, for the host of a job that queues it. */
    googleShopping?: NativeGoogleShopping;
    /** The merchant account this worker syncs with, for the host of a lane that asks Google; absent without one it takes. */
    googleMerchant?: NativeGoogleMerchant;
    /** How this worker sends email, for the host of a job that sends notifications; absent when the host cannot do the same. */
    email?: NativeEmail;
    /** Where this worker keeps Catalog's pictures, for the host of the lane that promotes the providers' records; absent when the host cannot do the same. */
    catalogPictures?: NativePictures;
    /** What allows this worker to delete evidence files, and their bucket, for the host of the job that does; absent when nothing does or the host cannot. */
    evidence?: NativeEvidence;
    /** This worker's application at eBay and its keyring, as far as it has them, for the host of a job that uses them. */
    ebay?: NativeEbay;
    /** Whether this worker holds added funds as Prepaid Balance, for the host of the job and the group that work by it. */
    prepaidBalance?: boolean;
    /** What sellers may do with the eBay listings they have, for the host of the jobs that work by it. */
    ebayListings?: NativeEbayListings;
    /** Where this worker keeps the photos of listings, for the host of the job that brings those of eBay listings; absent when the host cannot do the same. */
    listingPictures?: NativePictures;
    /**
     * Also let caught-up groups rest on the host's idle check, which reads their contexts
     * through these pooled URLs.
     */
    idle?: DiscoveryCategoryHostUrls;
    /**
     * Also let the host schedule its groups itself, on what the idle check reads, instead of
     * being asked for each pass. It then admits its own passes, under this worker's owner id.
     */
    schedule?: HostSchedule &
      Readonly<{ pollIntervalMs: number; turns: "one" | "small" | "any"; wakes?: ScheduleOptions["wakes"] }>;
    /** Called once the host has taken the schedule; what it returns is told how long a group has waited. */
    trackWait?: () => (waitedMs: number) => void;
    /** Takes how long an event took to its group's turn on that schedule. */
    onEventToTurn?: ScheduleOptions["onEventToTurn"];
    /** What the host sends its own log lines by (see nativeHostTelemetry); without it, it sends none. */
    telemetry?: Readonly<Record<string, string>>;
    /** Whether this worker's own order commands accept the zero-tax quote, for a group whose runner knows only that one. */
    zeroTaxOrders?: boolean;
    /** A development stack's own host and CA; absent for every deployed worker. */
    local?: DiscoveryLocalHost;
    /** Test seams only; deployed wiring uses the image paths. */
    launch?: Pick<
      DiscoveryCategoryHostOptions,
      "buildFile" | "spawnProcess" | "socketRoot" | "environment" | "platform"
    > &
      Readonly<{ readyTimeoutMs?: number; sharedAttest?: SharedAttestTiming }>;
  }>,
): Promise<DiscoveryCategoryNative> {
  const startup = input.startup;
  if (startup.mode !== "native") {
    // Off: the Settlement bootstrap is over and nothing else needs the hold.
    await startup.end();
    return { state: "off" };
  }
  const { admission, dispatchAdmission, deliveryAdmission } = startup;
  // A deployed worker whose picker or shared group binding alone is refused
  // keeps category and search native, without that group; it stays on TypeScript.
  let picker = input.picker === true;
  let shared: readonly NativeSharedGroupName[];
  let jobs: readonly NativeJobSchedule[];
  try {
    shared = sharedGroups(input.shared);
    jobs = scheduledJobs(input.jobs);
  } catch (error) {
    await startup.end();
    throw error;
  }
  // A group its own declaration leaves to the native host has no TypeScript runner to go back to.
  const standsAlone = (name: NativeSharedGroupName) => {
    const { targetContextName, projectionName } = NATIVE_SHARED_GROUPS[name];
    return input.projectionGroups.some(
      (group) =>
        group.targetContextName === targetContextName &&
        group.projectionName === projectionName &&
        isDeclaredNativeHostGroup(group),
    );
  };
  const refuseGroup = (
    name: NativeSharedGroupName,
    what: string,
    why: Readonly<{ stage: "host" | "dispatcher"; reason?: "binding" | "contract" | "unanswered" }>,
  ) =>
    input.logger.error(
      `${what}; ${standsAlone(name) ? "no other runner has the group, and it stands still" : "the TypeScript runner keeps the group"}.`,
      { type: `discovery-${name}-host.boot_refused`, ...why },
    );
  // A group that reads the indexing decision is served only with it; without
  // one it stays on TypeScript.
  if (input.indexing === undefined && shared.some(sharedGroupReadsIndexing)) {
    for (const name of shared.filter(sharedGroupReadsIndexing))
      refuseGroup(name, "Native group indexing decision missing at boot", { stage: "host" });
    shared = shared.filter((name) => !sharedGroupReadsIndexing(name));
  }
  // So is a group that appends only with the wake decision its appends follow.
  if (!input.commitWakes && shared.some(sharedGroupAppends)) {
    for (const name of shared.filter(sharedGroupAppends))
      refuseGroup(name, "Native group wake decision missing at boot", { stage: "host" });
    shared = shared.filter((name) => !sharedGroupAppends(name));
  }
  // So is the group that turns added funds into Prepaid Balance only with whether this worker holds them.
  if (input.prepaidBalance === undefined && shared.some(sharedGroupReadsPrepaidSetting)) {
    for (const name of shared.filter(sharedGroupReadsPrepaidSetting))
      refuseGroup(name, "Native group prepaid setting missing at boot", { stage: "host" });
    shared = shared.filter((name) => !sharedGroupReadsPrepaidSetting(name));
  }
  // A group whose runner creates untaxed orders is served only while this
  // worker's own commands would create them too.
  if (!input.zeroTaxOrders && shared.some(sharedGroupCreatesZeroTaxOrders)) {
    for (const name of shared.filter(sharedGroupCreatesZeroTaxOrders))
      refuseGroup(name, "Native group creates untaxed orders", { stage: "host" });
    shared = shared.filter((name) => !sharedGroupCreatesZeroTaxOrders(name));
  }
  // And one that asks Stripe, only beside an account the host takes.
  if (!input.stripe || !validNativeStripeAccount(input.stripe)) {
    for (const name of shared.filter(sharedGroupAsksStripe))
      refuseGroup(name, "Native group's Stripe account missing at boot", { stage: "host" });
    shared = shared.filter((name) => !sharedGroupAsksStripe(name));
  }
  const refuseJob = (job: NativeJobName, stage: "host" | "dispatcher", reason: string) =>
    input.logger.error(
      nativeJobStandsAlone(job)
        ? "Native job refused at boot; this worker does not run the job."
        : "Native job refused at boot; the TypeScript runner keeps the job.",
      { type: "native-job-host.boot_refused", job, stage, reason },
    );
  // And every job, which appends too.
  if (!input.commitWakes) {
    for (const { name } of jobs) refuseJob(name, "host", "wakes");
    jobs = [];
  }
  // A job that asks Stripe is served only beside an account the host takes.
  if (!input.stripe || !validNativeStripeAccount(input.stripe)) {
    for (const { name } of jobs.filter((job) => nativeJobAsksStripe(job.name))) refuseJob(name, "host", "stripe");
    jobs = jobs.filter((job) => !nativeJobAsksStripe(job.name));
  }
  // Likewise one that asks EasyPost.
  if (!input.easyPost || !validNativeEasyPostAccount(input.easyPost)) {
    for (const { name } of jobs.filter((job) => nativeJobAsksEasyPost(job.name))) refuseJob(name, "host", "easypost");
    jobs = jobs.filter((job) => !nativeJobAsksEasyPost(job.name));
  }
  // And the one that asks Voyage.
  if (!input.voyage || !validNativeVoyageAccount(input.voyage)) {
    for (const { name } of jobs.filter((job) => nativeJobAsksVoyage(job.name))) refuseJob(name, "host", "voyage");
    jobs = jobs.filter((job) => !nativeJobAsksVoyage(job.name));
  }
  // One that queues work for Google is served only with what this worker would queue.
  if (!input.googleShopping || !validNativeGoogleShopping(input.googleShopping)) {
    for (const { name } of jobs.filter((job) => nativeJobQueuesForGoogle(job.name)))
      refuseJob(name, "host", "google-shopping");
    jobs = jobs.filter((job) => !nativeJobQueuesForGoogle(job.name));
  }
  // One that asks Google is served only beside an account the host takes, approval included.
  if (!input.googleMerchant || !validNativeGoogleMerchant(input.googleMerchant)) {
    for (const { name } of jobs.filter((job) => nativeJobAsksGoogle(job.name)))
      refuseJob(name, "host", "google-merchant");
    jobs = jobs.filter((job) => !nativeJobAsksGoogle(job.name));
  }
  // And one that sends notifications only once the host can send email as this worker does.
  if (!input.email || !validNativeEmail(input.email)) {
    for (const { name } of jobs.filter((job) => nativeJobSends(job.name))) refuseJob(name, "host", "email");
    jobs = jobs.filter((job) => !nativeJobSends(job.name));
  }
  // The lanes that promote the providers' records, only where the host keeps their pictures as this worker does.
  if (!input.catalogPictures || !validNativePictures(input.catalogPictures)) {
    for (const { name } of jobs.filter((job) => nativeJobPromotesCatalog(job.name)))
      refuseJob(name, "host", "catalog-pictures");
    jobs = jobs.filter((job) => !nativeJobPromotesCatalog(job.name));
  }
  // And the one that imports them, only where the host serves all that this worker's lane does.
  if (!nativeHostImportsCatalog(input.launch?.environment ?? process.env)) {
    for (const { name } of jobs.filter((job) => nativeJobImportsCatalog(job.name)))
      refuseJob(name, "host", "catalog-imports");
    jobs = jobs.filter((job) => !nativeJobImportsCatalog(job.name));
  }
  // The one that deletes evidence files, only while this worker may and in a bucket the host takes.
  if (!input.evidence || !validNativeEvidence(input.evidence)) {
    for (const { name } of jobs.filter((job) => nativeJobDeletesEvidence(job.name)))
      refuseJob(name, "host", "evidence");
    jobs = jobs.filter((job) => !nativeJobDeletesEvidence(job.name));
  }
  // One that works with sellers' eBay accounts, only beside an application and a keyring the host takes.
  if (!input.ebay || !validNativeEbay(input.ebay)) {
    for (const { name } of jobs.filter((job) => nativeJobUsesEbay(job.name))) refuseJob(name, "host", "ebay");
    jobs = jobs.filter((job) => !nativeJobUsesEbay(job.name));
  }
  // And those that work by whether this worker holds added funds, only once that is known.
  if (input.prepaidBalance === undefined) {
    for (const { name } of jobs.filter((job) => nativeJobReadsPrepaidSetting(job.name)))
      refuseJob(name, "host", "prepaid-balance");
    jobs = jobs.filter((job) => !nativeJobReadsPrepaidSetting(job.name));
  }
  // Likewise those that work with the eBay listings a seller has, only once it is known what sellers may do with them.
  if (!input.ebayListings) {
    for (const { name } of jobs.filter((job) => nativeJobEbayListingSetting(job.name)))
      refuseJob(name, "host", "ebay-listings");
    jobs = jobs.filter((job) => !nativeJobEbayListingSetting(job.name));
  }
  // And the one that brings their photos, only where the host keeps those as this worker does.
  for (const { name } of jobs.filter((job) => lacksListingPictures(job.name, input)))
    refuseJob(name, "host", "listing-pictures");
  jobs = jobs.filter((job) => !lacksListingPictures(job.name, input));
  if ((picker || shared.length > 0 || jobs.length > 0) && !input.local) {
    const accepted = (
      withPicker: boolean,
      groups: readonly NativeSharedGroupName[],
      withJobs: readonly NativeJobSchedule[] = [],
    ) => {
      try {
        categoryHostTargets(input.urls, withPicker, groups, {}, withJobs);
        return true;
      } catch {
        return false;
      }
    };
    // The established picker is judged alone first, so a refused group binding
    // (even one colliding with Collections) drops only that group.
    if (picker && !accepted(true, []) && accepted(false, [])) {
      picker = false;
      input.logger.error("Discovery picker binding refused at boot; the TypeScript runner keeps the group.", {
        type: "discovery-picker-host.boot_refused",
        stage: "host",
      });
    }
    // Then each group in turn, beside those already kept.
    const kept: NativeSharedGroupName[] = [];
    for (const name of shared) {
      if (accepted(picker, [...kept, name]) || !accepted(picker, kept)) kept.push(name);
      else refuseGroup(name, "Native group binding refused at boot", { stage: "host" });
    }
    shared = kept;
    // Then each job, beside the groups and jobs already kept.
    const keptJobs: NativeJobSchedule[] = [];
    for (const job of jobs) {
      if (accepted(picker, kept, [...keptJobs, job]) || !accepted(picker, kept, keptJobs)) keptJobs.push(job);
      else refuseJob(job.name, "host", "binding");
    }
    jobs = keptJobs;
  }
  // Without the idle check every group is polled as it is with the check off. A
  // development stack that asked for it fails instead (below).
  let idle = input.idle;
  const refuseIdle = (reason: "binding" | "contract" | "unanswered") =>
    input.logger.error("Native idle check refused at boot; caught-up groups are polled without it.", {
      type: "native-idle-check.boot_refused",
      reason,
    });
  // Likewise the schedule: without it this worker polls and admits each group itself.
  let schedule = input.schedule;
  const refuseSchedule = (reason: "binding" | "contract" | "unanswered") =>
    input.logger.error("Native schedule refused at boot; this worker polls the host's groups itself.", {
      type: "native-schedule.boot_refused",
      reason,
    });
  if (idle && !input.local) {
    const inherited = input.launch?.environment ?? process.env;
    const targets = () => categoryHostTargets(input.urls, picker, shared, inherited, jobs);
    let pools: HostPools | undefined;
    try {
      pools = categoryHostPools(idle, targets(), picker, shared, inherited);
    } catch {
      idle = undefined;
      refuseIdle("binding");
    }
    try {
      if (schedule && pools) categoryHostSchedule(schedule, pools, targets(), jobs, inherited);
    } catch {
      schedule = undefined;
      refuseSchedule("binding");
    }
  }
  if (schedule && !idle) {
    schedule = undefined;
    refuseSchedule("binding");
  }
  // A lane that waits for those who show a set's cards reads how far they are through the idle check's URLs.
  if (!idle) {
    for (const { name } of jobs.filter((job) => nativeJobWaitsForReaders(job.name)))
      refuseJob(name, "host", "idle-check");
    jobs = jobs.filter((job) => !nativeJobWaitsForReaders(job.name));
  }
  let host: DiscoveryCategoryHost | undefined;
  // Log the stage, never an error message: some can echo a configured URL.
  let stage:
    | "host"
    | "dispatcher"
    | "ready"
    | "schedule"
    | "search"
    | "picker"
    | "idle"
    | NativeSharedGroupName
    | NativeJobName = "host";
  // While a host is replaced by one without a schedule, the startup hold stays.
  let replacing = false;
  try {
    const launch = {
      ...input.launch,
      ...(input.search ? { search: input.search } : {}),
      ...(picker ? { picker: true } : {}),
      ...(shared.length > 0 ? { shared } : {}),
      ...(jobs.length > 0 ? { jobs } : {}),
      ...(input.indexing === undefined ? {} : { indexing: input.indexing }),
      ...(input.commitWakes ? { commitWakes: input.commitWakes } : {}),
      ...(input.stripe ? { stripe: input.stripe } : {}),
      ...(input.easyPost ? { easyPost: input.easyPost } : {}),
      ...(input.voyage ? { voyage: input.voyage } : {}),
      ...(input.googleShopping ? { googleShopping: input.googleShopping } : {}),
      ...(input.googleMerchant ? { googleMerchant: input.googleMerchant } : {}),
      ...(input.email ? { email: input.email } : {}),
      ...(input.catalogPictures ? { catalogPictures: input.catalogPictures } : {}),
      ...(input.evidence ? { evidence: input.evidence } : {}),
      ...(input.ebay ? { ebay: input.ebay } : {}),
      ...(input.prepaidBalance === undefined ? {} : { prepaidBalance: input.prepaidBalance }),
      ...(input.ebayListings ? { ebayListings: input.ebayListings } : {}),
      ...(input.listingPictures ? { listingPictures: input.listingPictures } : {}),
      ...(idle ? { idle } : {}),
      ...(input.telemetry ? { telemetry: input.telemetry } : {}),
      ...(input.local ? { local: input.local } : {}),
    };
    const start = (selected: HostSchedule | undefined) =>
      startDiscoveryCategoryHost({
        ...launch,
        ...(selected ? { schedule: selected } : {}),
        urls: input.urls,
        logger: input.logger,
        admission: {
          ...admission,
          // An exited host holds no session of any admission's passes.
          exited: async () => {
            if (!replacing)
              await Promise.all([admission.exited(), dispatchAdmission.exited(), deliveryAdmission.exited()]);
          },
        },
      });
    host = await start(schedule);
    let scheduling: NativeProjectionSchedule | undefined;
    let scheduler: Readonly<{ port: SchedulePort; fingerprint: string }> | undefined;
    // What stands before each request to the host: this worker's own admission, and the time the
    // host took. A host with a schedule takes the admission and tells its times itself, but must
    // leave a group's turns to this worker for the length of a request.
    const passing = (name: HostProjection) =>
      scheduling ? { admission: HOST_ADMITS, hold: scheduling.hold(name) } : { admission, logger: input.logger };
    const categoryDispatch = (served: DiscoveryCategoryHost) =>
      createDiscoveryCategoryDispatch({
        projectionGroups: input.projectionGroups,
        host: served,
        control: input.control,
        ...passing("category"),
      });
    stage = "dispatcher";
    let dispatch = categoryDispatch(host);
    const attestTiming = input.launch?.sharedAttest ?? SHARED_ATTEST;
    // Decide at boot, not on every later pass, whether the host can verify its
    // bindings (wrong URLs, missing CA, a privileged role).
    const ready = async (served: DiscoveryCategoryHost) => {
      stage = "ready";
      if (!(await served.waitForSocket(input.launch?.readyTimeoutMs ?? READY_TIMEOUT_MS)))
        throw new Error("Discovery category host did not become ready.");
    };
    await ready(host);
    if (schedule && host.schedule) {
      stage = "schedule";
      const { fingerprint } = host.schedule;
      const served = host;
      const port = createScheduleSocket(() => served.schedule!.socket);
      const attested = await attestSharedGroup(port, performance.now() + attestTiming.budgetMs, attestTiming);
      if (attested === fingerprint) {
        scheduler = { port, fingerprint };
        scheduling = createNativeProjectionSchedule({
          ...scheduler,
          pollIntervalMs: schedule.pollIntervalMs,
          turns: schedule.turns,
          wakes: schedule.wakes,
          onLooked: input.trackWait?.(),
          onEventToTurn: input.onEventToTurn,
          ...scheduleReports(input.logger),
        });
      } else if (input.local) throw new Error("Native schedule attestation refused.");
      else {
        // A host with a schedule runs nothing under this worker's admission, so another takes
        // its place before anything is asked of it.
        refuseSchedule(attested === undefined ? "unanswered" : "contract");
        replacing = true;
        await host.stop();
        replacing = false;
        stage = "host";
        host = await start(undefined);
        await ready(host);
      }
      dispatch = categoryDispatch(host);
    }
    let searchDispatch: ProjectionDispatch | undefined;
    if (input.search) {
      stage = "search";
      searchDispatch = createDiscoverySearchDispatch({
        projectionGroups: input.projectionGroups,
        host,
        control: input.control,
        ...passing("search"),
      });
    }
    // Only the picker's dispatcher may refuse on its own: its TypeScript runner still exists, so it
    // keeps that group while the category and search groups stay native. A development stack that
    // asked for the native picker fails instead (below).
    let pickerDispatch: ProjectionDispatch | undefined;
    if (picker) {
      stage = "picker";
      try {
        pickerDispatch = createDiscoveryPickerDispatch({
          projectionGroups: input.projectionGroups,
          host,
          control: input.control,
          ...passing("picker"),
        });
      } catch (error) {
        if (input.local) throw error;
        input.logger.error("Discovery picker dispatcher refused at boot; the TypeScript runner keeps the group.", {
          type: "discovery-picker-host.boot_refused",
          stage: "dispatcher",
        });
      }
    }
    // Each shared group likewise keeps its TypeScript runner when its dispatcher refuses, if it has one.
    const sharedDispatches: Partial<Record<NativeSharedGroupName, ProjectionDispatch>> = {};
    const unattested: Partial<Record<NativeSharedGroupName, LateAttestation>> = {};
    const attestDeadline = performance.now() + attestTiming.budgetMs;
    for (const name of shared) {
      stage = name;
      const served = host.shared[name];
      let reason: "binding" | "contract" | "unanswered" = "binding";
      try {
        const dispatch = createSharedGroupDispatch(name, {
          projectionGroups: input.projectionGroups,
          host,
          control: input.control,
          ...passing(name),
        });
        // Its binding comes from this worker's own group, so the host must attest
        // the same replay contract now: a subscription that drifted from the native
        // runner keeps its TypeScript runner rather than stalling every pass.
        const socket = isMultiSourceGroup(name)
          ? createGroupProjectionSocket(
              () => served!.socket,
              name,
              sharedGroupSources(name).length,
              sharedGroupSources(name).map((source) => sharedGroupMemberCascadeBudget(name, source) ?? 0),
            )
          : createProjectionSocket(() => served!.socket, name, sharedGroupCascadeBudget(name) ?? 0);
        const attested = await attestSharedGroup(socket, attestDeadline, attestTiming);
        if (attested !== dispatch.fingerprint) {
          reason = attested === undefined ? "unanswered" : "contract";
          // A group with no other runner begins once its host answers: a dispatch pump attests the contract
          // with every pass, and the host's schedule takes the group only after `unattested` has.
          if (reason === "unanswered" && standsAlone(name)) {
            sharedDispatches[name] = dispatch;
            unattested[name] = async (signal) => (await socket.attest(signal)) === dispatch.fingerprint;
          }
          throw new Error("Native group attestation refused.");
        }
        sharedDispatches[name] = dispatch;
      } catch (error) {
        if (input.local) throw error;
        refuseGroup(name, "Native group dispatcher refused at boot", { stage: "dispatcher", reason });
      }
    }
    // So does each job: its host must attest this worker's build, interval and databases now.
    const jobRunners: Partial<Record<NativeJobName, WorkerRunner>> = {};
    for (const { name } of jobs) {
      stage = name;
      const served = host.jobs[name]!;
      const target = input.pools?.[NATIVE_JOBS[name].targetContextName];
      const listingSetting = nativeJobEbayListingSetting(name);
      const job = createNativeJobDispatch(name, {
        host,
        ...(target ? { target } : {}),
        // A search text waits while it has no vector of the model this worker embeds with.
        ...(input.voyage && nativeJobAsksVoyage(name) ? { pendingParameters: [input.voyage.model] } : {}),
        // While sellers may not ask for it, only what a job already began or has to forget is found.
        ...(listingSetting ? { pendingParameters: [String(input.ebayListings?.[listingSetting] === true)] } : {}),
        control: input.control,
        admission: nativeJobDelivers(name)
          ? deliveryAdmission
          : nativeJobRunsApart(name)
            ? dispatchAdmission
            : passing("category").admission,
        logger: input.logger,
      });
      const attested = await attestSharedGroup(
        createJobSocket(() => served.socket, name),
        attestDeadline,
        attestTiming,
      );
      if (attested === job.fingerprint) {
        jobRunners[name] = job.runner;
        continue;
      }
      if (input.local) throw new Error("Native job attestation refused.");
      refuseJob(name, "dispatcher", attested === undefined ? "unanswered" : "contract");
    }
    let idleCheck: ProjectionIdleCheck | undefined;
    if (host.idle) {
      stage = "idle";
      const served = host.idle;
      const port = createIdleSocket(() => served.socket);
      const attested = await attestSharedGroup(port, attestDeadline, attestTiming);
      if (attested === served.fingerprint)
        idleCheck = createProjectionIdleCheck({
          port,
          fingerprint: served.fingerprint,
          onUnread: (contexts) => reportIdleCheck(input.logger, contexts),
        });
      else if (input.local) throw new Error("Native idle check attestation refused.");
      else refuseIdle(attested === undefined ? "unanswered" : "contract");
    }
    return {
      state: "native",
      host,
      dispatch,
      ...(searchDispatch ? { searchDispatch } : {}),
      ...(pickerDispatch ? { pickerDispatch } : {}),
      sharedDispatches: Object.freeze(sharedDispatches),
      unattested: Object.freeze(unattested),
      jobRunners: Object.freeze(jobRunners),
      ...(idleCheck ? { idleCheck } : {}),
      ...(scheduling ? { schedule: scheduling } : {}),
      ...(scheduler ? { jobSchedule: jobSchedule(input.logger, host, scheduler) } : {}),
    };
  } catch {
    const clean = host ? await host.stop() : true;
    input.logger.error("Discovery category host refused at boot; the worker stops.", {
      type: "discovery-category-host.boot_refused",
      stage,
      hostStoppedCleanly: clean,
    });
    // No TypeScript runner takes these groups over: the worker fails its startup and restarts.
    throw new Error(`The native Discovery host refused at boot (${stage}).`);
  } finally {
    // The first verification is over, or the host is stopped.
    await startup.end();
  }
}
