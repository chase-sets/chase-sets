import {
  createPostgresEventStore,
  createPostgresProjectionStore,
  ownerPredicateKey,
  withConfigurationEpochTransaction,
  withOwnerPredicateWrite,
  type PgQueryable,
  type PgTransactionalPool,
} from "@chase-sets/event-core-postgres";
import type { ConfigurationConsumer } from "@chase-sets/event-core/configuration-epoch";
import type { AppendToStreamInput } from "@chase-sets/event-core/storage";
import { createEventStoreWakeNotificationConfigForSourceContext } from "@chase-sets/platform-runtime/source-context-wake-registry";
import type { ProjectionHandlerSet } from "@chase-sets/event-core/projector";
import { createPolicyRuntime, type PolicyRuntime } from "@chase-sets/platform-policy/runtime";
import { createPriceSignalRuntime } from "../../features/price-signals/api/runtime";
import { createPricingRecommendationRuntime } from "../../features/recommendations/api/runtime";
import { createMarketRollupsRuntime } from "../../features/market-rollups/api/runtime";
import { createMarketEstimatesRuntime } from "../../features/market-estimates/api/runtime";
import { createDemandCurveCloser } from "../../features/market-estimates/api/demand-curve-closer";
import { createRepricingPolicyRuntime } from "../../features/repricing-policies/api/runtime";
import { createRepricingPolicyActivationServices } from "../../features/repricing-policies/api/activation";
import {
  createRepricingConfigurationWriter,
  createRepricingStandingEpochStore,
  lockRepricingStanding,
  restoreClosedRepricingStanding,
  type RepricingStanding,
} from "../../features/repricing-policies/api/configuration";
import { createPublicMarketPagesRuntime } from "../../features/public-market-pages/api/runtime";
import { createBulkRepriceIngestionRuntime } from "../../features/bulk-reprice-ingestion/api/runtime";
import { createRepricingEngineRuntime } from "../../features/repricing-engine/api/runtime";
import type { OpeningPriceServices } from "../../features/repricing-engine/api/opening-prices";
import { repricingEnginePolicy } from "../../features/repricing-engine/domain/policy";
import type { CatalogCategoryAncestryReader } from "../../features/repricing-policies/domain/category-labels";
import type { ChannelUnitsSoldTogetherReader } from "../../features/repricing-engine/read-model/channel-units-sold-together";
import type { OwnMarketNamesReader } from "../../features/repricing-engine/read-model/seller-market-names";
import type { SellerListingNamesReader } from "../../features/repricing-engine/api/activity-listings";
import { createRepricingActivityDigestRunner } from "../../features/repricing-engine/api/activity-digest";
import { createForecastLedgerRuntime } from "../../features/forecast-ledger/api/runtime";
import { pricingGoalDefinitions } from "../../features/repricing-policies/domain/domain";
import type { CommercialTermsResolver } from "@chase-sets/commercial-terms/server";
import type { ChannelConnectionIdentityReader } from "../../features/economics/domain/contracts";
import type { SellerMarketEvidenceSubjectResolver } from "../../features/price-signals/integrations/channels/seller-market-evidence-projection";
import { createEconomicsServices, type EconomicsServices } from "../../features/economics/api/services";
import {
  createPricingEvaluationAuthority,
  repricingPlatformSelector,
  type PricingEvaluationAuthority,
  type PricingEvaluationOwners,
} from "../../features/repricing-engine/api/evaluation-authority";
import { evaluationOwnerIdentity } from "../../features/repricing-engine/api/evaluation-owner-inputs";

