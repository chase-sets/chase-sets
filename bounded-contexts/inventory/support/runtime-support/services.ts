import { createPostgresProjectionStore } from "@chase-sets/event-core-postgres";
import { readCompleteStream } from "@chase-sets/event-core/complete-stream";
import type { AppendToStreamsResult } from "@chase-sets/event-core/event-store";
import type { AppendToStreamInput, EventStoreContext } from "@chase-sets/event-core/storage";
import type { PgQueryable, PgTransactionalPool } from "@chase-sets/event-core-postgres";
import type { BcCreateServicesOptions } from "@chase-sets/bounded-context-module";
import type { ProjectionHandlerSet } from "@chase-sets/event-core/projector";
import { createInventoryCatalogItemRuntime } from "../../features/inventory-items/integrations/catalog/runtime";
import {
  createInventoryChannelStockAllocationRuntime,
  type InventoryChannelStockAllocationServices,
} from "../../features/channel-allocations/api/runtime";
import {
  createInventoryChannelSkuLinkRuntime,
  type InventoryChannelSkuLinkServices,
} from "../../features/channel-sku-links/api/runtime";
import { createInventoryHoldRuntime } from "../../features/holds/api/runtime";
import {
  createInventoryHoldCleanupAuthority,
  type InventoryHoldCleanupAuthorityServices,
} from "../../features/holds/api/cleanup-authority";
import { createInventoryHoldCollisionRuntime } from "../../features/hold-collisions/api/runtime";
import {
  createInventoryExternalChannelSaleRuntime,
  type InventoryExternalChannelSaleServices,
} from "../../features/channel-sales/api/runtime";
import { cancelExternalChannelSale } from "../../features/channel-sales/api/cancellation";
import { createInventoryChannelSaleHolds } from "../../features/channel-sales/api/holds";
import type {
  CancelExternalChannelSale,
  InventoryChannelSaleHolds,
  RecordExternalChannelSale,
} from "../../features/channel-sales/api/contracts";
import {
  createInventoryImportBatchRuntime,
  type InventoryConnectorLiveSnapshot,
  type InventoryConnectorShadowReceipt,
  type InventoryDraftListingDelivery,
} from "../../features/import-batches/api/runtime";
import { createInventoryItemRuntime } from "../../features/inventory-items/api/runtime";
import {
  createListedSlabServices,
  type ListedSlabServices,
} from "../../features/inventory-items/api/listed-slab-intake";
import {
  createSlabCorrectionServices,
  type SlabCorrectionPorts,
  type SlabCorrectionServices,
} from "../../features/inventory-items/api/slab-correction";
import type { StockMarketPriceReader } from "../../features/inventory-items/api/stock-intake";
import { createInventoryStockAuthority } from "../../features/inventory-items/api/stock-authority";
import type { RecordExternalChannelSaleCommand } from "../../features/channel-sales/api/contracts";
import { createInventoryReservationRuntime } from "../../features/reservations/api/runtime";
import { createRestockDecisionRuntime } from "../../features/restock-decisions/api/runtime";
import { createTurnaroundRuntime, type TurnaroundServices } from "../../features/turnaround/api/runtime";
import { createRecoveredItemRuntime } from "../../features/recovered-items/api/runtime";
import { createStorageLocationRuntime } from "../../features/storage-locations/api/runtime";
import { createInventoryEventReader, createInventoryEventStore } from "./event-store";
import { createInventoryMutationRuntime } from "./mutation-attempt";
import type { InventoryCheckoutReservationAuthority } from "../../features/holds/api/checkout-reservation-authority";
import { readCutoverOutboundHold } from "../../features/import-batches/read-model/cutover";
import {
  recoverInventoryHolds,
  recoverInventoryItems,
  recoverInventoryReductions,
  recoverStorageLocations,
  recoverRestockDecisions,
  recoverInventoryImportCreates,
} from "./recovery-services";

