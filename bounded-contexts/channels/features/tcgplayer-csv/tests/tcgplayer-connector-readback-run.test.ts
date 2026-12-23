import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { canonicalJson } from "../../outbound-sync/domain/validation";
import type { ClaimedReservationRunSettlement } from "../../outbound-sync/domain/contracts";
import { channelSyncRunEventCodec } from "../domain/codec";
import { tcgplayerExternalListingId } from "../domain/composition";
import {
  bindConnectorReadbackRun,
  connectorReadbackRunId,
  decodeConnectorReadbackRunBinding,
  type ConnectorReadbackRunBinding,
  type ConnectorReadbackRunBindingMember,
  type ConnectorReadbackRunOperation,
} from "../domain/connector-readback-run";
import type { ChannelSyncRun } from "../domain/contracts";
import { formatTcgplayerMinorUnits } from "../domain/csv";
import {
  assertChannelSyncRunMoveAdmission,
  assertChannelSyncRunSettlement,
  deriveClaimedOperationOutcomes,
} from "../domain/lifecycle";

const connectionId = "connection-synthetic";
const reservationId = "reservation-synthetic";
const claimant = { claimantKind: "connector", claimantId: "pairing-synthetic" } as const;
const boundAt = "2026-12-15T10:00:00.000Z";
const header = ["TCGplayer Id", "Product Line", "Condition", "Add to Quantity", "TCG Marketplace Price"];
const listingId = (key: string, condition: string) => tcgplayerExternalListingId(key, condition);

function operation(index: number, quantity: number, amountMinor: number): ConnectorReadbackRunOperation {
  return {
    operationId: `operation-${index}`,
    attemptId: `attempt-${index}`,
    claimGeneration: 1,
    desiredStateSequence: 4,
    payloadDigest: String(index).repeat(64),
    channelListingId: `channel-listing-${index}`,
    listingId: `listing-${index}`,
    listingRevision: 2,
    payload: {
      kind: "draft",
      draft: {
        channelListingId: `channel-listing-${index}`,
        listingRevision: 2,
        quantity,
        price: { currency: "USD", amountMinor },
      },
    },
    externalListingId: listingId(`product:${index}`, "Near Mint"),
    claimedUntil: index === 1 ? "2026-12-15T10:30:00.000Z" : "2026-12-15T10:20:00.000Z",
  };
}
const operations = (): ConnectorReadbackRunOperation[] => [operation(1, 3, 150), operation(2, 2, 200)];

function member(
  index: number,
  target: readonly [number, number],
  basis: readonly [number, number],
): ConnectorReadbackRunBindingMember {
  const satisfied = target[0] === basis[0] && target[1] === basis[1];
  return {
    operationId: `operation-${index}`,
    attemptId: `attempt-${index}`,
    claimGeneration: 1,
    desiredStateSequence: 4,
    payloadDigest: String(index).repeat(64),
    externalListingId: listingId(`product:${index}`, "Near Mint"),
    targetQuantity: target[0],
    targetPriceAmountMinor: target[1],
    externalKey: `product:${index}`,
    basisTotalQuantity: basis[0],
    basisPriceAmountMinor: basis[1],
    csvRow: satisfied
      ? null
      : {
          "TCGplayer Id": String(index),
          "Product Line": "Magic",
          Condition: "Near Mint",
          "Add to Quantity": String(target[0] - basis[0]),
          "TCG Marketplace Price": formatTcgplayerMinorUnits(target[1]),
        },
  };
}

/** The extension's own digest document: the composed basis run without its digest. */
function digested(
  members: readonly ConnectorReadbackRunBindingMember[],
  csvHeader = header,
): ConnectorReadbackRunBinding {
  const document = {
    connectionId,
    reservationId,
    pairingId: claimant.claimantId,
    members,
    composedRows: members.flatMap((item) => (item.csvRow ? [item.csvRow] : [])),
  };
  return {
    batchDigest: createHash("sha256").update(canonicalJson(document)).digest("hex"),
    csvHeader,
    members,
  };
}
const members = () => [member(1, [3, 150], [1, 100]), member(2, [2, 200], [2, 200])];
const bind = (binding: ConnectorReadbackRunBinding, ops = operations(), patch: Record<string, unknown> = {}) =>
  bindConnectorReadbackRun({
    connectionId,
    reservationId,
    claimant,
    binding: decodeConnectorReadbackRunBinding(JSON.parse(JSON.stringify(binding))),
    operations: ops,
    sequence: 7,
    boundAt,
    ...patch,
  });