export type PricingHostPorts = Readonly<{
  pricingPredicateConsumerPool?: PgTransactionalPool | undefined;
  pricingEvaluationOwners?: PricingEvaluationOwners;
  pricingEvaluationConsumers?: readonly Readonly<{ identity: ConfigurationConsumer; pool: PgTransactionalPool }>[];
  commercialTermsResolver: CommercialTermsResolver;
  channelConnectionIdentityReader: ChannelConnectionIdentityReader;
  /** Channels resolves seller market evidence pseudonyms; without it that projection refuses to run. */
  sellerMarketEvidenceSubjects?: SellerMarketEvidenceSubjectResolver;
  /** Inventory's names for a seller's own TCGplayer SKUs, so their evidence prices cards no shared sale names. */
  sellerMarketNames?: OwnMarketNamesReader;
  /** Channels' read of a seller's TCGplayer orders, so shipping thresholds learn from what sells together there too. */
  channelUnitsSoldTogether?: ChannelUnitsSoldTogetherReader;
  /** Catalog's category tree, so categories with one name read apart; without it they keep bare names. */
  catalogCategoryAncestry?: CatalogCategoryAncestryReader;
  /** Marketplace's names for a seller's listings, so repricing activity says which item each row is about. */
  sellerListingNames?: SellerListingNamesReader;
}>;

export type PricingServices = Readonly<{
  priceSignals: ReturnType<typeof createPriceSignalRuntime>;
  recommendations: ReturnType<typeof createPricingRecommendationRuntime>;
  marketRollups: ReturnType<typeof createMarketRollupsRuntime>;
  marketEstimates: ReturnType<typeof createMarketEstimatesRuntime>;
  demandCurves: ReturnType<typeof createDemandCurveCloser>;
  repricingPolicies: Omit<ReturnType<typeof createRepricingPolicyRuntime>, "commandHandler"> &
    ReturnType<typeof createRepricingPolicyActivationServices>;
  repricingEngine: ReturnType<typeof createRepricingEngineRuntime>;
  runRepricingActivityDigest: ReturnType<typeof createRepricingActivityDigestRunner>;
  evaluationAuthority?: PricingEvaluationAuthority;
  forecastLedger: ReturnType<typeof createForecastLedgerRuntime>;
  publicMarketPages: ReturnType<typeof createPublicMarketPagesRuntime>;
  /**
   * The shared platform-policy runtime, mounted for this context's
   * `definePolicy` documents (the market-stat-hygiene and market-analytics-
   * display policies). Exposed on services so the `platform-api`
   * composition root can register it as the policy console's write port for
   * pricing's policies (see `../../server.ts` and
   * `deployables/platform-api/src/app.ts`).
   */
  policies: PolicyRuntime;
  bulkRepriceIngestion: ReturnType<typeof createBulkRepriceIngestionRuntime>;
  economics: EconomicsServices;
  projectors: readonly ProjectionHandlerSet[];
  sellerMarketEvidenceSubjects?: SellerMarketEvidenceSubjectResolver;
  sellerListingNames?: SellerListingNamesReader;
  pool: PgTransactionalPool;
  db: PgQueryable;
}>;

/** Opening prices for stock another context is about to list, bound lazily to the mounted Pricing services. */
export function createOpeningPriceReader(
  getPricingServices: () => unknown,
): OpeningPriceServices["priceUnlistedStock"] {
  return async (input) => {
    const services = getPricingServices();
    const engine =
      services && typeof services === "object" && "repricingEngine" in services
        ? (services.repricingEngine as Partial<OpeningPriceServices>)
        : undefined;
    if (typeof engine?.priceUnlistedStock !== "function") throw new Error("Pricing is not mounted to price stock.");
    return engine.priceUnlistedStock(input);
  };
}

type ListingPricingAuthority = Pick<NonNullable<PricingServices["evaluationAuthority"]>, "prepare" | "settle">;

export function readListingPricingAuthority(services: unknown): ListingPricingAuthority | undefined {
  if (!services || typeof services !== "object" || !("evaluationAuthority" in services)) return undefined;
  const authority = services.evaluationAuthority;
  return isListingPricingAuthority(authority) ? authority : undefined;
}

function isListingPricingAuthority(value: unknown): value is ListingPricingAuthority {
  return (
    !!value &&
    typeof value === "object" &&
    "prepare" in value &&
    typeof value.prepare === "function" &&
    "settle" in value &&
    typeof value.settle === "function"
  );
}