export type InventoryServices = Readonly<{
  mutations: ReturnType<typeof createInventoryMutationRuntime>;
  checkoutReservationAuthority?: InventoryCheckoutReservationAuthority;
  catalogItems: ReturnType<typeof createInventoryCatalogItemRuntime>;
  storageLocations: ReturnType<typeof createStorageLocationRuntime>;
  items: ReturnType<typeof createInventoryItemRuntime>;
  /** Adds the graded cards a seller already sells on a channel, one item and draft listing each. */
  listedSlabs: ListedSlabServices;
  /** Corrects the details of a graded card. Only where the host binds the card's listings and channels. */
  slabCorrections?: SlabCorrectionServices;
  importBatches: ReturnType<typeof createInventoryImportBatchRuntime>;
  holds: ReturnType<typeof createInventoryHoldRuntime>;
  /**
   * Read-only Hold/reservation cleanup authority. It appends no
   * event and reads no projection; Ordering consumes it through an
   * Ordering-owned host capability.
   */
  holdCleanupAuthority: InventoryHoldCleanupAuthorityServices;
  holdCollisions: ReturnType<typeof createInventoryHoldCollisionRuntime>;
  channelSales: InventoryExternalChannelSaleServices;
  channelStockAllocations: InventoryChannelStockAllocationServices;
  /** Account-scoped channel SKU links to exact Catalog Products, and the seller's review of them. */
  channelSkuLinks: InventoryChannelSkuLinkServices;
  reservations: ReturnType<typeof createInventoryReservationRuntime>;
  restockDecisions: ReturnType<typeof createRestockDecisionRuntime>;
  recoveredItems: ReturnType<typeof createRecoveredItemRuntime>;
  /** Seller proceeds turnaround from immutable sale, receipt and publication facts. */
  turnaround: TurnaroundServices;
  appendToStreams: (inputs: readonly AppendToStreamInput[]) => Promise<readonly AppendToStreamsResult[]>;
  projectors: readonly ProjectionHandlerSet[];
  pool: PgTransactionalPool;
  db: PgQueryable;
}>;

export type InventoryHostPorts = Readonly<{
  stockReservationConsumerPool?: PgTransactionalPool;
  checkoutReservationAuthority?: InventoryCheckoutReservationAuthority;
  draftListingDelivery?: InventoryDraftListingDelivery;
  importProductRollout?: Readonly<{ stockProgressionEnabled: boolean }>;
  /** Pricing's current market prices, for a cost worked out from market value; without it no card has one. */
  readStockMarketPrices?: StockMarketPriceReader;
  slabCorrection?: SlabCorrectionPorts;
}>;

/** Typed cross-context read used by Channels' canonical outbound admission. */
export type InventoryCutoverAuthority = Readonly<{
  readOutboundHold(
    accountId: string,
    callerTransaction?: PgQueryable,
  ): Promise<Readonly<{ held: boolean; reason: "cutover" | null }>>;
}>;

/**
 * Channels asks inside its open transaction. When `callerPool` is this same pool, as in seed commands and hosts with one
 * shared database, the read uses that transaction: a second checkout would wait on the connection it holds.
 */
export function createInventoryCutoverAuthorityForPool(
  pool: PgTransactionalPool,
  callerPool?: PgTransactionalPool,
): InventoryCutoverAuthority {
  return {
    readOutboundHold: (accountId, callerTransaction) =>
      readCutoverOutboundHold(callerTransaction && callerPool === pool ? callerTransaction : pool, accountId),
  };
}

type SavedListImportBatchCreator = InventoryServices["importBatches"]["createSavedListImportBatch"];

function isSavedListImportBatchCreator(value: unknown): value is SavedListImportBatchCreator {
  return typeof value === "function";
}

export function createInventorySavedListImportBatchCreator(
  getInventoryServices: () => unknown,
): SavedListImportBatchCreator {
  return async (params, context) => {
    const services = getInventoryServices();
    const importBatches =
      services && typeof services === "object" && "importBatches" in services ? services.importBatches : undefined;
    if (importBatches && typeof importBatches === "object" && "createSavedListImportBatch" in importBatches) {
      const createBatch = importBatches.createSavedListImportBatch;
      if (isSavedListImportBatchCreator(createBatch)) return createBatch(params, context);
    }

    throw new Error("Inventory Saved List import service is unavailable.");
  };
}

