import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { tcgplayerExternalListingId } from "../../tcgplayer-csv/domain/composition";
import {
  bindConnectorReadbackRun,
  decodeConnectorReadbackRunBinding,
  type ConnectorReadbackRunBinding,
} from "../../tcgplayer-csv/domain/connector-readback-run";
import { channelSyncRunEventCodec } from "../../tcgplayer-csv/domain/codec";
import {
  assertChannelSyncRunMoveAdmission,
  assertChannelSyncRunSettlement,
  deriveClaimedOperationOutcomes,
} from "../../tcgplayer-csv/domain/lifecycle";
import type { ChannelSyncRun } from "../../tcgplayer-csv/domain/contracts";
import type { StagedLeftover } from "../../connector-feed/domain/staged-live-basis";
import type { ClaimedReservationRunSettlement } from "../../outbound-sync/domain/contracts";
import { assertConnectorRunSettlement } from "../../connector-feed/domain/run-settlement";
import { recordedTcgplayerMoveToLiveQualification } from "../domain/tcgplayer-move-to-live-qualification";
import { tcgplayerStagedImportRunSettlement } from "../domain/tcgplayer-staged-import-executor";
import {
  continuationSentinel,
  executorFixture,
  privateSentinel,
  standInProvider,
  syntheticMoveQualification,
} from "./staged-import-executor-test-support";

/**
 * Move to Live through the real coordinator, the floor-paced send and the stand-in provider on loopback.
 * The stand-in moves only the named upload and adds its delta to Live at move time.
 * Issue: https://github.com/chase-sets/chase-sets/issues/12495
 */
const provider = standInProvider();
let origin: string;
beforeAll(async () => {
  origin = await provider.start();
});
afterAll(() => provider.stop());
beforeEach(() => {
  Object.assign(provider.state, standInProvider().state);
});

const read = "GET /Admin/Pricing/DownloadStagedInventoryExportCSV";
const bracket = [
  read,
  read,
  "POST /admin/pricing/initializeexportcsv",
  "POST /admin/pricing/uploadexportcsv",
  "POST /admin/pricing/finalizeexportcsv",
  read,
];
const move = "POST /admin/pricing/movetolive";
const liveRead = "GET /Admin/Pricing/DownloadMyExportCSV?type=Pricing";
const listing101 = tcgplayerExternalListingId("product:101", "Near Mint");
const listing102 = tcgplayerExternalListingId("product:102", "Near Mint");

type Fixture = Awaited<ReturnType<typeof moving>>;

async function moving(options: Parameters<typeof executorFixture>[2] = {}) {
  const f = await executorFixture(origin, provider, { moveQualification: syntheticMoveQualification(), ...options });
  // The basis endpoint's claim, captured before the run consumes it, for the server's own bind below.
  const claimed = (f.claims[0] as typeof f.claim).operations;
  // The production run law, so every settlement below is one the server would accept or refuse.
  f.settle.mockImplementation((unit, run, decision) => {
    f.decisions.push(decision);
    return tcgplayerStagedImportRunSettlement(unit, run, decision);
  });
  return Object.assign(f, { claimed });
}

const settlements = (f: Readonly<{ reports: readonly string[] }>) =>
  f.reports.filter((body) => body.includes("runSettlement")).map((body) => JSON.parse(body));

/** The server's own bound run, admitted move and settlement law for what the extension reported. */
async function serverLaw(f: Fixture) {
  const bind = f.binds[0] as { reservationId: string; stagedRun: ConnectorReadbackRunBinding };
  const binding = decodeConnectorReadbackRunBinding(bind.stagedRun);
  const claimed = f.claimed;
  const { run } = await bindConnectorReadbackRun({
    connectionId: f.input.connectionId,
    reservationId: bind.reservationId,
    claimant: { claimantKind: "connector", claimantId: f.settings.pairingId },
    binding,
    operations: claimed.map((operation) => ({
      ...operation,
      externalListingId: binding.members.find((member) => member.operationId === operation.operationId)!
        .externalListingId,
      claimedUntil: "2099-01-01T00:00:00.000Z",
    })),
    // The server reads the same leftovers again when it binds.
    leftovers: new Map(
      claimed.flatMap((operation) => {
        const own = f.settings.leftovers.get(operation.operationId);
        return own ? [[operation.channelListingId, own as readonly StagedLeftover[]]] : [];
      }),
    ),
    sequence: 1,
    boundAt: "2026-12-16T00:00:00.000Z",
  });
  return { run, batchDigest: binding.batchDigest };
}

