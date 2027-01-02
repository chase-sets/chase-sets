import { createInMemoryEventStore } from "@chase-sets/event-core/test-support";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import { storeThatLosesAnswers } from "@chase-sets/platform-runtime/commit-outcome-test-support";
import { errorHandler } from "@chase-sets/platform-runtime/error-handler";
import type { ResolvedActor } from "@chase-sets/platform-runtime/auth";
import { Hono } from "hono";
import { describe, expect, it, vi } from "vitest";
import type { FulfillmentApiEnv } from "../../../api";
import { RETURN_INTAKE_EVIDENCE_RETENTION_DAYS, type ReturnIntakeEvidenceAttachment } from "../domain/facility-intake";
import { createFulfillmentReturnIntakeMcpHandlers } from "./mcp";
import { createReturnIntakeRoutes } from "./route";
import { createFulfillmentReturnShipmentRuntime, returnShipmentStreamId } from "./runtime";

const HOUR_MS = 3_600_000;
const COMPLETED = "fulfillment.return-shipment.facility-intake-completed.v1";
const DUPLICATE = "fulfillment.return-shipment.duplicate-intake-scan-observed.v1";
const RECORDED = "fulfillment.unidentified-return-package.recorded.v1";
const PACKAGE = "urp_01JZ6DKP7S7Z4AZ5N5E6K7M8N9";

const operator = {
  sessionId: "ses_1",
  tenantId: "tnt_1",
  userId: "usr_operator",
  accountId: "acc_platform",
  membershipId: "mbr_1",
  roleKey: "platform-admin",
  permissions: ["return-intake.view", "return-intake.manage"],
} satisfies ResolvedActor;
const context: EventStoreContext = {
  tenantId: "tnt_1" as never,
  audit: { performedByUserId: "usr_operator" as never, forAccountId: "acc_platform" as never },
};
const address = {
  name: "Buyer",
  line1: "2 Market St",
  city: "Chicago",
  state: "IL",
  postalCode: "60601",
  country: "US",
};

/** A time as the station's form sends it: to the minute. */
const typed = (ms: number) => `${new Date(ms).toISOString().slice(0, 16)}:00Z`;

