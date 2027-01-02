import { createHash } from "node:crypto";
import type { MarketplaceListingServices } from "../../../support/request-support/marketplace-listings";
import { createPassthroughDomainEventCodec } from "@chase-sets/event-core/codec";
import type { EventStore, EventStoreError } from "@chase-sets/event-core/event-store";
import { createProjectionHandlerSet, type ProjectionHandlerSet } from "@chase-sets/event-core/projector";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import {
  EVENT_STORE_MAX_PAYLOAD_BYTES,
  isPgRetryableTransientError,
  withPgTransaction,
  type PgQueryable,
  type PgTransactionalPool,
  type PostgresEventStore,
} from "@chase-sets/event-core-postgres";
import { RowLeaseContendedError, RowLeaseLostError, withRowLease } from "@chase-sets/event-core-postgres/row-lease";
import {
  createPostgresDurableJobStore,
  toDurableJobPublicSnapshot,
  type DurableJobRecord,
} from "@chase-sets/platform-runtime/durable-job-store";
import { createPolicyResolver } from "@chase-sets/platform-policy/resolver";
import { demandCurvePolicy } from "../../market-estimates/domain/demand-curve-policy";
import { marketEstimatePolicy } from "../../market-estimates/domain/estimate-policy";
import { marketStatHygienePolicy } from "../../market-trades/domain/stat-hygiene-policy";
import { providerObservationPolicy } from "../../price-signals/domain/provider-observation-policy";
import { moneyToCents, tryMoneyToCents } from "@chase-sets/primitives/money";
import type { EconomicsServices } from "../../economics/api/services";
import {
  forecastKindDefinitions,
  withForecasts,
  type EvaluatedPrice,
  type ForecastCurve,
} from "../../forecast-ledger/domain/forecast-kinds";
import { loadConditionSales } from "../../forecast-ledger/read-model/queries";
import { refundDailyChanges, reserveDailyChangesInTransaction } from "../read-model/daily-change-budget";
import {
  activeProductFreeze,
  readProductRoundState,
  recordProductRoundDirection,
  reserveProductRoundCooldown,
} from "../read-model/product-round-state";
import type { RepricingListingEvaluation } from "../domain/evaluate";
import { evaluationParts } from "../domain/evaluation-parts";
import {
  planRepricingRound,
  planRepricingShadows,
  readsDemandCurve,
  traceFromEvaluation,
  withListingSnapshot,
} from "../domain/round";
import { createRepricingDryRunServices } from "./dry-run";
import { createOpeningPriceServices, type OpeningPriceServices } from "./opening-prices";
import {
  repricingPolicyEvaluatedEventType,
  type RepricingEvaluationSkipReason,
  type RepricingGoalInputs,
  type RepricingPolicyEvaluatedEvent,
  type RepricingPolicyListingTrace,
  type RepricingRoundDirection,
} from "../domain/fact";
import { buildRepricingEvaluationProjectionHandlers } from "../read-model/projection";
import { pricingProductRoundLeaseTable } from "../read-model/schema";
import { repricingEnginePolicy, type RepricingEnginePolicyValue } from "../domain/policy";
import {
  getRepricingProductForListing,
  hasEvaluationStream,
  isRepricingPolicyRevisionActive,
  listAssignedRepricingProducts,
  loadRepricingRoundInputs,
  type RepricingCandidate,
  type RepricingRoundInputs,
  type RepricingRoundListing,
} from "../read-model/queries";
import type { SellerMarketCurvePolicies } from "../read-model/seller-market-curve";
import type { ChannelUnitsSoldTogetherReader } from "../read-model/channel-units-sold-together";
import type { OwnMarketNamesReader } from "../read-model/seller-market-names";

const REPRICING_EVALUATION_JOB_KIND = "repricing-evaluation";
const DAILY_SWEEP_NAME = "assigned-products";
const DEFAULT_SWEEP_LIMIT = 500;
const MAX_POSTGRES_INTEGER = 2_147_483_647;
/** Marketplace refuses a longer repricing key (its `listing-attempt.ts`). */
const MARKETPLACE_REPRICING_KEY_MAX_LENGTH = 512;

const REPRICING_SYSTEM_CONTEXT: EventStoreContext = {
  tenantId: "tnt_identity" as never,
  audit: {
    performedByUserId: "usr_pricing_system" as never,
    forAccountId: "acc_pricing_system" as never,
  },
};

export type RepricingEvaluationTrigger = Readonly<{
  kind: "market-price-estimated" | "competing-ask-changed" | "daily-drift-sweep";
  eventId: string;
  signalVersion: string;
  occurredAt: string;
}>;

type RepricingEvaluationJobPayload = Readonly<{
  catalogItemId: string;
  productId: string;
  trigger: RepricingEvaluationTrigger;
}>;

/** The listings a job reserved a daily change for, by evaluation. */
type ReservedChanges = Readonly<Record<string, Readonly<{ day: string; listingIds: readonly string[] }>>>;

type RepricingEvaluationJobProgress = Readonly<{
  phase: "queued" | "evaluating" | "completed" | "failed";
  policiesEvaluated: number;
  listingsEvaluated: number;
  listingsChanged: number;
  /** Kept while the job runs, so that a job claimed again does not reserve the same changes a second time. */
  changesReserved?: ReservedChanges;
}>;

type RepricingEvaluationJobResult = Readonly<{
  policiesEvaluated: number;
  listingsEvaluated: number;
  listingsChanged: number;
  spiralBreakerTrips: readonly RepricingSpiralBreakerTrip[];
}>;

export type RepricingSpiralBreakerTrip = Readonly<{
  catalogItemId: string;
  productId: string;
  direction: RepricingRoundDirection;
  roundCount: number;
  affectedSellerCount: number;
  frozenUntil: string;
}>;

type ListingPriceBatch = Parameters<MarketplaceListingServices["applyBulkListingPriceUpdates"]>[0];
type RepricingPriceUpdate = ListingPriceBatch["updates"][number] &
  Readonly<{
    expectedVersion: number;
    minimumChange: RepricingListingEvaluation["tolerance"];
    idempotencyKey: string;
  }>;

/** What a round compares with the listing it planned on before it writes over that listing. */
type CurrentListing = Readonly<{
  version: number;
  status: string;
  pauseReason: string | null;
  priceAmount: string | null;
  priceCurrencyCode: string | null;
}>;

export type RepricingMarketplaceGateway = Readonly<{
  /** The listing as Marketplace holds it now, or null when the account has no such listing. */
  readListing: (listingId: string) => Promise<CurrentListing | null>;
  applyBulkListingPriceUpdates: (
    body: Omit<ListingPriceBatch, "accountId" | "updates"> & Readonly<{ updates: readonly RepricingPriceUpdate[] }>,
  ) => Promise<{
    items: readonly Readonly<{
      listingId: string;
      outcome: "applied" | "no_op" | "conflict" | "error" | "unknown";
      version: number;
      message?: string;
    }>[];
  }>;
  pauseListing: (
    listingId: string,
    body: Omit<Parameters<MarketplaceListingServices["pauseListing"]>[0], "accountId" | "listingId">,
  ) => Promise<unknown>;
  publishListing: (
    listingId: string,
    body: Omit<Parameters<MarketplaceListingServices["publishListing"]>[0], "accountId" | "listingId">,
  ) => Promise<unknown>;
}>;