function channelSkuLinksOf(services: unknown): InventoryChannelSkuLinkServices {
  if (services && typeof services === "object" && "channelSkuLinks" in services && services.channelSkuLinks)
    return services.channelSkuLinks as InventoryChannelSkuLinkServices;
  throw new Error("Inventory channel SKU links are unavailable.");
}

/** What TCGplayer calls a seller's own products, bound lazily to the mounted Inventory services. */
export function createInventoryChannelSkuNameReader(getInventoryServices: () => unknown) {
  return async (input: Parameters<InventoryChannelSkuLinkServices["readMatchedNames"]>[0]) =>
    channelSkuLinksOf(getInventoryServices()).readMatchedNames(input);
}

/** What each of the seller's matched TCGplayer SKUs is, bound lazily to the mounted Inventory services. */
export function createInventoryChannelSkuLabelReader(getInventoryServices: () => unknown) {
  return async (input: Parameters<InventoryChannelSkuLinkServices["readLabels"]>[0]) =>
    channelSkuLinksOf(getInventoryServices()).readLabels(input);
}

/**
 * The paired connector's SKU reads, bound lazily to the mounted Inventory services: Channels opens
 * links from a listed export, hands due SKUs to the seller's connector and records what it read. It
 * also asks when a sold SKU's stock was last counted.
 */
export function createInventoryChannelSkuReadPort(getInventoryServices: () => unknown) {
  const links = () => channelSkuLinksOf(getInventoryServices());
  function sales(): InventoryExternalChannelSaleServices {
    const services = getInventoryServices();
    if (services && typeof services === "object" && "channelSales" in services && services.channelSales)
      return services.channelSales as InventoryExternalChannelSaleServices;
    throw new Error("Inventory channel sales are unavailable.");
  }
  return {
    noteListed: (input: Parameters<InventoryChannelSkuLinkServices["noteListedSkus"]>[0]) =>
      links().noteListedSkus(input),
    pending: (accountId: string) => links().hasEnrichmentWork({ accountId }),
    linked: (accountId: string) => links().hasLinks({ accountId }),
    claim: (input: Parameters<InventoryChannelSkuLinkServices["claimProductReadWork"]>[0]) =>
      links().claimProductReadWork(input),
    record: (input: Parameters<InventoryChannelSkuLinkServices["recordEnrichment"]>[0]) =>
      links().recordEnrichment(input),
    products: (input: Parameters<InventoryChannelSkuLinkServices["readDecidedProducts"]>[0]) =>
      links().readDecidedProducts(input),
    stockCount: (input: Parameters<InventoryExternalChannelSaleServices["stockCount"]>[0]) => sales().stockCount(input),
  };
}

/** Channels adds the slabs a seller confirms from their eBay listings here, bound lazily to the mounted services. */
export function createInventoryListedSlabPort(getInventoryServices: () => unknown) {
  const slabs = (): ListedSlabServices => {
    const services = getInventoryServices();
    if (services && typeof services === "object" && "listedSlabs" in services && services.listedSlabs)
      return services.listedSlabs as ListedSlabServices;
    throw new Error("Inventory listed slabs are unavailable.");
  };
  return {
    readKnownSlabs: async (params: Parameters<ListedSlabServices["readKnownSlabs"]>[0]) =>
      slabs().readKnownSlabs(params),
    listedSlabItemId: (slab: Parameters<ListedSlabServices["listedSlabItemId"]>[0]) => slabs().listedSlabItemId(slab),
    addListedSlab: async (...input: Parameters<ListedSlabServices["addListedSlab"]>) => slabs().addListedSlab(...input),
  };
}

/**
 * Channels hands each admitted TCGplayer Live export here, bound lazily to the mounted Inventory
 * services; Inventory checks it as an import batch that is never applied. An export Inventory could
 * not read is passed over, so the host reports it.
 */