/** The real routes, tools, aggregates and photo storage, over an in-memory event store and object store. */
async function station() {
  const memory = createInMemoryEventStore();
  const { readAllEvents } = memory;
  const { eventStore, loseNextAnswer } = storeThatLosesAnswers(memory.eventStore);
  const objects = new Map<string, { body: Uint8Array; contentType: string }>();
  const services = createFulfillmentReturnShipmentRuntime({
    eventStore,
    unidentifiedPackageEventStore: eventStore,
    db: {
      query: async (sql: string) => ({
        rows: sql.includes("facility_id = $2") ? [{ return_shipment_id: "rsh_01", remedy_id: "rmd_01" }] : [],
      }),
    } as never,
    evidenceCanonicalizer: {
      canonicalize: async ({ body, declaredContentType }) => ({
        kind: "canonical",
        image: { body, contentType: declaredContentType },
      }),
    },
    evidenceStorage: {
      putObject: async ({ key, body, contentType }: { key: string; body: Uint8Array; contentType: string }) => {
        objects.set(key, { body, contentType });
        return { key };
      },
      getObject: async (key: string) => objects.get(key) ?? null,
      deleteObjects: async () => undefined,
    } as never,
  });
  await services.commandHandler({
    streamId: returnShipmentStreamId("rsh_01"),
    context,
    command: {
      type: "RequestReturnShipment",
      returnShipmentId: "rsh_01" as never,
      remedyId: "rmd_01" as never,
      supportRequestId: "sup_01" as never,
      orderId: "ord_01" as never,
      outboundShipmentId: "shp_01" as never,
      affectedOrderLineIds: ["oli_01"],
      returnDirective: "return-to-platform",
      shipFromSnapshot: address,
      destinationSnapshot: {
        destinationType: "platform-facility",
        facilityId: "fac_east",
        configVersion: "v1",
        selectionPolicyVersion: "facility-selection-v1",
        displayName: "Returns East",
        displayInstructions: "Include the packing slip.",
        postalAddress: { ...address, name: "Returns East" },
        region: "us-east",
        selectedAt: "2026-06-01T00:00:00.000Z",
      },
      packageRequirements: { weightOunces: 10, lengthInches: 9, widthInches: 6, heightInches: 2 },
      costPayer: "platform",
      costAllocationReference: null,
      shipByDeadlineAt: "2026-06-10T00:00:00.000Z",
      returnByDeadlineAt: "2026-06-20T00:00:00.000Z",
      metadata: {
        correlationRemedyId: "rmd_01" as never,
        causationId: null,
        idempotencyKey: "request",
        policyVersion: "return-policy-v1",
      },
      requestedAt: "2026-06-01T00:00:00.000Z",
    },
  });

  const app = new Hono<FulfillmentApiEnv>();
  app.use("*", async (c, next) => {
    c.set("actor", operator);
    c.set("context", context);
    await next();
  });
  app.route("/", createReturnIntakeRoutes(services));
  app.onError(errorHandler);
  const tools = createFulfillmentReturnIntakeMcpHandlers(services).toolHandlers;

  const post = async (path: string, body: Record<string, unknown>) => {
    const response = await app.request(path, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ facilityId: "fac_east", ...body }),
    });
    const answer = (await response.json()) as Record<string, unknown> & { error?: { message: string } };
    if (answer.error) throw new Error(answer.error.message);
    return answer;
  };
  const call = async (name: string, body: Record<string, unknown>) =>
    (await tools[`fulfillment.${name}`]!({
      actor: operator,
      tool: null as never,
      arguments: { facilityId: "fac_east", ...body },
      request: new Request("https://api.test/mcp"),
      protocol: { protocolVersion: "2025-06-18", stateless: false, clientInfo: null, clientCapabilities: null },
    })) as Record<string, unknown>;

  return {
    loseNextAnswer,
    async photo(): Promise<ReturnIntakeEvidenceAttachment> {
      const form = new FormData();
      form.set("facilityId", "fac_east");
      form.set("evidence", new File([new Uint8Array([0xff, 0xd8, 0xff, 0x01])], "front.jpg", { type: "image/jpeg" }));
      const response = await app.request("/evidence", { method: "POST", body: form });
      expect(response.status).toBe(201);
      return ((await response.json()) as { attachment: ReturnIntakeEvidenceAttachment }).attachment;
    },
    events: (type: string) =>
      readAllEvents()
        .filter((event) => event.eventType === type)
        .map((event) => event.payload as Record<string, unknown>),
    route: {
      complete: (body: Record<string, unknown>) => post("/rsh_01/complete", body),
      correct: (body: Record<string, unknown>) => post("/rsh_01/corrections", body),
      unidentified: (body: Record<string, unknown>) =>
        post("/unidentified", { unidentifiedPackageId: PACKAGE, ...body }),
    },
    tool: {
      complete: (body: Record<string, unknown>) =>
        call("complete-return-intake", { returnShipmentId: "rsh_01", ...body }),
      correct: (body: Record<string, unknown>) =>
        call("correct-return-intake", { returnShipmentId: "rsh_01", ...body }),
      unidentified: (body: Record<string, unknown>) =>
        call("record-unidentified-return-package", { unidentifiedPackageId: PACKAGE, ...body }),
    },
  };
}

function receipt(receivedAt: string, photo: ReturnIntakeEvidenceAttachment) {
  return {
    stationId: "dock-2",
    receivedAt,
    packageCondition: "intact",
    sealCondition: "intact",
    measuredWeightOunces: 6.5,
    evidence: [photo],
    custodyIdentifier: "CUST-1",
  };
}

function intake(receivedAt: string, photo: ReturnIntakeEvidenceAttachment) {
  return {
    ...receipt(receivedAt, photo),
    discrepancies: [
      {
        type: "expected",
        expectedItemReference: null,
        observedItemReference: null,
        quantity: 1,
        notes: null,
        evidenceAttachmentIds: [photo.attachmentId],
        owner: "Fulfillment",
        nextAction: "Complete custody handoff",
      },
    ],
    disposition: "completed",
    idempotencyKey: "rii_01",
  };
}

function unidentified(receivedAt: string, photo: ReturnIntakeEvidenceAttachment) {
  return { ...receipt(receivedAt, photo), notes: "No label", owner: "Fulfillment", nextAction: "Identify package" };
}

function uploadedAt(photo: ReturnIntakeEvidenceAttachment, ms: number): ReturnIntakeEvidenceAttachment {
  return {
    ...photo,
    uploadedAt: new Date(ms).toISOString(),
    retentionUntil: new Date(ms + RETURN_INTAKE_EVIDENCE_RETENTION_DAYS * 24 * HOUR_MS).toISOString(),
  };
}