function admitted(run: ChannelSyncRun, stagedReadback: unknown): ChannelSyncRun {
  const moveAttemptedAt = new Date(Date.parse(run.uploadAttemptedAt!) + 1).toISOString();
  assertChannelSyncRunMoveAdmission(run, { stagedReadback, moveAttemptedAt });
  return {
    ...run,
    revision: run.revision + 1,
    state: "awaiting-live-verification",
    stagedReadback: stagedReadback as ChannelSyncRun["stagedReadback"],
    liveMove: { moveAttemptedAt, liveReadback: null },
  };
}

describe("Move to Live after a proven Staged bracket", () => {
  it("journals, admits and sends one move, then proves the Live result with a fresh Live export", async () => {
    const f = await moving();
    const atMove: { admissions?: number; journaled?: ReturnType<typeof f.journal.read> } = {};
    f.settings.beforeSend.set("/admin/pricing/movetolive", () => {
      atMove.admissions = f.admissions.length;
      atMove.journaled = f.journal.read(f.input.connectionId);
    });
    expect((await f.run()).outcome).toBe("ok");
    expect(provider.state.log).toEqual([...bracket, move, liveRead]);
    // Evidence journaled and the move admitted once, both before the move left.
    expect(atMove.admissions).toBe(1);
    expect((await atMove.journaled!).reservations[0]!.liveMoveReconciliation).toMatchObject({ read: "pending" });
    const { batchDigest } = (f.binds[0] as { stagedRun: { batchDigest: string } }).stagedRun;
    expect(f.admissions).toEqual([
      {
        reservationId: f.claim.reservationId,
        liveMove: {
          runId: `tcgplayer-staged-${batchDigest}`,
          stagedReadback: { kind: "applied", counts: { preRows: 2, postRows: 2, members: 1 } },
        },
      },
    ]);
    // The move names exactly the bracket's upload, in the qualified field order.
    expect([...provider.state.moves[0]!.entries()]).toEqual([
      ["scope", "synthetic-scope"],
      ["connectionId", ""],
      ["stagedPricingUploadId", continuationSentinel],
      ["type", "synthetic-type"],
    ]);
    expect(provider.state.live[0]).toMatchObject({ "Total Quantity": "1", "TCG Marketplace Price": "1.00" });
    expect(f.decisions).toEqual([
      {
        kind: "live",
        expected: expect.any(Object),
        liveReadback: { kind: "applied", counts: { postRows: 2, members: 2, soldUnits: 0 } },
      },
    ]);
    const [report] = settlements(f);
    expect(report.runSettlement).toEqual({
      runId: `tcgplayer-staged-${batchDigest}`,
      expectedRunRevision: 1,
      fromState: "awaiting-live-verification",
      toState: "applied",
      verificationSnapshotId: null,
      verificationSnapshotGeneration: null,
      uploadAttemptedAt: null,
      uploadFileName: null,
      importSummary: null,
      stagedReadback: null,
      liveReadback: { kind: "applied", counts: { postRows: 2, members: 2, soldUnits: 0 } },
    });
    expect(() => assertConnectorRunSettlement(report.runSettlement)).not.toThrow();
    expect(report.outcomes.map((item: { outcome: unknown }) => item.outcome)).toEqual([
      { kind: "applied", result: { kind: "succeeded", externalListingId: listing101 } },
      { kind: "applied", result: { kind: "succeeded", externalListingId: listing102 } },
    ]);

    // The server admits the move only from awaiting-verification, then accepts exactly this Live settlement.
    const { run } = await serverLaw(f);
    const moved = admitted(
      run,
      f.admissions.map((body) => (body as { liveMove: { stagedReadback: unknown } }).liveMove.stagedReadback)[0],
    );
    expect(() =>
      assertChannelSyncRunMoveAdmission(moved, {
        stagedReadback: moved.stagedReadback,
        moveAttemptedAt: moved.liveMove!.moveAttemptedAt,
      }),
    ).toThrow();
    const settlement = { ...report.runSettlement, context: null } as ClaimedReservationRunSettlement;
    expect(() => assertChannelSyncRunSettlement(moved, settlement)).not.toThrow();
    const settled: ChannelSyncRun = {
      ...moved,
      state: "applied",
      liveMove: { ...moved.liveMove!, liveReadback: settlement.liveReadback! },
    };
    expect(deriveClaimedOperationOutcomes(settled)).toEqual(report.outcomes);
    // Red controls: Live applied needs the Live verdict, and a Staged run can never settle Live.
    expect(() => assertChannelSyncRunSettlement(moved, { ...settlement, liveReadback: undefined })).toThrow();
    expect(() => assertChannelSyncRunSettlement(run, settlement)).toThrow();
    expect(() =>
      deriveClaimedOperationOutcomes({ ...settled, liveMove: { ...settled.liveMove!, liveReadback: null } }),
    ).toThrow();
    const event = {
      type: "channels.tcgplayer-sync-run.transitioned" as const,
      data: {
        runId: settlement.runId,
        reservationId: run.reservationId,
        expectedRevision: settlement.expectedRunRevision,
        fromState: settlement.fromState,
        toState: settlement.toState,
        verificationSnapshotId: null,
        verificationSnapshotGeneration: null,
        uploadAttemptedAt: null,
        uploadFileName: null,
        importSummary: null,
        stagedReadback: null,
        liveReadback: settlement.liveReadback,
      },
    };
    const stored = channelSyncRunEventCodec.encode(event);
    expect(
      channelSyncRunEventCodec.decode(
        JSON.parse(JSON.stringify({ eventType: stored.eventType, payload: stored.payload })),
      ),
    ).toEqual(event);

    // Journaled once: a restart sends nothing and reports nothing new; no seller cell is retained.
    const sent = provider.state.log.length;
    await f.restart();
    expect(provider.state.log).toHaveLength(sent);
    expect(settlements(f)).toHaveLength(1);
    const retained = [JSON.stringify(await f.journal.read(f.input.connectionId)), ...f.reports].join("\n");
    for (const secret of [privateSentinel, continuationSentinel, "Synthetic Product"])
      expect(retained).not.toContain(secret);
  });

  it.each([
    ["invalid input", () => Response.json({ code: "report-refused", reason: "invalid-input" }, { status: 400 })],
    [
      "a stale fence (a newer sale or stock desire)",
      () => Response.json({ code: "report-refused", reason: "stale-fence" }, { status: 409 }),
    ],
  ])(
    "never sends the move when the server refuses its admission with %s, and settles Staged-applied",
    async (_name, refusal) => {
      const f = await moving();
      f.settings.admitResponse = refusal;
      expect((await f.run()).outcome).toBe("ok");
      expect(provider.state.log).toEqual(bracket);
      expect(f.admissions).toHaveLength(1);
      expect(f.decisions.map((decision) => decision.kind)).toEqual(["staged"]);
      expect(settlements(f)[0].runSettlement).toMatchObject({
        fromState: "awaiting-verification",
        toState: "staged-applied",
      });
      expect(provider.state.live[0]).toMatchObject({ "Total Quantity": "3", "TCG Marketplace Price": "1.15" });
    },
  );

  it("holds unknown when the admission's answer is lost, never moves, and reconciles with one Live read", async () => {
    const f = await moving();
    f.settings.admitResponse = () => Response.json({ code: "internal" }, { status: 500 });
    expect((await f.run()).outcome).toBe("unknown");
    expect(provider.state.log).toEqual(bracket);
    expect(provider.state.moves).toHaveLength(0);
    await f.restart();
    // Exactly one Live read, no Staged read and no move: Live still shows the old price.
    expect(provider.state.log).toEqual([...bracket, liveRead]);
    expect(f.decisions).toMatchObject([
      { kind: "live", liveReadback: { kind: "outcome-unknown", reason: "price-mismatch" } },
    ]);
    expect(settlements(f)[0].runSettlement).toMatchObject({ toState: "application-unknown" });
  });

  it.each([
    [
      "a refusal list that is not empty",
      () => (provider.state.moveBody = JSON.stringify({ Moved: [], Refused: [{ SkuId: 101 }] })),
    ],
    ["an unexpected status", () => (provider.state.moveStatus = 202)],
    ["an extra key", () => (provider.state.moveBody = JSON.stringify({ Moved: [], Refused: [], Note: "x" }))],
  ])("treats a move answered with %s as unknown and proves it only by one Live read", async (_name, arrange) => {
    const f = await moving();
    arrange();
    expect((await f.run()).outcome).toBe("unknown");
    expect(f.decisions).toEqual([]);
    expect(provider.state.log).toEqual([...bracket, move]);
    const journal = await f.journal.read(f.input.connectionId);
    expect(journal.reservations[0]!.liveMoveReconciliation?.read).toBe("pending");
    await f.restart();
    expect(provider.state.log).toEqual([...bracket, move, liveRead]);
    // The acknowledgement was never proof either way: the stand-in moved (or not) and Live decides.
    const landed = provider.state.live[0]!["TCG Marketplace Price"] === "1.00";
    expect(f.decisions).toMatchObject([
      { kind: "live", liveReadback: { kind: landed ? "applied" : "outcome-unknown" } },
    ]);
    expect((await f.journal.read(f.input.connectionId)).reservations[0]!.liveMoveReconciliation?.read).toBe("spent");
    const sent = provider.state.log.length;
    await f.restart();
    expect(provider.state.log).toHaveLength(sent);
  });

  it("holds a move whose connection dropped unknown with no read, since its hop left no measurable floor", async () => {
    const f = await moving();
    provider.state.dropMove = true;
    expect((await f.run()).outcome).toBe("unknown");
    expect(provider.state.log).toEqual([...bracket, move]);
    const result = await f.restart();
    // Never a second move, a Staged read or an inferred rollback; the run waits for its lease to lapse.
    expect(result.outcome).toBe("unknown");
    expect(provider.state.log).toEqual([...bracket, move]);
    expect(f.decisions).toEqual([]);
    expect((await f.journal.read(f.input.connectionId)).reservations[0]!.liveMoveReconciliation?.read).toBe("pending");
  });

  it("reconciles an unusable post-move Live read with exactly one later Live read, a full floor later", async () => {
    const f = await moving();
    provider.state.liveReadStatus.set(1, 503);
    const starts: number[] = [];
    f.settings.beforeSend.set("/Admin/Pricing/DownloadMyExportCSV", () => starts.push(f.ports.clock.monotonic()));
    expect((await f.run()).outcome).toBe("unknown");
    expect(f.decisions).toEqual([]);
    await f.restart();
    expect(provider.state.log).toEqual([...bracket, move, liveRead, liveRead]);
    expect(starts.at(-1)! - starts.at(-2)!).toBeGreaterThanOrEqual(60_000);
    expect(f.decisions).toMatchObject([{ kind: "live", liveReadback: { kind: "applied" } }]);
    expect(settlements(f)[0].runSettlement).toMatchObject({ toState: "applied" });
  });

  it.each([
    [
      "the move never landed",
      () => (provider.state.applyOnMove = false),
      {},
      { kind: "outcome-unknown", reason: "price-mismatch" },
    ],
    [
      "a member is missing from Live",
      () => provider.state.beforeLiveRead.set(1, (rows) => rows.splice(1, 1)),
      {},
      { kind: "outcome-unknown", reason: "member-absent" },
    ],
    [
      "Live holds more than the target",
      () => provider.state.beforeLiveRead.set(1, (rows) => (rows[1]!["Total Quantity"] = "2")),
      {},
      { kind: "outcome-unknown", reason: "quantity-mismatch" },
    ],
    [
      "a sale lowered Live with no sales ledger",
      () => provider.state.beforeLiveRead.set(1, (rows) => (rows[1]!["Total Quantity"] = "0")),
      {},
      { kind: "outcome-unknown", reason: "sales-unaccounted" },
    ],
    [
      "a sale lowered Live and a complete ledger accounts for it",
      () => provider.state.beforeLiveRead.set(1, (rows) => (rows[1]!["Total Quantity"] = "0")),
      { sales: async () => new Map([[listing102, 1]]) },
      { kind: "applied", counts: { postRows: 2, members: 2, soldUnits: 1 } },
    ],
    [
      "a sales ledger that does not account for the difference",
      () => provider.state.beforeLiveRead.set(1, (rows) => (rows[1]!["Total Quantity"] = "0")),
      { sales: async () => new Map([[listing102, 2]]) },
      { kind: "outcome-unknown", reason: "quantity-mismatch" },
    ],
  ])("settles from a complete Live read when %s", async (_name, arrange, options, verdict) => {
    const f = await moving(options);
    arrange();
    expect((await f.run()).outcome).toBe("ok");
    expect(provider.state.log).toEqual([...bracket, move, liveRead]);
    expect(f.decisions).toMatchObject([{ kind: "live", liveReadback: verdict }]);
    const [report] = settlements(f);
    expect(report.runSettlement).toMatchObject({
      fromState: "awaiting-live-verification",
      toState: verdict.kind === "applied" ? "applied" : "application-unknown",
    });
    // Never an inferred rollback or a second move.
    expect(provider.state.moves).toHaveLength(1);
    const { run } = await serverLaw(f);
    const moved = admitted(run, (f.admissions[0] as { liveMove: { stagedReadback: unknown } }).liveMove.stagedReadback);
    expect(() => assertChannelSyncRunSettlement(moved, { ...report.runSettlement, context: null })).not.toThrow();
    // Red control: an unproven Live result can never settle applied.
    if (verdict.kind !== "applied")
      expect(() =>
        assertChannelSyncRunSettlement(moved, { ...report.runSettlement, context: null, toState: "applied" }),
      ).toThrow();
  });

  // Each member's target is 1 at 1.00. Issue: https://github.com/chase-sets/chase-sets/issues/13387
  describe("after an earlier change was uploaded but not confirmed on Live", () => {
    type Cells = readonly [total: string, pending: string, price: string];
    const wait = ([total, pending, price]: Cells) =>
      Object.assign(provider.state.rows[0]!, {
        "Total Quantity": total,
        "Add to Quantity": pending,
        "TCG Marketplace Price": price,
      });

    it.each([
      ["a quantity it still has to change", ["3", "1.15"], ["2", "-1", "1.30"], [-1, 130], "-1"],
      ["a quantity it has to turn around", ["0", "1.15"], ["4", "4", "1.15"], [4, 115], "-3"],
      ["a quantity that already equals the target", ["3", "1.15"], ["1", "-2", "1.00"], [-2, 100], "0"],
      ["a price that already equals the target", ["1", "1.15"], ["1", "0", "1.00"], [0, 100], "0"],
    ] as const)("finishes %s and proves the exact target on Live", async (_name, live, staged, left, delta) => {
      const f = await moving();
      Object.assign(provider.state.live[0]!, { "Total Quantity": live[0], "TCG Marketplace Price": live[1] });
      wait(staged);
      f.settings.leftovers.set("operation-1", [{ addToQuantity: left[0], priceAmountMinor: left[1] }]);
      expect((await f.run()).outcome).toBe("ok");
      expect(provider.state.log).toEqual([...bracket, move, liveRead]);
      expect(provider.state.uploads[0]!.get("data[0][AddToQuantity]")).toBe(delta);
      expect(provider.state.live[0]).toMatchObject({ "Total Quantity": "1", "TCG Marketplace Price": "1.00" });
      expect(f.decisions).toMatchObject([{ kind: "live", liveReadback: { kind: "applied" } }]);
      const [report] = settlements(f);
      expect(report.runSettlement).toMatchObject({ toState: "applied" });
      const { run } = await serverLaw(f);
      // The run records what Live held, so the next leftover is read off the same way.
      expect(run.members.find((member) => member.operationId === "operation-1")).toMatchObject({
        memberKind: "composed",
        basisTotalQuantity: Number(live[0]),
      });
      const moved = admitted(
        run,
        (f.admissions[0] as { liveMove: { stagedReadback: unknown } }).liveMove.stagedReadback,
      );
      expect(() => assertChannelSyncRunSettlement(moved, { ...report.runSettlement, context: null })).not.toThrow();
    });

    it("writes nothing over a pending change Chase Sets did not make", async () => {
      const f = await moving();
      wait(["2", "-1", "1.30"]);
      f.settings.leftovers.set("operation-1", [
        { addToQuantity: -1, priceAmountMinor: 115 },
        { addToQuantity: -2, priceAmountMinor: 130 },
      ]);
      await f.run();
      expect(provider.state.log).toEqual([read]);
      expect(provider.state.rows[0]).toMatchObject({ "Add to Quantity": "-1", "TCG Marketplace Price": "1.30" });
    });

    it.each([
      ["was moved", ["3", "0", "1.15"]],
      ["was edited", ["1", "-2", "1.30"]],
    ] as const)("writes nothing when the leftover %s before the upload", async (_name, changed) => {
      const f = await moving();
      wait(["2", "-1", "1.30"]);
      f.settings.leftovers.set("operation-1", [{ addToQuantity: -1, priceAmountMinor: 130 }]);
      provider.state.beforeRead.set(2, () => wait(changed));
      await f.run();
      expect(provider.state.log).toEqual([read, read]);
      expect(provider.state.uploads).toHaveLength(0);
    });

    it("moves nothing if TCGplayer replaced what waited instead of adding to it", async () => {
      const f = await moving();
      wait(["2", "-1", "1.30"]);
      f.settings.leftovers.set("operation-1", [{ addToQuantity: -1, priceAmountMinor: 130 }]);
      provider.state.beforeRead.set(3, () => wait(["2", "-1", "1.00"]));
      expect((await f.run()).outcome).toBe("unknown");
      expect(provider.state.log).toEqual(bracket);
      expect(f.admissions).toEqual([]);
      expect(provider.state.moves).toHaveLength(0);
      expect(provider.state.live[0]).toMatchObject({ "Total Quantity": "3", "TCG Marketplace Price": "1.15" });
    });
  });

  describe("on the recorded founder qualification", () => {
    // The stand-in's staged record has its own digest; everything else is the recorded record unchanged.
    const recorded = {
      ...(recordedTcgplayerMoveToLiveQualification as Record<string, unknown>),
      stagedCaptureDigest: "e".repeat(64),
    };
    const answer = (update: readonly unknown[], extra: Record<string, unknown> = {}) =>
      JSON.stringify({ Success: [], Warning: [], Error: [], Update: update, ...extra });
    const item = (sku: number) => ({ ProductConditionId: sku, Message: "x".repeat(140) });

    it("sends the observed form and proves the move", async () => {
      const f = await moving({ moveQualification: recorded });
      provider.state.moveBody = answer([item(101)]);
      expect((await f.run()).outcome).toBe("ok");
      expect([...provider.state.moves[0]!.entries()]).toEqual([
        ["scope", "3"],
        ["connectionId", ""],
        ["stagedPricingUploadId", continuationSentinel],
        ["type", "Pricing"],
      ]);
      expect(f.decisions).toMatchObject([{ kind: "live", liveReadback: { kind: "applied" } }]);
    });

    it("accepts the answer of a full 500-row batch, which is larger than a staging acknowledgement", async () => {
      const f = await moving({ moveQualification: recorded });
      provider.state.moveBody = answer(Array.from({ length: 500 }, (_, index) => item(1_000_000 + index)));
      expect(provider.state.moveBody.length).toBeGreaterThan(65_536);
      expect(provider.state.moveBody.length).toBeLessThan(94_840);
      expect((await f.run()).outcome).toBe("ok");
      expect(f.decisions).toMatchObject([{ kind: "live", liveReadback: { kind: "applied" } }]);
    });

    it("accepts an answer larger than the window's own estimate for a full batch", async () => {
      const f = await moving({ moveQualification: recorded });
      const body = answer(Array.from({ length: 500 }, (_, index) => item(1_000_000 + index)));
      provider.state.moveBody = body + " ".repeat(100_000);
      expect((await f.run()).outcome).toBe("ok");
      expect(f.decisions).toMatchObject([{ kind: "live", liveReadback: { kind: "applied" } }]);
    });

    it("holds the move unknown when a list the window never saw filled names a listing", async () => {
      for (const list of ["Success", "Warning", "Error"]) {
        Object.assign(provider.state, standInProvider().state);
        const f = await moving({ moveQualification: recorded });
        provider.state.moveBody = answer([], { [list]: [item(101)] });
        expect((await f.run()).outcome).toBe("unknown");
        expect(f.decisions).toEqual([]);
      }
    });
  });

  it("reads a Live export larger than the store the qualification measured", async () => {
    const { liveReadback, ...record } = syntheticMoveQualification();
    const f = await moving({
      moveQualification: { ...record, liveReadback: { ...liveReadback, maxBytes: 1, maxRecords: 1 } },
    });
    expect((await f.run()).outcome).toBe("ok");
    expect(f.decisions).toMatchObject([{ kind: "live", liveReadback: { kind: "applied" } }]);
  });

  it("gives every export read of the reservation room for a two-minute answer", async () => {
    const f = await moving();
    let reads = 0;
    for (const path of ["/Admin/Pricing/DownloadStagedInventoryExportCSV", "/Admin/Pricing/DownloadMyExportCSV"])
      f.settings.beforeSend.set(path, () => {
        // The basis read runs before the dispatch and has its own time.
        reads += 1;
        if (reads > 1) f.advance(110_000);
      });
    expect((await f.run()).outcome).toBe("ok");
    expect(reads).toBe(4);
    expect(provider.state.log).toEqual([...bracket, move, liveRead]);
    expect(f.decisions).toMatchObject([{ kind: "live", liveReadback: { kind: "applied" } }]);
  });

  it("gives the one Live reconciliation read the same room", async () => {
    const f = await moving();
    provider.state.liveReadStatus.set(1, 503);
    expect((await f.run()).outcome).toBe("unknown");
    f.settings.beforeSend.set("/Admin/Pricing/DownloadMyExportCSV", () => f.advance(120_000));
    await f.restart();
    expect(provider.state.log).toEqual([...bracket, move, liveRead, liveRead]);
    expect(f.decisions).toMatchObject([{ kind: "live", liveReadback: { kind: "applied" } }]);
  });

  it("stops at Staged-applied without the move stage, so nothing reaches Live", async () => {
    const f = await executorFixture(origin, provider);
    f.settle.mockImplementation((unit, run, decision) => {
      f.decisions.push(decision);
      return tcgplayerStagedImportRunSettlement(unit, run, decision);
    });
    expect((await f.run()).outcome).toBe("ok");
    expect(provider.state.log).toEqual(bracket);
    expect(f.admissions).toEqual([]);
    expect(settlements(f)[0].runSettlement).toMatchObject({ toState: "staged-applied" });
    expect(provider.state.live[0]).toMatchObject({ "Total Quantity": "3" });
  });
});