export function createPricingPlatformPolicyStore(
  pool: PgTransactionalPool,
  ports: Pick<PricingHostPorts, "pricingPredicateConsumerPool" | "pricingEvaluationConsumers">,
) {
  const affectsPlatformPolicy = (inputs: readonly AppendToStreamInput[]) =>
    inputs.some(({ events }) =>
      events.some(
        (event) =>
          (event.eventType === "platform-policy.document.created" ||
            event.eventType === "platform-policy.document.revised") &&
          event.payload.policyKey === repricingEnginePolicy.policyKey,
      ),
    );
  const store = createPostgresEventStore({
    pool,
    ownerPredicates: {
      ...(ports.pricingPredicateConsumerPool ? { consumerPool: ports.pricingPredicateConsumerPool } : {}),
      keys: (inputs) =>
        affectsPlatformPolicy(inputs)
          ? [ownerPredicateKey("repricing-platform-policy", repricingEnginePolicy.policyKey)]
          : [],
    },
    wakeNotifications: createEventStoreWakeNotificationConfigForSourceContext({ sourceContextName: "pricing" }),
  });
  const standing: RepricingStanding = {
    async source() {
      const { incarnation } = await evaluationOwnerIdentity(pool, "pricing");
      return {
        incarnation,
        epochs: createRepricingStandingEpochStore({
          pool,
          sourceIncarnation: incarnation,
          consumers: ports.pricingEvaluationConsumers ?? [],
        }),
      };
    },
  };
  async function writePlatformPolicy<T>(
    write: (client: Parameters<typeof store.appendToStreamInTransaction>[0]) => Promise<T>,
  ) {
    const source = await standing.source();
    const { incarnation, epochs } = source;
    const closing = await withConfigurationEpochTransaction(pool, async (db) => {
      await lockRepricingStanding(db, repricingPlatformSelector, incarnation);
      return epochs.beginClosureInTransaction(db, repricingPlatformSelector);
    });
    const closed = await epochs.driveClosure(repricingPlatformSelector);
    if (closed.epoch !== closing.epoch || closed.pendingConsumers.length)
      throw new Error("Platform pricing policy installation is waiting for its consumers.");
    try {
      return await withOwnerPredicateWrite(pool, ports.pricingPredicateConsumerPool, async (db: PgQueryable) => {
        if ((await lockRepricingStanding(db, repricingPlatformSelector, incarnation)) !== closing.epoch)
          throw new Error("Platform pricing policy installation was superseded.");
        const installed = await epochs.installClosureInTransaction(db, repricingPlatformSelector);
        const result = await write(db);
        await db.query("UPDATE pricing_repricing_standing SET epoch = $2 WHERE key = $1", [
          repricingPlatformSelector,
          installed.epoch,
        ]);
        return result;
      });
    } catch (error) {
      await restoreClosedRepricingStanding(pool, repricingPlatformSelector, source, closing).catch(() => undefined);
      throw error;
    }
  }
  const eventStore = {
    ...store,
    appendToStream: (input: AppendToStreamInput) =>
      affectsPlatformPolicy([input])
        ? writePlatformPolicy((db) => store.appendToStreamInTransaction(db, input))
        : store.appendToStream(input),
    appendToStreams: (inputs: readonly AppendToStreamInput[]) =>
      affectsPlatformPolicy(inputs)
        ? writePlatformPolicy((db) => store.appendToStreamsInTransaction(db, inputs))
        : store.appendToStreams!(inputs),
  };
  return { eventStore, standing };
}

