import { describe, expect, it } from "vitest";
import {
  attachChannelPackageLabel,
  createChannelPackage,
  dispatchChannelPackage,
  packAllChannelPackage,
  packChannelPackage,
  packChannelPackageLines,
  packPackagesInLabelOrder,
  packagePackingSlip,
  recordPackageWriteBack,
  retryRejectedTrackingWriteBack,
} from "./package-shipping";

const member = (recordId: string, externalOrderReference: string, overrides = {}) => ({
  recordId,
  externalOrderReference,
  connectionId: "con_1",
  providerKey: "tcgplayer",
  trackingEligible: true,
  lines: [{ lineId: `${recordId}:line`, quantity: 1, packedQuantity: 1 }],
  ...overrides,
});

describe("channel package shipping", () => {
  it("packs a combined package in one command and keeps each order reference on its slip", () => {
    const pkg = createChannelPackage({
      packageId: "pkg_1",
      sellerAccountId: "seller_1",
      tenantId: "tenant_1",
      members: [member("cfr_a", "TCG-100"), member("cfr_b", "TCG-101")],
    });
    const packed = packChannelPackage(pkg, "2026-12-17T12:00:00.000Z");
    expect(packed.packing).toBe("packed");
    expect(packagePackingSlip(packed, 1)).toMatchObject({
      orderReferences: ["TCG-100", "TCG-101"],
      lines: [{ orderReference: "TCG-100" }, { orderReference: "TCG-101" }],
    });
  });

  it("attaches one package label without touching the members", () => {
    const pkg = createChannelPackage({
      packageId: "pkg_1",
      sellerAccountId: "seller_1",
      tenantId: "tenant_1",
      members: [member("cfr_a", "TCG-100")],
    });
    const labeled = attachChannelPackageLabel(pkg, {
      mode: "production",
      labelReference: "lbl_1",
      labelDocumentUrl: "https://labels.invalid/lbl_1",
      trackingIdentifier: "940011",
      labelOrder: 1,
    });
    expect(labeled).toMatchObject({
      label: expect.objectContaining({ labelReference: "lbl_1" }),
      members: pkg.members,
    });
  });

  it("dispatches one physical label and queues one shared tracking intent per eligible order", () => {
    const pkg = packChannelPackage(
      createChannelPackage({
        packageId: "pkg_1",
        sellerAccountId: "seller_1",
        tenantId: "tenant_1",
        members: [member("cfr_a", "TCG-100"), member("cfr_b", "TCG-101", { trackingEligible: false })],
      }),
      "2026-12-17T12:00:00.000Z",
    );
    const labeled = attachChannelPackageLabel(pkg, {
      mode: "production",
      labelReference: "lbl_1",
      labelDocumentUrl: null,
      trackingIdentifier: "940011",
      carrierName: "USPS",
      labelOrder: 1,
    });
    const first = dispatchChannelPackage(labeled, "2026-12-17T12:02:00.000Z", "attempt_1");
    expect(first.intents).toHaveLength(1);
    expect(first.intents[0]).toMatchObject({ recordId: "cfr_a", trackingIdentifier: "940011" });
    expect(first.package.members[0]!.writeBackHistory).toHaveLength(1);
    expect(dispatchChannelPackage(first.package, "2026-12-17T12:03:00.000Z", "attempt_2").intents).toEqual([]);
    const applied = recordPackageWriteBack(first.package, {
      recordId: "cfr_a",
      labelReference: "lbl_1",
      attemptKey: "attempt_1:cfr_a",
      state: "applied",
      at: "2026-12-17T12:04:00.000Z",
    });
    expect(applied.members[0]!.writeBackHistory![0]).toMatchObject({ state: "applied" });
  });

  it("records terminal reasons instead of pending work for unsupported tracking", () => {
    const pkg = packChannelPackage(
      createChannelPackage({
        packageId: "pkg_unsupported",
        sellerAccountId: "seller_1",
        tenantId: "tenant_1",
        members: [member("cfr_unsupported", "TCG-200", { providerKey: "other-channel" })],
      }),
      "2026-12-17T12:00:00.000Z",
    );
    const labeled = attachChannelPackageLabel(pkg, {
      mode: "production",
      labelReference: "lbl_unsupported",
      labelDocumentUrl: null,
      trackingIdentifier: "940011",
      carrierName: "USPS",
      labelOrder: 1,
    });
    const dispatched = dispatchChannelPackage(labeled, "2026-12-17T12:02:00.000Z", "attempt_unsupported");
    expect(dispatched.intents).toEqual([]);
    expect(dispatched.package.members[0]?.writeBackHistory).toMatchObject([
      { state: "not-sent", reason: "connector-capability-unavailable" },
    ]);
  });

  it("queues an eBay order's tracking number, and leaves one without tracking to the seller", () => {
    const ship = (trackingEligible: boolean) =>
      dispatchChannelPackage(
        attachChannelPackageLabel(
          packChannelPackage(
            createChannelPackage({
              packageId: "pkg_ebay",
              sellerAccountId: "seller_1",
              tenantId: "tenant_1",
              members: [
                member("cfr_ebay", "11-1", {
                  providerKey: "ebay",
                  trackingEligible,
                  mailpieceClass: trackingEligible ? "parcel" : "letter",
                  orderValueCents: 1000,
                }),
              ],
            }),
            "2026-12-17T12:00:00.000Z",
          ),
          {
            mode: "production",
            labelReference: "lbl_ebay",
            labelDocumentUrl: null,
            trackingIdentifier: "940011",
            carrierName: "USPS",
            labelOrder: 1,
          },
        ),
        "2026-12-17T12:02:00.000Z",
        "attempt_ebay",
      );
    const tracked = ship(true);
    expect(tracked.intents).toEqual([
      expect.objectContaining({ kind: "tracking", providerKey: "ebay", trackingIdentifier: "940011" }),
    ]);
    const refused = recordPackageWriteBack(tracked.package, {
      recordId: "cfr_ebay",
      labelReference: "lbl_ebay",
      attemptKey: "attempt_ebay:cfr_ebay",
      state: "rejected",
      reason: "permission-needed",
      at: "2026-12-17T12:03:00.000Z",
    });
    expect(
      retryRejectedTrackingWriteBack(refused, {
        recordId: "cfr_ebay",
        attemptKey: "retry_ebay",
        at: "2026-12-17T12:04:00.000Z",
      }).intent,
    ).toMatchObject({ kind: "tracking", providerKey: "ebay", trackingIdentifier: "940011", attemptKey: "retry_ebay" });
    const letter = ship(false);
    expect(letter.intents).toEqual([]);
    expect(letter.package.members[0]!.writeBackHistory).toMatchObject([
      { state: "not-sent", reason: "connector-capability-unavailable" },
    ]);
  });

  it("queues one ship-without-tracking intent for an eligible low-value letter", () => {
    const pkg = packChannelPackage(
      createChannelPackage({
        packageId: "pkg_letter",
        sellerAccountId: "seller_1",
        tenantId: "tenant_1",
        members: [
          member("cfr_letter", "TCG-L1", { trackingEligible: false, mailpieceClass: "letter", orderValueCents: 4999 }),
        ],
      }),
      "2026-12-17T12:00:00.000Z",
    );
    const labeled = attachChannelPackageLabel(pkg, {
      mode: "production",
      labelReference: "lbl_letter",
      labelDocumentUrl: null,
      trackingIdentifier: "940011",
      carrierName: "USPS",
      labelOrder: 1,
    });
    const dispatched = dispatchChannelPackage(labeled, "2026-12-17T12:02:00.000Z", "attempt_letter");
    expect(dispatched.intents).toEqual([
      expect.objectContaining({ kind: "shipped-no-tracking", recordId: "cfr_letter" }),
    ]);
    expect(dispatched.package.members[0]!.writeBackHistory).toMatchObject([
      { kind: "shipped-no-tracking", state: "queued" },
    ]);
  });

  it.each([
    ["missing mailpiece", undefined, 1000, "mailpiece-class-unavailable"],
    ["missing value", "letter", null, "order-value-unavailable"],
    ["value limit", "letter", 5000, "letter-value-limit"],
  ] as const)("does not queue a letter when %s", (_label, mailpieceClass, orderValueCents, reason) => {
    const pkg = packChannelPackage(
      createChannelPackage({
        packageId: "pkg_letter_blocked",
        sellerAccountId: "seller_1",
        tenantId: "tenant_1",
        members: [member("cfr_letter_blocked", "TCG-L2", { trackingEligible: false, mailpieceClass, orderValueCents })],
      }),
      "2026-12-17T12:00:00.000Z",
    );
    const labeled = attachChannelPackageLabel(pkg, {
      mode: "production",
      labelReference: "lbl_letter_blocked",
      labelDocumentUrl: null,
      trackingIdentifier: "940011",
      carrierName: "USPS",
      labelOrder: 1,
    });
    const dispatched = dispatchChannelPackage(labeled, "2026-12-17T12:02:00.000Z", "attempt_letter_blocked");
    expect(dispatched.intents).toEqual([]);
    expect(dispatched.package.members[0]!.writeBackHistory).toMatchObject([
      { kind: "shipped-no-tracking", state: "not-sent", reason },
    ]);
  });

  it("does not retry a write-back that was never sent", () => {
    const pkg = packChannelPackage(
      createChannelPackage({
        packageId: "pkg_not_sent",
        sellerAccountId: "seller_1",
        tenantId: "tenant_1",
        members: [member("cfr_not_sent", "TCG-201", { providerKey: "other-channel" })],
      }),
      "2026-12-17T12:00:00.000Z",
    );
    const labeled = attachChannelPackageLabel(pkg, {
      mode: "production",
      labelReference: "lbl_not_sent",
      labelDocumentUrl: null,
      trackingIdentifier: "940012",
      carrierName: "USPS",
      labelOrder: 1,
    });
    const dispatched = dispatchChannelPackage(labeled, "2026-12-17T12:02:00.000Z", "attempt_not_sent");
    expect(() =>
      retryRejectedTrackingWriteBack(dispatched.package, {
        recordId: "cfr_not_sent",
        attemptKey: "retry_not_sent",
        at: "2026-12-17T12:03:00.000Z",
      }),
    ).toThrow("Only a proven rejected tracking write-back can be retried.");
  });

  it("supports one-tap packing while refusing a known short line", () => {
    const pkg = createChannelPackage({
      packageId: "pkg_1",
      sellerAccountId: "seller_1",
      tenantId: "tenant_1",
      members: [member("cfr_a", "TCG-100", { lines: [{ lineId: "line", quantity: 2, packedQuantity: 0 }] })],
    });
    expect(packAllChannelPackage(pkg, "2026-12-17T12:00:00.000Z").members[0]!.lines![0]!.packedQuantity).toBe(2);
    expect(() =>
      packAllChannelPackage(
        { ...pkg, members: [{ ...pkg.members[0]!, lines: [{ lineId: "line", quantity: 2, packedQuantity: 1 }] }] },
        "2026-12-17T12:00:00.000Z",
      ),
    ).toThrow("line is short");
  });

  it("retries a rejected tracking write-back only, never an unknown outcome", () => {
    const packed = packChannelPackage(
      createChannelPackage({
        packageId: "pkg_retry",
        sellerAccountId: "seller_1",
        tenantId: "tenant_1",
        members: [member("cfr_retry", "TCG-200")],
      }),
      "2026-12-17T12:00:00.000Z",
    );
    const dispatched = dispatchChannelPackage(
      attachChannelPackageLabel(packed, {
        mode: "production",
        labelReference: "lbl_retry",
        labelDocumentUrl: null,
        trackingIdentifier: "940099",
        carrierName: "USPS",
        labelOrder: 1,
      }),
      "2026-12-17T12:01:00.000Z",
      "dispatch_retry",
    );
    const rejected = recordPackageWriteBack(dispatched.package, {
      recordId: "cfr_retry",
      labelReference: "lbl_retry",
      attemptKey: "dispatch_retry:cfr_retry",
      state: "rejected",
      at: "2026-12-17T12:02:00.000Z",
    });
    const retry = retryRejectedTrackingWriteBack(rejected, {
      recordId: "cfr_retry",
      attemptKey: "retry_1",
      at: "2026-12-17T12:03:00.000Z",
    });
    expect(retry.intent).toMatchObject({ kind: "tracking", attemptKey: "retry_1" });
    expect(retry.package.members[0]?.writeBackHistory).toHaveLength(2);
    const unknown = recordPackageWriteBack(dispatched.package, {
      recordId: "cfr_retry",
      labelReference: "lbl_retry",
      attemptKey: "dispatch_retry:cfr_retry",
      state: "unknown",
      at: "2026-12-17T12:02:00.000Z",
    });
    expect(() =>
      retryRejectedTrackingWriteBack(unknown, {
        recordId: "cfr_retry",
        attemptKey: "retry_2",
        at: "2026-12-17T12:03:00.000Z",
      }),
    ).toThrowError(expect.objectContaining({ code: "write-back-retry-not-allowed" }));
  });

  it("keeps partial per-line packing possible without making the package shippable", () => {
    const pkg = createChannelPackage({
      packageId: "pkg_partial",
      sellerAccountId: "seller_1",
      tenantId: "tenant_1",
      members: [member("cfr_a", "TCG-100", { lines: [{ lineId: "line", quantity: 2, packedQuantity: 0 }] })],
    });
    const partial = packChannelPackageLines(pkg, { line: 1 }, "2026-12-17T12:00:00.000Z");
    expect(partial.packing).toBe("packing");
    expect(partial.members[0]?.lines?.[0]?.packedQuantity).toBe(1);
    expect(() => packChannelPackage(partial, "2026-12-17T12:00:01.000Z")).toThrowError(
      expect.objectContaining({ code: "lines-not-packed" }),
    );
  });

  it("never dispatches a test label", () => {
    const pkg = packChannelPackage(
      createChannelPackage({
        packageId: "pkg_1",
        sellerAccountId: "seller_1",
        tenantId: "tenant_1",
        members: [member("cfr_a", "TCG-100")],
      }),
      "2026-12-17T12:00:00.000Z",
    );
    const labeled = attachChannelPackageLabel(pkg, {
      mode: "test",
      labelReference: "test_lbl_1",
      labelDocumentUrl: null,
      trackingIdentifier: "940011",
      labelOrder: 1,
    });
    expect(() => dispatchChannelPackage(labeled, "2026-12-17T12:02:00.000Z", "attempt_1")).toThrow(
      "Test labels never mark an order shipped",
    );
  });

  it("presents packages in label order with stable ties", () => {
    const make = (id: string, order: number) =>
      createChannelPackage({
        packageId: id,
        sellerAccountId: "seller_1",
        tenantId: "tenant_1",
        labelOrder: order,
        members: [member(`cfr_${id}`, id)],
      });
    expect(packPackagesInLabelOrder([make("b", 2), make("a", 1), make("c", 2)]).map((pkg) => pkg.packageId)).toEqual([
      "a",
      "b",
      "c",
    ]);
  });
});
