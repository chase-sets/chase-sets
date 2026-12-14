import { AsyncLocalStorage } from "node:async_hooks";

/**
 * Test-time guard against a same-pool checkout inside an open transaction on that pool. A context's PgBouncer
 * transaction pool usually has one server connection, so such a checkout waits on the backend the transaction
 * holds until PgBouncer drops it.
 *
 * The shared Vitest config sets the variable below; runtime code never does. Its value is read once when this module
 * loads, and every call site checks `samePoolReentryGuardActive` first, so with the variable unset nothing here runs.
 *
 * Guarded: pools built by `createPgPool`, transactions opened by `withPgTransaction` (including configuration epoch
 * transactions) and projections whose pool has projection-aware wiring. Raw-pool projection fixtures do not model
 * that wiring, so the projection itself is not tracked there; unrelated and nested transactions still are.
 *
 * Blind spots: a callback that runs in an unrelated async context (a timer or event emitter started outside the
 * transaction) is not attributed to the transaction; transactions opened with a manual `BEGIN` are not tracked;
 * pools not built by `createPgPool` are not instrumented; and two separate pools that reach the same backend (for
 * example through one PgBouncer pool) count as different pools. An adapter returning a new object for a checked-out
 * client must call `adoptSamePoolClient`. Spawned processes may inherit the flag but not the Vitest assertion hook;
 * their violations are not visible to the parent. The global violation list is test instrumentation, not tamper-proof:
 * draining it before the hook runs is reserved for tests of the guard itself.
 */
export const SAME_POOL_REENTRY_GUARD_ENV = "CHASE_SETS_PG_SAME_POOL_REENTRY_GUARD";
/** Where recorded violations live, so the Vitest setup file can read them without sharing a module instance. */
export const SAME_POOL_REENTRY_VIOLATIONS_KEY = Symbol.for("chase-sets.same-pool-reentry-violations");

export function samePoolReentryGuardEnabled(env: Readonly<Record<string, string | undefined>> = process.env) {
  return env[SAME_POOL_REENTRY_GUARD_ENV] === "1";
}

/** Fixed when this module loads. Call sites test it before touching the guard. */
export const samePoolReentryGuardActive = samePoolReentryGuardEnabled();

/** A stack frame: a repository-relative source path and, when given, the function running at that frame. */
export type SamePoolReentrySite = Readonly<{ path: string; function?: string }>;

export type SamePoolReentryAllowance = Readonly<{
  /** Every site must appear in the stack of the second checkout, so an entry covers only that call path. */
  sites: readonly SamePoolReentrySite[];
  reason: string;
  /** The issue that tracks fixing or formally accepting the reentry. */
  issue: string;
}>;

const reentryIssue = "https://github.com/chase-sets/chase-sets/issues/12536";
const knownProductionReentry = "Known production reentry, fix tracked in #12536.";
const fixLaneAssigned = "A fix lane is assigned and removes this entry with the fix.";
const listingRuntime = "bounded-contexts/marketplace/features/listings/api/runtime.ts";
const draftConsumer = "bounded-contexts/marketplace/features/listings/api/inventory-draft-consumer.ts";
const catalogSync =
  "bounded-contexts/catalog/features/source-observations/api/source-observation-catalog-sync-run-runtime.ts";
const durableJobs = "infrastructure/platform-runtime/durable-job-store.ts";
const evidenceWindowSourceRelease = "bounded-contexts/ordering/features/orders/api/evidence-window-source-release.ts";
const orderingRuntime = "bounded-contexts/ordering/features/orders/api/runtime.ts";

/**
 * Accepted same-pool checkouts. Production entries name the exact call path; test entries name the test file and,
 * where the reentry comes from one harness step, that step. Remove an entry when its path is fixed; new cases fail
 * instead of joining this list.
 */
