import { createHash } from "node:crypto";
import { Hono } from "hono";
import { vi } from "vitest";
import { createInMemoryEventStore } from "@chase-sets/event-core/test-support";
import type { EventStore } from "@chase-sets/event-core/event-store";
import type { PgQueryable } from "@chase-sets/event-core-postgres";
import { ZERO_GLOBAL_POSITION, type EventStoreContext } from "@chase-sets/event-core/storage";
import type { ResolvedActor } from "@chase-sets/auth-context";
import { canonicalParticipantRequest, type ParticipantAction } from "../domain/participant-attempt";
import { evidenceActor, staffEvidenceActor } from "../domain/evidence-access-policy.test-support";
import { createSupportRequestRuntime } from "./runtime";
import { buildSupportApi, type SupportApiEnv } from "./http";
import type { SupportEvidenceAttachmentStorage } from "./attachments";
import type { SupportResponseType } from "../domain/common";
import type { ParticipantReceipt } from "../domain/participant-attempt";

export const buyer = evidenceActor("viewer", ["support.view", "support.manage"], true);
export const responseSeller = evidenceActor("viewer", ["support.view", "support.manage"], false, "acc_seller");
export const responseCases = [
  { responseType: "accept-return", resolutionType: "return-for-refund", flowType: "product-not-as-described" },
  { responseType: "offer-partial-refund", resolutionType: "partial-refund", flowType: "product-not-as-described" },
  { responseType: "offer-replacement", resolutionType: "replacement", flowType: "product-not-as-described" },
  { responseType: "provide-tracking", resolutionType: null, flowType: "product-not-received" },
  { responseType: "issue-refund", resolutionType: null, flowType: "product-not-received" },
  { responseType: "challenge-with-evidence", resolutionType: null, flowType: "product-not-as-described" },
  { responseType: "confirm-cancellation", resolutionType: null, flowType: "buyer-cancel-request" },
  { responseType: "confirm-cannot-fulfill", resolutionType: null, flowType: "seller-cannot-fulfill" },
  { responseType: "request-support-review", resolutionType: null, flowType: "product-not-as-described" },
] as const;
export async function responseFixture(responseType: SupportResponseType, summary: string) {
  const fixture = participantFixture();
  const scenario = responseCases.find((entry) => entry.responseType === responseType)!;
  const opener = scenario.flowType === "seller-cannot-fulfill" ? responseSeller : buyer;
  const opened = await fixture.runtime.openSupportRequest(
    { orderId: openBody.orderId, flowType: scenario.flowType, accountId: opener.accountId },
    actorContext(opener),
  );
  return {
    ...fixture,
    id: opened.supportRequestId,
    body: {
      responseType,
      summary,
      ...(responseType === "offer-partial-refund" ? { refundAmount: "6.00" } : {}),
    },
  };
}
export async function operationsResponseFixture(responseType: SupportResponseType, summary: string) {
  const fixture = await responseFixture(responseType, summary);
  const operator = staffEvidenceActor();
  fixture.setActor(operator);
  fixture.db.query.mockResolvedValue({ rows: [{ support_request_id: fixture.id, resolution: null }] } as never);
  return { ...fixture, operator };
}