describe("tcgplayer-connector-readback-run (synthetic, no provider authority)", () => {
  it("binds the partition in awaiting-verification with the upload attempt recorded before any write", async () => {
    const binding = digested(members());
    const { run, csvHeader } = await bind(binding);
    expect(run).toMatchObject({
      runId: connectorReadbackRunId(binding.batchDigest),
      revision: 0,
      state: "awaiting-verification",
      basisKind: "connector-readback",
      basisSnapshotId: null,
      basisDigest: binding.batchDigest,
      uploadAttemptedAt: boundAt,
      uploadFileName: `chase-sets-staged-${binding.batchDigest.slice(0, 16)}.csv`,
      leaseExpiresAt: "2026-12-15T10:20:00.000Z",
      stagedReadback: null,
    });
    expect(run.members.map((item) => [item.memberKind, item.conditionText, item.basisSnapshotId])).toEqual([
      ["composed", "Near Mint", null],
      ["already-satisfied", "Near Mint", null],
    ]);
    const encoded = channelSyncRunEventCodec.encode({
      type: "channels.tcgplayer-sync-run.connector-bound",
      data: { run, csvHeader },
    });
    expect(channelSyncRunEventCodec.decode(JSON.parse(JSON.stringify(encoded)))).toEqual({
      type: "channels.tcgplayer-sync-run.connector-bound",
      data: { run, csvHeader },
    });
  });

  it.each([
    [
      "a tampered cell under the declared digest",
      "invalid-input",
      () => {
        const binding = digested(members());
        const forged = structuredClone(binding) as unknown as { members: { csvRow: Record<string, string> | null }[] };
        forged.members[0]!.csvRow!["Add to Quantity"] = "9";
        return { binding: forged as unknown as ConnectorReadbackRunBinding };
      },
    ],
    [
      "a well-formed digest over a different batch",
      "invalid-input",
      () => ({ binding: { ...digested(members()), batchDigest: "a".repeat(64) } }),
    ],
    [
      "a digest the extension computed for another pairing",
      "invalid-input",
      () => ({
        binding: digested(members()),
        patch: { claimant: { claimantKind: "connector", claimantId: "pairing-other" } },
      }),
    ],
    [
      "a target that differs from the claimed payload",
      "stale-fence",
      () => ({
        binding: digested([member(1, [5, 150], [1, 100]), member(2, [2, 200], [2, 200])]),
      }),
    ],
    [
      "a link the seller does not hold for this desire",
      "stale-fence",
      () => ({
        binding: digested(members()),
        ops: [{ ...operation(1, 3, 150), externalListingId: null }, operation(2, 2, 200)],
      }),
    ],
    [
      "a different listing id than the seller's link",
      "stale-fence",
      () => ({
        binding: digested(members()),
        ops: [{ ...operation(1, 3, 150), externalListingId: listingId("product:1", "Damaged") }, operation(2, 2, 200)],
      }),
    ],
    [
      "a stale attempt fence",
      "stale-fence",
      () => ({
        binding: digested([
          { ...member(1, [3, 150], [1, 100]), attemptId: "attempt-old" },
          member(2, [2, 200], [2, 200]),
        ]),
      }),
    ],
    [
      "a member missing from the reservation",
      "stale-fence",
      () => ({
        binding: digested([member(1, [3, 150], [1, 100])]),
      }),
    ],
    [
      "a satisfied member carrying a row",
      "invalid-input",
      () => ({
        binding: digested([
          member(1, [3, 150], [1, 100]),
          { ...member(2, [2, 200], [2, 200]), csvRow: member(1, [3, 150], [1, 100]).csvRow },
        ]),
      }),
    ],
    [
      "a composed row whose delta is not target minus basis",
      "invalid-input",
      () => {
        const forged = member(1, [3, 150], [1, 100]);
        return {
          binding: digested([
            { ...forged, csvRow: { ...forged.csvRow!, "Add to Quantity": "3" } },
            member(2, [2, 200], [2, 200]),
          ]),
        };
      },
    ],
    [
      "a composed row whose condition differs from its listing",
      "invalid-input",
      () => {
        const forged = member(1, [3, 150], [1, 100]);
        return {
          binding: digested([
            { ...forged, csvRow: { ...forged.csvRow!, Condition: "Damaged" } },
            member(2, [2, 200], [2, 200]),
          ]),
        };
      },
    ],
    [
      "an external key that is not the listing's",
      "invalid-input",
      () => ({
        binding: digested([
          { ...member(1, [3, 150], [1, 100]), externalKey: "product:9" },
          member(2, [2, 200], [2, 200]),
        ]),
      }),
    ],
    [
      "a batch with nothing to write",
      "invalid-input",
      () => ({
        binding: digested([member(1, [3, 150], [3, 150]), member(2, [2, 200], [2, 200])]),
      }),
    ],
    [
      "a row that does not match its header",
      "invalid-input",
      () => ({
        binding: digested(
          members(),
          header.filter((column) => column !== "Product Line"),
        ),
      }),
    ],
    [
      "a binding after the reservation lease",
      "stale-fence",
      () => ({
        binding: digested(members()),
        patch: { boundAt: "2026-12-15T10:20:00.000Z" },
      }),
    ],
    [
      "a manual claimant",
      "stale-fence",
      () => ({
        binding: digested(members()),
        patch: { claimant: { claimantKind: "manual", claimantId: claimant.claimantId } },
      }),
    ],
  ] as const)("refuses %s before any write", async (_name, code, build) => {
    const { binding, ops, patch } = build() as {
      binding: ConnectorReadbackRunBinding;
      ops?: ConnectorReadbackRunOperation[];
      patch?: Record<string, unknown>;
    };
    await expect(bind(binding, ops, patch)).rejects.toMatchObject({ code });
  });

  // Issue: https://github.com/chase-sets/chase-sets/issues/13387
  describe("over a pending change Chase Sets itself left in Staged", () => {
    // Live holds 1 at 1.00 and an earlier upload left +4 at 1.20 waiting, so the target 3 needs 2 less than waits.
    const leftover = { addToQuantity: 4, priceAmountMinor: 120 };
    const finishing = (addToQuantity: string, basisPriceAmountMinor = 120) => {
      const composed = member(1, [3, 150], [1, basisPriceAmountMinor]);
      return digested([
        { ...composed, csvRow: { ...composed.csvRow!, "Add to Quantity": addToQuantity } },
        member(2, [2, 200], [2, 200]),
      ]);
    };
    const own = (...items: (typeof leftover)[]) => ({ leftovers: new Map([["channel-listing-1", items]]) });

    it("binds the delta that finishes it, recording what Live held", async () => {
      const { run } = await bind(finishing("-2"), operations(), own({ ...leftover, priceAmountMinor: 90 }, leftover));
      expect(run.members[0]).toMatchObject({
        memberKind: "composed",
        basisTotalQuantity: 1,
        basisPriceAmountMinor: 120,
        targetQuantity: 3,
        csvRow: expect.objectContaining({ "Add to Quantity": "-2" }),
      });
    });

    it.each([
      ["no upload of its own", finishing("-2"), {}],
      ["another listing's leftover", finishing("-2"), { leftovers: new Map([["channel-listing-2", [leftover]]]) }],
      ["another pending quantity", finishing("-1"), own(leftover)],
      ["another staged price", finishing("-2", 125), own(leftover)],
      ["a delta that is not canonical", finishing("-02"), own(leftover)],
    ])("refuses %s", async (_name, binding, patch) => {
      await expect(bind(binding, operations(), patch)).rejects.toMatchObject({ code: "invalid-input" });
    });

    it("binds a row that already equals the target so it can be moved, and never a satisfied one that does not", async () => {
      const satisfied = member(2, [2, 200], [2, 200]);
      const row = {
        ...member(1, [3, 150], [1, 100]).csvRow!,
        "TCGplayer Id": "2",
        "Add to Quantity": "0",
        "TCG Marketplace Price": "2.00",
      };
      const { run } = await bind(digested([member(1, [3, 150], [1, 100]), { ...satisfied, csvRow: row }]));
      expect(run.members.map((item) => item.memberKind)).toEqual(["composed", "composed"]);
      const unwritten = { ...member(1, [3, 150], [1, 100]), csvRow: null };
      await expect(bind(digested([unwritten, { ...satisfied, csvRow: row }]))).rejects.toMatchObject({
        code: "invalid-input",
      });
    });
  });

  it("refuses an open or unknown member grammar", () => {
    const binding = digested(members());
    expect(() => decodeConnectorReadbackRunBinding({ ...binding, extra: true })).toThrow();
    expect(() =>
      decodeConnectorReadbackRunBinding({ ...binding, members: [{ ...binding.members[0], externalListing: "x" }] }),
    ).toThrow();
    expect(() => decodeConnectorReadbackRunBinding({ ...binding, members: [] })).toThrow();
  });
});

