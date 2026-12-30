import { createCheckpointKey, loadSubscriptionCheckpoint } from "@chase-sets/bounded-context-runtime";
import type { EventStore } from "@chase-sets/event-core/event-store";
import { compareGlobalPosition, type EventStoreContext } from "@chase-sets/event-core/storage";
import type { PgQueryable } from "@chase-sets/event-core-postgres";
import { recordOperatorAction, type RecordedAction } from "../../../support/runtime-support/operator-action";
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

/** How far the queue has read the actions. */
const actionsCheckpointKey = createCheckpointKey({
  projectionName: "risk-alert-queue-projection",
  sourceContextName: "platform-operations",
  subscriptionVersion: 1,
});

/**
 * Whether an alert has an action that a page which showed the one recorded at `seen` did not show. The
 * queue shows the action that comes last in the stream, whatever its time, so any action after the shown
 * one is unseen. Two actions of the same millisecond cannot be told apart, because a page names only the
 * time: a page that shows the first of them is taken to show the second.
 */
async function hasUnseenAlertAction(
  db: PgQueryable,
  alertId: string,
  actions: readonly RecordedAction[],
  seen: number,
): Promise<boolean> {
  const last = actions.at(-1);
  if (!last) return false;
  const times = actions.map(({ at }) => at);
  const shown = times.lastIndexOf(seen);
  if (shown >= 0) return shown < times.length - 1;
  if (!times.some((at) => at > seen)) return false;
  // The stream has no such action. A replay can read an action before the facts that raise its alert, and
  // then the queue never shows it. So the page is not behind when the queue has read every action and still
  // shows what the page does. The checkpoint is read first: the row read after it has all that it covers.
  const read = await loadSubscriptionCheckpoint(db, actionsCheckpointKey);
  if (read === null || compareGlobalPosition(read, last.globalPosition) < 0) return true;
  const at = (await getRiskAlertQueueItem(db, alertId))?.last_action_at;
  return (at ? Date.parse(at) : Number.NEGATIVE_INFINITY) !== seen;
}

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
          const hold = await deps.payoutReviewHoldCrossContext.placeRiskAlertHold(
            {
              accountId: alert.account_id,
              reason,
              sourceReference: alertId,
              actorPermissions: params.actorPermissions ?? [],
            },
            context,
          );
          if (hold.outcome === "refused") throw new RiskAlertActionRejectedError(hold.reason);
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
        hasUnseen: (actions, seen) => hasUnseenAlertAction(deps.db, alertId, actions, seen),
        prefix: "raa",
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