export function createInventoryConnectorShadowImportPort(
  getInventoryServices: () => unknown,
  onRefused?: (refused: Readonly<{ connectionId: string; snapshotId: string; reason: string }>) => void,
) {
  return async (input: InventoryConnectorLiveSnapshot): Promise<InventoryConnectorShadowReceipt> => {
    const services = getInventoryServices();
    const importBatches =
      services && typeof services === "object" && "importBatches" in services ? services.importBatches : undefined;
    if (importBatches && typeof importBatches === "object" && "ingestConnectorLiveSnapshot" in importBatches) {
      const ingest = importBatches.ingestConnectorLiveSnapshot;
      if (typeof ingest === "function") {
        const receipt = await (ingest as InventoryServices["importBatches"]["ingestConnectorLiveSnapshot"])(input);
        if (receipt.outcome === "refused")
          onRefused?.({
            connectionId: input.connectionId,
            snapshotId: input.snapshotId,
            reason: receipt.refusal ?? "",
          });
        return receipt;
      }
    }
    throw new Error("Inventory import batches are unavailable.");
  };
}

/**
 * Builds the Inventory cleanup authority against a bare Inventory pool.
 *
 * The composition root binds this to Ordering's own port type, so the two
 * contexts stay decoupled while a payload or identity drift becomes a
 * typecheck error instead of a runtime throw.
 */
export function createInventoryHoldCleanupAuthorityForPool(
  pool: PgTransactionalPool,
): InventoryHoldCleanupAuthorityServices {
  return createInventoryHoldCleanupAuthority({ eventStore: createInventoryEventReader(pool), db: pool });
}

/**
 * Binds the existing Inventory external-channel-sale runtime to an explicitly
 * account-scoped event-store context for a host composition root.
 */
export function createInventoryExternalChannelSaleRecorderForPool(
  pool: PgTransactionalPool,
  context: EventStoreContext,
  consumerPool?: PgTransactionalPool,
): RecordExternalChannelSale {
  const { stockReservations } = createInventoryEventStore(pool, consumerPool);
  const deps = {
    eventStore: stockReservations.persistence,
    stockReservations,
    checkpointStore: createPostgresProjectionStore({ db: pool }),
    db: pool,
  } as const;
  const holdCollisions = createInventoryHoldCollisionRuntime(deps);
  return createInventoryExternalChannelSaleRuntime(deps, holdCollisions).bind(context);
}

/** The same for the stock kept back until the seller says which item that sale was of. */
export function createInventoryChannelSaleHoldsForPool(
  pool: PgTransactionalPool,
  context: EventStoreContext,
  consumerPool?: PgTransactionalPool,
): InventoryChannelSaleHolds {
  const { stockReservations } = createInventoryEventStore(pool, consumerPool);
  const deps = {
    eventStore: stockReservations.persistence,
    stockReservations,
    checkpointStore: createPostgresProjectionStore({ db: pool }),
    db: pool,
  } as const;
  return createInventoryChannelSaleHolds(deps, createInventoryHoldRuntime(deps), context);
}

/** The same for the cancellation of a sale that recorder recorded. */
export function createInventoryExternalChannelSaleCancellationForPool(
  pool: PgTransactionalPool,
  context: EventStoreContext,
  consumerPool?: PgTransactionalPool,
): CancelExternalChannelSale {
  const eventStore = createInventoryEventStore(pool, consumerPool).stockReservations.persistence;
  return (command) => cancelExternalChannelSale({ eventStore, db: pool }, command, context);
}