describe("tcgplayer-connector-readback-run settlement law", () => {
  const settlement = (run: ChannelSyncRun, patch: Partial<ClaimedReservationRunSettlement> = {}) =>
    ({
      runId: run.runId,
      expectedRunRevision: 0,
      fromState: "awaiting-verification",
      toState: "application-unknown",
      verificationSnapshotId: null,
      verificationSnapshotGeneration: null,
      uploadAttemptedAt: null,
      uploadFileName: null,
      importSummary: null,
      stagedReadback: {
        kind: "outcome-unknown",
        reason: "non-member-drift",
        counts: { preRows: 2, postRows: 2, members: 1 },
      },
      context: null,
      ...patch,
    }) satisfies ClaimedReservationRunSettlement;

  it("settles unknown from its recorded upload attempt, and never reports a Staged result as publication", async () => {
    const { run } = await bind(digested(members()));
    expect(() => assertChannelSyncRunSettlement(run, settlement(run))).not.toThrow();
    const unknown = deriveClaimedOperationOutcomes({ ...run, state: "application-unknown" });
    expect(unknown.map((item) => item.outcome)).toEqual([{ kind: "outcome-unknown" }, { kind: "outcome-unknown" }]);
    expect(() => deriveClaimedOperationOutcomes({ ...run, state: "applied" })).toThrow();
  });

  it.each([
    [
      "a Staged-applied verdict",
      { toState: "applied", stagedReadback: { kind: "applied", counts: { preRows: 2, postRows: 2, members: 1 } } },
    ],
    ["a second upload attempt", { uploadAttemptedAt: "2026-12-15T10:05:00.000Z", uploadFileName: "other.csv" }],
    ["a validation refusal after binding", { toState: "validation-rejected", stagedReadback: null }],
  ] as const)("refuses %s", async (_name, patch) => {
    const { run } = await bind(digested(members()));
    expect(() =>
      assertChannelSyncRunSettlement(run, settlement(run, patch as Partial<ClaimedReservationRunSettlement>)),
    ).toThrow();
  });
});