type RepricingEngineRuntimeDeps = Readonly<{
  eventStore: EventStore & Pick<PostgresEventStore, "appendToStreamInTransaction">;
  db: PgTransactionalPool;
  pricingPredicateConsumerPool?: PgTransactionalPool | undefined;
  economics: Pick<EconomicsServices, "resolve" | "resolveFromRecordedTerms">;
  sellerMarketNames?: OwnMarketNamesReader | undefined;
  channelUnitsSoldTogether?: ChannelUnitsSoldTogetherReader | undefined;
}>;

export type RepricingEngineServices = ReturnType<typeof createRepricingDryRunServices> &
  OpeningPriceServices &
  Readonly<{
    enqueueMarketPriceSignal: (
      input: Readonly<{
        catalogItemId: string;
        productId: string;
        amount: string;
        previousAmount: string | null;
        trigger: RepricingEvaluationTrigger;
        context: EventStoreContext;
      }>,
    ) => Promise<boolean>;
    enqueueCompetingAskSignal: (
      input: Readonly<{
        listingId: string;
        trigger: RepricingEvaluationTrigger;
        context: EventStoreContext;
      }>,
    ) => Promise<boolean>;
    enqueueDailyDriftSweep: (input?: Readonly<{ now?: string; limit?: number }>) => Promise<number>;
    previewProductRound: (
      input: Readonly<{
        catalogItemId: string;
        productId: string;
        now?: string;
        candidate?: RepricingCandidate;
      }>,
    ) => Promise<readonly RepricingListingEvaluation[]>;
    processNextEvaluationJob: (
      input: Readonly<{
        claimOwnerId: string;
        claimTtlMs: number;
        marketplaceGatewayForAccount: (accountId: string) => RepricingMarketplaceGateway;
        signal?: AbortSignal;
        throwIfLeaseLost?: () => void;
        afterRoundPlanned?: () => Promise<void>;
        onSpiralBreakerTrip?: (trip: RepricingSpiralBreakerTrip) => void;
      }>,
    ) => Promise<number>;
    projectors: readonly ProjectionHandlerSet[];
  }>;

function evaluationJobStore(db: PgQueryable) {
  return createPostgresDurableJobStore<
    RepricingEvaluationJobPayload,
    RepricingEvaluationJobProgress,
    RepricingEvaluationJobResult
  >(
    db,
    {
      jobsTable: "pricing_repricing_evaluation_jobs",
      eventsTable: "pricing_repricing_evaluation_job_events",
    },
    {
      eventSnapshot: (job) => {
        const { changesReserved: _changesReserved, ...progress } = job.progress;
        return toDurableJobPublicSnapshot({ ...job, progress });
      },
    },
  );
}