describe("an unidentified package sent twice", () => {
  it("is recorded once when both sends arrive together", async () => {
    const at = await station();
    const receivedAt = typed(Date.now());
    const sent = unidentified(receivedAt, await at.photo());

    const answers = await Promise.all([at.route.unidentified(sent), at.route.unidentified(sent)]);
    expect(answers).toEqual([
      { unidentifiedPackageId: PACKAGE, version: 1 },
      { unidentifiedPackageId: PACKAGE, version: 1 },
    ]);
    expect(at.events(RECORDED)).toHaveLength(1);
  });

  it("needs no photos again, and never repeats the first custody identifier", async () => {
    const at = await station();
    const photo = await at.photo();
    const sent = unidentified(typed(Date.now()), photo);
    await at.route.unidentified(sent);

    await expect(at.route.unidentified({ ...sent, evidence: [] })).resolves.toEqual({
      unidentifiedPackageId: PACKAGE,
      version: 1,
    });
    const other = at.route.unidentified({ ...sent, evidence: [], custodyIdentifier: "CUST-2" });
    await expect(other).rejects.toThrow("already recorded a different package");
    await expect(other).rejects.not.toThrow("CUST-1");
    expect(at.events(RECORDED)).toEqual([expect.objectContaining({ evidence: [photo], custodyIdentifier: "CUST-1" })]);
  });
});

describe("a receipt whose save got no answer", () => {
  it.each(["complete", "unidentified"] as const)("is stored once and not called a conflict: %s", async (kind) => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const at = await station();
      const photo = await at.photo();
      const receivedAt = typed(Date.now());
      at.loseNextAnswer("stored");
      const sent =
        kind === "complete"
          ? at.route.complete(intake(receivedAt, photo))
          : at.route.unidentified(unidentified(receivedAt, photo));

      await expect(sent).rejects.toThrow("Internal server error.");
      expect(at.events(kind === "complete" ? COMPLETED : RECORDED)).toHaveLength(1);
      expect(at.events(DUPLICATE)).toEqual([]);
    } finally {
      log.mockRestore();
    }
  });
});

describe.each(["route", "tool"] as const)("return intake times through the %s", (via) => {
  it.each([
    ["this minute", 0],
    ["two days ago, before an outage", 48 * HOUR_MS],
  ])("accepts a photo uploaded with an intake received %s", async (_when, ago) => {
    const at = await station();
    const receivedAt = typed(Date.now() - ago);
    const photo = await at.photo();

    await expect(at[via].complete(intake(receivedAt, photo))).resolves.toMatchObject({ duplicate: false });
    expect(at.events(COMPLETED)).toEqual([
      expect.objectContaining({ intake: expect.objectContaining({ receivedAt, evidence: [photo] }) }),
    ]);

    await at[via].correct({ correctionId: "ric_01", reason: "Label reprinted", custodyIdentifier: "CUST-2" });
    expect(at.events("fulfillment.return-shipment.facility-intake-corrected.v1")).toHaveLength(1);
  });

  it.each([
    ["this minute", 0],
    ["two days ago, before an outage", 48 * HOUR_MS],
  ])("accepts a photo uploaded with an unidentified package received %s", async (_when, ago) => {
    const at = await station();
    const receivedAt = typed(Date.now() - ago);
    const photo = await at.photo();

    await at[via].unidentified(unidentified(receivedAt, photo));
    expect(at.events(RECORDED)).toEqual([expect.objectContaining({ receivedAt, evidence: [photo] })]);
  });

  it("refuses a photo uploaded after the intake or the record was completed", async () => {
    const at = await station();
    const photo = uploadedAt(await at.photo(), Date.now() + HOUR_MS);
    // Even a receipt time later than the photo does not let it in.
    const receivedAt = typed(Date.now() + 2 * HOUR_MS);

    await expect(at[via].complete(intake(receivedAt, photo))).rejects.toThrow("after intake completion");
    await expect(at[via].unidentified(unidentified(receivedAt, photo))).rejects.toThrow("after intake completion");
    expect([...at.events(COMPLETED), ...at.events(RECORDED)]).toEqual([]);
  });

  it("does not add a later photo to a completed intake or a recorded package", async () => {
    const at = await station();
    const receivedAt = typed(Date.now());
    const [first, later] = [await at.photo(), await at.photo()];
    await at[via].complete(intake(receivedAt, first));
    await at[via].unidentified(unidentified(receivedAt, first));

    await expect(at[via].complete(intake(receivedAt, later))).resolves.toMatchObject({
      duplicate: true,
      intake: { evidence: [first] },
    });
    await at[via].unidentified(unidentified(receivedAt, later));
    expect(at.events(DUPLICATE)).toHaveLength(1);
    expect(at.events(COMPLETED)).toHaveLength(1);
    expect(at.events(RECORDED)).toEqual([expect.objectContaining({ evidence: [first] })]);
  });
});