export const samePoolReentryAllowances: readonly SamePoolReentryAllowance[] = [
  ...[
    { path: "bounded-contexts/marketplace/features/listing-evidence-policy/api/runtime.ts", function: "evaluate" },
    { path: listingRuntime, function: "discoverInventoryListingIds" },
  ].map((site) => ({
    sites: [
      { path: draftConsumer },
      { path: listingRuntime, function: "createBatchDraftListingFromInventorySnapshot" },
      site,
    ],
    reason:
      "Known production reentry: inventory draft delivery reads evidence policy and global listing history through the Marketplace pool (size 3).",
    issue: reentryIssue,
  })),
  ...[
    { path: catalogSync, function: "findReusableCatalogSyncRun" },
    { path: durableJobs, function: "enqueue" },
    { path: durableJobs, function: "get" },
    { path: catalogSync, function: "resolveCatalogScopeSyncFastForwardJobId" },
    {
      path: "bounded-contexts/catalog/features/source-observations/api/source-observation-integration-job-runtime.ts",
      function: "enqueueSetNames",
    },
    { path: catalogSync, function: "completeCatalogSyncRunFanout" },
    {
      path: "bounded-contexts/catalog/features/scope-sync-state/read-model/queries.ts",
      function: "upsertCatalogScopeSyncUnitState",
    },
  ].map((site) => ({
    sites: [{ path: catalogSync, function: "fanout" }, site],
    reason:
      "Known production reentry: browser sync holds the per-request Catalog advisory transaction across sequential " +
      "job and scope-state checkouts. Four concurrent requests can exhaust production's four backends (staging: six).",
    issue: reentryIssue,
  })),
  {
    sites: [{ path: "infrastructure/platform-runtime/agent-guardrails.ts", function: "resolveMandate" }],
    reason:
      `${knownProductionReentry} The agent spend policy transaction resolves the grant mandate through the ` +
      "Postgres directory on the same control pool (platform-api wires both to pools.control; control pool size 3 in " +
      "production, 4 in staging), so it contends rather than deadlocks until more than size checkouts overlap.",
    issue: reentryIssue,
  },
  {
    sites: [
      { path: evidenceWindowSourceRelease, function: "observeEvidenceWindowSource" },
      { path: orderingRuntime, function: "readOrder" },
    ],
    reason: `${knownProductionReentry} Evidence window source release reads Order streams through the Ordering pool's repository inside its release transaction. ${fixLaneAssigned}`,
    issue: reentryIssue,
  },
  {
    sites: [
      { path: evidenceWindowSourceRelease, function: "observeEvidenceWindowSource" },
      { path: orderingRuntime, function: "readSellerSignal" },
    ],
    reason: `${knownProductionReentry} Evidence window source release reads seller capacity signals through the Ordering pool's repository inside its release transaction. ${fixLaneAssigned}`,
    issue: reentryIssue,
  },
  {
    sites: [
      { path: "bounded-contexts/catalog/features/scope-sync-batches/api/count-runtime.ts" },
      {
        path: "bounded-contexts/catalog/features/source-observations/api/providers/scrydex/adapter.ts",
        function: "readScrydexCountSource",
      },
    ],
    reason:
      "Accepted contention (item 6): Scope Sync Batch confirmation rereads Scrydex count sources through the Catalog " +
      "pool inside its reservation transaction.",
    issue: reentryIssue,
  },
  {
    sites: [
      {
        path: "bounded-contexts/catalog/features/provider-scope-discovery/api/runtime.ts",
        function: "proposeMappingsForTarget",
      },
      { path: "bounded-contexts/catalog/features/provider-scope-discovery/api/runtime.ts", function: "write" },
    ],
    reason:
      "Accepted contention (item 6): uncorrelated set-name posts go through the mapping command handler on the Catalog " +
      "pool inside the scope observation transaction.",
    issue: reentryIssue,
  },
  {
    sites: [
      { path: "bounded-contexts/channels/features/connections/api/runtime.ts", function: "loadOwned" },
      {
        path: "bounded-contexts/channels/features/connector-feed/api/runtime.ts",
        function: "disconnectChannelConnectionInTransaction",
      },
    ],
    reason:
      `${knownProductionReentry} An in-transaction connection disconnect (eBay account deletion) loads the owned ` +
      `connection through the Channels pool's event store while the caller's transaction is open. ${fixLaneAssigned}`,
    issue: reentryIssue,
  },
  {
    sites: [
      {
        path: "bounded-contexts/channels/features/ebay-account-deletion/tests/ebay-account-deletion-consumer-match.db.test.ts",
      },
      { path: "bounded-contexts/channels/features/connections/api/runtime.ts", function: "loadOwned" },
    ],
    reason:
      "Test harness: the omitted-disconnect mutant stands in for the in-transaction disconnect with the same " +
      "pool-backed owned load the production entry above covers. Update it with that fix.",
    issue: reentryIssue,
  },
  {
    sites: [
      {
        path: "bounded-contexts/channels/features/order-fulfillment-observations/tests/accepted-rts-membership.db.test.ts",
      },
      { path: "bounded-contexts/channels/features/order-fulfillment-observations/api/runtime.ts", function: "publish" },
    ],
    reason:
      "Test harness: the crash spy on the in-transaction append reads membership through the Channels pool before " +
      "throwing, to observe the uncommitted state.",
    issue: reentryIssue,
  },
  {
    sites: [
      { path: "bounded-contexts/discovery/tests/acceptance/marketplace-search.test.ts" },
      {
        path: "bounded-contexts/discovery/features/search/read-model/projection.ts",
        function: "rebuildDiscoverySearchIndex",
      },
    ],
    reason:
      "Test harness: the test's onShadowReady callback projects through handlers built on the raw Discovery pool " +
      "while the rebuild transaction is open. No production caller passes onShadowReady.",
    issue: reentryIssue,
  },
  {
    sites: [
      {
        path: "bounded-contexts/catalog/features/source-observations/tests/promotion-target-exclusion-profile-and-concurrency.db.test.ts",
      },
      {
        path: "bounded-contexts/catalog/features/source-observations/api/promotion/promotion-target-exclusion.ts",
        function: "append",
      },
    ],
    reason:
      "Deliberate contention: the test's authority validation hook writes profile versions through the Catalog pool " +
      "inside the exclusion append transaction to prove the profile write barrier.",
    issue: reentryIssue,
  },
  {
    sites: [
      {
        path: "bounded-contexts/marketplace/features/reviews/tests/review-opportunity-publication.db.test.ts",
        function: "racePublicationWithHeldRefresh",
      },
      {
        path: "bounded-contexts/marketplace/features/reviews/integrations/opportunity-publication/publication.ts",
        function: "run",
      },
    ],
    reason:
      "Deliberate contention: one test holds an eligibility page update open and runs publication inside it, to " +
      "prove a racing refresh is retained. Only a publication run nested in that transaction matches.",
    issue: reentryIssue,
  },
];