export function createRepricingEngineRuntime(deps: RepricingEngineRuntimeDeps): RepricingEngineServices {
  const jobStore = evaluationJobStore(deps.db);
  const factCodec = createPassthroughDomainEventCodec<RepricingPolicyEvaluatedEvent>();
  const policyResolver = createPolicyResolver({ db: deps.db });
  const resolvePolicy = async (): Promise<RepricingEnginePolicyValue> =>
    (await policyResolver.resolvePolicy(repricingEnginePolicy)).value;
  const resolveSellerMarketPolicies = async (): Promise<SellerMarketCurvePolicies> => {
    const [demandCurve, marketEstimate, statHygiene, providerObservation] = await Promise.all([
      policyResolver.resolvePolicy(demandCurvePolicy),
      policyResolver.resolvePolicy(marketEstimatePolicy),
      policyResolver.resolvePolicy(marketStatHygienePolicy),
      policyResolver.resolvePolicy(providerObservationPolicy),
    ]);
    return {
      demandCurve: demandCurve.value,
      marketEstimate: marketEstimate.value,
      statHygiene: statHygiene.value,
      providerObservation: providerObservation.value,
    };
  };

  async function enqueue(payload: RepricingEvaluationJobPayload, context: EventStoreContext): Promise<boolean> {
    try {
      await jobStore.enqueue({
        jobId: evaluationJobId(payload.trigger.eventId),
        jobKind: REPRICING_EVALUATION_JOB_KIND,
        payload,
        progress: { phase: "queued", policiesEvaluated: 0, listingsEvaluated: 0, listingsChanged: 0 },
        eventContext: context,
      });
      return true;
    } catch (error) {
      if (isUniqueViolation(error)) {
        return false;
      }
      throw error;
    }
  }

  const enqueueMarketPriceSignal: RepricingEngineServices["enqueueMarketPriceSignal"] = async (input) => {
    // Market estimates republish unchanged once per UTC day to advance their
    // freshness horizon. That is not a moved signal; the daily drift sweep
    // handles quiet-listing drift without manufacturing a reactive round.
    if (input.previousAmount === input.amount) {
      return false;
    }
    if (activeProductFreeze(await readProductRoundState(deps.db, input), new Date().toISOString())) {
      return false;
    }
    return enqueue(
      { catalogItemId: input.catalogItemId, productId: input.productId, trigger: input.trigger },
      input.context,
    );
  };

  const enqueueCompetingAskSignal: RepricingEngineServices["enqueueCompetingAskSignal"] = async (input) => {
    const product = await getRepricingProductForListing(deps.db, input.listingId);
    if (!product) {
      return false;
    }
    const policy = await resolvePolicy();
    const reserved = await reserveProductRoundCooldown(
      deps.db,
      {
        ...product,
        triggerEventId: input.trigger.eventId,
        cooldownMinutes: policy.productRoundCooldownMinutes,
      },
      new Date().toISOString(),
      deps.pricingPredicateConsumerPool,
    );
    if (!reserved) {
      return false;
    }
    return enqueue({ ...product, trigger: input.trigger }, input.context);
  };

  const enqueueDailyDriftSweep: RepricingEngineServices["enqueueDailyDriftSweep"] = async (input = {}) => {
    const now = input.now ? new Date(input.now) : new Date();
    const nowIso = now.toISOString();
    const day = nowIso.slice(0, 10);
    const cursorResult = await deps.db.query<{
      sweep_day: string;
      after_catalog_item_id: string | null;
      after_product_id: string | null;
      completed: boolean;
    }>(
      `SELECT sweep_day::text, after_catalog_item_id, after_product_id, completed
       FROM pricing_repricing_daily_sweep_cursor
       WHERE sweep_name = $1`,
      [DAILY_SWEEP_NAME],
    );
    const stored = cursorResult.rows[0];
    const currentDay = stored?.sweep_day === day;
    if (currentDay && stored.completed) {
      return 0;
    }
    const after =
      currentDay && stored?.after_catalog_item_id && stored.after_product_id
        ? { catalogItemId: stored.after_catalog_item_id, productId: stored.after_product_id }
        : null;
    const limit = input.limit ?? DEFAULT_SWEEP_LIMIT;
    let enqueued = 0;
    let pageAfter = after;
    while (true) {
      const products = await listAssignedRepricingProducts(deps.db, { after: pageAfter, limit });
      for (const product of products) {
        const state = await readProductRoundState(deps.db, product);
        if (activeProductFreeze(state, nowIso) || (state && Date.parse(state.next_eligible_at) > now.getTime())) {
          continue;
        }
        const eventId = `daily-drift-sweep:${day}:${product.catalogItemId}:${product.productId}`;
        if (
          await enqueue(
            {
              ...product,
              trigger: {
                kind: "daily-drift-sweep",
                eventId,
                signalVersion: day,
                occurredAt: nowIso,
              },
            },
            REPRICING_SYSTEM_CONTEXT,
          )
        ) {
          enqueued += 1;
        }
      }
      const last = products.at(-1);
      const completed = products.length < limit;
      await deps.db.query(
        `INSERT INTO pricing_repricing_daily_sweep_cursor (
         sweep_name, sweep_day, after_catalog_item_id, after_product_id, completed, updated_at
       ) VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (sweep_name) DO UPDATE SET
         sweep_day = EXCLUDED.sweep_day,
         after_catalog_item_id = EXCLUDED.after_catalog_item_id,
         after_product_id = EXCLUDED.after_product_id,
         completed = EXCLUDED.completed,
         updated_at = EXCLUDED.updated_at`,
        [
          DAILY_SWEEP_NAME,
          day,
          completed ? null : (last?.catalogItemId ?? null),
          completed ? null : (last?.productId ?? null),
          completed,
          nowIso,
        ],
      );
      if (completed) {
        break;
      }
      pageAfter = last ?? null;
    }
    return enqueued;
  };

  const previewProductRound: RepricingEngineServices["previewProductRound"] = async (input) => {
    const capturedAt = input.now ?? new Date().toISOString();
    const policy = await resolvePolicy();
    const round = await loadRepricingRoundInputs(deps.db, {
      product: { catalogItemId: input.catalogItemId, productId: input.productId },
      candidate: input.candidate,
      capturedAt,
      policy,
      sellerMarketPolicies: await resolveSellerMarketPolicies(),
      ...(deps.sellerMarketNames ? { sellerMarketNames: deps.sellerMarketNames } : {}),
      ...(deps.channelUnitsSoldTogether ? { channelUnitsSoldTogether: deps.channelUnitsSoldTogether } : {}),
      economics: deps.economics,
    });
    return planRepricingRound(round, capturedAt, policy);
  };

  const processNextEvaluationJob: RepricingEngineServices["processNextEvaluationJob"] = async (input) => {
    const claimed = await jobStore.claimNext({
      claimOwnerId: input.claimOwnerId,
      claimTtlMs: input.claimTtlMs,
      jobKinds: [REPRICING_EVALUATION_JOB_KIND],
    });
    if (!claimed) {
      return 0;
    }
    const progress: RepricingEvaluationJobProgress = {
      phase: "evaluating",
      policiesEvaluated: 0,
      listingsEvaluated: 0,
      listingsChanged: 0,
      ...(claimed.progress.changesReserved ? { changesReserved: claimed.progress.changesReserved } : {}),
    };
    const requireClaim = (owned: boolean) => {
      if (!owned) {
        const error = new Error(`Repricing evaluation job claim lost: ${claimed.jobId}`);
        error.name = "RepricingEvaluationClaimLostError";
        throw error;
      }
    };
    try {
      input.throwIfLeaseLost?.();
      if (input.signal?.aborted) {
        throw new Error("Repricing evaluation job was cancelled.");
      }
      requireClaim(
        await jobStore.updateProgress({
          jobId: claimed.jobId,
          claimOwnerId: input.claimOwnerId,
          claimTtlMs: input.claimTtlMs,
          progress,
        }),
      );
      const result = await executeProductRound(
        async () => {
          if (input.signal?.aborted) {
            throw new Error("Repricing evaluation job was cancelled.");
          }
          input.throwIfLeaseLost?.();
          requireClaim(
            await jobStore.renewClaim({
              jobId: claimed.jobId,
              claimOwnerId: input.claimOwnerId,
              claimTtlMs: input.claimTtlMs,
            }),
          );
        },
        deps,
        factCodec,
        claimed,
        {
          ...input,
          saveReservedChanges: async (client, changesReserved) =>
            requireClaim(
              // Only `query`: the store would open its own transaction on anything that can connect.
              await evaluationJobStore({ query: client.query.bind(client) }).updateProgress({
                jobId: claimed.jobId,
                claimOwnerId: input.claimOwnerId,
                claimTtlMs: input.claimTtlMs,
                progress: { ...progress, changesReserved },
              }),
            ),
        },
        await resolvePolicy(),
      );
      requireClaim(
        await jobStore.complete({
          jobId: claimed.jobId,
          claimOwnerId: input.claimOwnerId,
          progress: { phase: "completed", ...result },
          result,
        }),
      );
      result.spiralBreakerTrips.forEach((trip) => input.onSpiralBreakerTrip?.(trip));
      return 1;
    } catch (error) {
      if (error instanceof ProductRoundContendedBeforeEffects) {
        // The round changed nothing, so the same trigger returns to the queue with the store's retry backoff instead
        // of failing; enqueue dedupes by trigger, so failing it would drop the trigger for good. An unreleased claim
        // expires and the job is claimed again, so contention never marks it failed.
        const released = await jobStore
          .releaseClaim({
            jobId: claimed.jobId,
            claimOwnerId: input.claimOwnerId,
            progress: { ...progress, phase: "queued" },
          })
          .catch(() => false);
        if (released) return 0;
        throw error.contention;
      }
      try {
        requireClaim(
          await jobStore.fail({
            jobId: claimed.jobId,
            claimOwnerId: input.claimOwnerId,
            progress: { ...progress, phase: "failed" },
            errorMessage: error instanceof Error ? error.message : String(error),
          }),
        );
      } catch {
        // Claim loss or failure persistence must not replace the operation error.
      }
      throw error;
    }
  };

  return {
    ...createRepricingDryRunServices(
      deps.db,
      resolvePolicy,
      deps.economics,
      deps.sellerMarketNames,
      deps.channelUnitsSoldTogether,
    ),
    ...createOpeningPriceServices({
      db: deps.db,
      economics: deps.economics,
      resolvePolicy,
      resolveSellerMarketPolicies,
      sellerMarketNames: deps.sellerMarketNames,
      channelUnitsSoldTogether: deps.channelUnitsSoldTogether,
    }),
    enqueueMarketPriceSignal,
    enqueueCompetingAskSignal,
    enqueueDailyDriftSweep,
    previewProductRound,
    processNextEvaluationJob,
    projectors: [
      createProjectionHandlerSet({
        projectionName: "pricing-repricing-evaluation-projection",
        handlers: buildRepricingEvaluationProjectionHandlers(deps.db),
      }),
    ],
  };
}

