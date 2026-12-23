import { describe, expect, it } from "vitest";
import { tcgplayerExternalListingId } from "../../tcgplayer-csv/domain/composition";
import { tcgplayerLiveExportHeader } from "../../tcgplayer-csv/domain/profile";
import {
  createRecordedTcgplayerMoveToLiveStage,
  createTcgplayerMoveToLiveStage,
  decodeTcgplayerMoveToLiveQualification,
  recordedTcgplayerMoveToLiveQualification,
  tcgplayerMoveToLiveAuthority,
  tcgplayerMoveToLiveHopCeilingMs,
} from "../domain/tcgplayer-move-to-live-qualification";
import {
  deriveTcgplayerLiveMoveExpectedState,
  deriveTcgplayerLiveMoveReadbackVerdict,
  isTcgplayerLiveMoveExpectedState,
  isTcgplayerLiveMoveReadbackVerdict,
  parseTcgplayerLiveMoveRead,
  type TcgplayerLiveMoveMember,
} from "../domain/tcgplayer-live-move-readback-verdict";
import { stagedImportLiveMovePath } from "../domain/staged-import-dispatch";
import { createTcgplayerStagedImportExecutor } from "../domain/tcgplayer-staged-import-executor";
import {
  decodeTcgplayerStagedImportQualification,
  recordedTcgplayerStagedImportQualification,
} from "../domain/tcgplayer-staged-import-qualification";
import { syntheticMoveQualification, syntheticQualification } from "./staged-import-executor-test-support";

/** Issue: https://github.com/chase-sets/chase-sets/issues/12495 */
const loopback = "http://127.0.0.1:9";
const recordedStagedDigest = decodeTcgplayerStagedImportQualification(
  recordedTcgplayerStagedImportQualification,
).captureDigest;
const deepFrozen = (value: unknown): boolean =>
  !value || typeof value !== "object" || (Object.isFrozen(value) && Object.values(value).every(deepFrozen));