/** The first allowance whose every site appears in `stack`. */
export function findSamePoolReentryAllowance(
  stack: string,
  allowances: readonly SamePoolReentryAllowance[] = samePoolReentryAllowances,
): SamePoolReentryAllowance | undefined {
  const frames = stack.split("\n");
  return allowances.find((allowance) =>
    allowance.sites.every((site) => frames.some((frame) => frameMatches(frame, site))),
  );
}

export function samePoolReentryAllowed(
  stack: string,
  allowances: readonly SamePoolReentryAllowance[] = samePoolReentryAllowances,
): boolean {
  return findSamePoolReentryAllowance(stack, allowances) !== undefined;
}

function frameMatches(frame: string, site: SamePoolReentrySite): boolean {
  if (!frame.includes(`/${site.path}:`)) return false;
  if (!site.function) return true;
  const name = site.function.replace(/[$.*+?^()[\]{}|\\]/g, "\\$&");
  return new RegExp(`\\bat (?:async )?(?:[\\w$<>]+\\.)*${name} \\(`).test(frame);
}

type GuardedPool = object;
type OpenTransaction = { readonly pool: GuardedPool; open: boolean };

const clientPools = samePoolReentryGuardActive ? new WeakMap<object, GuardedPool>() : undefined;
const openTransactions = samePoolReentryGuardActive ? new AsyncLocalStorage<readonly OpenTransaction[]>() : undefined;

type ConnectCallback = (error: Error | undefined, client?: object, done?: unknown) => void;
type GuardablePool = { connect: (callback?: ConnectCallback) => Promise<object> | void };

/** Makes `pool` record a checkout made while a guarded transaction on the same pool is open in this async context. */
export function guardSamePoolReentry(pool: GuardablePool): void {
  if (!clientPools) return;
  const connect = pool.connect.bind(pool);
  // pg-pool's query() checks out through this.connect, so this covers both entry points.
  pool.connect = (callback?: ConnectCallback) => {
    recordSamePoolReentry(pool);
    if (!callback)
      return (connect() as Promise<object>).then((client) => {
        clientPools.set(client, pool);
        return client;
      });
    return connect((error, client, done) => {
      if (client) clientPools.set(client, pool);
      callback(error, client, done);
    });
  };
}

/** For an adapter that wraps a checked-out client, so transactions opened through the adapter stay guarded. */
export function adoptSamePoolClient(adapter: object, client: object): void {
  const pool = clientPools?.get(client);
  if (pool) clientPools?.set(adapter, pool);
}

/**
 * Runs `work` as the body of a transaction on `client`. Clients that no guarded pool handed out (savepoint adapters,
 * projection-aware nested clients, mocks) open no new backend, so their work runs under the enclosing transactions.
 */
export async function runInGuardedTransaction<T>(client: object, work: () => Promise<T>): Promise<T> {
  const pool = clientPools?.get(client);
  if (!pool || !openTransactions) return work();
  const transaction: OpenTransaction = { pool, open: true };
  try {
    return await openTransactions.run([...(openTransactions.getStore() ?? []), transaction], work);
  } finally {
    // Work started inside the transaction may outlive it; later checkouts from it are not reentries.
    transaction.open = false;
  }
}

function recordSamePoolReentry(pool: GuardedPool): void {
  const open = openTransactions?.getStore();
  if (!open?.some((transaction) => transaction.open && transaction.pool === pool)) return;
  const stack = captureStack();
  if (samePoolReentryAllowed(stack)) return;
  const store = globalThis as typeof globalThis & { [SAME_POOL_REENTRY_VIOLATIONS_KEY]?: string[] };
  (store[SAME_POOL_REENTRY_VIOLATIONS_KEY] ??= []).push(stack);
}

function captureStack(): string {
  const limit = Error.stackTraceLimit;
  Error.stackTraceLimit = 60;
  try {
    return (new Error("Same-pool checkout while a transaction on that pool is open").stack ?? "").replaceAll("\\", "/");
  } finally {
    Error.stackTraceLimit = limit;
  }
}