// The admitted round renews its product lease every third of this TTL while it runs.
const PRODUCT_ROUND_LEASE_TTL_MS = 30_000;
const PRODUCT_ROUND_LEASE_POLL_MS = 250;
const ROUND_RECORD_ATTEMPTS = 3;

async function executeProductRound(
  afterAdmission: () => Promise<void>,
  ...[deps, factCodec, job, input, policy]: Parameters<typeof executeAdmittedProductRound>
): Promise<RepricingEvaluationJobResult> {
  // Rounds commit intermediate writes and call Marketplace, so a row lease, not one transaction, admits a single
  // round per product. Admission precedes input/freeze reads and lasts through commands, state and facts.
  const leaseKey = JSON.stringify(["pricing:product-round", job.payload.catalogItemId, job.payload.productId]);
  return withRowLease(
    deps.db,
    {
      table: pricingProductRoundLeaseTable,
      key: leaseKey,
      ttlMs: PRODUCT_ROUND_LEASE_TTL_MS,
      pollIntervalMs: PRODUCT_ROUND_LEASE_POLL_MS,
      // The previous release held this key per session for a whole round.
      legacySessionLockKey: leaseKey,
    },
    async (lease) => {
      await afterAdmission();
      // Every round write commits only while this round still owns the lease. Fenced transactions and confirmations
      // also refuse while a previous-release round visibly holds the product's session lock (best effort, not
      // exclusion; see legacySessionLockKey); this empty transaction does so before any read.
      const db = lease.fencedPool(deps.db);
      let effectPossible = false;
      const throwIfLeaseLost = () => {
        input.throwIfLeaseLost?.();
        lease.throwIfLost();
      };
      try {
        await withPgTransaction(db, async () => undefined);
        return await executeAdmittedProductRound(
          { ...deps, db },
          factCodec,
          job,
          {
            ...input,
            throwIfLeaseLost,
            confirmLease: async () => {
              throwIfLeaseLost();
              await lease.confirm();
            },
            markEffectPossible: () => {
              effectPossible = true;
            },
          },
          policy,
        );
      } catch (error) {
        // Until a write commits or a Marketplace call starts, the round has changed nothing, so the same trigger
        // can run again later; afterwards the round fails. Read wrappers such as RepricingDemandCurveReadError keep
        // the contention as their cause.
        const contention = effectPossible ? null : contentionCause(error);
        if (contention) throw new ProductRoundContendedBeforeEffects(contention);
        throw error;
      }
    },
  );
}

