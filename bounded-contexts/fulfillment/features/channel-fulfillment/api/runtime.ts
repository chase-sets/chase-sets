import { createProjectionHandlerSet } from "@chase-sets/event-core/projector";
import { toTransportEvent } from "@chase-sets/event-core/transport";
import type { EventStore } from "@chase-sets/event-core/event-store";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import { withPgTransaction, type PgTransactionalPool, type PostgresEventStore } from "@chase-sets/event-core-postgres";
import { buildChannelObservationHandlers } from "../integrations/observations";
import { buildChannelTrackingWriteBackHandlers } from "../integrations/tracking-writeback";
import { buildChannelRecordProjectionHandlers } from "../read-model/projection";
import type { ChannelPackagePlanPorts } from "./package-plan-ports";
import type { ChannelPickPorts } from "./pick-contract";
import { createPickSession, readPickSort } from "./pick-session";
import { readSlipLines } from "../read-model/card-details";
import {
  countUnshippedChannelPackages,
  createChannelPickReader,
  readChannelRecords,
  readReadyChannelRecords,
  unfinishedPostageBatches,
  visibleChannelRecords,
} from "../read-model/pick-orders";
import { readyQueue, type PickAccess } from "../read-model/pick-queue";
import { readUnshippedOrders } from "../read-model/unshipped-orders";
import type { PostageLabelProvider } from "@chase-sets/postage-labels";
import {
  claimAmbiguousPostageOperation,
  claimPostageOperationForFinalization,
  claimReservedPostageOperation,
  expireInvokingPostageOperation,
  findActivePostagePurchases,
  findPostageOperationsByDigests,
  giveBackUnchargedChannelLabel,
  listOpenChannelLabelVoids,
  listUnfinishedChannelLabelPurchases,
  lockShippableChannelLabel,
  lockUnshippedChannelLabel,
  recordChannelLabelVoided,
  releasePostageOperationClaim,
  reservePostageOperation,
  startChannelLabelVoid,
  transitionPostageOperation,
} from "../../shipments/read-model/postage-operation-authority";
import { PackageShippingError } from "../domain/package-shipping";
import { createChannelPackages } from "./packages";
import { packageSources } from "./package-rules";
import { createChannelPostage, type PostageOperations } from "./postage";
import { createTestModeLabelFunding, type ChannelAddressPort, type ChannelLabelFunding } from "./postage-contract";
import { buildChannelPackageProjectionHandlers, readChannelPackageStates } from "../read-model/package-projection";
import { postgresShipToCorrections } from "../read-model/ship-to-corrections";
import {
  findShippedChannelOrders,
  listReturnLabelPurchases,
  listUnfinishedReturnLabelPurchases,
  startReturnLabelVoid,
} from "../read-model/return-labels";
import { createChannelShippingPreferences } from "./shipping-preferences";

function postgresPostageOperations(pool: PgTransactionalPool): PostageOperations {
  const subjectKind = "channel-fulfillment-record" as const;
  return {
    reserve: (input) => reservePostageOperation(pool, input),
    claimReserved: (operation) => claimReservedPostageOperation(pool, operation),
    claimFinalization: (operation) => claimPostageOperationForFinalization(pool, operation),
    claimAmbiguous: (operation) => claimAmbiguousPostageOperation(pool, operation),
    release: (claim) => releasePostageOperationClaim(pool, claim),
    transition: (input) => transitionPostageOperation(pool, input),
    expireInvoking: (operationId, tenantId) => expireInvokingPostageOperation(pool, operationId, tenantId),
    byDigests: (input) => findPostageOperationsByDigests(pool, { ...input, subjectKind }),
    active: (input) => findActivePostagePurchases(pool, { ...input, subjectKind }),
    standsUnshipped: (input) => withPgTransaction(pool, (db) => lockUnshippedChannelLabel(db, input)),
    startVoid: (input) => withPgTransaction(pool, (db) => startChannelLabelVoid(db, input)),
    recordVoided: (input) => withPgTransaction(pool, (db) => recordChannelLabelVoided(db, input)),
    giveBackUncharged: (input) => withPgTransaction(pool, (db) => giveBackUnchargedChannelLabel(db, input)),
    openVoids: (input) => listOpenChannelLabelVoids(pool, input),
    unfinishedPurchases: (input) => listUnfinishedChannelLabelPurchases(pool, input),
  };
}

