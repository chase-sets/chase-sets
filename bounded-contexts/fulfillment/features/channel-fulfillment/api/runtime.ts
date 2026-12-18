import { createProjectionHandlerSet } from "@chase-sets/event-core/projector";
import { toTransportEvent } from "@chase-sets/event-core/transport";
import { withPgTransaction, type PgTransactionalPool, type PostgresEventStore } from "@chase-sets/event-core-postgres";
import { buildChannelObservationHandlers, planChannelRecord } from "../integrations/observations";
import { buildChannelRecordProjectionHandlers } from "../read-model/projection";
import type { ChannelPackagePlanPorts } from "./package-plan-ports";
import type { ChannelPickPorts } from "./pick-contract";
import { createPickSession } from "./pick-session";
import {
  createChannelPickReader,
  readChannelRecords,
  readReadyChannelRecords,
  unfinishedPostageBatches,
  visibleChannelRecords,
} from "../read-model/pick-orders";
import { readyQueue } from "../read-model/pick-queue";
import type { PostageLabelProvider } from "@chase-sets/postage-labels";
import {
  claimAmbiguousPostageOperation,
  claimPostageOperationForFinalization,
  claimReservedPostageOperation,
  expireInvokingPostageOperation,
  findActivePostagePurchases,
  findPostageOperationsByDigests,
  releasePostageOperationClaim,
  reservePostageOperation,
  transitionPostageOperation,
} from "../../shipments/read-model/postage-operation-authority";
import { createChannelPostage, type PostageOperations } from "./postage";
import { createTestModeLabelFunding, type ChannelLabelFunding } from "./postage-contract";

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
  };
}

export function createChannelFulfillmentRuntime(
  pool: PgTransactionalPool,
  store: PostgresEventStore,
  ports?: Partial<ChannelPackagePlanPorts & ChannelPickPorts> &
    Readonly<{ postageLabelProvider?: PostageLabelProvider; channelLabelFunding?: ChannelLabelFunding }>,
) {
  const observationHandlers = buildChannelObservationHandlers(
    store,
    (input) =>
      withPgTransaction(pool, async (db) => {
        const stored = await store.appendToStreamInTransaction(db, input);
        // The stream is the private record. Never duplicate its addresses in the authority projection.
        const handlers = buildChannelRecordProjectionHandlers(db);
        for (const event of stored) await handlers[event.eventType]?.(toTransportEvent(event));
        return stored;
      }),
    ports,
  );
  const provider = ports?.postageLabelProvider;
  const reader = createChannelPickReader(pool, store, ports ?? {});
  return {
    picks: { ...reader, session: createPickSession(pool, store, reader) },
    postage: createChannelPostage({
      store,
      records: async (access, recordIds) =>
        (await readReadyChannelRecords(pool, store, ports ?? {}, access, recordIds)) ?? [],
      visible: (access, recordIds) => visibleChannelRecords(pool, store, access, recordIds),
      unfinishedBatches: (input) => unfinishedPostageBatches(pool, input),
      queue: (access, cursor, exclude) => readyQueue(pool, ports ?? {}, access, cursor, exclude),
      plan: (order) => planChannelRecord(order, ports ?? {}),
      entries: (access, recordIds) => readChannelRecords(pool, store, access, recordIds),
      operations: postgresPostageOperations(pool),
      provider,
      funding: ports?.channelLabelFunding ?? createTestModeLabelFunding(provider),
    }),
    observationHandlers,
    projector: createProjectionHandlerSet({
      projectionName: "fulfillment-channel-record-projection",
      handlers: buildChannelRecordProjectionHandlers(pool),
    }),
  };
}