describe("Move to Live qualification gate", () => {
  it("records exactly what the founder window of 2026-12-22 observed", () => {
    const list = (value: string) => ({ kind: "literal", value });
    expect(decodeTcgplayerMoveToLiveQualification(recordedTcgplayerMoveToLiveQualification)).toEqual({
      schemaVersion: 1,
      grammarVersion: "TcgplayerMoveToLiveGrammar/v1",
      source: "founder-session",
      providerBuild: "unobserved",
      recordedAt: "2026-12-22T23:15:47.287Z",
      captureDigest: "05765133979cb8b26a4bc6a3d1b9ad300aa79ce17ea8f2cefbec41a5cabd2667",
      stagedCaptureDigest: recordedStagedDigest,
      scope: "named-upload",
      quantity: "additive-at-move",
      stagedTotalTracksLive: true,
      stagedAfterMove: "rows-leave-staged",
      form: [
        { key: "scope", value: list("3") },
        { key: "connectionId", value: list("") },
        { key: "stagedPricingUploadId", value: { kind: "upload-id" } },
        { key: "type", value: list("Pricing") },
      ],
      hops: { move: { maximumDurationMs: 2_782 }, liveRead: { maximumDurationMs: 13_783 } },
      // Every list no proven move filled is a refusal list, "Success" included: only "Update" was ever filled.
      acknowledgement: {
        status: 200,
        contentType: "application/json",
        maxBytes: 94_840,
        outcomeLists: ["Success", "Warning", "Error", "Update"],
        refusalLists: ["Success", "Warning", "Error"],
        skuField: "ProductConditionId",
      },
      liveVisibleWithinMs: 5_581,
      liveReadback: { header: tcgplayerLiveExportHeader, maxBytes: 8_921_004, maxRecords: 56_122 },
    });
    expect(deepFrozen(recordedTcgplayerMoveToLiveQualification)).toBe(true);
  });

  it("builds the qualified host's stage from the two recorded qualifications and nothing else", () => {
    const stage = createRecordedTcgplayerMoveToLiveStage();
    expect(stage.origin).toBe("https://store.tcgplayer.com");
    expect(stage.sales).toBeUndefined();
    const executor = createTcgplayerStagedImportExecutor({
      moveToLive: stage,
      clock: { now: () => 0 },
      settle: () => ({ outcomes: [] }),
    });
    // The move and its Live read need a longer dispatch than a bracket alone.
    expect(executor.dispatchDeadlineMs).toBe(900_000);
    expect(
      createTcgplayerStagedImportExecutor({ clock: { now: () => 0 }, settle: () => ({ outcomes: [] }) })
        .dispatchDeadlineMs,
    ).toBe(600_000);
    for (const providerOrigin of [undefined, "https://store.tcgplayer.com"])
      expect(() => createTcgplayerMoveToLiveStage({ providerOrigin, stagedCaptureDigest: "e".repeat(64) })).toThrow(
        "move-to-live-qualification-staged-qualification-mismatch",
      );
    // An injected record never qualifies the real host.
    expect(() =>
      createTcgplayerMoveToLiveStage({
        qualification: syntheticMoveQualification(),
        stagedCaptureDigest: "e".repeat(64),
      }),
    ).toThrow("move-to-live-qualification-injected-qualification-refused");
  });

  it("gives the move at least the bound the window gave it, and a Live read its measured time", () => {
    const measured = (move: number, liveRead: number) => ({
      hops: { move: { maximumDurationMs: move }, liveRead: { maximumDurationMs: liveRead } },
    });
    expect(tcgplayerMoveToLiveHopCeilingMs(measured(2_782, 13_783), "move")).toBe(30_000);
    expect(tcgplayerMoveToLiveHopCeilingMs(measured(41_000, 13_783), "move")).toBe(41_000);
    expect(tcgplayerMoveToLiveHopCeilingMs(measured(2_782, 13_783), "liveRead")).toBe(13_783);
  });

  it("builds on loopback only for the staged qualification whose uploads it moves, and the same origin", () => {
    const stage = createTcgplayerMoveToLiveStage({
      qualification: syntheticMoveQualification(),
      providerOrigin: loopback,
      stagedCaptureDigest: "e".repeat(64),
    });
    expect(stage.origin).toBe(loopback);
    expect(() =>
      createTcgplayerMoveToLiveStage({
        qualification: syntheticMoveQualification(),
        providerOrigin: loopback,
        stagedCaptureDigest: "a".repeat(64),
      }),
    ).toThrow("move-to-live-qualification-staged-qualification-mismatch");
    const executor = (moveToLive: typeof stage, providerOrigin = loopback) =>
      createTcgplayerStagedImportExecutor({
        qualification: syntheticQualification(),
        providerOrigin,
        moveToLive,
        clock: { now: () => 0 },
        settle: () => ({ outcomes: [] }),
      });
    expect(() => executor(stage)).not.toThrow();
    expect(() => executor(stage, "http://127.0.0.1:10")).toThrow("staged-qualification-mismatch");
    expect(() =>
      executor({ ...stage, qualification: { ...stage.qualification, stagedCaptureDigest: "a".repeat(64) } }),
    ).toThrow("staged-qualification-mismatch");
  });

  it("names the one move path the send handle admits", () => {
    expect(tcgplayerMoveToLiveAuthority.movePath).toBe(stagedImportLiveMovePath);
  });

  it.each([
    ["grammar-version-changed", { grammarVersion: "TcgplayerMoveToLiveGrammar/v0" }],
    ["founder-session-required", { source: "candidate" }],
    ["scope-unqualified", { scope: "all-staged" }],
    ["quantity-semantics-unqualified", { quantity: "absolute" }],
    ["staged-total-untracked", { stagedTotalTracksLive: false }],
    ["staged-after-move-unqualified", { stagedAfterMove: "rows-stay-pending" }],
    ["staged-after-move-unqualified", { stagedAfterMove: true }],
    [
      "form-mapping-changed",
      {
        form: [
          { key: "stagedPricingUploadId", value: { kind: "upload-id" } },
          { key: "scope", value: { kind: "literal", value: "3" } },
          { key: "connectionId", value: { kind: "literal", value: "" } },
          { key: "type", value: { kind: "literal", value: "x" } },
        ],
      },
    ],
    [
      "form-mapping-changed",
      {
        form: [
          { key: "scope", value: { kind: "upload-id" } },
          { key: "connectionId", value: { kind: "literal", value: "" } },
          { key: "stagedPricingUploadId", value: { kind: "literal", value: "fixed" } },
          { key: "type", value: { kind: "literal", value: "x" } },
        ],
      },
    ],
    [
      "readback-header-changed",
      { liveReadback: { header: tcgplayerLiveExportHeader.slice(1), maxBytes: 1, maxRecords: 1 } },
    ],
    ["live-visibility-exceeds-floor", { liveVisibleWithinMs: 45_000 }],
    [
      "live-visibility-exceeds-floor",
      { liveVisibleWithinMs: 61_000, hops: { move: { maximumDurationMs: 1 }, liveRead: { maximumDurationMs: 1 } } },
    ],
    // A fast measured move still runs under the reviewed 30-second ceiling, and visibility is judged against that.
    [
      "live-visibility-exceeds-floor",
      { liveVisibleWithinMs: 30_001, hops: { move: { maximumDurationMs: 1 }, liveRead: { maximumDurationMs: 1 } } },
    ],
    ["invalid-record", { extra: true }],
    [
      "invalid-record",
      { acknowledgement: { ...syntheticMoveQualification().acknowledgement, refusalLists: ["Errors"] } },
    ],
    ["invalid-record", { acknowledgement: { ...syntheticMoveQualification().acknowledgement, refusalLists: [] } }],
    ["invalid-record", { acknowledgement: { ...syntheticMoveQualification().acknowledgement, status: 204 } }],
    ["invalid-record", { liveReadback: { header: tcgplayerLiveExportHeader, maxBytes: 33_554_433, maxRecords: 1 } }],
  ])("refuses a record that fails %s", (code, patch) => {
    expect(() => decodeTcgplayerMoveToLiveQualification(syntheticMoveQualification(patch))).toThrow(
      `move-to-live-qualification-${code}`,
    );
  });

  it("decodes the synthetic record exactly as the window must produce it", () => {
    expect(decodeTcgplayerMoveToLiveQualification(syntheticMoveQualification())).toMatchObject({
      scope: "named-upload",
      quantity: "additive-at-move",
      stagedTotalTracksLive: true,
      stagedAfterMove: "rows-leave-staged",
      hops: { move: { maximumDurationMs: 30_000 }, liveRead: { maximumDurationMs: 30_000 } },
    });
    // The window records whichever of the two it observed of a moved row in the sparse Staged export.
    expect(
      decodeTcgplayerMoveToLiveQualification(syntheticMoveQualification({ stagedAfterMove: "rows-stay-tracking-live" }))
        .stagedAfterMove,
    ).toBe("rows-stay-tracking-live");
    const { stagedAfterMove: _omitted, ...without } = syntheticMoveQualification();
    expect(() => decodeTcgplayerMoveToLiveQualification(without)).toThrow("move-to-live-qualification-invalid-record");
  });
});