describe("tcgplayer-connector-readback-run event compatibility", () => {
  const transition = {
    runId: "run-1",
    reservationId,
    expectedRevision: 0,
    fromState: "awaiting-verification",
    toState: "application-unknown",
    verificationSnapshotId: null,
    verificationSnapshotGeneration: null,
    uploadAttemptedAt: null,
    uploadFileName: null,
    importSummary: null,
  };
  const verdict = {
    kind: "outcome-unknown",
    reason: "incomplete-readback",
    counts: { preRows: 1, postRows: 0, members: 1 },
  };
  const decode = (payload: unknown, eventType = "channels.tcgplayer-sync-run.transitioned") =>
    channelSyncRunEventCodec.decode({ eventType, payload } as never);

  it("decodes transitions recorded before the verdict existed, and persists one when present", () => {
    expect(decode(transition)).toMatchObject({ data: { stagedReadback: null } });
    expect(decode({ ...transition, stagedReadback: verdict })).toMatchObject({ data: { stagedReadback: verdict } });
  });

  it.each([
    ["on a non-settling transition", { fromState: "composed", toState: "claimed", stagedReadback: verdict }],
    ["that contradicts the target state", { toState: "applied", stagedReadback: verdict }],
    ["with basis divergence", { stagedReadback: { ...verdict, kind: "basis-diverged", reason: undefined } }],
    ["with an unknown reason", { stagedReadback: { ...verdict, reason: "guess" } }],
    ["with an extra key", { stagedReadback: { ...verdict, note: "x" } }],
  ])("refuses a verdict %s", (_name, patch) => {
    expect(() => decode(JSON.parse(JSON.stringify({ ...transition, ...patch })))).toThrow();
  });

  it("decodes a legacy composed run as a snapshot run, and refuses a connector basis on a composed event", async () => {
    const { run, csvHeader } = await bind(digested(members()));
    const {
      basisKind: _kind,
      basisDigest: _digest,
      stagedReadback: _verdict,
      ...legacy
    } = {
      ...run,
      state: "composed" as const,
      basisSnapshotId: "snapshot-1",
      basisSnapshotGeneration: 1,
      uploadAttemptedAt: null,
      uploadFileName: null,
      members: run.members.map((item) => ({ ...item, basisSnapshotId: "snapshot-1", basisSnapshotGeneration: 1 })),
    };
    expect(decode({ run: legacy, csvHeader }, "channels.tcgplayer-sync-run.composed")).toMatchObject({
      data: { run: { basisKind: "snapshot", basisDigest: null, stagedReadback: null } },
    });
    expect(() =>
      decode(
        { run: { ...run, state: "composed", uploadAttemptedAt: null, uploadFileName: null }, csvHeader },
        "channels.tcgplayer-sync-run.composed",
      ),
    ).toThrow();
  });

  it.each([
    [
      "a snapshot basis",
      (run: ChannelSyncRun) => ({ ...run, basisSnapshotId: "snapshot-1", basisSnapshotGeneration: 1 }),
    ],
    ["a chosen file name", (run: ChannelSyncRun) => ({ ...run, uploadFileName: "seller.csv" })],
    ["no upload attempt", (run: ChannelSyncRun) => ({ ...run, uploadAttemptedAt: null })],
    ["a later revision", (run: ChannelSyncRun) => ({ ...run, revision: 1 })],
    ["a recorded verdict", (run: ChannelSyncRun) => ({ ...run, stagedReadback: verdict })],
    [
      "nothing composed",
      (run: ChannelSyncRun) => ({
        ...run,
        members: run.members.filter((item) => item.memberKind !== "composed").map((item) => ({ ...item, ordinal: 0 })),
        membershipCompleteness: { kind: "complete", total: 1 },
      }),
    ],
  ] as const)("refuses a connector-bound run with %s", async (_name, change) => {
    const { run, csvHeader } = await bind(digested(members()));
    expect(() => decode({ run: change(run), csvHeader }, "channels.tcgplayer-sync-run.connector-bound")).toThrow();
  });
});

