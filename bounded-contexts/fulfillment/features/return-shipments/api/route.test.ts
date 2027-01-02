import { ROLE_PERMISSIONS, resolveRolePermissions } from "@chase-sets/auth-context";
import { Hono } from "hono";
import { describe, expect, it, vi } from "vitest";
import { errorHandler } from "@chase-sets/platform-runtime/error-handler";
import { lostCommitAnswer } from "@chase-sets/platform-runtime/commit-outcome-test-support";
import { unhandledVariantMessage } from "@chase-sets/primitives/unhandled-variant";
import type { FulfillmentApiEnv } from "../../../api";
import { assertNever, FulfillmentDomainError } from "../domain/common";
import { ReturnIntakeEvidenceError } from "./evidence";
import { createReturnIntakeRoutes } from "./route";
import type { FulfillmentReturnShipmentServices } from "./runtime";

function services(overrides: Record<string, unknown> = {}): FulfillmentReturnShipmentServices {
  return {
    listFacilityIntakeQueue: vi.fn(async () => []),
    listUnidentifiedPackages: vi.fn(async () => []),
    getIntakeMetrics: vi.fn(async () => ({ delivered_not_intaken_count: 0 })),
    resolveForIntake: vi.fn(async () => ({ outcome: "not-found" })),
    getReturnShipmentVersion: vi.fn(async () => 1),
    getEvidenceReference: vi.fn(async () => null),
    getEvidence: vi.fn(async () => null),
    verifyEvidence: vi.fn(async () => undefined),
    getUnidentifiedPackage: vi.fn(async () => null),
    unidentifiedPackageCommandHandler: vi.fn(async () => {
      throw new FulfillmentDomainError("Station is required.");
    }),
    ...overrides,
  } as unknown as FulfillmentReturnShipmentServices;
}

function appWithActor(
  service: ReturnType<typeof services>,
  permissions: readonly string[],
  roleKey = "platform-admin",
) {
  const app = new Hono<FulfillmentApiEnv>();
  app.use("*", async (c, next) => {
    c.set("actor", {
      sessionId: "ses_1",
      tenantId: "tnt_1",
      userId: "usr_operator",
      accountId: "acc_platform",
      membershipId: "mbr_1",
      roleKey,
      permissions,
    });
    c.set("context", {
      tenantId: "tnt_1" as never,
      audit: { performedByUserId: "usr_operator" as never, forAccountId: "acc_platform" as never },
    });
    await next();
  });
  app.route("/operations/return-intake", createReturnIntakeRoutes(service));
  app.onError(errorHandler);
  return app;
}