export function createPricingServices(pool: PgTransactionalPool, ports: PricingHostPorts): PricingServices {
  if (
    typeof ports?.commercialTermsResolver?.resolveListingTerms !== "function" ||
    typeof ports?.channelConnectionIdentityReader?.resolve !== "function"
  ) {
    throw new Error("Pricing requires Commercial Terms and Channel Connection Economics host ports.");
  }
  const { eventStore, standing } = createPricingPlatformPolicyStore(pool, ports);
  const checkpointStore = createPostgresProjectionStore({ db: pool });
  const db = pool as PgQueryable;
  const policies = createPolicyRuntime({ eventStore, db });
  const economics = createEconomicsServices({
    eventStore,
    db,
    policies,
    commercialTermsResolver: ports.commercialTermsResolver,
    channelConnectionIdentityReader: ports.channelConnectionIdentityReader,
  });
  const priceSignals = createPriceSignalRuntime({ db });
  const recommendations = createPricingRecommendationRuntime({
    eventStore,
    checkpointStore,
    db,
  });
  const marketRollups = createMarketRollupsRuntime({ db, policies });
  const marketEstimates = createMarketEstimatesRuntime({ eventStore, db, policies });
  const demandCurves = createDemandCurveCloser({ pool, eventStore, policies });
  const pricingPredicateConsumerPool = ports.pricingPredicateConsumerPool;
  const repricingEngine = createRepricingEngineRuntime({
    eventStore,
    db: pool,
    economics,
    pricingPredicateConsumerPool,
    ...(ports.sellerMarketNames ? { sellerMarketNames: ports.sellerMarketNames } : {}),
    ...(ports.channelUnitsSoldTogether ? { channelUnitsSoldTogether: ports.channelUnitsSoldTogether } : {}),
  });
  const runRepricingActivityDigest = createRepricingActivityDigestRunner({ pool, eventStore, policies });
  const forecastLedger = createForecastLedgerRuntime({
    pool,
    eventStore,
    policies,
    goalDefinitions: pricingGoalDefinitions,
  });
  const configuration = createRepricingConfigurationWriter({
    pool,
    eventStore,
    pricingPredicateConsumerPool,
    standing,
  });
  const evaluationAuthority =
    ports.pricingEvaluationOwners &&
    pricingPredicateConsumerPool === ports.pricingEvaluationOwners.marketplace &&
    ports.pricingEvaluationConsumers &&
    createPricingEvaluationAuthority({
      pool,
      owners: ports.pricingEvaluationOwners,
      eventStore,
      economy: economics,
      configuration,
      standing,
      channelUnitsSoldTogether: ports.channelUnitsSoldTogether,
      hasConsumerRoute: (expected) =>
        ports.pricingEvaluationConsumers?.some(
          ({ identity, pool: consumer }) =>
            identity.storeId === expected.storeId &&
            identity.incarnation === expected.incarnation &&
            consumer === ports.pricingEvaluationOwners?.marketplace,
        ) === true,
    });
  const { commandHandler: _standaloneCommandHandler, ...policyControls } = createRepricingPolicyRuntime({
    shippingHistoryDays: async () =>
      (await policies.resolvePolicy(repricingEnginePolicy)).value.shippingBasketHistoryDays,
    eventStore,
    db,
    configuration,
    goalAdoptions: () => forecastLedger.listGoalAdoptions(),
    ...(ports.catalogCategoryAncestry ? { catalogCategoryAncestry: ports.catalogCategoryAncestry } : {}),
  });
  const repricingPolicies = {
    ...policyControls,
    ...createRepricingPolicyActivationServices({ eventStore, pool, configuration }),
  };
  const publicMarketPages = createPublicMarketPagesRuntime({ db, policies });
  const bulkRepriceIngestion = createBulkRepriceIngestionRuntime({ db: pool });

  return {
    priceSignals,
    recommendations,
    marketRollups,
    marketEstimates,
    demandCurves,
    repricingPolicies,
    repricingEngine,
    runRepricingActivityDigest,
    ...(evaluationAuthority ? { evaluationAuthority } : {}),
    forecastLedger,
    publicMarketPages,
    policies,
    bulkRepriceIngestion,
    economics,
    projectors: [
      ...priceSignals.projectors,
      ...recommendations.projectors,
      ...marketEstimates.projectors,
      ...repricingPolicies.projectors,
      ...repricingEngine.projectors,
      ...economics.overrides.projectors,
      ...policies.projectors,
      ...forecastLedger.projectors,
    ],
    ...(ports.sellerMarketEvidenceSubjects ? { sellerMarketEvidenceSubjects: ports.sellerMarketEvidenceSubjects } : {}),
    ...(ports.sellerListingNames ? { sellerListingNames: ports.sellerListingNames } : {}),
    pool,
    db,
  };
}