/**
 * Staged-applied and Live-applied are distinct states: a proven Staged bracket ends Staged-applied, and only
 * an admitted move proven by a fresh Live readback settles applied. Issue: https://github.com/chase-sets/chase-sets/issues/12495
 */
describe("tcgplayer-connector-readback-run Live move law", () => {
  const staged = { kind: "applied", counts: { preRows: 2, postRows: 2, members: 1 } } as const;
  const live = { kind: "applied", counts: { postRows: 2, members: 2, soldUnits: 0 } } as const;
  const liveUnknown = { kind: "outcome-unknown", reason: "sales-unaccounted", counts: live.counts } as const;
  const moveAttemptedAt = "2026-12-15T10:06:00.000Z";
  const base = (run: ChannelSyncRun) =>
    ({
      runId: run.runId,
      expectedRunRevision: run.revision,
      verificationSnapshotId: null,
      verificationSnapshotGeneration: null,
      uploadAttemptedAt: null,
      uploadFileName: null,
      importSummary: null,
      context: null,
    }) as const;
  const moved = (run: ChannelSyncRun): ChannelSyncRun => ({
    ...run,
    revision: run.revision + 1,
    state: "awaiting-live-verification",
    stagedReadback: staged,
    liveMove: { moveAttemptedAt, liveReadback: null },
  });

  it("ends a proven bracket Staged-applied, with every listing still unknown", async () => {
    const { run } = await bind(digested(members()));
    const settlement = {
      ...base(run),
      fromState: "awaiting-verification",
      toState: "staged-applied",
      stagedReadback: staged,
    } as const;
    expect(() => assertChannelSyncRunSettlement(run, settlement)).not.toThrow();
    expect(deriveClaimedOperationOutcomes({ ...run, state: "staged-applied", stagedReadback: staged })).toEqual(
      run.members.map((item) =>
        expect.objectContaining({ operationId: item.operationId, outcome: { kind: "outcome-unknown" } }),
      ),
    );
    // Red controls: a proven bracket is never application-unknown or applied, and an unproven one never Staged-applied.
    expect(() => assertChannelSyncRunSettlement(run, { ...settlement, toState: "application-unknown" })).toThrow();
    expect(() => assertChannelSyncRunSettlement(run, { ...settlement, toState: "applied" })).toThrow();
    expect(() =>
      assertChannelSyncRunSettlement(run, {
        ...settlement,
        stagedReadback: { kind: "outcome-unknown", reason: "non-member-drift", counts: staged.counts },
      }),
    ).toThrow();
    // A Live verdict cannot settle a run whose move was never admitted.
    expect(() => assertChannelSyncRunSettlement(run, { ...settlement, liveReadback: live })).toThrow();
  });

  it("admits one move only from a bound run with its applied Staged proof, inside the lease", async () => {
    const { run } = await bind(digested(members()));
    expect(() => assertChannelSyncRunMoveAdmission(run, { stagedReadback: staged, moveAttemptedAt })).not.toThrow();
    for (const [name, candidate, admission] of [
      [
        "an unproven Staged verdict",
        run,
        { stagedReadback: { ...staged, kind: "outcome-unknown", reason: "incomplete-readback" }, moveAttemptedAt },
      ],
      [
        "a verdict over the wrong members",
        run,
        { stagedReadback: { ...staged, counts: { ...staged.counts, members: 2 } }, moveAttemptedAt },
      ],
      ["a move before the upload", run, { stagedReadback: staged, moveAttemptedAt: "2026-12-15T09:59:00.000Z" }],
      ["a move after the lease", run, { stagedReadback: staged, moveAttemptedAt: "2026-12-15T11:00:00.000Z" }],
      ["a second move", moved(run), { stagedReadback: staged, moveAttemptedAt }],
      [
        "a settled run",
        { ...run, state: "staged-applied", stagedReadback: staged },
        { stagedReadback: staged, moveAttemptedAt },
      ],
      ["a snapshot run", { ...run, basisKind: "snapshot" }, { stagedReadback: staged, moveAttemptedAt }],
      [
        "a manual claimant",
        { ...run, claimant: { claimantKind: "manual", claimantId: "operator" } },
        { stagedReadback: staged, moveAttemptedAt },
      ],
    ] as const)
      expect(() => assertChannelSyncRunMoveAdmission(candidate as ChannelSyncRun, admission), name).toThrow();
  });

  it("settles a moved run only from its Live verdict, and reports Live-applied listings only then", async () => {
    const { run } = await bind(digested(members()));
    const afterMove = moved(run);
    const settle = (patch: Record<string, unknown>) =>
      ({
        ...base(afterMove),
        fromState: "awaiting-live-verification",
        toState: "applied",
        stagedReadback: null,
        liveReadback: live,
        ...patch,
      }) as ClaimedReservationRunSettlement;
    expect(() => assertChannelSyncRunSettlement(afterMove, settle({}))).not.toThrow();
    expect(() =>
      assertChannelSyncRunSettlement(afterMove, settle({ toState: "application-unknown", liveReadback: liveUnknown })),
    ).not.toThrow();
    const applied = deriveClaimedOperationOutcomes({
      ...afterMove,
      state: "applied",
      liveMove: { moveAttemptedAt, liveReadback: live },
    });
    expect(applied.map((item) => item.outcome)).toEqual([
      { kind: "applied", result: { kind: "succeeded", externalListingId: listingId("product:1", "Near Mint") } },
      { kind: "applied", result: { kind: "succeeded", externalListingId: listingId("product:2", "Near Mint") } },
    ]);
    for (const [name, patch] of [
      ["an unknown Live verdict as applied", { liveReadback: liveUnknown }],
      ["an applied Live verdict as unknown", { toState: "application-unknown" }],
      ["no Live verdict", { liveReadback: undefined }],
      ["a Staged verdict in place of a Live one", { stagedReadback: staged, liveReadback: undefined }],
      ["a verdict over the wrong members", { liveReadback: { ...live, counts: { ...live.counts, members: 1 } } }],
      ["Staged-applied after a move", { toState: "staged-applied" }],
    ] as const)
      expect(() => assertChannelSyncRunSettlement(afterMove, settle(patch)), name).toThrow();
    // A lapsed lease settles a moved run unknown, never applied.
    expect(() =>
      assertChannelSyncRunSettlement(afterMove, settle({ toState: "application-unknown", liveReadback: undefined }), {
        leaseExpired: true,
      }),
    ).not.toThrow();
    expect(() =>
      assertChannelSyncRunSettlement(afterMove, settle({ toState: "application-unknown", liveReadback: undefined })),
    ).toThrow();
    // Live applied without its Live proof is refused even if a run claims it.
    expect(() => deriveClaimedOperationOutcomes({ ...afterMove, state: "applied" })).toThrow();
  });

  it("round-trips the move admission and Live settlement events and refuses unproven ones", () => {
    const decode = (payload: unknown, eventType: string) =>
      channelSyncRunEventCodec.decode({ eventType, payload: JSON.parse(JSON.stringify(payload)) } as never);
    const admittedEvent = {
      runId: "run-1",
      reservationId,
      expectedRevision: 0,
      stagedReadback: staged,
      moveAttemptedAt,
    };
    expect(decode(admittedEvent, "channels.tcgplayer-sync-run.move-admitted")).toEqual({
      type: "channels.tcgplayer-sync-run.move-admitted",
      data: admittedEvent,
    });
    for (const broken of [
      { ...admittedEvent, stagedReadback: { ...staged, kind: "outcome-unknown", reason: "incomplete-readback" } },
      { ...admittedEvent, extra: 1 },
      { ...admittedEvent, moveAttemptedAt: "yesterday" },
    ])
      expect(() => decode(broken, "channels.tcgplayer-sync-run.move-admitted")).toThrow();
    const transition = {
      runId: "run-1",
      reservationId,
      expectedRevision: 1,
      fromState: "awaiting-live-verification",
      toState: "applied",
      verificationSnapshotId: null,
      verificationSnapshotGeneration: null,
      uploadAttemptedAt: null,
      uploadFileName: null,
      importSummary: null,
      stagedReadback: null,
      liveReadback: live,
    };
    expect(decode(transition, "channels.tcgplayer-sync-run.transitioned")).toMatchObject({
      data: { liveReadback: live },
    });
    const { liveReadback: _omitted, ...withoutLive } = transition;
    for (const broken of [
      withoutLive,
      { ...transition, liveReadback: liveUnknown },
      { ...transition, stagedReadback: staged },
      { ...transition, fromState: "awaiting-verification" },
      { ...transition, liveReadback: { ...live, note: "x" } },
    ])
      expect(() => decode(broken, "channels.tcgplayer-sync-run.transitioned")).toThrow();
    expect(
      decode(
        { ...transition, toState: "application-unknown", liveReadback: liveUnknown },
        "channels.tcgplayer-sync-run.transitioned",
      ),
    ).toMatchObject({ data: { toState: "application-unknown", liveReadback: liveUnknown } });
    expect(
      decode(
        {
          ...withoutLive,
          fromState: "awaiting-verification",
          toState: "staged-applied",
          expectedRevision: 0,
          stagedReadback: staged,
        },
        "channels.tcgplayer-sync-run.transitioned",
      ),
    ).toMatchObject({ data: { toState: "staged-applied" } });
    expect(() =>
      decode(
        {
          ...withoutLive,
          fromState: "awaiting-verification",
          toState: "staged-applied",
          expectedRevision: 0,
          stagedReadback: null,
        },
        "channels.tcgplayer-sync-run.transitioned",
      ),
    ).toThrow();
  });
});
