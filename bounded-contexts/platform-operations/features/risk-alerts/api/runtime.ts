import type { EventStore } from "@chase-sets/event-core/event-store";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import type { PgQueryable } from "@chase-sets/event-core-postgres";
import { createId } from "@chase-sets/primitives/typed-ids";
import { recordOperatorAction } from "../../../support/runtime-support/operator-action";
import { RiskAlertActionRejectedError, type RiskAlertAction } from "./contracts";
import { getRiskAlertQueueItem, getRiskAlertQueueMetrics, listRiskAlertQueue } from "../read-model/queries";
import type { PayoutReviewHoldCrossContextPort } from "./cross-context";

export type RiskAlertServices = Readonly<{
  listRiskAlertQueue: (params: Parameters<typeof listRiskAlertQueue>[1]) => ReturnType<typeof listRiskAlertQueue>;
  getRiskAlertQueueItem: (alertId: string) => ReturnType<typeof getRiskAlertQueueItem>;
  getRiskAlertQueueMetrics: () => ReturnType<typeof getRiskAlertQueueMetrics>;
  recordRiskAlertAction: (
    params: Readonly<{
      /** The id the action's page gave it: under one id the action is recorded once. */
      actionId?: string | undefined;
      /** When the latest action its page showed was recorded: a later one refuses this. */
      seen?: number | undefined;
      alertId: string;
      action: RiskAlertAction;
      note: string | null;
      operatorUserId: string | null;
      actorPermissions?: readonly string[];
    }>,
    context: EventStoreContext,
  ) => Promise<{ actionId: string; recordedAt: string }>;
}>;

export function createRiskAlertRuntime(
  deps: Readonly<{
    db: PgQueryable;
    eventStore: EventStore;
    payoutReviewHoldCrossContext?: PayoutReviewHoldCrossContextPort;
  }>,
): RiskAlertServices {
  return {
    listRiskAlertQueue: (params) => listRiskAlertQueue(deps.db, params),
    getRiskAlertQueueItem: (alertId) => getRiskAlertQueueItem(deps.db, alertId),
    getRiskAlertQueueMetrics: () => getRiskAlertQueueMetrics(deps.db),
    recordRiskAlertAction: async (params, context) => {
      const { alertId, action, note, operatorUserId } = params;
      const prepare = async (actionId: string) => {
        const alert = await getRiskAlertQueueItem(deps.db, alertId);
        if (!alert) {
          throw new RiskAlertActionRejectedError("alert-not-found");
        }
        if (action === "request-manual-payout-review") {
          if (!alert.manual_payout_review_candidate) {
            throw new RiskAlertActionRejectedError("action-not-allowed");
          }
          if (!deps.payoutReviewHoldCrossContext) throw new Error("Settlement payout review hold is not mounted.");
          const reason = note?.trim() || `Risk alert ${alertId}`;
          if (reason.length > 500) throw new RiskAlertActionRejectedError("note-too-long");
          await deps.payoutReviewHoldCrossContext.placeRiskAlertHold(
            {
              accountId: alert.account_id,
              reason,
              sourceReference: alertId,
              actorPermissions: params.actorPermissions ?? [],
            },
            context,
          );
        }
        return [
          {
            eventType: "platform-operations.risk-alert.action-recorded",
            payload: { actionId, alertId, action, note, operatorUserId, recordedAt: new Date().toISOString() },
          },
        ];
      };

      return recordOperatorAction(deps.eventStore, {
        streamId: `platform-operations.risk-alert-${alertId}`,
        actionId: params.actionId,
        seen: params.seen,
        newActionId: () => createId("raa"),
        asked: { action, note, operatorUserId },
        prepare,
        // It places the payout hold.
        prepareActs: action === "request-manual-payout-review",
        refuse: (code) => new RiskAlertActionRejectedError(code),
        context,
      });
    },
  };
}
