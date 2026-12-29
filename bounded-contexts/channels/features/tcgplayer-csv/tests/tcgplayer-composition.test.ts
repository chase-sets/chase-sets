import { describe, expect, it } from "vitest";
import type { ClaimedOperationReservation } from "../../outbound-sync/domain/contracts";
import type { ChannelInventorySnapshotRow } from "../domain/contracts";
import {
  composeTcgplayerReservation,
  linkedTcgplayerExternalKeys,
  planStagedImportBatches,
  tcgplayerExternalListingId,
} from "../domain/composition";
import { tcgplayerCompositionProfiles } from "../domain/profile";
import { parseTcgplayerFullExport } from "../domain/csv";
import { composeChannelListingPublication } from "../../listing-composition/domain/compose";
import { listingInput, publishedLink } from "../../listing-composition/tests/test-support";

const digest = "a".repeat(64);
const tcgplayerProfile = tcgplayerCompositionProfiles[0];
if (!tcgplayerProfile) throw new Error("TCGplayer composition profile fixture is unavailable.");
const reservation: ClaimedOperationReservation = {
  reservationId: "reservation-synthetic",
  connectionId: "connection-synthetic",
  providerIdentity: { providerKey: "tcgplayer", environment: "sandbox" },
  claimant: { claimantKind: "manual", claimantId: "claimant-synthetic" },
  reservedAt: "2026-09-09T00:00:00Z",
  leaseExpiresAt: "2026-09-09T00:30:00Z",
  operations: [
    operation("operation-composed", "listing-composed", "channel-listing-composed", 11, 5, 3, 27),
    operation("operation-refused", "listing-refused", "channel-listing-refused", 12, 5, 1, 20),
    operation("operation-noop", "listing-noop", "channel-listing-noop", 13, 5, 2, 26),
  ],
};

