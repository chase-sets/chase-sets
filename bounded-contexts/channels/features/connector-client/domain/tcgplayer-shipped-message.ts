import type { ClaimedWriteBackOutcome } from "../../outbound-sync/domain/tracking-writeback-codec";
import type { TrackingWriteBackExecution } from "./tcgplayer-tracking-writeback-executor";

export type ShippedMessagePorts = Readonly<{
  sellerOrigin?: string;
  messageOrigin?: string;
  messageAccess?: () => Promise<"granted" | "required" | undefined>;
}>;
type Delivery = Extract<ClaimedWriteBackOutcome["outcome"], { kind: "applied" }>["message"];

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/**
 * Sends the buyer of a shipped order its one message and says what became of it. The caller has already
 * confirmed the order as shipped, so nothing here changes that, and an uncertain send is never repeated.
 */
export function createShippedMessageDelivery({ sellerOrigin, messageOrigin, messageAccess }: ShippedMessagePorts) {
  const readSellerKey = async (execution: TrackingWriteBackExecution, signal: AbortSignal) => {
    if (!sellerOrigin) return null;
    if (!execution.seller) return null;
    const response = await execution.seller(
      () =>
        new Request(`${sellerOrigin}/account/auth-detail?api-version=1.0`, {
          method: "GET",
          credentials: "include",
          redirect: "error",
          cache: "no-store",
          signal,
        }),
    );
    if (response.status !== 200) return null;
    let body: unknown;
    try {
      body = await response.json();
    } catch {
      return null;
    }
    if (!isRecord(body) || !isRecord(body.seller) || typeof body.seller.sellerKey !== "string") return null;
    const value = body.seller.sellerKey.trim();
    return value.length > 0 && value.length <= 512 ? value : null;
  };

  return async (
    payload: Readonly<{ externalOrderReference: string; publicUrl: string | null; shippedMessage: string | null }>,
    execution: TrackingWriteBackExecution,
    signal: AbortSignal,
  ): Promise<Delivery> => {
    if (!payload.shippedMessage) return payload.publicUrl ? "disabled" : "tracking-url-unavailable";
    if (!messageOrigin || !execution.message || (messageAccess && (await messageAccess()) !== "granted"))
      return "message-not-sent";
    let sellerKey: string | null;
    try {
      sellerKey = await readSellerKey(execution, signal);
    } catch {
      return "message-not-sent";
    }
    if (!sellerKey) return "message-not-sent";
    try {
      const response = await execution.message(
        () =>
          new Request(`${messageOrigin}/messages/threads?api-version=1.0`, {
            method: "POST",
            credentials: "include",
            redirect: "error",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              sellerKey,
              subjectId: 2,
              messageBody: payload.shippedMessage,
              associationType: "SellerOrder",
              associationValue: payload.externalOrderReference,
            }),
            signal,
          }),
      );
      return response.status >= 200 && response.status < 300 ? "sent" : "message-unconfirmed";
    } catch (error) {
      return !signal.aborted && !(error instanceof Error && error.message === "stale-fence")
        ? "message-unconfirmed"
        : "message-not-sent";
    }
  };
}
