import { describe, expect, it } from "vitest";
import { connectorPolicyDefaults } from "../domain/policy";
import {
  decodeStagedLeftovers,
  decodeStagedLiveBasis,
  isStagedLeftover,
  resolveStagedLiveBasis,
  stagedLeftoverMaxUploads,
  stagedLeftoversOf,
  stagedLiveBasisFutureSkewSeconds,
  stagedLiveBasisMaxEncodedBytes,
  stagedLiveBasisMaxAgeSeconds,
  stagedLiveSnapshotFresh,
  stagedPendingOf,
} from "../domain/staged-live-basis";

const at = "2026-12-21T12:00:00.000Z";
const before = (seconds: number) => new Date(Date.parse(at) - seconds * 1000).toISOString();
const row = {
  totalQuantity: 4,
  pendingQuantityDelta: 0,
  priceAmountMinor: 150,
  referenceColumns: { "Product Name": "Card" },
};

// Issue: https://github.com/chase-sets/chase-sets/issues/13387
describe("what Chase Sets' own uploads may have left in Staged", () => {
  const upload = (
    basisTotalQuantity: number,
    targetQuantity: number,
    targetPriceAmountMinor: number,
    proven: "live" | "staged" | "unknown" = "unknown",
  ) => ({
    provenOnLive: proven === "live",
    provenInStaged: proven === "staged",
    basisTotalQuantity,
    targetQuantity,
    targetPriceAmountMinor,
  });

  it("names each unproven upload until one the row or Live is known to have shown", () => {
    expect(stagedLeftoversOf([])).toEqual([]);
    // Proven on Live: nothing waits.
    expect(stagedLeftoversOf([upload(1, 3, 150, "live"), upload(1, 5, 150)])).toEqual([]);
    // Proven in Staged: the row is exactly this, whatever came before.
    expect(stagedLeftoversOf([upload(1, 3, 150, "staged"), upload(1, 5, 150)])).toEqual([
      { addToQuantity: 2, priceAmountMinor: 150 },
    ]);
    // Never proven: it may not have landed, so the row may still be as the upload before left it.
    expect(
      stagedLeftoversOf([
        upload(3, 1, 150),
        upload(3, 1, 150),
        upload(3, 3, 140),
        upload(1, 3, 130, "staged"),
        upload(1, 9, 120),
      ]),
    ).toEqual([
      { addToQuantity: -2, priceAmountMinor: 150 },
      { addToQuantity: 0, priceAmountMinor: 140 },
      { addToQuantity: 2, priceAmountMinor: 130 },
    ]);
  });

  it("looks back over a bounded number of uploads, all of which the extension accepts", () => {
    const leftovers = stagedLeftoversOf(Array.from({ length: 20 }, (_, index) => upload(0, index, 100)));
    expect(leftovers).toHaveLength(stagedLeftoverMaxUploads);
    expect(decodeStagedLeftovers(JSON.parse(JSON.stringify(leftovers)))).toEqual(leftovers);
  });

  it("matches a staged row only on both its pending quantity and its price", () => {
    const leftovers = [
      { addToQuantity: 2, priceAmountMinor: 150 },
      { addToQuantity: -1, priceAmountMinor: 90 },
    ];
    expect(isStagedLeftover(leftovers, { addToQuantity: -1, priceAmountMinor: 90 })).toBe(true);
    expect(isStagedLeftover(leftovers, { addToQuantity: 2, priceAmountMinor: 90 })).toBe(false);
    expect(isStagedLeftover([], { addToQuantity: 0, priceAmountMinor: 0 })).toBe(false);
  });

  it("reads the pending quantity back off a composed member", () => {
    const member = (delta: string | undefined) => {
      const csvRow: Record<string, string> = delta === undefined ? {} : { "Add to Quantity": delta };
      return { basisTotalQuantity: 3, targetQuantity: 1, csvRow };
    };
    expect(stagedPendingOf(member("-2"))).toBe(0);
    expect(stagedPendingOf(member("-1"))).toBe(-1);
    expect(stagedPendingOf(member("0"))).toBe(-2);
    expect(stagedPendingOf({ ...member("0"), csvRow: null })).toBe(0);
    for (const delta of [undefined, "", "-0", "01", "+1", "1.0", "1e1", "12345678"])
      expect(stagedPendingOf(member(delta))).toBeNull();
  });

  it("decodes only the closed leftover list", () => {
    const item = { addToQuantity: -1, priceAmountMinor: 0 };
    expect(decodeStagedLeftovers([])).toEqual([]);
    expect(decodeStagedLeftovers([item])).toEqual([item]);
    for (const value of [
      undefined,
      null,
      {},
      Array.from({ length: stagedLeftoverMaxUploads + 1 }, () => item),
      [null],
      [{ ...item, note: "x" }],
      [{ addToQuantity: -1 }],
      [{ ...item, addToQuantity: "1" }],
      [{ ...item, addToQuantity: 1.5 }],
      [{ ...item, addToQuantity: 1_000_001 }],
      [{ ...item, priceAmountMinor: -1 }],
      [{ ...item, priceAmountMinor: null }],
    ])
      expect(() => decodeStagedLeftovers(value)).toThrow();
  });
});

