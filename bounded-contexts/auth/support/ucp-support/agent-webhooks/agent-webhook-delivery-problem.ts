import {
  AGENT_WEBHOOK_DESTINATION_REFUSED,
  AGENT_WEBHOOK_OUTCOME_UNKNOWN,
  AGENT_WEBHOOK_TRANSPORT_UNAVAILABLE,
} from "./agent-webhook-dispatcher";
import type { AgentWebhookDeliverySummary } from "./agent-webhook-outbox";

/** How many of a client's newest deliveries are looked at to find the last result. */
export const AGENT_WEBHOOK_PROBLEM_DELIVERIES = 50;

/**
 * Why the last delivery to a callback failed, as far as the stored result says:
 *
 * - `redirected`: the callback answered with a redirect, which is not followed.
 * - `destination-refused`: nothing was sent, because the host did not resolve or
 *   does not lead to an address the platform sends to. The stored result does
 *   not say which.
 * - `no-answer`: no HTTP answer came back.
 * - `error-status`: the callback answered with any other status outside 2xx.
 */
export type AgentWebhookDeliveryProblem = Readonly<{
  reason: "redirected" | "destination-refused" | "no-answer" | "error-status";
  response_status: number | null;
  at: string;
}>;

type DeliveryResult = Pick<
  AgentWebhookDeliverySummary,
  "callbackUrl" | "status" | "lastError" | "lastResponseStatus" | "updatedAt"
>;

const REDIRECT_STATUSES: readonly number[] = [301, 302, 303, 307, 308];

/**
 * The problem with the saved callback, or `null` when its newest stored result
 * is a delivery that arrived, or there is none. Results from another address or
 * from before the address was last saved say nothing about it, and neither do
 * failures that are not the callback's, such as a revoked grant.
 */
export function agentWebhookDeliveryProblem(
  deliveries: readonly DeliveryResult[],
  callback: Readonly<{ url: string; savedAt: string | Date | null }>,
): AgentWebhookDeliveryProblem | null {
  const savedAt = callback.savedAt === null ? Number.NEGATIVE_INFINITY : new Date(callback.savedAt).getTime();
  let newest: Readonly<{ at: number; problem: AgentWebhookDeliveryProblem | null }> | null = null;
  for (const delivery of deliveries) {
    const at = Date.parse(delivery.updatedAt);
    if (delivery.callbackUrl !== callback.url || at < savedAt || (newest && at <= newest.at)) continue;
    const reason = problemReason(delivery);
    if (!reason && delivery.status !== "sent") continue;
    newest = {
      at,
      problem: reason && { reason, response_status: delivery.lastResponseStatus, at: delivery.updatedAt },
    };
  }
  return newest?.problem ?? null;
}

function problemReason(delivery: DeliveryResult): AgentWebhookDeliveryProblem["reason"] | null {
  // A delivery being sent carries the result of an earlier try and the time of this one.
  if (delivery.status !== "pending" && delivery.status !== "failed") return null;
  switch (delivery.lastError) {
    case null:
      return null;
    case AGENT_WEBHOOK_DESTINATION_REFUSED:
      return "destination-refused";
    case AGENT_WEBHOOK_TRANSPORT_UNAVAILABLE:
    case AGENT_WEBHOOK_OUTCOME_UNKNOWN:
      return "no-answer";
    default:
      if (delivery.lastResponseStatus === null) return null;
      return REDIRECT_STATUSES.includes(delivery.lastResponseStatus) ? "redirected" : "error-status";
  }
}