async function executeAdmittedProductRound(
  deps: RepricingEngineRuntimeDeps,
  factCodec: ReturnType<typeof createPassthroughDomainEventCodec<RepricingPolicyEvaluatedEvent>>,
  job: DurableJobRecord<RepricingEvaluationJobPayload, RepricingEvaluationJobProgress, RepricingEvaluationJobResult>,
  input: Readonly<{
    marketplaceGatewayForAccount: (accountId: string) => RepricingMarketplaceGateway;
    throwIfLeaseLost?: () => void;
    /** Records on the job, in the transaction that reserves them, which changes it holds. */
    saveReservedChanges: (client: PgQueryable, changesReserved: ReservedChanges) => Promise<void>;
    /** Confirms the product lease on the server; awaited immediately before each Marketplace call and fact append. */
    confirmLease?: () => Promise<void>;
    /** Called once a round write has committed or immediately before a Marketplace call. */
    markEffectPossible?: () => void;
    afterRoundPlanned?: () => Promise<void>;
  }>,
  policy: RepricingEnginePolicyValue,
): Promise<RepricingEvaluationJobResult> {
  const nowIso = new Date().toISOString();
  const sellerPolicyResolver = createPolicyResolver({ db: deps.db });
  const sellerMarketPolicies: SellerMarketCurvePolicies = {
    demandCurve: (await sellerPolicyResolver.resolvePolicy(demandCurvePolicy)).value,
    marketEstimate: (await sellerPolicyResolver.resolvePolicy(marketEstimatePolicy)).value,
    statHygiene: (await sellerPolicyResolver.resolvePolicy(marketStatHygienePolicy)).value,
    providerObservation: (await sellerPolicyResolver.resolvePolicy(providerObservationPolicy)).value,
  };
  const round = await loadRepricingRoundInputs(deps.db, {
    product: { catalogItemId: job.payload.catalogItemId, productId: job.payload.productId },
    capturedAt: nowIso,
    policy,
    sellerMarketPolicies,
    ...(deps.sellerMarketNames ? { sellerMarketNames: deps.sellerMarketNames } : {}),
    ...(deps.channelUnitsSoldTogether ? { channelUnitsSoldTogether: deps.channelUnitsSoldTogether } : {}),
    economics: deps.economics,
  });
  // Forecasts are fixed from the curve and the provider weeks as read now; a week's count changes later.
  const forecastCurve: ForecastCurve | null = round.demandCurve && {
    modelVersion: round.demandCurve.modelVersion,
    points: round.demandCurve.points,
    conditionSales: await loadConditionSales(deps.db, {
      catalogItemId: job.payload.catalogItemId,
      productId: job.payload.productId,
      asOf: nowIso,
    }),
  };
  const evaluations = planRepricingRound(round, nowIso, policy);
  const shadows = planRepricingShadows(round, nowIso, policy);
  await input.afterRoundPlanned?.();
  const byPolicy = new Map<string, Array<{ listing: RepricingRoundListing; evaluation: RepricingListingEvaluation }>>();
  round.listings.forEach((listing, index) => {
    const entries = byPolicy.get(listing.policyId) ?? [];
    entries.push({ listing, evaluation: evaluations[index]! });
    byPolicy.set(listing.policyId, entries);
  });

  const budgetDay = nowIso.slice(0, 10);
  const changesReserved = job.progress.changesReserved ?? {};
  type RoundEntry = Readonly<{ listing: RepricingRoundListing; evaluation: RepricingListingEvaluation }>;
  type PendingPolicy = Readonly<{
    policyId: string;
    entries: readonly RoundEntry[];
    first: RoundEntry;
    evaluationId: string;
    streamId: string;
    eligible: readonly RoundEntry[];
    /** Listings an earlier run of this job already reserved a change of today for. */
    heldIds: ReadonlySet<string>;
    missingIds: readonly string[];
  }>;
  const pending: PendingPolicy[] = [];
  for (const [policyId, entries] of byPolicy) {
    input.throwIfLeaseLost?.();
    const first = entries[0]!;
    const evaluationId = buildEvaluationId(job.payload.trigger.eventId, policyId, first.listing.policyRevision);
    const streamId = evaluationStreamId(evaluationId);
    if (await hasEvaluationStream(deps.db, streamId)) {
      continue;
    }
    const eligible = entries
      .filter((entry) => entry.evaluation.targetPriceAmount !== null)
      .sort((left, right) => left.listing.listingId.localeCompare(right.listing.listingId));
    const before = changesReserved[evaluationId];
    const heldIds: ReadonlySet<string> = new Set(before?.day === budgetDay ? before.listingIds : []);
    const missingIds = eligible.map((entry) => entry.listing.listingId).filter((listingId) => !heldIds.has(listingId));
    pending.push({ policyId, entries, first, evaluationId, streamId, eligible, heldIds, missingIds });
  }
  const addedIds = new Map<string, readonly string[]>();
  if (pending.some(({ missingIds }) => missingIds.length > 0)) {
    await withPgTransaction(deps.db, async (client) => {
      const reserved: Record<string, ReservedChanges[string]> = { ...changesReserved };
      // Sellers in one order, so that two rounds never wait for each other's budgets.
      const bySeller = [...pending].sort((left, right) =>
        left.first.listing.sellerAccountId.localeCompare(right.first.listing.sellerAccountId),
      );
      for (const { first, evaluationId, heldIds, missingIds } of bySeller) {
        const { sellerAccountId, maxChangesPerDay } = first.listing;
        const added = missingIds.slice(
          0,
          await reserveDailyChangesInTransaction(
            client,
            sellerAccountId,
            budgetDay,
            maxChangesPerDay,
            missingIds.length,
          ),
        );
        if (added.length === 0) continue;
        addedIds.set(evaluationId, added);
        reserved[evaluationId] = { day: budgetDay, listingIds: [...heldIds, ...added] };
      }
      await input.saveReservedChanges(client, reserved);
    });
    input.markEffectPossible?.();
  }
  const plans = pending.map(({ eligible, missingIds: _missingIds, ...policyPlan }) => {
    const allowedIds: ReadonlySet<string> = new Set([
      ...policyPlan.heldIds,
      ...(addedIds.get(policyPlan.evaluationId) ?? []),
    ]);
    return {
      ...policyPlan,
      allowedIds,
      commandEntries: eligible.filter((entry) => allowedIds.has(entry.listing.listingId)),
    };
  });

  type CommandOutcome = Readonly<{
    listingId: string;
    outcome: "applied" | "no_op" | "conflict" | "error" | "unknown";
    message?: string;
  }>;
  const outcomesByListingId = new Map<string, CommandOutcome>();
  const commandsByAccount = new Map<
    string,
    Array<
      Readonly<{
        listingId: string;
        priceAmount: string;
        priceCurrencyCode: string;
        expectedVersion: number;
        minimumChange: RepricingListingEvaluation["tolerance"];
        idempotencyKey: string;
      }>
    >
  >();
  const preconditionFailedPolicyIds = new Set<string>();
  const resumeEligibleListingIds = new Set<string>();
  const resumeWaitingListingIds = new Set<string>();
  const repauseCooldownListingIds = new Set<string>();
  const productState = await readProductRoundState(deps.db, job.payload);
  const frozenUntil = activeProductFreeze(productState, new Date().toISOString());
  for (const plan of plans) {
    if (frozenUntil) {
      continue;
    }
    if (
      !(await isRepricingPolicyRevisionActive(deps.db, {
        policyId: plan.policyId,
        policyRevision: plan.first.listing.policyRevision,
      }))
    ) {
      preconditionFailedPolicyIds.add(plan.policyId);
      continue;
    }
    const gateway = input.marketplaceGatewayForAccount(plan.first.listing.sellerAccountId);
    for (const entry of plan.entries) {
      if (entry.evaluation.action === "pause") {
        if (entry.listing.listingStatus === "paused") {
          await resetPolicyPauseInputAvailability(deps.db, entry.listing.listingId, nowIso);
          input.markEffectPossible?.();
          continue;
        }
        if (!(await canRepausePolicyListing(deps.db, entry.listing.listingId, nowIso, policy.repauseCooldownHours))) {
          repauseCooldownListingIds.add(entry.listing.listingId);
          continue;
        }
        const expectedVersion = await writableListingVersion(gateway, entry.listing, "pause");
        await input.confirmLease?.();
        input.markEffectPossible?.();
        try {
          await gateway.pauseListing(entry.listing.listingId, {
            reason: "policy-input-missing",
            expectedVersion,
            idempotencyKey: buildMarketplaceMutationIdempotencyKey(
              job.payload.trigger.eventId,
              job.payload.productId,
              entry.listing.listingId,
              "pause",
            ),
          });
        } catch (error) {
          if (error instanceof RowLeaseLostError) throw error;
          const conflict = isConcurrencyConflict(error);
          if (!conflict) logListingFailure("pause", entry.listing.listingId, error);
          // The product's other listings and sellers still get their round.
          outcomesByListingId.set(entry.listing.listingId, {
            listingId: entry.listing.listingId,
            outcome: conflict ? "conflict" : "error",
            message: error instanceof Error ? error.message : String(error),
          });
          continue;
        }
        await recordPolicyListingPaused(deps.db, entry.listing, nowIso);
      } else if (entry.listing.listingStatus === "paused" && entry.evaluation.targetPriceAmount !== null) {
        if (await isPolicyPauseResumeReady(deps.db, entry.listing, nowIso, policy.pauseResumeStableHours)) {
          resumeEligibleListingIds.add(entry.listing.listingId);
        } else {
          resumeWaitingListingIds.add(entry.listing.listingId);
        }
      }
    }
    const accountCommands = commandsByAccount.get(plan.first.listing.sellerAccountId) ?? [];
    for (const entry of plan.commandEntries.filter((candidate) => !candidate.listing.priceCurrencyCode)) {
      outcomesByListingId.set(entry.listing.listingId, {
        listingId: entry.listing.listingId,
        outcome: "error",
        message: "Listing price is incomplete. A seller-authored currency is required.",
      });
    }
    for (const { listing, evaluation } of plan.commandEntries) {
      if (resumeWaitingListingIds.has(listing.listingId) || listing.priceCurrencyCode === null) continue;
      input.throwIfLeaseLost?.();
      accountCommands.push({
        listingId: listing.listingId,
        priceAmount: evaluation.targetPriceAmount!,
        priceCurrencyCode: listing.priceCurrencyCode,
        expectedVersion: await writableListingVersion(gateway, listing, "price"),
        minimumChange: evaluation.tolerance,
        idempotencyKey: buildMarketplaceMutationIdempotencyKey(
          job.payload.trigger.eventId,
          job.payload.productId,
          listing.listingId,
          "price",
        ),
      });
    }
    commandsByAccount.set(plan.first.listing.sellerAccountId, accountCommands);
  }
  // Exactly one command-path call per account in the simultaneous product
  // round: Marketplace therefore opens one terms session and applies the
  // whole round through its existing chunked append lane.
  for (const [accountId, updates] of commandsByAccount) {
    if (updates.length === 0) {
      continue;
    }
    await input.confirmLease?.();
    input.markEffectPossible?.();
    let priced: Awaited<ReturnType<RepricingMarketplaceGateway["applyBulkListingPriceUpdates"]>>["items"];
    try {
      priced = (await input.marketplaceGatewayForAccount(accountId).applyBulkListingPriceUpdates({ updates })).items;
    } catch (error) {
      // A lost product lease ends the round; it is not a Marketplace command error.
      if (error instanceof RowLeaseLostError) throw error;
      const message = error instanceof Error ? error.message : String(error);
      updates.forEach((update) =>
        outcomesByListingId.set(update.listingId, { listingId: update.listingId, outcome: "error", message }),
      );
      continue;
    }
    priced.forEach((outcome) => outcomesByListingId.set(outcome.listingId, outcome));
    const sentVersions = new Map(updates.map((update) => [update.listingId, update.expectedVersion]));
    for (const { listingId, outcome, version } of priced) {
      if (!resumeEligibleListingIds.has(listingId) || (outcome !== "applied" && outcome !== "no_op")) {
        continue;
      }
      // Outside the handling below: a failed confirmation ends the round and leaves the outcomes so far as they are.
      await input.confirmLease?.();
      try {
        await input.marketplaceGatewayForAccount(accountId).publishListing(listingId, {
          // A price that changed nothing was not checked against the version it was sent with, so the publish is.
          expectedVersion: outcome === "applied" ? version : sentVersions.get(listingId),
          idempotencyKey: buildMarketplaceMutationIdempotencyKey(
            job.payload.trigger.eventId,
            job.payload.productId,
            listingId,
            "publish",
          ),
        });
      } catch (error) {
        if (error instanceof RowLeaseLostError) throw error;
        logListingFailure("resume-publish", listingId, error);
        // An applied price stays a change, for the daily budget and the spiral breaker. The listing stays paused and
        // the next round tries again.
        if (outcome === "no_op") {
          const message = error instanceof Error ? error.message : String(error);
          outcomesByListingId.set(listingId, {
            listingId,
            outcome: isConcurrencyConflict(error) ? "conflict" : "error",
            message,
          });
        }
        continue;
      }
      outcomesByListingId.set(listingId, { listingId, outcome: "applied" });
      try {
        await recordPolicyListingResumed(deps.db, listingId, nowIso);
      } catch (error) {
        if (error instanceof RowLeaseLostError) throw error;
        logListingFailure("resume-record", listingId, error);
      }
    }
  }

  let policiesEvaluated = 0;
  let listingsEvaluated = 0;
  let listingsChanged = 0;
  const facts: Array<{ streamId: string; fact: RepricingPolicyEvaluatedEvent; unusedChanges: number }> = [];
  for (const plan of plans) {
    input.throwIfLeaseLost?.();
    const changed = plan.commandEntries.filter(
      (entry) => outcomesByListingId.get(entry.listing.listingId)?.outcome === "applied",
    ).length;
    // What an earlier run of this round reserved stays used: that run may have changed the listing or put it back on
    // sale, and no answer to this run rules that out.
    const unusedChanges = [...plan.allowedIds].filter(
      (listingId) => !plan.heldIds.has(listingId) && outcomesByListingId.get(listingId)?.outcome !== "applied",
    ).length;

    const sourceFor = (listingId: string): RepricingPolicyListingTrace["marketSource"] => {
      const listing = plan.entries.find(({ listing }) => listing.listingId === listingId)?.listing;
      if (!listing || !readsDemandCurve(listing.rules)) return undefined;
      if (round.sellerMarketCurves?.has(listingId)) return "seller-tcgplayer";
      return round.demandCurve ? "chase-sets-baseline" : undefined;
    };
    const trace = (
      evaluation: RepricingListingEvaluation,
      outcome: RepricingPolicyListingTrace["outcome"],
      skipReason: RepricingEvaluationSkipReason | null,
    ) => traceFromEvaluation(evaluation, outcome, skipReason, sourceFor(evaluation.listingId));
    const traces = plan.entries.map(({ listing, evaluation }): RepricingPolicyListingTrace => {
      if (frozenUntil) {
        return { ...trace(evaluation, "skipped", "spiral-breaker-frozen"), frozenUntil };
      }
      if (preconditionFailedPolicyIds.has(plan.policyId)) {
        return trace(evaluation, "skipped", "policy-precondition-failed");
      }
      if (evaluation.action === "pause") {
        if (repauseCooldownListingIds.has(listing.listingId)) {
          return trace(evaluation, "skipped", "repause-cooldown");
        }
        switch (outcomesByListingId.get(listing.listingId)?.outcome) {
          case "conflict":
            return trace(evaluation, "skipped", "manual-edit-conflict");
          case "error":
            return trace(evaluation, "skipped", "command-error");
          default:
            return trace(evaluation, "pause-requested", "terminal-pause");
        }
      }
      if (evaluation.action === "notify-only") {
        return trace(evaluation, "notify-only", "terminal-notify-only");
      }
      if (evaluation.targetPriceAmount === null) {
        return trace(
          evaluation,
          "skipped",
          (evaluation.skipReason ?? "anchor-chain-exhausted") as RepricingEvaluationSkipReason,
        );
      }
      if (!plan.allowedIds.has(listing.listingId)) {
        return trace(evaluation, "skipped", "budget-exhausted");
      }
      if (resumeWaitingListingIds.has(listing.listingId)) {
        return trace(evaluation, "skipped", "resume-hysteresis");
      }
      const outcome = outcomesByListingId.get(listing.listingId);
      switch (outcome?.outcome) {
        case "applied":
          return trace(evaluation, "changed", null);
        case "conflict":
          return trace(evaluation, "skipped", "manual-edit-conflict");
        case "no_op":
          return trace(evaluation, "skipped", "domain-no-op");
        case "error":
        default:
          return trace(evaluation, "skipped", "command-error");
      }
    });
    const evaluatedAt = new Date().toISOString();
    const forecastsAt = <Price extends EvaluatedPrice>(price: Price, listingId: string) =>
      withForecasts(forecastKindDefinitions(), price, {
        pricedAt: evaluatedAt,
        curve: round.sellerMarketCurves?.has(listingId) ? null : forecastCurve,
      });
    const fact: RepricingPolicyEvaluatedEvent = {
      type: repricingPolicyEvaluatedEventType,
      data: {
        schemaVersion: 1,
        evaluationId: plan.evaluationId,
        policyId: plan.policyId,
        policyRevision: plan.first.listing.policyRevision,
        sellerAccountId: plan.first.listing.sellerAccountId,
        catalogItemId: job.payload.catalogItemId,
        productId: job.payload.productId,
        trigger: job.payload.trigger,
        listingsEvaluated: traces.length,
        listingsChanged: traces.filter((trace) => trace.outcome === "changed").length,
        listingsSkipped: traces.filter((trace) => trace.outcome !== "changed").length,
        listings: traces.map((trace, index) => {
          const shadow = shadows.get(trace.listingId)?.map((price) => forecastsAt(price, trace.listingId));
          const traced = withListingSnapshot(
            trace.anchor?.goal ? forecastsAt(trace, trace.listingId) : trace,
            plan.entries[index]!.listing,
          );
          return shadow ? { ...traced, shadow } : traced;
        }),
        ...goalInputsFor(plan.entries, round),
        ...(frozenUntil ? { spiralBreaker: { tripped: false, frozenUntil } } : {}),
        signalToEvaluationLatencyMs: Math.min(
          MAX_POSTGRES_INTEGER,
          Math.max(0, Date.parse(evaluatedAt) - Date.parse(job.payload.trigger.occurredAt)),
        ),
        evaluatedAt,
      },
    };
    facts.push({ streamId: plan.streamId, fact, unusedChanges });
    policiesEvaluated += 1;
    listingsEvaluated += traces.length;
    listingsChanged += changed;
  }

  const netChange = facts
    .flatMap(({ fact }) => fact.data.listings)
    .reduce(
      (sum, trace) =>
        trace.outcome === "changed"
          ? sum + moneyToCents(trace.targetPriceAmount!) - moneyToCents(trace.currentPriceAmount)
          : sum,
      0n,
    );
  const direction = netChange > 0n ? "up" : netChange < 0n ? "down" : null;
  const recordsDirection = !frozenUntil && (facts.length > 0 || (round.listings.length === 0 && productState !== null));
  // The round counts for the spiral breaker, gives its unused changes back and is recorded in one transaction: a
  // round that stops before it commits has done none of these, and one that runs again does each of them once.
  let unrecorded: readonly (typeof facts)[number][] = facts;
  let written = null as Awaited<ReturnType<typeof recordProductRoundDirection>>;
  const recordRound = async (client: PgQueryable, trip: typeof written) => {
    written = trip;
    const unusedBySeller = new Map<string, number>();
    for (const { fact, unusedChanges } of unrecorded) {
      const { sellerAccountId } = fact.data;
      unusedBySeller.set(sellerAccountId, (unusedBySeller.get(sellerAccountId) ?? 0) + unusedChanges);
    }
    // Sellers in the order that reserving takes them.
    for (const [accountId, unused] of [...unusedBySeller].sort(([left], [right]) => left.localeCompare(right))) {
      if (unused > 0) await refundDailyChanges(client, accountId, budgetDay, unused);
    }
    for (const { streamId, fact } of unrecorded) {
      const retainedFact: RepricingPolicyEvaluatedEvent = trip
        ? {
            ...fact,
            data: {
              ...fact.data,
              spiralBreaker: { tripped: true, frozenUntil: trip.frozenUntil },
              listings: fact.data.listings.map((trace) => ({
                ...trace,
                flags: [...trace.flags, "spiral-breaker"],
                frozenUntil: trip.frozenUntil,
              })),
            },
          }
        : fact;
      // Prices are already changed here, so a policy with too many listings for one event is recorded in several.
      const parts = evaluationParts(retainedFact.data, EVENT_STORE_MAX_PAYLOAD_BYTES);
      await deps.eventStore.appendToStreamInTransaction(client, {
        streamId,
        expectedVersion: "no_stream",
        events: parts.map((data) => factCodec.encode({ ...retainedFact, data })),
        context: REPRICING_SYSTEM_CONTEXT,
      });
    }
  };
  // A product's first round adds its row before it is counted, so this counts as an effect before it starts.
  if (recordsDirection) input.markEffectPossible?.();
  let countsRound = recordsDirection;
  let trip: typeof written = null;
  for (let attempt = 1; countsRound || unrecorded.length > 0; attempt += 1) {
    // Outside the transaction, which must not wait on a second connection. The transaction commits through the
    // round's fenced pool, so a round that loses its lease after this records nothing.
    await input.confirmLease?.();
    try {
      if (countsRound) {
        trip = await recordProductRoundDirection(
          deps.db,
          job.payload,
          direction,
          policy,
          new Date().toISOString(),
          deps.pricingPredicateConsumerPool,
          recordRound,
        );
      } else {
        await withPgTransaction(deps.db, (client) => recordRound(client, null));
      }
      input.markEffectPossible?.();
      break;
    } catch (error) {
      const passing = isConcurrencyConflict(error) || isPgRetryableTransientError(error);
      if (!passing || attempt === ROUND_RECORD_ATTEMPTS) throw error;
      // An evaluation that is there now was recorded by another run, or by this attempt if only its answer was lost.
      // Either counted the round too. Without one nothing was kept, and the prices already changed need their record.
      const left: (typeof facts)[number][] = [];
      for (const entry of unrecorded) if (!(await hasEvaluationStream(deps.db, entry.streamId))) left.push(entry);
      if (left.length < unrecorded.length) {
        countsRound = false;
        // Only this attempt's own commit can have frozen the product until exactly the time it wrote.
        const state = await readProductRoundState(deps.db, job.payload);
        if (written && activeProductFreeze(state, new Date().toISOString()) === written.frozenUntil) trip = written;
      }
      unrecorded = left;
    }
  }

  return {
    policiesEvaluated,
    listingsEvaluated,
    listingsChanged,
    spiralBreakerTrips: trip
      ? [
          {
            ...trip,
            catalogItemId: job.payload.catalogItemId,
            productId: job.payload.productId,
            affectedSellerCount: new Set(facts.map(({ fact }) => fact.data.sellerAccountId)).size,
          },
        ]
      : [],
  };
}

