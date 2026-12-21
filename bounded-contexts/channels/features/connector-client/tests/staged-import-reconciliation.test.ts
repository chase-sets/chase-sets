import { describe, expect, it } from "vitest";
import { createConnectorOperationCoordinator } from "../domain/operation-coordinator";
import { stagedImportBoundRunId } from "../domain/staged-import-dispatch";
import { floorFixture, hop } from "./staged-import-floor-test-support";
import {
  assertStagedImportReconciliationTransition,
  assertStagedImportTimingTransition,
  parseStagedImportReconciliation,
  type StagedImportReconciliation,
  type StagedImportTiming,
} from "../domain/staged-import-dispatch";
import {
  deriveTcgplayerStagedImportExpectedState,
  deriveTcgplayerStagedImportReconciliationVerdict,
  isTcgplayerStagedImportExpectedState,
  type TcgplayerStagedImportReadback,
  type TcgplayerStagedImportReadbackAuthority,
  type TcgplayerStagedImportReadbackRow,
} from "../domain/tcgplayer-staged-import-readback-verdict";

function row(
  id: string,
  total: number,
  add: string,
  price: string,
  title = `Title ${id}`,
): TcgplayerStagedImportReadbackRow {
  return {
    id,
    sellerColumns: {
      "Total Quantity": String(total),
      "Add to Quantity": add,
      "TCG Marketplace Price": price,
      Title: title,
    },
    marketColumns: { "TCG Market Price": "2.00" },
  };
}
const complete = (
  rows: readonly TcgplayerStagedImportReadbackRow[],
  expectedRows = rows.length,
): TcgplayerStagedImportReadback => ({
  rows,
  completeness: { kind: "complete", expectedRows },
});
const pre = complete([row("101", 3, "0", "1.15"), row("102", 1, "0", "1.00")]);
const members = [
  {
    externalKey: "product:101",
    basisTotalQuantity: 3,
    basisPriceAmountMinor: 115,
    csvRow: { "Add to Quantity": "-2", "TCG Marketplace Price": "1.00" },
  },
];
const staged = () => [row("101", 1, "-2", "1.00"), row("102", 1, "0", "1.00")];
const worker: TcgplayerStagedImportReadbackAuthority = {
  origin: "worker",
  method: "GET",
  path: "/Admin/Pricing/DownloadStagedInventoryExportCSV",
  status: 200,
  contentType: "text/csv",
};

async function expected() {
  const state = await deriveTcgplayerStagedImportExpectedState(pre, members);
  if (!state) throw new Error("expected state unavailable");
  return state;
}
async function verdict(post: TcgplayerStagedImportReadback, authority = worker) {
  return deriveTcgplayerStagedImportReconciliationVerdict({ expected: await expected(), post, authority });
}

describe("one reconciliation read against the journaled expected Staged state", () => {
  it("proves only an exact, complete post-state", async () => {
    expect(await verdict(complete(staged()))).toEqual({
      kind: "applied",
      counts: { preRows: 2, postRows: 2, members: 1 },
    });
  });

  it("ignores provider-computed market columns that moved between reads", async () => {
    const rows = staged().map((item) => ({ ...item, marketColumns: { "TCG Market Price": "9.99" } }));
    expect((await verdict(complete(rows))).kind).toBe("applied");
  });

  it("keeps a read equal to the prior basis unknown instead of treating it as a rollback", async () => {
    expect(await verdict(pre)).toEqual({
      kind: "outcome-unknown",
      reason: "member-projection-mismatch",
      counts: { preRows: 2, postRows: 2, members: 1 },
    });
  });

  it.each([
    [
      "a member short of its target",
      () => [row("101", 2, "-1", "1.00"), row("102", 1, "0", "1.00")],
      "member-projection-mismatch",
    ],
    [
      "drift on a non-member",
      () => [row("101", 1, "-2", "1.00"), row("102", 1, "0", "1.00", "renamed")],
      "non-member-drift",
    ],
    ["a new row", () => [...staged(), row("103", 1, "0", "1.00")], "id-set-changed"],
    ["a missing row", () => [staged()[0]!], "id-set-changed"],
  ])("keeps %s unknown", async (_label, rows, reason) => {
    expect(await verdict(complete(rows()))).toMatchObject({ kind: "outcome-unknown", reason });
  });

  it.each([
    ["a read short of its discriminator", complete(staged(), 3), "incomplete-readback"],
    ["a read without a discriminator", { rows: staged(), completeness: null }, "missing-completeness-discriminator"],
    ["an overflowing read", { rows: staged(), completeness: { kind: "overflow" } } as const, "overflow-readback"],
  ])("keeps %s unknown", async (_label, post, reason) => {
    expect(await verdict(post)).toMatchObject({ kind: "outcome-unknown", reason });
  });

  it("refuses proof from anything but the worker's qualified read", async () => {
    expect(await verdict(complete(staged()), { ...worker, status: 203 })).toMatchObject({
      reason: "authority-unavailable",
    });
    expect(await verdict(complete(staged()), { ...worker, origin: "page" })).toMatchObject({
      reason: "authority-unavailable",
    });
  });

  it("never proves an expected state that equals the prior basis", async () => {
    const state = await expected();
    const unchanged = { ...state, expectedMembers: state.priorMembers };
    const result = await deriveTcgplayerStagedImportReconciliationVerdict({
      expected: unchanged,
      post: pre,
      authority: worker,
    });
    expect(result).toMatchObject({ kind: "outcome-unknown", reason: "member-projection-mismatch" });
  });

  it("derives no expected state from a prior read the bracket could not proceed on", async () => {
    expect(await deriveTcgplayerStagedImportExpectedState(complete(staged()), members)).toBeNull();
    expect(await deriveTcgplayerStagedImportExpectedState(complete(pre.rows, 3), members)).toBeNull();
  });

  it("accepts only a closed, sorted and bounded expected state", async () => {
    const state = await expected();
    expect(isTcgplayerStagedImportExpectedState(state)).toBe(true);
    expect(JSON.stringify(state)).not.toMatch(/101|102|Title|1\.15/);
    for (const broken of [
      { ...state, extra: 1 },
      { ...state, members: 2 },
      { ...state, preRows: 0 },
      { ...state, memberKeys: ["A".repeat(64)] },
      { ...state, memberKeys: [state.memberKeys[0], state.memberKeys[0]], members: 2 },
      { ...state, ids: "not-a-digest" },
    ])
      expect(isTcgplayerStagedImportExpectedState(broken)).toBe(false);
  });
});