describe("Live move readback verdict", () => {
  const id = (sku: number) => tcgplayerExternalListingId(`product:${sku}`, "Near Mint");
  const member = (sku: number, basis: [number, number], target: [number, number]): TcgplayerLiveMoveMember => ({
    operationId: `operation-${sku}`,
    externalListingId: id(sku),
    basisTotalQuantity: basis[0],
    basisPriceAmountMinor: basis[1],
    targetQuantity: target[0],
    targetPriceAmountMinor: target[1],
  });
  const authority = {
    origin: "worker",
    method: "GET",
    liveExport: true,
    status: 200,
    contentType: "text/csv",
  } as const;
  const row = (sku: number, total: number, price: number) => ({
    externalKey: `product:${sku}`,
    conditionText: "Near Mint",
    totalQuantity: total,
    priceAmountMinor: price,
  });
  const verdict = (
    members: TcgplayerLiveMoveMember[],
    rows: ReturnType<typeof row>[],
    sales: ReadonlyMap<string, number> | null = null,
    auth: typeof authority | Record<string, unknown> = authority,
    acknowledged = false,
  ) =>
    deriveTcgplayerLiveMoveReadbackVerdict({
      expected: deriveTcgplayerLiveMoveExpectedState(members)!,
      post: { kind: "read", rows },
      sales,
      acknowledged,
      authority: auth as typeof authority,
    });

  it.each([
    ["a raise that landed", [member(1, [1, 100], [3, 100])], [row(1, 3, 100)], null, "applied"],
    ["a price change that landed", [member(1, [1, 100], [1, 150])], [row(1, 1, 150)], null, "applied"],
    ["a lowering with a price change that landed", [member(1, [3, 115], [1, 100])], [row(1, 1, 100)], null, "applied"],
    [
      "a lowering at the same price, without a ledger",
      [member(1, [3, 100], [1, 100])],
      [row(1, 1, 100)],
      null,
      "sales-unaccounted",
    ],
    [
      "a raise less a sale, without a ledger",
      [member(1, [1, 100], [3, 100])],
      [row(1, 2, 100)],
      null,
      "sales-unaccounted",
    ],
    [
      "a raise less a sale the ledger accounts for",
      [member(1, [1, 100], [3, 100])],
      [row(1, 2, 100)],
      new Map([[id(1), 1]]),
      "applied",
    ],
    [
      "a ledger that over-accounts",
      [member(1, [1, 100], [3, 100])],
      [row(1, 2, 100)],
      new Map([[id(1), 2]]),
      "quantity-mismatch",
    ],
    ["more than the target", [member(1, [1, 100], [3, 100])], [row(1, 4, 100)], null, "quantity-mismatch"],
    ["an old price", [member(1, [1, 100], [1, 150])], [row(1, 1, 100)], null, "price-mismatch"],
    ["an absent member", [member(1, [1, 100], [3, 100])], [row(2, 3, 100)], null, "member-absent"],
    [
      "another condition only",
      [member(1, [1, 100], [3, 100])],
      [{ ...row(1, 3, 100), conditionText: "Lightly Played" }],
      null,
      "member-absent",
    ],
  ] as const)("judges %s", (_name, members, rows, sales, expected) => {
    const result = verdict([...members], [...rows], sales);
    expect(result.kind === "applied" ? "applied" : result.reason).toBe(expected);
    expect(isTcgplayerLiveMoveReadbackVerdict(result)).toBe(true);
  });

  it("proves an acknowledged lowering at the same price once Live shows exactly the target", () => {
    const lowering = [member(1, [3, 100], [1, 100])];
    const judge = (rows: ReturnType<typeof row>[]) => verdict(lowering, rows, null, authority, true);
    expect(judge([row(1, 1, 100)])).toMatchObject({ kind: "applied" });
    // The acknowledgement accounts for no sale, and Live is still what decides.
    expect(judge([row(1, 0, 100)])).toMatchObject({ reason: "sales-unaccounted" });
    expect(judge([row(1, 3, 100)])).toMatchObject({ reason: "quantity-mismatch" });
    expect(judge([row(1, 1, 150)])).toMatchObject({ reason: "price-mismatch" });
  });

  it("never proves a move from another authority or an unread export", () => {
    const members = [member(1, [1, 100], [3, 100])];
    for (const auth of [
      { ...authority, liveExport: false },
      { ...authority, status: 302 },
      { ...authority, origin: "page" },
      { ...authority, contentType: "text/html" },
    ])
      expect(verdict(members, [row(1, 3, 100)], null, auth)).toMatchObject({ reason: "authority-unavailable" });
    for (const reason of ["unreadable-readback", "overflow-readback"] as const)
      expect(
        deriveTcgplayerLiveMoveReadbackVerdict({
          expected: deriveTcgplayerLiveMoveExpectedState(members)!,
          post: { kind: "unread", reason },
          sales: null,
          acknowledged: true,
          authority,
        }),
      ).toMatchObject({ kind: "outcome-unknown", reason });
  });

  it("parses only the pinned Live header and refuses an overflow", () => {
    const line = (cells: Record<string, string>) =>
      tcgplayerLiveExportHeader.map((column) => cells[column] ?? "").join(",");
    const cells = {
      "TCGplayer Id": "1",
      "Product Line": "Synthetic Line",
      "Set Name": "Synthetic Set",
      "Product Name": "Synthetic",
      Condition: "Near Mint",
      "Total Quantity": "3",
      "Add to Quantity": "0",
      "TCG Marketplace Price": "1.00",
    };
    const csv = [tcgplayerLiveExportHeader.join(","), line(cells)].join("\r\n");
    expect(parseTcgplayerLiveMoveRead(csv, 10)).toMatchObject({
      kind: "read",
      rows: [{ externalKey: "product:1", totalQuantity: 3 }],
    });
    expect(parseTcgplayerLiveMoveRead(csv.replace("TCGplayer Id", "Id"), 10)).toEqual({
      kind: "unread",
      reason: "unreadable-readback",
    });
    expect(parseTcgplayerLiveMoveRead([csv, line({ ...cells, "TCGplayer Id": "2" })].join("\r\n"), 1)).toEqual({
      kind: "unread",
      reason: "overflow-readback",
    });
  });

  it("journals only well-formed, distinct members, sorted by operation", () => {
    const state = deriveTcgplayerLiveMoveExpectedState([member(2, [1, 1], [1, 1]), member(1, [1, 1], [2, 1])])!;
    expect(state.members.map((item) => item.operationId)).toEqual(["operation-1", "operation-2"]);
    expect(isTcgplayerLiveMoveExpectedState(state)).toBe(true);
    expect(deriveTcgplayerLiveMoveExpectedState([])).toBeNull();
    expect(deriveTcgplayerLiveMoveExpectedState([member(1, [1, 1], [1, 1]), member(1, [1, 1], [1, 1])])).toBeNull();
    expect(
      deriveTcgplayerLiveMoveExpectedState([{ ...member(1, [1, 1], [1, 1]), externalListingId: "product:1" }]),
    ).toBeNull();
    expect(deriveTcgplayerLiveMoveExpectedState([{ ...member(1, [1, 1], [1, 1]), targetQuantity: -1 }])).toBeNull();
    expect(isTcgplayerLiveMoveExpectedState({ members: [...state.members].reverse() })).toBe(false);
    expect(isTcgplayerLiveMoveExpectedState({ members: [{ ...state.members[0], note: 1 }] })).toBe(false);
  });

  it("persists only the closed verdict grammar", () => {
    const counts = { postRows: 1, members: 1, soldUnits: 0 };
    expect(isTcgplayerLiveMoveReadbackVerdict({ kind: "applied", counts })).toBe(true);
    for (const value of [
      { kind: "applied", counts, reason: "x" },
      { kind: "outcome-unknown", reason: "guess", counts },
      { kind: "staged", counts },
      { kind: "applied", counts: { ...counts, members: 0 } },
      { kind: "applied", counts: { ...counts, extra: 1 } },
    ])
      expect(isTcgplayerLiveMoveReadbackVerdict(value)).toBe(false);
  });
});
