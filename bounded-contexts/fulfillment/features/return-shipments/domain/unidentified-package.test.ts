import { describe, expect, it } from "vitest";
import { FulfillmentDomainError } from "./common";
import {
  decideUnidentifiedReturnPackage,
  evolveUnidentifiedReturnPackage,
  initialUnidentifiedReturnPackageState,
} from "./unidentified-package";

const evidence = {
  attachmentId: "rie_1",
  storageKey: "return-intake/fac_east/rie_1/a.jpg",
  contentType: "image/jpeg" as const,
  byteSize: 10,
  sha256: "a".repeat(64),
  uploadedAt: "2026-07-14T11:59:00.000Z",
  retentionUntil: "2027-07-14T11:59:00.000Z",
  securityScanStatus: "clean" as const,
};

function record(
  changes: Readonly<{
    receivedAt?: string;
    recordedAt?: string;
    custodyIdentifier?: string;
    facilityId?: string;
  }> = {},
  state = initialUnidentifiedReturnPackageState,
) {
  return decideUnidentifiedReturnPackage(state, {
    type: "RecordUnidentifiedReturnPackage",
    recordedAt: "2026-07-14T12:10:00.000Z",
    unidentifiedPackageId: "urp_1" as never,
    facilityId: "fac_east",
    stationId: "station-1",
    operatorUserId: "usr_operator",
    receivedAt: "2026-07-14T12:00:00.000Z",
    packageCondition: "unreadable",
    sealCondition: "broken",
    measuredWeightOunces: 8,
    evidence: [evidence],
    custodyIdentifier: "CUST-U-1",
    notes: "Label damaged",
    owner: "Fulfillment",
    nextAction: "Identify from carrier manifest",
    ...changes,
  });
}

function recordedState() {
  return record().reduce(evolveUnidentifiedReturnPackage, initialUnidentifiedReturnPackageState);
}

describe("UnidentifiedReturnPackage", () => {
  it("bounds a photo by when the package was recorded, not by when it was received", () => {
    const receivedAt = "2026-07-12T09:30:00.000Z";
    const [recorded] = record({ receivedAt, recordedAt: evidence.uploadedAt });
    expect(recorded).toMatchObject({ data: { receivedAt, evidence: [evidence] } });
    expect(recorded!.data).not.toHaveProperty("recordedAt");
    expect(() => record({ receivedAt, recordedAt: "2026-07-14T11:58:59.999Z" })).toThrow(
      "Evidence cannot be uploaded after intake completion.",
    );
    expect(() => record({ recordedAt: "soon" })).toThrow("Unidentified package record must have a timestamp.");
  });

  it.each(["2026-02-30T00:00:00Z", "2026"])("refuses %s as the time a package was received", (receivedAt) => {
    expect(() => record({ receivedAt })).toThrow(FulfillmentDomainError);
  });

  it("requires evidence and preserves receipt history through reconciliation", () => {
    const recorded = recordedState();
    const events = decideUnidentifiedReturnPackage(recorded, {
      type: "ReconcileUnidentifiedReturnPackage",
      returnShipmentId: "rsh_1" as never,
      reconciledByUserId: "usr_supervisor",
      reconciledAt: "2026-07-15T12:00:00.000Z",
      reason: "Carrier supplied a corrected tracking manifest",
    });
    const reconciled = events.reduce(evolveUnidentifiedReturnPackage, recorded);
    expect(reconciled.returnShipmentId).toBe("rsh_1");
    expect(reconciled.evidence).toEqual(recorded.evidence);
    expect(reconciled.receivedAt).toBe(recorded.receivedAt);
  });

  it("answers a repeated record with the first one and refuses another package under its id", () => {
    const recorded = recordedState();
    const again = (change: Readonly<{ custodyIdentifier?: string; facilityId?: string }> = {}) =>
      record({ ...change }, recorded);
    expect(again()).toEqual([]);
    expect(again({ custodyIdentifier: " CUST-U-1 " })).toEqual([]);
    // The refusal never repeats what the first form stored.
    const refusal = new FulfillmentDomainError(
      "This form already recorded a different package. Open the station again to record another one.",
    );
    expect(() => again({ custodyIdentifier: "CUST-U-2" })).toThrow(refusal);
    expect(() => again({ facilityId: "fac_west" })).toThrow(refusal);
  });

  it("cannot be reconciled to a second Return Shipment", () => {
    const recorded = recordedState();
    const reconciled = decideUnidentifiedReturnPackage(recorded, {
      type: "ReconcileUnidentifiedReturnPackage",
      returnShipmentId: "rsh_1" as never,
      reconciledByUserId: "usr_supervisor",
      reconciledAt: "2026-07-15T12:00:00.000Z",
      reason: "Manifest match",
    }).reduce(evolveUnidentifiedReturnPackage, recorded);
    expect(() =>
      decideUnidentifiedReturnPackage(reconciled, {
        type: "ReconcileUnidentifiedReturnPackage",
        returnShipmentId: "rsh_2" as never,
        reconciledByUserId: "usr_supervisor",
        reconciledAt: "2026-07-15T13:00:00.000Z",
        reason: "Changed mind",
      }),
    ).toThrow("another return shipment");
  });
});