function evaluationJobId(eventId: string): string {
  return `repricing-evaluation:${eventId}`;
}

/** Only a policy whose rules read the Demand Curve records goal inputs, counting its own listings' Economics. */
function goalInputsFor(
  entries: readonly Readonly<{ listing: RepricingRoundListing }>[],
  round: RepricingRoundInputs,
): Readonly<{ goalInputs?: RepricingGoalInputs }> {
  if (!entries.some(({ listing }) => readsDemandCurve(listing.rules))) return {};
  return {
    goalInputs: {
      curveVersion: entries.some(({ listing }) => round.sellerMarketCurves?.has(listing.listingId))
        ? null
        : (round.demandCurve?.version ?? null),
      economicsResolved: entries.filter(({ listing }) => listing.economics?.availability === "resolved").length,
      economicsUnavailable: entries.filter(({ listing }) => listing.economics?.availability === "unavailable").length,
    },
  };
}

function buildEvaluationId(eventId: string, policyId: string, policyRevision: string): string {
  return `${encodeURIComponent(eventId)}:${encodeURIComponent(policyId)}:${Date.parse(policyRevision)}`;
}

function evaluationStreamId(evaluationId: string): string {
  return `pricing.repricing-evaluation-${evaluationId}`;
}

function buildMarketplaceMutationIdempotencyKey(
  triggerEventId: string,
  productId: string,
  listingId: string,
  action: "price" | "pause" | "publish",
): string {
  if (action !== "price")
    return createHash("sha256")
      .update(JSON.stringify(["repricing", triggerEventId, productId, listingId, action]))
      .digest("hex");
  const key = `repricing:${encodeURIComponent(triggerEventId)}:${encodeURIComponent(productId)}:${encodeURIComponent(
    listingId,
  )}:${action}`;
  // A daily sweep's trigger names the product too, so a product with several options (a graded card) runs past the limit.
  return key.length <= MARKETPLACE_REPRICING_KEY_MAX_LENGTH
    ? key
    : `repricing:sha256:${createHash("sha256").update(key).digest("hex")}`;
}

