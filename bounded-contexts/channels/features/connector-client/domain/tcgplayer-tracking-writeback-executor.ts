import {
  trackingCarriers,
  trackingWriteBackOperationKind,
  type ClaimedTrackingWriteBackOutcome,
  type TrackingCarrier,
} from "../../outbound-sync/domain/tracking-writeback-codec";
import {
  browserPayloadDigest,
  refuse,
  type ConnectorExecutor,
  type ExecutorResult,
  type OperationUnit,
} from "./operation-protocol";
import type { TrackingWriteBackPayload } from "../../outbound-sync/domain/tracking-writeback-codec";

export type TrackingWriteBackExecution = Readonly<{
  detail(read: () => Request): Promise<Response>;
  write(request: () => Request): Promise<Response>;
  seller?(read: () => Request): Promise<Response>;
  message?(request: () => Request): Promise<Response>;
}>;

type Attempt = Extract<OperationUnit["members"][number], { operationKind: typeof trackingWriteBackOperationKind }>;
type Ports = Readonly<{
  clock: Readonly<{ now(): number }>;
  providerOrigin: string;
  sellerOrigin?: string;
  messageOrigin?: string;
  messageAccess?: () => Promise<"granted" | "required" | undefined>;
}>;

const dispatchDeadlineMs = 120_000;
const leaseMarginMs = 30_000;

