import {
  shipWithoutTrackingOperationKind,
  type ClaimedShipWithoutTrackingOutcome,
  type ShipWithoutTrackingPayload,
} from "../../outbound-sync/domain/tracking-writeback-codec";
import {
  browserPayloadDigest,
  refuse,
  type ConnectorExecutor,
  type ExecutorResult,
  type OperationUnit,
} from "./operation-protocol";
import type { TrackingWriteBackExecution } from "./tcgplayer-tracking-writeback-executor";
import { createShippedMessageDelivery, type ShippedMessagePorts } from "./tcgplayer-shipped-message";

type Attempt = Extract<OperationUnit["members"][number], { operationKind: typeof shipWithoutTrackingOperationKind }>;
type Ports = ShippedMessagePorts &
  Readonly<{
    clock: Readonly<{ now(): number }>;
    providerOrigin: string;
  }>;

const dispatchDeadlineMs = 120_000;
const leaseMarginMs = 30_000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

type Detail = Readonly<{ shipped: boolean; hasTracking: boolean; verified: boolean }>;

function parseDetail(value: unknown): Detail | undefined {
  if (!isRecord(value) || !Array.isArray(value.trackingNumbers)) return undefined;
  const status = typeof value.orderStatus === "string" ? value.orderStatus : value.status;
  if (typeof status !== "string") return undefined;
  const rows = value.trackingNumbers;
  const hasTracking = rows.length > 0;
  const verified =
    status.startsWith("Shipped") &&
    rows.some(
      (row) =>
        isRecord(row) &&
        typeof row.carrier === "string" &&
        row.carrier.toUpperCase() === "UNKNOWN" &&
        typeof row.status === "string" &&
        row.status.toUpperCase() === "NO TRACKING NUMBER",
    );
  return { shipped: status.startsWith("Shipped"), hasTracking, verified };
}

function outcome(
  attempt: Attempt,
  payloadDigest: string,
  value: ClaimedShipWithoutTrackingOutcome["outcome"],
): ExecutorResult {
  return {
    outcomes: [
      {
        operationKind: shipWithoutTrackingOperationKind,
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

function detailUrl(origin: string, orderReference: string) {
  return `${origin}/orders/${encodeURIComponent(orderReference)}?api-version=2.0`;
}

function shipWithoutTrackingUrl(origin: string, orderReference: string) {
  return `${origin}/orders/${encodeURIComponent(orderReference)}/ship-no-tracking?api-version=2.0`;
}

export function createTcgplayerShipWithoutTrackingExecutor(ports: Ports): ConnectorExecutor {
  const origin = ports.providerOrigin;
  const member = (unit: OperationUnit): Attempt => {
    const [attempt] = unit.members;
    if (unit.members.length !== 1 || attempt?.operationKind !== shipWithoutTrackingOperationKind) refuse();
    return attempt;
  };
  const readDetail = async (
    execution: TrackingWriteBackExecution,
    signal: AbortSignal,
    payload: ShipWithoutTrackingPayload,
  ) => {
    const response = await execution.detail(
      () =>
        new Request(detailUrl(origin, payload.externalOrderReference), {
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
    const detail = parseDetail(body);
    return detail
      ? { kind: "detail" as const, ...detail }
      : { kind: "unavailable" as const, reason: "detail-unavailable" as const };
  };

  const deliverMessage = createShippedMessageDelivery(ports);
  /** The buyer hears only about a letter TCGplayer shows as shipped without tracking, never one shipped another way. */
  const reportApplied = async (
    attempt: Attempt,
    digest: string,
    execution: TrackingWriteBackExecution,
    signal: AbortSignal,
    verified: boolean,
  ): Promise<ExecutorResult> => {
    const { payload } = attempt;
    if (payload.version === 1) return outcome(attempt, digest, { kind: "applied", message: "disabled" });
    const message =
      payload.shippedMessage && !verified ? "message-not-sent" : await deliverMessage(payload, execution, signal);
    return outcome(attempt, digest, { kind: "applied", message });
  };

  return {
    key: shipWithoutTrackingOperationKind,
    accepts: [[shipWithoutTrackingOperationKind, "ship-without-tracking"]],
    unit: "operation",
    dispatchDeadlineMs,
    async prepare(unit) {
      const attempt = member(unit);
      const payload = attempt.payload;
      try {
        if (
          payload.connectionId !== attempt.connectionId ||
          (await browserPayloadDigest(payload)) !== attempt.payloadDigest ||
          Date.parse(attempt.leaseExpiresAt) <= ports.clock.now() + dispatchDeadlineMs + leaseMarginMs
        )
          throw new Error("ship-without-tracking-not-ready");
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
      if (before.kind === "detail" && (before.shipped || before.hasTracking))
        return reportApplied(attempt, digest, execution, signal, before.verified);
      if (before.kind !== "detail") return outcome(attempt, digest, { kind: "not-attempted", reason: before.reason });

      let response: Response;
      try {
        response = await execution.write(
          () =>
            new Request(shipWithoutTrackingUrl(origin, payload.externalOrderReference), {
              method: "POST",
              credentials: "include",
              redirect: "error",
              signal,
            }),
        );
      } catch {
        return outcome(attempt, digest, { kind: "outcome-unknown", reason: "unprovable-response" });
      }
      if (response.status >= 200 && response.status < 300) {
        try {
          const after = await readDetail(execution, signal, payload);
          return after.kind === "detail" && after.verified
            ? reportApplied(attempt, digest, execution, signal, true)
            : outcome(attempt, digest, { kind: "outcome-unknown", reason: "unprovable-response" });
        } catch {
          return outcome(attempt, digest, { kind: "outcome-unknown", reason: "unprovable-response" });
        }
      }
      if (response.status === 400) {
        try {
          const after = await readDetail(execution, signal, payload);
          if (after.kind === "detail" && (after.shipped || after.hasTracking))
            return reportApplied(attempt, digest, execution, signal, after.verified);
          if (after.kind === "detail")
            return outcome(attempt, digest, { kind: "rejected", reason: "provider-rejected" });
        } catch {
          // A response after the write cannot prove that no duplicate was appended.
        }
        return outcome(attempt, digest, { kind: "outcome-unknown", reason: "unprovable-response" });
      }
      return outcome(attempt, digest, { kind: "outcome-unknown", reason: "unprovable-response" });
    },
  };
}