describe("tcgplayer-member-outcomes-and-field-provenance", () => {
  it("low-stock withholding composes a claimed target-zero from the retained listing identity", () => {
    const input = listingInput({ link: { kind: "existing", state: publishedLink() } });
    if (input.listing.kind !== "present") throw new Error("Expected listing.");
    const result = composeChannelListingPublication({
      ...input,
      listing: {
        ...input.listing,
        offer: { ...input.listing.offer, publishableQuantity: { kind: "low-stock-withheld" } },
      },
    });
    if (result.kind !== "publishable" || result.intent !== "delist") throw new Error("Expected delist.");
    const composed = composeTcgplayerReservation({
      runId: "run-synthetic-withheld",
      reservation: {
        ...reservation,
        operations: [
          {
            ...operation(
              "operation-withheld",
              "listing-synthetic",
              result.delist.channelListingId,
              12,
              result.delist.listingRevision,
              0,
              27,
            ),
            operationKind: "delist",
            payload: { kind: "delist", delist: result.delist },
          },
        ],
      },
      basisSnapshotId: "snapshot-staged",
      basisSnapshotGeneration: 7,
      basisRows: [basis("product:90000001", 4, 26)],
      header: ["TCGplayer Id", "Title", "Total Quantity", "Add to Quantity", "TCG Marketplace Price"],
      externalListingIds: links([result.delist.channelListingId, "product:90000001"]),
      profile: tcgplayerProfile,
      maxRowsPerBatch: 500,
    });
    expect(composed.members).toHaveLength(1);
    expect(composed.members[0]).toMatchObject({
      memberKind: "composed",
      targetQuantity: 0,
      csvRow: { "Add to Quantity": "-4" },
    });
    expect(composed.batch?.rows).toHaveLength(1);
  });

  it("partitions reservation membership exactly and computes deltas only from Staged", () => {
    const composed = composeTcgplayerReservation({
      runId: "run-synthetic",
      reservation,
      basisSnapshotId: "snapshot-staged",
      basisSnapshotGeneration: 7,
      basisRows: [basis("product:90000001", 4, 26), basis("product:90000003", 2, 26)],
      header: ["TCGplayer Id", "Title", "Total Quantity", "Add to Quantity", "TCG Marketplace Price"],
      externalListingIds: links(
        ["channel-listing-composed", "product:90000001"],
        ["channel-listing-noop", "product:90000003"],
      ),
      profile: tcgplayerProfile,
      maxRowsPerBatch: 500,
    });

    expect(composed.members).toHaveLength(3);
    expect(
      composed.members.map((member) => [member.memberKind, member.listingId, member.desiredStateSequence]),
    ).toEqual([
      ["composed", "listing-composed", 11],
      ["refused", "listing-refused", 12],
      ["already-satisfied", "listing-noop", 13],
    ]);
    expect(composed.members[0]).toMatchObject({
      memberKind: "composed",
      basisTotalQuantity: 4,
      targetQuantity: 3,
      csvRow: {
        "TCGplayer Id": "90000001",
        Title: "synthetic-title",
        "Add to Quantity": "-1",
        "TCG Marketplace Price": "0.27",
      },
    });
    expect(composed.members[1]).toMatchObject({
      memberKind: "refused",
      refusalReason: "provider-product-reference-unlinked",
    });
    expect(composed.members[2]).toMatchObject({
      memberKind: "already-satisfied",
      providerAction: "not-attempted-already-satisfied",
    });
    expect(composed.batch?.rows).toHaveLength(1);
    expect(composed.batch?.csv).not.toContain("chase-sets:snapshot-preserved");
  });

  it("rejects the Live-basis substitution mutant at the pure composition boundary", () => {
    expect(() =>
      composeTcgplayerReservation({
        runId: "run-synthetic",
        reservation: { ...reservation, operations: [reservation.operations[0]!] },
        basisSnapshotId: "snapshot-staged",
        basisSnapshotGeneration: 7,
        basisRows: [{ ...basis("product:90000001", 5, 26), surface: "live" }],
        header: ["TCGplayer Id", "Title", "Total Quantity", "Add to Quantity", "TCG Marketplace Price"],
        externalListingIds: links(["channel-listing-composed", "product:90000001"]),
        profile: tcgplayerProfile,
        maxRowsPerBatch: 500,
      }),
    ).toThrow("exact Staged snapshot");
  });

  it("writes only the row for the linked TCGplayer SKU and condition", () => {
    const one = { ...reservation, operations: [reservation.operations[0]!] };
    const nearMint = basis("product:90000001", 4, 26, "Near Mint");
    const compose = (
      externalListingId: string | null,
      basisRows: readonly ChannelInventorySnapshotRow[],
      externalListingIds = new Map([["channel-listing-composed", externalListingId]]),
    ) =>
      composeTcgplayerReservation({
        runId: "run-synthetic",
        reservation: one,
        basisSnapshotId: "snapshot-staged",
        basisSnapshotGeneration: 7,
        basisRows,
        header: ["TCGplayer Id", "Condition", "Total Quantity", "Add to Quantity", "TCG Marketplace Price"],
        externalListingIds,
        profile: tcgplayerProfile,
        maxRowsPerBatch: 500,
      });

    const linked = tcgplayerExternalListingId("product:90000001", "Near Mint");
    expect(compose(linked, [basis("product:90000002", 9, 26, "Lightly Played"), nearMint]).members).toEqual([
      expect.objectContaining({
        memberKind: "composed",
        externalKey: "product:90000001",
        conditionText: "Near Mint",
        csvRow: expect.objectContaining({ "TCGplayer Id": "90000001", Condition: "Near Mint" }),
      }),
    ]);

    // A lone row is not enough: another condition of the card, or an unrelated card whose SKU equals this card's
    // product number, must not receive this listing's price and quantity.
    const refusals = [
      {
        link: tcgplayerExternalListingId("product:90000001", "Lightly Played"),
        rows: [nearMint],
        reason: "staged-basis-row-absent",
      },
      {
        link: tcgplayerExternalListingId("product:90000001", null),
        rows: [nearMint],
        reason: "staged-basis-row-absent",
      },
      {
        link: tcgplayerExternalListingId("product:90000002", "Near Mint"),
        rows: [nearMint],
        reason: "staged-basis-row-absent",
      },
      { link: linked, rows: [nearMint, { ...nearMint, rowNumber: 3 }], reason: "condition-identity-ambiguous" },
      { link: null, rows: [nearMint], reason: "provider-product-reference-unlinked" },
      { link: "ebay-listing-90000001", rows: [nearMint], reason: "provider-reference-wrong-family" },
    ];
    for (const { link, rows, reason } of refusals) {
      const refused = compose(link, rows);
      expect(refused.batch, reason).toBeNull();
      expect(refused.members).toEqual([
        expect.objectContaining({
          memberKind: "refused",
          refusalReason: reason,
          csvRow: null,
          mappingDimension: null,
          mappingSourceKey: null,
        }),
      ]);
    }
    expect(compose(null, [nearMint], new Map()).members[0]).toMatchObject({
      memberKind: "refused",
      refusalReason: "provider-product-reference-unlinked",
    });
  });

  it("composes the same batch from only the linked SKUs' rows as from the whole snapshot", () => {
    const pick = seededPicker(13_792);
    const conditions = [null, "", "Near Mint", "Lightly Played"];
    const outcomes = new Set<string>();
    for (let round = 0; round < 200; round += 1) {
      const basisRows = Array.from({ length: pick(40) }, (_, index): ChannelInventorySnapshotRow => {
        const row = basis(`product:${pick(20)}`, pick(4), 25 + pick(3), conditions[pick(4)]);
        return {
          ...row,
          rowNumber: index + 2,
          pendingQuantityDelta: pick(12) === 0 ? 1 : 0,
          priceAmountMinor: pick(12) === 0 ? null : row.priceAmountMinor,
          referenceColumns: { ...row.referenceColumns, Title: `synthetic-title-${index}` },
        };
      });
      const operations = Array.from({ length: 1 + pick(12) }, (_, index) =>
        operation(`op-${index}`, `listing-${index}`, `channel-listing-${index}`, index, 1, pick(4), 25 + pick(3)),
      );
      const externalListingIds = new Map<string, string | null>();
      for (const { channelListingId } of operations) {
        const kind = pick(10);
        if (kind === 0) continue;
        externalListingIds.set(
          channelListingId,
          kind === 1
            ? null
            : kind === 2
              ? "ebay-listing-1"
              : tcgplayerExternalListingId(`product:${pick(24)}`, conditions[pick(4)] ?? null),
        );
      }
      const compose = (rows: readonly ChannelInventorySnapshotRow[]) =>
        composeTcgplayerReservation({
          runId: "run-synthetic",
          reservation: { ...reservation, operations },
          basisSnapshotId: "snapshot-staged",
          basisSnapshotGeneration: 7,
          basisRows: rows,
          header: ["TCGplayer Id", "Condition", "Title", "Total Quantity", "Add to Quantity", "TCG Marketplace Price"],
          externalListingIds,
          profile: tcgplayerProfile,
          maxRowsPerBatch: 500,
        });
      const externalKeys = linkedTcgplayerExternalKeys(externalListingIds.values());
      expect(new Set(externalKeys).size).toBe(externalKeys.length);
      const whole = compose(basisRows);
      expect(compose(basisRows.filter((row) => externalKeys.includes(row.externalKey)))).toEqual(whole);
      for (const member of whole.members) outcomes.add(member.refusalReason ?? member.memberKind);
    }
    expect([...outcomes].sort()).toEqual([
      "already-satisfied",
      "composed",
      "condition-identity-ambiguous",
      "price-unresolvable",
      "provider-product-reference-unlinked",
      "provider-reference-wrong-family",
      "staged-basis-row-absent",
      "staged-pending-delta-unknown",
    ]);
  });

  it("returns zero or one batch and refuses over-cap reservation residue", () => {
    expect(planStagedImportBatches({ runId: "r", reservationId: "q", header: [], members: [] })).toEqual([]);
    expect(() =>
      composeTcgplayerReservation({
        runId: "run-synthetic",
        reservation,
        basisSnapshotId: "snapshot-staged",
        basisSnapshotGeneration: 7,
        basisRows: [],
        header: [],
        externalListingIds: links(),
        profile: tcgplayerProfile,
        maxRowsPerBatch: 2,
      }),
    ).toThrow("policy-served batch cap");
  });

  it("round-trips the synthetic composed CSV as an internal inverse", () => {
    const composed = composeTcgplayerReservation({
      runId: "run-synthetic",
      reservation: { ...reservation, operations: [reservation.operations[0]!] },
      basisSnapshotId: "snapshot-staged",
      basisSnapshotGeneration: 7,
      basisRows: [basis("product:90000001", 4, 26)],
      header: ["TCGplayer Id", "Title", "Total Quantity", "Add to Quantity", "TCG Marketplace Price"],
      externalListingIds: links(["channel-listing-composed", "product:90000001"]),
      profile: tcgplayerProfile,
      maxRowsPerBatch: 500,
    });
    if (!composed.batch) throw new Error("Synthetic composition did not create a batch.");
    expect(parseTcgplayerFullExport({ csv: composed.batch.csv, surface: "staged" }, { maxRecords: 1 })).toMatchObject({
      kind: "parsed",
      rows: [{ externalKey: "product:90000001", totalQuantity: 4, pendingQuantityDelta: -1, priceAmountMinor: 27 }],
    });
  });

  it("owns an omitted target only as one local refusal with no CSV row", () => {
    const omitted = composeTcgplayerReservation({
      runId: "run-omitted-target",
      reservation: { ...reservation, operations: [reservation.operations[0]!] },
      basisSnapshotId: "snapshot-staged",
      basisSnapshotGeneration: 7,
      basisRows: [],
      header: ["TCGplayer Id", "Total Quantity", "Add to Quantity", "TCG Marketplace Price"],
      externalListingIds: links(["channel-listing-composed", "product:90000001"]),
      profile: tcgplayerProfile,
      maxRowsPerBatch: 500,
    });
    expect(omitted.batch).toBeNull();
    expect(omitted.members).toEqual([
      expect.objectContaining({
        memberKind: "refused",
        refusalReason: "staged-basis-row-absent",
        csvRow: null,
        mappingDimension: null,
        mappingSourceKey: null,
      }),
    ]);
  });
});