function carrierValue(carrier: TrackingCarrier): "USPS" | "UPS" | "FEDEX" {
  return carrier === "FedEx" ? "FEDEX" : carrier;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function detailMatches(value: unknown, payload: TrackingWriteBackPayload): boolean {
  if (!isRecord(value)) return false;
  const rows = value.trackingNumbers;
  if (!Array.isArray(rows)) return false;
  return rows.some((row) => {
    if (!isRecord(row)) return false;
    const candidate = row;
    return (
      typeof candidate.trackingNumber === "string" &&
      candidate.trackingNumber === payload.trackingIdentifier &&
      typeof candidate.carrier === "string" &&
      candidate.carrier.toUpperCase() === carrierValue(payload.carrier)
    );
  });
}

function outcome(
  attempt: Attempt,
  payloadDigest: string,
  value: ClaimedTrackingWriteBackOutcome["outcome"],
): ExecutorResult {
  return {
    outcomes: [
      {
        operationKind: trackingWriteBackOperationKind,
        operationId: attempt.operationId,
        attemptId: attempt.attemptId,
        claimGeneration: attempt.claimGeneration,
        recordId: attempt.payload.recordId,
        payloadDigest,
        outcome: value,
      },
    ],
  };
}

function requestUrl(origin: string, orderReference: string) {
  return `${origin}/orders/${encodeURIComponent(orderReference)}?api-version=2.0`;
}

function trackingUrl(origin: string, orderReference: string) {
  return `${origin}/orders/${encodeURIComponent(orderReference)}/tracking?api-version=2.0`;
}

function sellerUrl(origin: string) {
  return `${origin}/account/auth-detail?api-version=1.0`;
}

function messageUrl(origin: string) {
  return `${origin}/messages/threads?api-version=1.0`;
}

export function createTcgplayerTrackingWriteBackExecutor(ports: Ports): ConnectorExecutor {
  const origin = ports.providerOrigin;
  const sellerOrigin = ports.sellerOrigin;
  const messageOrigin = ports.messageOrigin;
  const member = (unit: OperationUnit): Attempt => {
    const [attempt] = unit.members;
    if (unit.members.length !== 1 || attempt?.operationKind !== trackingWriteBackOperationKind) refuse();
    return attempt;
  };
  const readDetail = async (
    execution: TrackingWriteBackExecution,
    signal: AbortSignal,
    payload: TrackingWriteBackPayload,
  ) => {
    const response = await execution.detail(
      () =>
        new Request(requestUrl(origin, payload.externalOrderReference), {
          method: "GET",
          credentials: "include",
          redirect: "error",
          cache: "no-store",
          signal,
        }),
    );
    if (response.status === 401 || response.status === 403)
      return { kind: "unavailable" as const, reason: "session-unavailable" as const };
    if (response.status !== 200) return { kind: "unavailable" as const, reason: "detail-unavailable" as const };
    let body: unknown;
    try {
      body = await response.json();
    } catch {
      return { kind: "unavailable" as const, reason: "detail-unavailable" as const };
    }
    return { kind: "detail" as const, matches: detailMatches(body, payload) };
  };

  const readSellerKey = async (execution: TrackingWriteBackExecution, signal: AbortSignal) => {
    if (!sellerOrigin) return null;
    if (!execution.seller) return null;
    const response = await execution.seller(
      () =>
        new Request(sellerUrl(sellerOrigin), {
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

  const reportApplied = async (
    attempt: Attempt,
    digest: string,
    execution: TrackingWriteBackExecution,
    signal: AbortSignal,
  ): Promise<ExecutorResult> => {
    const payload = attempt.payload;
    if (!payload.shippedMessage) {
      return outcome(attempt, digest, {
        kind: "applied",
        message: payload.publicUrl ? "disabled" : "tracking-url-unavailable",
      });
    }
    if (!messageOrigin || !execution.message || (ports.messageAccess && (await ports.messageAccess()) !== "granted"))
      return outcome(attempt, digest, { kind: "applied", message: "message-not-sent" });
    let sellerKey: string | null;
    try {
      sellerKey = await readSellerKey(execution, signal);
    } catch {
      return outcome(attempt, digest, { kind: "applied", message: "message-not-sent" });
    }
    if (!sellerKey) return outcome(attempt, digest, { kind: "applied", message: "message-not-sent" });
    let sent = false;
    try {
      sent = true;
      const response = await execution.message(
        () =>
          new Request(messageUrl(messageOrigin), {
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
      return outcome(attempt, digest, {
        kind: "applied",
        message: response.status >= 200 && response.status < 300 ? "sent" : "message-unconfirmed",
      });
    } catch (error) {
      return outcome(attempt, digest, {
        kind: "applied",
        message:
          sent && !signal.aborted && !(error instanceof Error && error.message === "stale-fence")
            ? "message-unconfirmed"
            : "message-not-sent",
      });
    }
  };

  return {
    key: trackingWriteBackOperationKind,
    accepts: [[trackingWriteBackOperationKind, "tracking-writeback"]],
    unit: "operation",
    dispatchDeadlineMs,
    async prepare(unit) {
      const attempt = member(unit);
      const payload = attempt.payload;
      try {
        if (!trackingCarriers.includes(payload.carrier))
          return {
            ready: false,
            result: outcome(attempt, attempt.payloadDigest, { kind: "rejected", reason: "invalid-tracking" }),
          };
        if (
          payload.connectionId !== attempt.connectionId ||
          (await browserPayloadDigest(payload)) !== attempt.payloadDigest ||
          Date.parse(attempt.leaseExpiresAt) <= ports.clock.now() + dispatchDeadlineMs + leaseMarginMs
        )
          throw new Error("tracking-writeback-not-ready");
      } catch {
        return {
          ready: false,
          result: outcome(attempt, attempt.payloadDigest, { kind: "not-attempted", reason: "not-ready" }),
        };
      }
      return { ready: true };
    },
    async dispatchOnce(unit, signal, _pull, _staged, _live, execution) {
      const attempt = member(unit);
      if (!execution) refuse();
      const payload = attempt.payload;
      const digest = attempt.payloadDigest;
      let before: Awaited<ReturnType<typeof readDetail>>;
      try {
        before = await readDetail(execution, signal, payload);
      } catch {
        return outcome(attempt, digest, { kind: "not-attempted", reason: "detail-unavailable" });
      }
      if (before.kind === "detail" && before.matches) return reportApplied(attempt, digest, execution, signal);
      if (before.kind !== "detail") return outcome(attempt, digest, { kind: "not-attempted", reason: before.reason });

      let response: Response;
      try {
        response = await execution.write(
          () =>
            new Request(trackingUrl(origin, payload.externalOrderReference), {
              method: "POST",
              credentials: "include",
              redirect: "error",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({
                carrier: carrierValue(payload.carrier),
                trackingNumber: payload.trackingIdentifier,
              }),
              signal,
            }),
        );
      } catch {
        return outcome(attempt, digest, { kind: "outcome-unknown", reason: "unprovable-response" });
      }
      if (response.status >= 200 && response.status < 300) {
        try {
          const after = await readDetail(execution, signal, payload);
          return after.kind === "detail" && after.matches
            ? reportApplied(attempt, digest, execution, signal)
            : outcome(attempt, digest, { kind: "outcome-unknown", reason: "unprovable-response" });
        } catch {
          return outcome(attempt, digest, { kind: "outcome-unknown", reason: "unprovable-response" });
        }
      }
      // The write was sent, so a throttle or session answer cannot prove it was not applied.
      if (response.status === 401 || response.status === 403 || response.status === 429 || response.status >= 500)
        return outcome(attempt, digest, { kind: "outcome-unknown", reason: "unprovable-response" });
      if (response.status === 400) {
        try {
          const after = await readDetail(execution, signal, payload);
          if (after.kind === "detail" && after.matches) return reportApplied(attempt, digest, execution, signal);
          if (after.kind === "detail")
            return outcome(attempt, digest, { kind: "rejected", reason: "provider-rejected" });
        } catch {
          // A duplicate may have been accepted before the response was observed; do not guess.
        }
        return outcome(attempt, digest, { kind: "outcome-unknown", reason: "unprovable-response" });
      }
      return outcome(attempt, digest, { kind: "rejected", reason: "provider-rejected" });
    },
  };
}