/**
 * The version a command may write over: the listing's own while what the command depends on is still what the round
 * planned on. Pricing records a listing's version only for the changes it reads, so photos, accepted offers and other
 * changes leave it behind. When the listing did change, a version it has moved past: Marketplace then refuses the
 * command, or answers with the write an earlier run of this round already made.
 */
async function writableListingVersion(
  gateway: Pick<RepricingMarketplaceGateway, "readListing">,
  listing: RepricingRoundListing,
  command: "price" | "pause",
): Promise<number> {
  // A failed read is not the listing's answer; the command that follows gives one.
  const current = await gateway.readListing(listing.listingId).catch(() => null);
  if (current === null) return listing.listingVersion;
  const unchanged =
    current.status === listing.listingStatus &&
    current.pauseReason === listing.pauseReason &&
    (command === "pause" ||
      (current.priceCurrencyCode === listing.priceCurrencyCode &&
        current.priceAmount !== null &&
        tryMoneyToCents(current.priceAmount) === moneyToCents(listing.priceAmount)));
  return unchanged ? current.version : Math.min(listing.listingVersion, current.version - 1);
}

async function recordPolicyListingPaused(
  db: PgTransactionalPool,
  listing: RepricingRoundListing,
  nowIso: string,
): Promise<void> {
  await db.query(
    `INSERT INTO pricing_repricing_policy_listing_pauses (
       listing_id, policy_id, paused_at, input_available_since, resumed_at, updated_at
     ) VALUES ($1, $2, $3, NULL, NULL, $3)
     ON CONFLICT (listing_id) DO UPDATE
     SET policy_id = EXCLUDED.policy_id,
         paused_at = EXCLUDED.paused_at,
         input_available_since = NULL,
         resumed_at = NULL,
         updated_at = EXCLUDED.updated_at`,
    [listing.listingId, listing.policyId, nowIso],
  );
}