function operation(
  operationId: string,
  listingId: string,
  channelListingId: string,
  desiredStateSequence: number,
  liveQuantity: number,
  targetQuantity: number,
  targetPrice: number,
) {
  return {
    operationId,
    attemptId: `attempt-${operationId}`,
    claimGeneration: 1,
    connectionId: "connection-synthetic",
    providerIdentity: { providerKey: "tcgplayer", environment: "sandbox" as const },
    channelListingId,
    listingId,
    operationKind: "update" as const,
    listingRevision: liveQuantity,
    desiredStateSequence,
    payload: {
      kind: "draft" as const,
      draft: {
        channelListingId,
        listingRevision: liveQuantity,
        title: "chase-sets:snapshot-preserved:tcgplayer",
        description: "chase-sets:snapshot-preserved:tcgplayer",
        categoryKey: "chase-sets:snapshot-preserved:tcgplayer",
        conditionKey: "chase-sets:snapshot-preserved:tcgplayer",
        price: { amountMinor: targetPrice, currency: "USD" },
        quantity: targetQuantity,
        attributes: [],
      },
    },
    payloadDigest: digest,
    sourceOccurredAt: "2026-09-09T00:00:00Z",
    enqueuedAt: "2026-09-09T00:00:01Z",
  };
}

/** Repeatable pseudo-random integers below a bound, so a failing round can be replayed. */
function seededPicker(seed: number): (bound: number) => number {
  let state = seed;
  return (bound) => {
    state = (Math.imul(state, 1_103_515_245) + 12_345) >>> 0;
    return (state >>> 16) % bound;
  };
}