export function createInventoryServices(
  pool: PgTransactionalPool,
  ports: InventoryHostPorts = {},
  options: BcCreateServicesOptions<PgTransactionalPool> = {},
): InventoryServices {
  const { events, stockReservations } = createInventoryEventStore(pool, ports.stockReservationConsumerPool);
  const mutations = createInventoryMutationRuntime(pool, events, stockReservations);
  const { eventStore } = mutations;
  const appendToStreams = eventStore.appendToStreams;
  if (!appendToStreams) {
    throw new Error("Inventory order reservation workflow requires atomic multi-stream event appends.");
  }
  const checkpointStore = createPostgresProjectionStore({ db: mutations.db });
  const db: PgQueryable = mutations.db;
  const deps = { eventStore, checkpointStore, db, mutationChild: mutations.child, stockReservations } as const;

  const catalogItems = createInventoryCatalogItemRuntime(deps);
  const storageLocations = recoverStorageLocations(createStorageLocationRuntime(deps), mutations);
  const pendingStorageLocations = createStorageLocationRuntime(deps);
  const pendingItems = createInventoryItemRuntime(deps, catalogItems, pendingStorageLocations);
  const items = recoverInventoryItems(
    createInventoryItemRuntime(
      { ...deps, readStockMarketPrices: ports.readStockMarketPrices },
      catalogItems,
      storageLocations,
    ),
    mutations,
  );
  const listedSlabs = createListedSlabServices({
    db,
    catalogItems,
    items: pendingItems,
    readItem: (itemId) => readCompleteStream(eventStore, { streamId: `inventory.item-${itemId}` }),
    transaction: mutations.transaction,
  });
  const slabCorrections =
    ports.slabCorrection &&
    createSlabCorrectionServices({
      db,
      eventStore,
      catalogItems,
      transaction: mutations.transaction,
      ports: ports.slabCorrection,
    });
  const importBatches = recoverInventoryImportCreates(
    createInventoryImportBatchRuntime({
      db,
      notificationWaiterPool: options.notificationWaiterPool,
      items: pendingItems,
      rowItems: items,
      catalogItems,
      draftListingDelivery: ports.draftListingDelivery,
      importProductRollout: ports.importProductRollout,
      executeMutation: mutations.execute,
      runInTransaction: mutations.transaction,
    }),
    mutations,
  );
  const holds = recoverInventoryHolds(createInventoryHoldRuntime(deps), mutations);
  const holdCleanupAuthority = createInventoryHoldCleanupAuthority({ eventStore, db });
  const reservations = createInventoryReservationRuntime(deps);
  const rawHoldCollisions = createInventoryHoldCollisionRuntime(deps);
  const holdCollisions = recoverInventoryReductions(rawHoldCollisions, mutations);
  const channelSales = createInventoryExternalChannelSaleRuntime(deps, rawHoldCollisions);
  const channelStockAllocations = createInventoryChannelStockAllocationRuntime(deps);
  const channelSkuLinks = createInventoryChannelSkuLinkRuntime({ db: mutations.db, catalogItems });
  const restockDecisions = recoverRestockDecisions(createRestockDecisionRuntime(deps, pendingItems), mutations);
  const recoveredItems = createRecoveredItemRuntime(deps);
  const turnaround = createTurnaroundRuntime({ db });

  return {
    mutations,
    checkoutReservationAuthority: ports.checkoutReservationAuthority,
    catalogItems,
    storageLocations,
    items,
    listedSlabs,
    ...(slabCorrections ? { slabCorrections } : {}),
    importBatches,
    holds,
    holdCleanupAuthority,
    holdCollisions,
    channelSales,
    channelStockAllocations,
    channelSkuLinks,
    reservations,
    restockDecisions,
    recoveredItems,
    turnaround,
    appendToStreams,
    projectors: [
      ...catalogItems.projectors,
      ...storageLocations.projectors,
      ...items.projectors,
      ...holds.projectors,
      ...holdCollisions.projectors,
      ...channelStockAllocations.projectors,
      ...reservations.projectors,
      ...restockDecisions.projectors,
      ...recoveredItems.projectors,
      ...turnaround.projectors,
    ],
    pool,
    db,
  };
}

/** Owner capability only. Marketplace abort-port and host wiring are composed separately. */
export function createInventoryStockAuthorityForPool(pool: PgTransactionalPool, consumerPool?: PgTransactionalPool) {
  const { events, stockReservations: reservations } = createInventoryEventStore(pool, consumerPool);
  return {
    ...createInventoryStockAuthority(pool, events, reservations),
    status: reservations.status,
    invalidateStock: reservations.invalidateStock,
    async settleInboundSale(evidenceId: string) {
      const result = await pool.query<{
        payload: { command: RecordExternalChannelSaleCommand; context: EventStoreContext; listingId?: string };
      }>("SELECT payload FROM event_owner_stream_inbound_evidence WHERE evidence_id = $1", [evidenceId]);
      if (result.rows.length !== 1) throw new Error("Inventory inbound sale evidence unavailable.");
      const { command, context, listingId } = result.rows[0].payload;
      const services = createInventoryServices(pool, { stockReservationConsumerPool: consumerPool });
      return services.channelSales.record({ ...command, ...(listingId !== undefined ? { listingId } : {}) }, context);
    },
  };
}