describe("return intake API authorization", () => {
  it("rejects an operator without the dedicated permission", async () => {
    const response = await appWithActor(services(), ["fulfillment.manage"]).request(
      "/operations/return-intake?facilityId=fac_east",
    );
    expect(response.status).toBe(403);
  });

  const accountRoles = Object.keys(ROLE_PERMISSIONS).filter((role) => role !== "platform-admin");
  const routes = [
    ["GET", "?facilityId=fac_east"],
    ["GET", "/resolve?facilityId=fac_east&identifier=rsh_1"],
    ["GET", "/evidence/att_1?facilityId=fac_east"],
    ["POST", "/evidence"],
    ["POST", "/rsh_1/complete"],
    ["POST", "/rsh_1/corrections"],
    ["POST", "/unidentified"],
    ["POST", "/unidentified/urp_1/reconcile"],
  ] as const;

  it("lists every return intake route in the authorization cases", () => {
    const served = createReturnIntakeRoutes(services()).routes.map(({ method, path }) => `${method} ${path}`);
    expect([...new Set(served)].sort()).toEqual([
      "GET /",
      "GET /evidence/:attachmentId",
      "GET /resolve",
      "POST /:returnShipmentId/complete",
      "POST /:returnShipmentId/corrections",
      "POST /evidence",
      "POST /unidentified",
      "POST /unidentified/:unidentifiedPackageId/reconcile",
    ]);
    expect(routes).toHaveLength(8);
  });

  it.each(accountRoles.flatMap((role) => routes.map(([method, path]) => [role, method, path] as const)))(
    "refuses a member with the %s role: %s %s",
    async (role, method, path) => {
      const service = services();
      const response = await appWithActor(service, resolveRolePermissions(role), role).request(
        `/operations/return-intake${path}`,
        method === "POST"
          ? {
              method,
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ facilityId: "fac_east" }),
            }
          : { method },
      );
      expect(response.status).toBe(403);
      await expect(response.json()).resolves.toMatchObject({ error: { code: "authorization_forbidden" } });
      for (const call of Object.values(service)) expect(call).not.toHaveBeenCalled();
    },
  );

  it.each(routes)("lets a platform admin past the access check: %s %s", async (method, path) => {
    const response = await appWithActor(services(), resolveRolePermissions("platform-admin")).request(
      `/operations/return-intake${path}`,
      method === "POST"
        ? { method, headers: { "content-type": "application/json" }, body: JSON.stringify({ facilityId: "fac_east" }) }
        : { method },
    );
    expect([200, 400, 404]).toContain(response.status);
  });

  it("scopes queue reads to the requested facility", async () => {
    const service = services();
    const response = await appWithActor(service, ["return-intake.view"]).request(
      "/operations/return-intake?facilityId=fac_east",
    );
    expect(response.status).toBe(200);
    expect(service.listFacilityIntakeQueue).toHaveBeenCalledWith("fac_east");
    expect(service.listUnidentifiedPackages).toHaveBeenCalledWith("fac_east");
  });

  it("does not mutate a Return Shipment expected at another facility", async () => {
    const completeFacilityIntake = vi.fn();
    const service = services({ completeFacilityIntake });
    const response = await appWithActor(service, ["return-intake.manage"]).request(
      "/operations/return-intake/rsh_1/complete",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ facilityId: "fac_west" }),
      },
    );
    expect(response.status).toBe(404);
    expect(completeFacilityIntake).not.toHaveBeenCalled();
  });

  const expected = {
    outcome: "resolved",
    shipment: { return_shipment_id: "rsh_1", remedy_id: "rmd_1" },
  };
  const post = (service: ReturnType<typeof services>, action: string, body: Record<string, unknown>) =>
    appWithActor(service, ["return-intake.manage"]).request(`/operations/return-intake/rsh_1/${action}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ facilityId: "fac_east", ...body }),
    });

  it.each([
    ["missing", undefined, "The idempotency key is required."],
    ["over 200 characters", "k".repeat(201), "The idempotency key must be 200 characters or fewer."],
    ["not storable", "rii\u0000_1", "The idempotency key contains characters that cannot be used."],
  ])("refuses an intake whose key is %s", async (_name, idempotencyKey, message) => {
    const completeFacilityIntake = vi.fn();
    const service = services({ completeFacilityIntake, resolveForIntake: vi.fn(async () => expected) });
    const response = await post(service, "complete", { idempotencyKey });
    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({ error: { code: "validation_failed", message } });
    expect(service.verifyEvidence).not.toHaveBeenCalled();
    expect(completeFacilityIntake).not.toHaveBeenCalled();
  });

  it("passes the key of an intake form on as it was sent", async () => {
    const completeFacilityIntake = vi.fn(async () => ({ version: 4, state: { facilityIntake: {} }, newEvents: [] }));
    const service = services({ completeFacilityIntake, resolveForIntake: vi.fn(async () => expected) });
    const idempotencyKey = "rii_01JZ6DKP7S7Z4AZ5N5E6K7M8N9";
    expect((await post(service, "complete", { idempotencyKey })).status).toBe(200);
    expect(completeFacilityIntake).toHaveBeenCalledWith(
      expect.objectContaining({
        command: expect.objectContaining({
          intake: expect.objectContaining({ idempotencyKey }),
          metadata: expect.objectContaining({ idempotencyKey }),
        }),
      }),
    );
  });

  it("limits a correction id the caller sends and makes one when there is none", async () => {
    const commandHandler = vi.fn(async (_input: unknown) => ({ version: 5 }));
    const service = services({
      commandHandler,
      streamIdFor: vi.fn((id: string) => `fulfillment.return-shipment-${id}`),
      resolveForIntake: vi.fn(async () => expected),
    });
    const refused = await post(service, "corrections", { reason: "Wrong owner", correctionId: "k".repeat(201) });
    expect(refused.status).toBe(400);
    await expect(refused.json()).resolves.toEqual({
      error: { code: "validation_failed", message: "The correction id must be 200 characters or fewer." },
    });
    expect(commandHandler).not.toHaveBeenCalled();

    expect((await post(service, "corrections", { reason: "Wrong owner" })).status).toBe(200);
    expect(commandHandler).toHaveBeenCalledWith(
      expect.objectContaining({
        command: expect.objectContaining({
          metadata: expect.objectContaining({ idempotencyKey: expect.stringMatching(/^ric_/) }),
        }),
      }),
    );
  });

  const record = (service: ReturnType<typeof services>, body: Record<string, unknown>) =>
    appWithActor(service, ["return-intake.manage"]).request("/operations/return-intake/unidentified", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ facilityId: "fac_east", ...body }),
    });

  it.each([
    ["empty", ""],
    ["another kind of id", "rsh_01JZ6DKP7S7Z4AZ5N5E6K7M8N9"],
    ["not a ULID", "urp_1"],
    ["a path", "urp_/../x"],
    ["in lower case", "urp_01jz6dkp7s7z4az5n5e6k7m8n9"],
    ["not text", { id: "urp_01JZ6DKP7S7Z4AZ5N5E6K7M8N9" }],
  ])("refuses an unidentified package whose id is %s", async (_name, unidentifiedPackageId) => {
    const unidentifiedPackageCommandHandler = vi.fn();
    const service = services({ unidentifiedPackageCommandHandler });
    const response = await record(service, { unidentifiedPackageId });
    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({
      error: { code: "validation_failed", message: "The unidentified package id is not valid." },
    });
    expect(service.verifyEvidence).not.toHaveBeenCalled();
    expect(unidentifiedPackageCommandHandler).not.toHaveBeenCalled();
  });

  it("keeps the id a form gives its package and makes one when there is none", async () => {
    const service = services({ unidentifiedPackageCommandHandler: vi.fn(async () => ({ version: 1 })) });
    const unidentifiedPackageId = "urp_01JZ6DKP7S7Z4AZ5N5E6K7M8N9";
    const named = await record(service, { unidentifiedPackageId });
    expect(named.status).toBe(201);
    await expect(named.json()).resolves.toEqual({ unidentifiedPackageId, version: 1 });
    for (const none of [undefined, null]) {
      const made = await record(service, { unidentifiedPackageId: none });
      expect(made.status).toBe(201);
      await expect(made.json()).resolves.toMatchObject({
        unidentifiedPackageId: expect.stringMatching(/^urp_[0-9A-Z]{26}$/),
      });
    }
  });

  const reconcile = (service: ReturnType<typeof services>) =>
    appWithActor(service, ["return-intake.manage"]).request("/operations/return-intake/unidentified/urp_1/reconcile", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ returnShipmentId: "rsh_1", reason: "Label found" }),
    });

  it("tells a return that cannot be matched from a package that changed meanwhile", async () => {
    const found = { getUnidentifiedPackage: vi.fn(async () => ({ facility_id: "fac_east" })) };
    const elsewhere = await reconcile(services(found));
    expect(elsewhere.status).toBe(409);
    await expect(elsewhere.json()).resolves.toEqual({
      error: { code: "reconciliation_conflict", message: "Return shipment is not expected at this facility." },
    });

    const refusing = (error: Error) =>
      reconcile(
        services({
          ...found,
          resolveForIntake: vi.fn(async () => expected),
          unidentifiedPackageCommandHandler: vi.fn(async () => Promise.reject(error)),
        }),
      );
    const matched = await refusing(
      new FulfillmentDomainError("Package is already reconciled to another return shipment."),
    );
    expect(matched.status).toBe(409);
    await expect(matched.json()).resolves.toEqual({
      error: {
        code: "reconciliation_conflict",
        message: "Package is already reconciled to another return shipment.",
      },
    });

    const changed = await refusing(Object.assign(new Error("Expected version 1."), { code: "concurrency_conflict" }));
    expect(changed.status).toBe(409);
    await expect(changed.json()).resolves.toMatchObject({ error: { code: "stale_intake" } });

    const unknown = await refusing(await lostCommitAnswer());
    expect(unknown.status).toBe(500);
    await expect(unknown.json()).resolves.toMatchObject({ error: { code: "internal_error" } });

    const failed = await refusing(new Error("connection terminated"));
    expect(failed.status).toBe(500);
    await expect(failed.text()).resolves.not.toContain("connection terminated");
  });

  const photo = () => {
    const body = new FormData();
    body.set("facilityId", "fac_east");
    body.set("evidence", new File([new Uint8Array([0xff, 0xd8, 0xff])], "front.jpg", { type: "image/jpeg" }));
    return body;
  };
  const upload = (service: ReturnType<typeof services>, body: BodyInit) =>
    appWithActor(service, ["return-intake.manage"]).request("/operations/return-intake/evidence", {
      method: "POST",
      body,
    });
  const steps = {
    complete: (error: Error) =>
      post(
        services({
          resolveForIntake: vi.fn(async () => expected),
          completeFacilityIntake: vi.fn(async () => Promise.reject(error)),
        }),
        "complete",
        { idempotencyKey: "rii_01JZ6DKP7S7Z4AZ5N5E6K7M8N9" },
      ),
    corrections: (error: Error) =>
      post(
        services({
          streamIdFor: vi.fn((id: string) => id),
          resolveForIntake: vi.fn(async () => expected),
          commandHandler: vi.fn(async () => Promise.reject(error)),
        }),
        "corrections",
        { reason: "Wrong owner" },
      ),
    unidentified: (error: Error) =>
      record(services({ unidentifiedPackageCommandHandler: vi.fn(async () => Promise.reject(error)) }), {}),
    evidence: (error: Error) => upload(services({ uploadEvidence: vi.fn(async () => Promise.reject(error)) }), photo()),
  };

  it.each([
    ["complete", "intake_failed"],
    ["corrections", "correction_failed"],
    ["unidentified", "unidentified_package_failed"],
    ["evidence", "evidence_upload_failed"],
  ] as const)("tells a refusal of %s apart from a failure", async (step, code) => {
    const refused = await steps[step](new FulfillmentDomainError("Station is required."));
    expect(refused.status).toBe(400);
    await expect(refused.json()).resolves.toEqual({ error: { code, message: "Station is required." } });

    for (const error of [
      new Error('canceling statement on "fulfillment_return_shipments"'),
      Object.assign(new Error("duplicate key value"), { code: "23505" }),
      new FulfillmentDomainError(unhandledVariantMessage({ type: "fulfillment.return-shipment.repainted.v1" })),
    ]) {
      const failed = await steps[step](error);
      expect(failed.status).toBe(500);
      await expect(failed.json()).resolves.toMatchObject({ error: { code: "internal_error" } });
    }
  });

  it("answers a return whose history this release cannot read as a failure", async () => {
    const response = await appWithActor(
      services({
        resolveForIntake: vi.fn(async () => expected),
        getReturnShipmentVersion: vi.fn(async () =>
          assertNever({ type: "fulfillment.return-shipment.repainted.v1", data: { name: "Ada" } } as never),
        ),
      }),
      ["return-intake.view"],
    ).request("/operations/return-intake/resolve?facilityId=fac_east&identifier=rsh_1");

    expect(response.status).toBe(500);
    await expect(response.text()).resolves.not.toMatch(/repainted|Ada/);
  });

  it("says why a photo was refused or could not be stored", async () => {
    for (const [code, status] of [
      ["too-large", 400],
      ["storage-unavailable", 503],
    ] as const) {
      const response = await steps.evidence(new ReturnIntakeEvidenceError("Synthetic reason.", code));
      expect(response.status).toBe(status);
      await expect(response.json()).resolves.toEqual({ error: { code, message: "Synthetic reason." } });
    }
    const unreadable = await upload(services(), "not a form");
    expect(unreadable.status).toBe(400);
    await expect(unreadable.json()).resolves.toEqual({
      error: { code: "validation_failed", message: "Facility and evidence file are required." },
    });
  });

  it("stops serving evidence at the retention boundary", async () => {
    const getEvidence = vi.fn();
    const service = services({
      getEvidence,
      getEvidenceReference: vi.fn(async () => ({
        attachment_id: "rie_1",
        storage_key: "private/key.jpg",
        content_type: "image/jpeg",
        retention_until: "2020-01-01T00:00:00.000Z",
      })),
    });
    const response = await appWithActor(service, ["return-intake.view"]).request(
      "/operations/return-intake/evidence/rie_1?facilityId=fac_east",
    );
    expect(response.status).toBe(410);
    expect(getEvidence).not.toHaveBeenCalled();
  });

  it("serves retained evidence only through a facility-scoped private response", async () => {
    const getEvidenceReference = vi.fn(async () => ({
      attachment_id: "rie_1",
      storage_key: "return-intake/fac_east/rie_1/hash.jpg",
      content_type: "image/jpeg",
      retention_until: "2099-01-01T00:00:00.000Z",
    }));
    const service = services({
      getEvidenceReference,
      getEvidence: vi.fn(async () => ({ body: new Uint8Array([0xff, 0xd8, 0xff]), contentType: "image/jpeg" })),
    });
    const response = await appWithActor(service, ["return-intake.view"]).request(
      "/operations/return-intake/evidence/rie_1?facilityId=fac_east",
    );

    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    expect(getEvidenceReference).toHaveBeenCalledWith("rie_1", "fac_east");
  });
});