describe("a sparse Staged basis from the stored Live export", () => {
  it("allows one default Live export interval plus an hour to claim, download and ingest it", () => {
    expect(stagedLiveBasisMaxAgeSeconds).toBe(connectorPolicyDefaults.liveExportIntervalSeconds + 3600);
  });

  it.each([
    ["just captured", before(0), true],
    ["at the age bound", before(stagedLiveBasisMaxAgeSeconds), true],
    ["one second beyond the age bound", before(stagedLiveBasisMaxAgeSeconds + 1), false],
    ["slightly ahead of the server clock", before(-stagedLiveBasisFutureSkewSeconds), true],
    ["far ahead of the server clock", before(-stagedLiveBasisFutureSkewSeconds - 1), false],
    ["unparseable", "not-a-time", false],
  ])("treats a capture %s as fresh=%s", (_name, capturedAt, fresh) => {
    expect(stagedLiveSnapshotFresh(capturedAt, at)).toBe(fresh);
  });

  it("names a member fresh only from a fresh snapshot that holds a settled row and no later Chase Sets move", () => {
    const snapshot = { capturedAt: before(60) };
    expect(resolveStagedLiveBasis({ snapshot, at, movedSinceCapture: false, row })).toEqual({
      state: "fresh",
      totalQuantity: 4,
      priceAmountMinor: 150,
      referenceColumns: { "Product Name": "Card" },
    });
    expect(resolveStagedLiveBasis({ snapshot, at, movedSinceCapture: false, row: null })).toEqual({ state: "missing" });
    expect(resolveStagedLiveBasis({ snapshot: null, at, movedSinceCapture: false, row })).toEqual({ state: "stale" });
    expect(resolveStagedLiveBasis({ snapshot, at, movedSinceCapture: true, row })).toEqual({ state: "stale" });
    expect(resolveStagedLiveBasis({ snapshot, at, movedSinceCapture: true, row: null })).toEqual({ state: "stale" });
    expect(
      resolveStagedLiveBasis({
        snapshot: { capturedAt: before(stagedLiveBasisMaxAgeSeconds + 1) },
        at,
        movedSinceCapture: false,
        row,
      }),
    ).toEqual({ state: "stale" });
    expect(
      resolveStagedLiveBasis({ snapshot, at, movedSinceCapture: false, row: { ...row, pendingQuantityDelta: 1 } }),
    ).toEqual({ state: "stale" });
  });

  it("answers a Live row too large for the extension's byte budget as stale, and the decoder refuses one", () => {
    const snapshot = { capturedAt: before(60) };
    // Thirteen columns of 1,000 characters each are inside the column grammar but beyond the encoded bound.
    const wide = Object.fromEntries(Array.from({ length: 13 }, (_, i) => [`c${i}`, "x".repeat(1000)]));
    const fits = Object.fromEntries(Array.from({ length: 11 }, (_, i) => [`c${i}`, "x".repeat(1000)]));
    const encoded = (columns: Record<string, string>) =>
      new TextEncoder().encode(
        JSON.stringify({ state: "fresh", totalQuantity: 4, priceAmountMinor: 150, referenceColumns: columns }),
      ).byteLength;
    expect(encoded(wide)).toBeGreaterThan(stagedLiveBasisMaxEncodedBytes);
    expect(encoded(fits)).toBeLessThanOrEqual(stagedLiveBasisMaxEncodedBytes);
    expect(
      resolveStagedLiveBasis({ snapshot, at, movedSinceCapture: false, row: { ...row, referenceColumns: wide } }),
    ).toEqual({ state: "stale" });
    expect(
      resolveStagedLiveBasis({ snapshot, at, movedSinceCapture: false, row: { ...row, referenceColumns: fits } }),
    ).toMatchObject({ state: "fresh" });
    expect(() =>
      decodeStagedLiveBasis({ state: "fresh", totalQuantity: 4, priceAmountMinor: 150, referenceColumns: wide }),
    ).toThrow();
    // A column the grammar refuses is never sent as fresh either.
    expect(
      resolveStagedLiveBasis({
        snapshot,
        at,
        movedSinceCapture: false,
        row: { ...row, referenceColumns: { "": "x" } },
      }),
    ).toEqual({ state: "stale" });
  });

  it("decodes only the closed member grammar", () => {
    expect(decodeStagedLiveBasis({ state: "missing" })).toEqual({ state: "missing" });
    expect(decodeStagedLiveBasis({ state: "stale" })).toEqual({ state: "stale" });
    const fresh = { state: "fresh", totalQuantity: 4, priceAmountMinor: null, referenceColumns: { A: "b" } };
    expect(decodeStagedLiveBasis(fresh)).toEqual(fresh);
    for (const value of [
      null,
      {},
      { state: "mirror" },
      { state: "stale", totalQuantity: 1 },
      { ...fresh, extra: true },
      { ...fresh, totalQuantity: -1 },
      { ...fresh, totalQuantity: 1.5 },
      { ...fresh, totalQuantity: 1_000_001 },
      { ...fresh, priceAmountMinor: -1 },
      { ...fresh, priceAmountMinor: "150" },
      { ...fresh, referenceColumns: [] },
      { ...fresh, referenceColumns: { A: 1 } },
      { ...fresh, referenceColumns: { "": "b" } },
      { ...fresh, referenceColumns: Object.fromEntries(Array.from({ length: 65 }, (_, i) => [`c${i}`, ""])) },
    ])
      expect(() => decodeStagedLiveBasis(value)).toThrow();
  });
});