function basis(
  externalKey: string,
  quantity: number,
  price: number,
  conditionText: string | null = null,
): ChannelInventorySnapshotRow {
  return {
    snapshotId: "snapshot-staged",
    snapshotGeneration: 7,
    connectionId: "connection-synthetic",
    providerKey: "tcgplayer",
    surface: "staged",
    externalKey,
    conditionText,
    totalQuantity: quantity,
    pendingQuantityDelta: 0,
    priceAmountText: `${Math.floor(price / 100)}.${String(price % 100).padStart(2, "0")}00`,
    priceAmountMinor: price,
    currency: "USD",
    referenceColumns: {
      "TCGplayer Id": externalKey.slice("product:".length),
      ...(conditionText === null ? {} : { Condition: conditionText }),
      Title: "synthetic-title",
      "Total Quantity": String(quantity),
    },
    rowNumber: 2,
    ingestedAt: "2026-09-09T00:00:00Z",
    capturedAt: "2026-09-09T00:00:00Z",
    capturedAtSource: "operator-declared",
  };
}

/** Each Channel Listing's linked TCGplayer SKU, for snapshots without a Condition column. */
function links(...entries: readonly (readonly [string, string])[]): ReadonlyMap<string, string> {
  return new Map(
    entries.map(([channelListingId, externalKey]) => [channelListingId, tcgplayerExternalListingId(externalKey, null)]),
  );
}