const timing = (overrides: Partial<StagedImportTiming> = {}): StagedImportTiming => ({
  schemaVersion: 1,
  epoch: "epoch-a",
  owner: "owner-1",
  state: "completed",
  intervalMs: 60_000,
  dispatchDeadlineMs: 600_000,
  lastStart: 500_000,
  lastCompletion: 501_000,
  requestIndex: 3,
  planDigest: "a".repeat(64),
  ...overrides,
});

describe("the floor timing law for a reconciliation read in a later worker", () => {
  const intent = (overrides: Partial<StagedImportTiming> = {}) =>
    timing({ epoch: "epoch-b", state: "intent", lastStart: 70_000, lastCompletion: null, ...overrides });

  it("admits one intent in a new epoch after a completed timing, whatever the new clock reads", () => {
    expect(() => assertStagedImportTimingTransition(timing(), intent())).not.toThrow();
    // Its completion and release then follow the ordinary law in the new epoch.
    const done = intent({ state: "completed", lastStart: 70_000, lastCompletion: 71_000, requestIndex: 4 });
    expect(() => assertStagedImportTimingTransition(intent(), done)).not.toThrow();
    expect(() => assertStagedImportTimingTransition(done, { ...done, state: "released" })).not.toThrow();
  });

  it("admits an intent with a started mutation in a new epoch for one recovery read", () => {
    const before = timing({ state: "intent", lastStart: 500_000, lastCompletion: null, requestIndex: 3 });
    expect(() => assertStagedImportTimingTransition(before, intent({ requestIndex: 3 }))).not.toThrow();
  });

  it.each([
    [
      "from an intent with no request",
      timing({ state: "intent", lastCompletion: null, requestIndex: 0 }),
      intent({ requestIndex: 0 }),
    ],
    [
      "from an unstarted admission",
      timing({ state: "admitted", lastStart: null, lastCompletion: null, requestIndex: 0 }),
      intent({ requestIndex: 0 }),
    ],
    ["to a completion", timing(), intent({ state: "completed", lastCompletion: 71_000, requestIndex: 4 })],
    ["with an advanced request index", timing(), intent({ requestIndex: 4 })],
    ["with another owner", timing(), intent({ owner: "owner-2" })],
    ["with another plan", timing(), intent({ planDigest: "b".repeat(64) })],
    ["with a recorded completion", timing(), intent({ lastCompletion: 71_000 })],
  ])("refuses a new epoch %s", (_label, before, after) => {
    expect(() => assertStagedImportTimingTransition(before, after)).toThrow();
  });

  it("still holds a same-epoch intent to the measured floor", () => {
    expect(() =>
      assertStagedImportTimingTransition(
        timing(),
        timing({ state: "intent", lastStart: 559_999, lastCompletion: null }),
      ),
    ).toThrow();
  });
});