export async function legacyCsatResolutionFixture() {
  const current = await responseFixture("confirm-cancellation", "Seller confirms cancellation.");
  const result = await current.executeParticipant(
    "record-response",
    current.body,
    current.id,
    attemptId,
    responseSeller,
  );
  const resolved = current.allEvents.find((event) => event.eventType === "support.support-request.resolved")!;
  const receiptEvent = current.allEvents.at(-1)!;
  const receipt = receiptEvent.payload as ParticipantReceipt;
  const sibling = {
    ...resolved,
    eventId: "evt_synthetic_legacy_csat" as never,
    eventType: "platform-operations.csat-outcome-fact.v1",
    payload: {
      factSchemaVersion: 1,
      outcomeCode: "support.request-resolved",
      sourceContext: "platform-operations",
      subjectAccountId: buyer.accountId,
      subjectKind: "buyer",
      subject: { entityType: "support-request", entityId: current.id },
      outcomeOccurredAt: (resolved.payload.resolution as { resolvedAt: string }).resolvedAt,
      idempotencyKey: `support-request:${current.id}:resolved`,
      correlationId: null,
    },
  };
  function stable(value: unknown): string {
    if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
    if (Array.isArray(value)) return `[${value.map(stable).join(",")}]`;
    const object = value as Record<string, unknown>;
    return `{${Object.keys(object)
      .filter((key) => object[key] !== undefined)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stable(object[key])}`)
      .join(",")}}`;
  }
  const facts = [...current.allEvents.slice(receipt.firstVersion - 1, -1), sibling];
  const historicalResult = { ...result, version: result.version + 1 };
  const history = [
    ...current.allEvents.slice(0, -1),
    sibling,
    {
      ...receiptEvent,
      payload: {
        ...receipt,
        result: historicalResult,
        factsHash: createHash("sha256")
          .update(stable(facts.map(({ eventType, payload }) => ({ eventType, payload }))))
          .digest("hex"),
      },
    },
  ];
  const memory = createInMemoryEventStore();
  for (const [index, event] of history.entries()) {
    await memory.eventStore.appendToStream({
      streamId: event.streamId,
      expectedVersion: index === 0 ? "no_stream" : index,
      context: {
        tenantId: event.tenantId,
        audit: { performedByUserId: event.performedByUserId, forAccountId: event.forAccountId },
      },
      events: [
        { eventId: event.eventId, eventType: event.eventType, payload: event.payload, metadata: event.metadata },
      ],
    });
  }
  const fixture = participantFixture(memory.eventStore);
  fixture.db.query.mockResolvedValue({
    rows: [
      {
        support_request_id: current.id,
        flow_type: "buyer-cancel-request",
        status: "resolved",
        responses: current.allEvents
          .filter((event) => event.eventType === "support.support-request.response-recorded")
          .map((event) => event.payload.response),
        offers: [],
        resolution: resolved.payload.resolution,
      },
    ],
  } as never);
  return { ...fixture, allEvents: memory.allEvents, id: current.id, body: current.body, result: historicalResult };
}
export const attemptId = "7163_attempt_0123456789abcdef";
export const openBody = { orderId: "ord_attempt", flowType: "product-not-received" };
export function requestHash(action: ParticipantAction, body: unknown) {
  return createHash("sha256").update(canonicalParticipantRequest(action, body)).digest("hex");
}
export function actorContext(actor: ResolvedActor): EventStoreContext {
  return {
    tenantId: actor.tenantId as never,
    audit: { forAccountId: actor.accountId as never, performedByUserId: actor.userId as never },
  };
}
export function participantFixture(store?: EventStore, database?: PgQueryable) {
  const memory = createInMemoryEventStore();
  const eventStore = store ?? memory.eventStore;
  let actor: ResolvedActor | null = buyer;
  const storage = {
    putPrivate: vi.fn<SupportEvidenceAttachmentStorage["putPrivate"]>(),
    readPrivate: vi.fn<SupportEvidenceAttachmentStorage["readPrivate"]>(),
    verifyPrivate: vi.fn<SupportEvidenceAttachmentStorage["verifyPrivate"]>(),
  } satisfies SupportEvidenceAttachmentStorage;
  const db = {
    query: vi.fn(async (sql: string) => ({
      rows: sql.includes("FROM support_order_sources")
        ? [
            {
              order_id: openBody.orderId,
              buyer_account_id: buyer.accountId,
              seller_account_id: "acc_seller",
              status: "shipped",
              total_amount: "24.00",
              delivered_at: null,
              return_context: [],
              affected_line_amounts: [
                { lineId: "line_a", amount: "12.00", currencyCode: "usd" },
                { lineId: "line_b", amount: "12.00", currencyCode: "usd" },
              ],
            },
          ]
        : sql.includes("AS delivery_unknown")
          ? [{ last_delivered_at: null, delivery_unknown: false }]
          : [],
    })),
  };
  const runtime = createSupportRequestRuntime({
    eventStore,
    db: database ?? (db as never),
    attachmentStorage: storage,
    now: () => "2026-10-12T12:00:00.000Z",
    checkpointStore: { loadCheckpoint: async () => ZERO_GLOBAL_POSITION, saveCheckpoint: async () => {} },
  });
  const app = new Hono<SupportApiEnv>();
  app.use("*", async (c, next) => {
    c.set("actor", actor);
    if (actor) c.set("context", actorContext(actor));
    await next();
  });
  app.route("/", buildSupportApi(runtime));
  const executeParticipant = async (
    actionKind: ParticipantAction,
    body: unknown,
    targetId?: string,
    key = attemptId,
    asActor = buyer,
  ) =>
    runtime.executeParticipantAttempt(
      {
        actionKind,
        body,
        accountId: asActor.accountId,
        actor: asActor,
        targetId,
        attempt: { attemptId: key, requestHash: requestHash(actionKind, body) },
      },
      actorContext(asActor),
    );
  const requestOpen = (body: unknown, key = attemptId) =>
    app.request("/support-requests", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "Idempotency-Key": key,
        "X-Support-Request-Hash": requestHash("open-support-request", body),
      },
      body: JSON.stringify(body),
    });
  const lookup = (actionKind: ParticipantAction, body: unknown, targetId?: string, key = attemptId, asActor = buyer) =>
    runtime.getParticipantAttempt({
      actionKind,
      accountId: asActor.accountId,
      tenantId: asActor.tenantId,
      targetId,
      attempt: { attemptId: key, requestHash: requestHash(actionKind, body) },
    });
  return {
    ...memory,
    eventStore,
    runtime,
    app,
    executeParticipant,
    requestOpen,
    lookup,
    storage,
    db,
    setActor: (value: ResolvedActor | null) => {
      actor = value;
    },
  };
}