export function createChannelFulfillmentRuntime(
  pool: PgTransactionalPool,
  store: PostgresEventStore,
  ports?: Partial<ChannelPackagePlanPorts & ChannelPickPorts & ChannelAddressPort> &
    Readonly<{ postageLabelProvider?: PostageLabelProvider; channelLabelFunding?: ChannelLabelFunding }>,
) {
  const append = (input: Parameters<EventStore["appendToStream"]>[0]) =>
    withPgTransaction(pool, async (db) => {
      const stored = await store.appendToStreamInTransaction(db, input);
      // The stream is the private record. Never duplicate its addresses in the authority projection.
      const handlers = buildChannelRecordProjectionHandlers(db);
      for (const event of stored) await handlers[event.eventType]?.(toTransportEvent(event));
      return stored;
    });
  const observationHandlers = buildChannelObservationHandlers(store, append, ports);
  const trackingWriteBackHandlers = buildChannelTrackingWriteBackHandlers(store, append);
  const provider = ports?.postageLabelProvider;
  const reader = createChannelPickReader(pool, store, ports ?? {});
  const shippingPreferences = createChannelShippingPreferences({ store, policy: ports?.postagePolicyResolver });
  const postage = createChannelPostage({
    store,
    records: async (access, recordIds) =>
      (await readReadyChannelRecords(pool, store, ports ?? {}, access, recordIds)) ?? [],
    visible: (access, recordIds) => visibleChannelRecords(pool, store, access, recordIds),
    unfinishedBatches: (input) => unfinishedPostageBatches(pool, input),
    queue: (access, cursor, exclude) => readyQueue(pool, ports ?? {}, access, cursor, exclude),
    unshipped: (accountId) => countUnshippedChannelPackages(pool, accountId),
    sources: () => packageSources(ports ?? {}),
    preferences: async (accountId) => (await shippingPreferences.saved(accountId))?.preferences,
    entries: (access, recordIds, includeDispatched) =>
      readChannelRecords(pool, store, access, recordIds, includeDispatched),
    slipLines: (accountId, records) => readSlipLines(records, accountId, ports ?? {}),
    packageState: (packageIds) => readChannelPackageStates(pool, packageIds),
    operations: postgresPostageOperations(pool),
    returns: {
      list: (input) => listReturnLabelPurchases(pool, input),
      unfinished: (input) => listUnfinishedReturnLabelPurchases(pool, input),
      startVoid: (input) => withPgTransaction(pool, (db) => startReturnLabelVoid(db, input)),
      shipped: (input) => findShippedChannelOrders(pool, input),
    },
    provider,
    shipTo: ports?.channelShipToResolver,
    shipToKept: ports?.channelKeptShipToResolver,
    corrections: postgresShipToCorrections(pool, store),
    funding:
      (provider?.providerMode === "production" ? ports?.channelLabelFunding : undefined) ??
      createTestModeLabelFunding(provider),
  });

  const packageShipping = createChannelPackages({
    store,
    batch: postage.batch,
    records: (access, recordIds) => readChannelRecords(pool, store, access, recordIds, true),
    appendShipped: (label, inputs) =>
      withPgTransaction(pool, async (db) => {
        if (!(await lockShippableChannelLabel(db, label)))
          throw new PackageShippingError("label-required", "The package's label was voided or is being replaced.");
        return store.appendToStreamsInTransaction(db, inputs);
      }),
  });

  return {
    picks: {
      ...reader,
      session: createPickSession(pool, store, reader),
      sort: (access: PickAccess, context: EventStoreContext) => readPickSort(pool, access, context),
    },
    postage,
    shippingPreferences,
    packageShipping,
    unshippedOrders: (sellerAccountId: string) => readUnshippedOrders(pool, ports ?? {}, sellerAccountId),
    observationHandlers,
    trackingWriteBackHandlers,
    projector: createProjectionHandlerSet({
      projectionName: "fulfillment-channel-record-projection",
      handlers: {
        ...buildChannelRecordProjectionHandlers(pool),
        ...buildChannelPackageProjectionHandlers(pool),
      },
    }),
  };
}
