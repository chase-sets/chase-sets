import type { OutboundSyncServices } from "../domain/contracts";

export function createUnavailableOutboundSyncServices(): OutboundSyncServices {
  const unavailable = async (): Promise<never> => {
    throw new Error("not reached");
  };
  return {
    enqueueDesiredState: unavailable,
    enqueueRepush: unavailable,
    enqueueReconciliationRepair: unavailable,
    readOutboundOperationsByIds: unavailable,
    reserveClaimedOutboundOperations: unavailable,
    reserveClaimedOutboundOperationsInTransaction: unavailable,
    reserveConnectorClaimedOperations: unavailable,
    scheduleDueOrderPulls: unavailable,
    scheduleDueLiveExports: unavailable,
    resumeUnconfirmedListings: unavailable,
    readOrderPullOperations: unavailable,
    reportClaimedOperationOutcomes: unavailable,
    clearOutboundOperationLane: unavailable,
    readInventorySyncHolds: unavailable,
    readOutboundOperationLog: unavailable,
    readOutboundOperationSummary: unavailable,
    processNextInlineOperation: unavailable,
    recoverExpiredClaimedOperations: unavailable,
  };
}
