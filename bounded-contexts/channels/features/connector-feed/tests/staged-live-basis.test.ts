import { describe, expect, it } from "vitest";
import { connectorPolicyDefaults } from "../domain/policy";
import {
  decodeStagedLiveBasis,
  resolveStagedLiveBasis,
  stagedLiveBasisFutureSkewSeconds,
  stagedLiveBasisMaxEncodedBytes,
  stagedLiveBasisMaxAgeSeconds,
  stagedLiveSnapshotFresh,
} from "../domain/staged-live-basis";

const at = "2026-12-21T12:00:00.000Z";
const before = (seconds: number) => new Date(Date.parse(at) - seconds * 1000).toISOString();
const row = {
  totalQuantity: 4,
  pendingQuantityDelta: 0,
  priceAmountMinor: 150,
  referenceColumns: { "Product Name": "Card" },
};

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