async function resetPolicyPauseInputAvailability(
  db: PgTransactionalPool,
  listingId: string,
  nowIso: string,
): Promise<void> {
  await db.query(
    `UPDATE pricing_repricing_policy_listing_pauses
     SET input_available_since = NULL, updated_at = $2
     WHERE listing_id = $1`,
    [listingId, nowIso],
  );
}

async function isPolicyPauseResumeReady(
  db: PgTransactionalPool,
  listing: RepricingRoundListing,
  nowIso: string,
  stableHours: number,
): Promise<boolean> {
  const result = await db.query<{ input_available_since: string | null }>(
    `SELECT input_available_since::text
     FROM pricing_repricing_policy_listing_pauses
     WHERE listing_id = $1`,
    [listing.listingId],
  );
  const since = result.rows[0]?.input_available_since ?? null;
  if (since === null) {
    await db.query(
      `INSERT INTO pricing_repricing_policy_listing_pauses (
         listing_id, policy_id, paused_at, input_available_since, resumed_at, updated_at
       ) VALUES ($1, $2, $3, $3, NULL, $3)
       ON CONFLICT (listing_id) DO UPDATE
       SET input_available_since = COALESCE(pricing_repricing_policy_listing_pauses.input_available_since, EXCLUDED.input_available_since),
           updated_at = EXCLUDED.updated_at`,
      [listing.listingId, listing.policyId, nowIso],
    );
    return false;
  }
  return Date.parse(nowIso) - Date.parse(since) >= stableHours * 60 * 60 * 1_000;
}

async function recordPolicyListingResumed(db: PgTransactionalPool, listingId: string, nowIso: string): Promise<void> {
  await db.query(
    `UPDATE pricing_repricing_policy_listing_pauses
     SET resumed_at = $2, input_available_since = NULL, updated_at = $2
     WHERE listing_id = $1`,
    [listingId, nowIso],
  );
}

async function canRepausePolicyListing(
  db: PgTransactionalPool,
  listingId: string,
  nowIso: string,
  cooldownHours: number,
): Promise<boolean> {
  const result = await db.query<{ resumed_at: string | null }>(
    `SELECT resumed_at::text
     FROM pricing_repricing_policy_listing_pauses
     WHERE listing_id = $1`,
    [listingId],
  );
  const resumedAt = result.rows[0]?.resumed_at ?? null;
  return resumedAt === null || Date.parse(nowIso) - Date.parse(resumedAt) >= cooldownHours * 60 * 60 * 1_000;
}

function isUniqueViolation(error: unknown): boolean {
  return typeof error === "object" && error !== null && (error as { code?: unknown }).code === "23505";
}

/** The legacy session lock contention that caused `error`, directly or through its `cause` chain. */
function contentionCause(error: unknown): RowLeaseContendedError | null {
  const seen = new Set<unknown>();
  for (let current = error; current instanceof Error && !seen.has(current); current = current.cause) {
    if (current instanceof RowLeaseContendedError) return current;
    seen.add(current);
  }
  return null;
}

/**
 * A previous-release round visibly held the product's session lock before this round committed a write or started a
 * Marketplace call.
 */
class ProductRoundContendedBeforeEffects extends Error {
  constructor(readonly contention: RowLeaseContendedError) {
    super(contention.message);
    this.name = "ProductRoundContendedBeforeEffects";
  }
}

/** One listing could not be paused or put back on sale, or it is back on sale and that could not be noted. */
function logListingFailure(
  step: "pause" | "resume-publish" | "resume-record",
  listingId: string,
  error: unknown,
): void {
  console.warn(`pricing.repricing.${step}-failed`, {
    listingId,
    errorName: error instanceof Error ? error.name : "unknown",
    errorCode: (error as Readonly<{ code?: unknown }> | null)?.code ?? null,
  });
}

function isConcurrencyConflict(error: unknown): error is EventStoreError {
  return typeof error === "object" && error !== null && (error as { code?: unknown }).code === "concurrency_conflict";
}
