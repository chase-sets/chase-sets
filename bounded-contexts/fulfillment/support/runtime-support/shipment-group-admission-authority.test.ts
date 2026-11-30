import type { EventStoreContext } from "@chase-sets/event-core/storage";
import type { AdmissionIdentity, ShipmentGroupAdmissionAuthority } from "@chase-sets/order-groups";
import { createId } from "@chase-sets/primitives/typed-ids";
import { expect, it, vi } from "vitest";
import { createFulfillmentShipmentGroupAdmissionAuthority } from "./services";

it("resolves the Shipment Group admission authority on each call and forwards it unchanged", async () => {
  const input: AdmissionIdentity = {
    requestId: "request",
    sourceGeneration: 1,
    draftKey: "draft",
    anchorShipmentId: createId("shp"),
    anchorOrderId: createId("ord"),
    proposedMemberOrderId: createId("ord"),
    groupId: createId("ogr"),
    quoteFingerprint: "quote",
  };
  const context: EventStoreContext = {
    tenantId: createId("tnt"),
    audit: { performedByUserId: createId("usr"), forAccountId: createId("acc") },
  };
  const commitInput = { ...input, anchorOrderVersion: 7 };
  const abortInput = { ...input, reason: "cancelled" } as const;
  const reserveResult = Promise.resolve({ status: "identity-conflict" } as const);
  const commitResult = Promise.resolve({ status: "not-reserved" } as const);
  const abortResult = Promise.resolve({ status: "not-reserved" } as const);
  const authority = {
    reserve: vi.fn<ShipmentGroupAdmissionAuthority["reserve"]>().mockReturnValue(reserveResult),
    commit: vi.fn<ShipmentGroupAdmissionAuthority["commit"]>().mockReturnValue(commitResult),
    abort: vi.fn<ShipmentGroupAdmissionAuthority["abort"]>().mockReturnValue(abortResult),
  };
  const services = { shipments: { shipmentGroupAdmissionAuthority: authority } };
  const getServices = vi.fn<() => typeof services | undefined>().mockReturnValue(undefined);
  const port = createFulfillmentShipmentGroupAdmissionAuthority(getServices);
  expect(getServices).not.toHaveBeenCalled();

  const unavailable = new Error("Shipment Group admission authority is unavailable.");
  expect(() => port.reserve(input, context)).toThrow(unavailable);
  expect(() => port.commit(commitInput, context)).toThrow(unavailable);
  expect(() => port.abort(abortInput, context)).toThrow(unavailable);
  expect(getServices).toHaveBeenCalledTimes(3);

  getServices.mockReturnValue(services);
  expect(port.reserve(input, context)).toBe(reserveResult);
  expect(port.commit(commitInput, context)).toBe(commitResult);
  expect(port.abort(abortInput, context)).toBe(abortResult);
  expect(getServices).toHaveBeenCalledTimes(6);
  for (const [method, expectedInput] of [
    [authority.reserve, input],
    [authority.commit, commitInput],
    [authority.abort, abortInput],
  ] as const) {
    expect(method).toHaveBeenCalledTimes(1);
    expect(method.mock.calls[0]?.[0]).toBe(expectedInput);
    expect(method.mock.calls[0]?.[1]).toBe(context);
    expect(method.mock.contexts[0]).toBe(authority);
  }

  const failure = new Error("admission failed");
  const rejected = Promise.reject(failure);
  const replacement = { ...authority, reserve: vi.fn<ShipmentGroupAdmissionAuthority["reserve"]>(() => rejected) };
  getServices.mockReturnValue({ shipments: { shipmentGroupAdmissionAuthority: replacement } });
  const result = port.reserve(input, context);
  await expect(result).rejects.toBe(failure);
  expect(result).toBe(rejected);
  expect(getServices).toHaveBeenCalledTimes(7);
});