describe("the journaled reconciliation evidence", () => {
  async function evidence(read: "pending" | "spent" = "pending"): Promise<StagedImportReconciliation> {
    return {
      schemaVersion: 1,
      batchDigest: "c".repeat(64),
      seller: "5".repeat(64),
      uploadAttemptedAt: "2026-12-17T00:00:00.000Z",
      uploadFileName: `chase-sets-staged-${"c".repeat(16)}.csv`,
      expected: await expected(),
      read,
    };
  }

  it("is added pending, may only turn spent, and is never rewritten or dropped", async () => {
    const pending = await evidence();
    const spent = await evidence("spent");
    expect(() => assertStagedImportReconciliationTransition(undefined, undefined)).not.toThrow();
    expect(() => assertStagedImportReconciliationTransition(undefined, pending)).not.toThrow();
    expect(() => assertStagedImportReconciliationTransition(pending, spent)).not.toThrow();
    expect(() => assertStagedImportReconciliationTransition(spent, spent)).not.toThrow();
    expect(() => assertStagedImportReconciliationTransition(undefined, spent)).toThrow();
    expect(() => assertStagedImportReconciliationTransition(spent, pending)).toThrow();
    expect(() => assertStagedImportReconciliationTransition(pending, undefined)).toThrow();
    expect(() =>
      assertStagedImportReconciliationTransition(pending, {
        ...spent,
        expected: { ...spent.expected, others: "d".repeat(64) },
      }),
    ).toThrow();
    expect(() =>
      assertStagedImportReconciliationTransition(pending, { ...pending, batchDigest: "d".repeat(64) }),
    ).toThrow();
  });

  it("decodes only the closed record", async () => {
    const value = await evidence();
    expect(parseStagedImportReconciliation(value)).toEqual(value);
    for (const broken of [
      { ...value, extra: true },
      { ...value, uploadFileName: "other.csv" },
      { ...value, read: "unread" },
      { ...value, uploadAttemptedAt: "yesterday" },
      { ...value, seller: "pairing-1" },
      (({ seller: _seller, ...rest }) => rest)(value),
      { ...value, expected: { ...value.expected, members: 0 } },
    ])
      expect(() => parseStagedImportReconciliation(broken)).toThrow();
  });
});

describe("journaling reconciliation evidence on the bracket's send handle", () => {
  const evidence = async (batchDigest = "d".repeat(64)): Promise<StagedImportReconciliation> => ({
    schemaVersion: 1,
    batchDigest,
    seller: "5".repeat(64),
    uploadAttemptedAt: "2026-12-17T00:00:00.000Z",
    uploadFileName: `chase-sets-staged-${batchDigest.slice(0, 16)}.csv`,
    expected: await expected(),
    read: "pending",
  });
  const settled = (f: Awaited<ReturnType<typeof floorFixture>>, unit: Parameters<typeof f.result>[0]) => {
    const result = f.result(unit);
    return { ...result, runSettlement: { ...result.runSettlement!, runId: stagedImportBoundRunId("d".repeat(64)) } };
  };
  const attempt = (attempts: string[], run: () => Promise<void>) =>
    run().then(
      () => attempts.push("journaled"),
      (error: { code?: string }) => attempts.push(error.code ?? "error"),
    );
  const refused = "staged-import-authority-refused";

  it("accepts it once, only after the bind and only for the bound batch", async () => {
    const f = await floorFixture([1000, 1000, 1000], ["read", "mutation", "read"]);
    const attempts: string[] = [];
    f.dispatch.mockImplementation(async (unit, _signal, _pull, staged) => {
      if (!staged) throw new Error("missing-guarded-port");
      await staged.send("synthetic-hop-0", hop());
      await attempt(attempts, async () => staged.remember(await evidence()));
      await staged.bind({ batchDigest: "d".repeat(64), csvHeader: [], members: [] }, "5".repeat(64));
      await attempt(attempts, async () => staged.remember(await evidence("e".repeat(64))));
      await attempt(attempts, async () => staged.remember(await evidence()));
      await attempt(attempts, async () => staged.remember(await evidence()));
      await staged.send("synthetic-hop-1", hop());
      await staged.send("synthetic-hop-2", hop());
      return settled(f, unit);
    });
    await createConnectorOperationCoordinator(f.ports).coordinate(f.input);
    expect(attempts).toEqual([refused, refused, "journaled", refused]);
    expect((await f.journal.read(f.input.connectionId)).reservations[0]!.stagedReconciliation).toEqual(
      await evidence(),
    );
  });

  it("refuses it after any write, so evidence never postdates the first mutation", async () => {
    const f = await floorFixture([1000, 1000, 1000], ["read", "mutation", "read"]);
    const attempts: string[] = [];
    f.dispatch.mockImplementation(async (unit, _signal, _pull, staged) => {
      if (!staged) throw new Error("missing-guarded-port");
      await staged.send("synthetic-hop-0", hop());
      await staged.bind({ batchDigest: "d".repeat(64), csvHeader: [], members: [] }, "5".repeat(64));
      await staged.send("synthetic-hop-1", hop());
      await attempt(attempts, async () => staged.remember(await evidence()));
      return settled(f, unit);
    });
    await createConnectorOperationCoordinator(f.ports).coordinate(f.input);
    expect(attempts).toEqual([refused]);
    expect((await f.journal.read(f.input.connectionId)).reservations[0]!.stagedReconciliation).toBeUndefined();
  });
});
