import { describe, expect, it } from "vitest";
import { createConnectorOperationCoordinator } from "../domain/operation-coordinator";
import {
  addressesLiveMove,
  assertStagedImportLiveMoveReconciliationTransition,
  parseStagedImportLiveMoveReconciliation,
  stagedImportBoundRunId,
  type StagedImportLiveMoveReconciliation,
  type StagedImportSend,
} from "../domain/staged-import-dispatch";
import { tcgplayerExternalListingId } from "../../tcgplayer-csv/domain/composition";
import { mutatedStagedImport } from "./coordinator-mutation-support";
import { floorFixture, hop, stagedOrigin } from "./staged-import-floor-test-support";

/**
 * The send handle orders a Move to Live behind its journaled Live evidence and the server's admission,
 * sends it at most once, and reads only the Live export afterwards. Each guard is shown load-bearing by
 * a source mutant that lets the same probe reach the provider sink.
 * Issue: https://github.com/chase-sets/chase-sets/issues/12495
 */
const kinds = ["read", "mutation", "live-mutation", "live-read"] as const;
const moveUrl = `${stagedOrigin}/admin/pricing/movetolive`;
const liveUrl = `${stagedOrigin}/Admin/Pricing/DownloadMyExportCSV?type=Pricing`;
const moveRequest = (url = moveUrl, method = "POST") =>
  new Request(url, { method, redirect: "error", ...(method === "POST" ? { body: "scope=x" } : {}) });
const liveRequest = (url = liveUrl) => new Request(url, { redirect: "error" });

function liveEvidence(read: "pending" | "spent" = "pending"): StagedImportLiveMoveReconciliation {
  return {
    schemaVersion: 1,
    batchDigest: "d".repeat(64),
    expected: {
      members: [
        {
          operationId: "operation-1",
          externalListingId: tcgplayerExternalListingId("product:101", "Near Mint"),
          basisTotalQuantity: 3,
          basisPriceAmountMinor: 115,
          targetQuantity: 1,
          targetPriceAmountMinor: 100,
        },
      ],
    },
    read,
  };
}
const stagedEvidence = {
  schemaVersion: 1 as const,
  batchDigest: "d".repeat(64),
  seller: "5".repeat(64),
  uploadAttemptedAt: "2026-12-17T00:00:00.000Z",
  uploadFileName: `chase-sets-staged-${"d".repeat(16)}.csv`,
  expected: {
    preRows: 1,
    members: 1,
    memberKeys: ["a".repeat(64)],
    ids: "b".repeat(64),
    expectedMembers: "c".repeat(64),
    priorMembers: "d".repeat(64),
    others: "e".repeat(64),
  },
  read: "pending" as const,
};

type Probe = Readonly<{ name: string; attempt: (staged: StagedImportSend) => Promise<unknown> }>;

/** A fixture whose executor runs the whole plan in order, trying each probe at its point first. */
async function moveFixture(
  probes: Readonly<Record<"afterWrite" | "afterRemember" | "afterAdmit" | "afterMove", readonly Probe[]>>,
  admit: () => Response = () => Response.json({}),
) {
  const f = await floorFixture([1000, 1000, 1000, 1000], kinds);
  const outcomes: Record<string, string> = {};
  const admissions: unknown[] = [];
  const request = f.ports.request;
  f.ports.request = async (value: Request) => {
    const url = new URL(value.url);
    if (url.pathname.endsWith("/report") && value.method === "POST") {
      const body = await value.clone().json();
      if (Object.hasOwn(body, "liveMove")) {
        admissions.push(body);
        return admit();
      }
    }
    return request(value);
  };
  const result = (unit: Parameters<typeof f.result>[0]) => {
    const value = f.result(unit);
    return value.runSettlement
      ? { ...value, runSettlement: { ...value.runSettlement, runId: stagedImportBoundRunId("d".repeat(64)) } }
      : value;
  };
  const probe = async (staged: StagedImportSend, list: readonly Probe[]) => {
    for (const item of list)
      outcomes[item.name] = await item.attempt(staged).then(
        () => "sent",
        (error: Error) => error.message,
      );
  };
  f.dispatch.mockImplementation(async (unit, _signal, _pull, staged) => {
    if (!staged?.rememberMove || !staged.admitMove) throw new Error("missing-move-ports");
    await staged.send("synthetic-hop-0", hop());
    await staged.bind({ batchDigest: "d".repeat(64), csvHeader: [], members: [] }, "5".repeat(64));
    await staged.remember(stagedEvidence);
    await probe(staged, [
      // A staged write never addresses the move, whatever its method.
      { name: "mutation-addresses-move", attempt: (s) => s.send("synthetic-hop-1", moveRequest()) },
    ]);
    await staged.send("synthetic-hop-1", hop());
    await probe(staged, probes.afterWrite);
    await staged.rememberMove(liveEvidence());
    await probe(staged, probes.afterRemember);
    try {
      await staged.admitMove({ runId: stagedImportBoundRunId("d".repeat(64)), stagedReadback: { kind: "applied" } });
    } catch (error) {
      outcomes.admission = (error as Error).message;
      return result(unit);
    }
    await probe(staged, probes.afterAdmit);
    await staged.send("synthetic-hop-2", moveRequest());
    await probe(staged, probes.afterMove);
    await staged.send("synthetic-hop-3", liveRequest());
    return result(unit);
  });
  return { f, outcomes, admissions };
}

const refused = "staged-import-authority-refused";

describe("staged-import-live-move-guards", () => {
  it("sends the move only after its journaled evidence and one admission, then only the Live export", async () => {
    const { f, outcomes, admissions } = await moveFixture({
      afterWrite: [
        { name: "move-before-evidence", attempt: (s) => s.send("synthetic-hop-2", moveRequest()) },
        {
          name: "admit-before-evidence",
          attempt: (s) => s.admitMove!({ runId: stagedImportBoundRunId("d".repeat(64)), stagedReadback: {} }),
        },
      ],
      afterRemember: [
        { name: "move-before-admission", attempt: (s) => s.send("synthetic-hop-2", moveRequest()) },
        { name: "second-evidence", attempt: (s) => s.rememberMove!(liveEvidence()) },
        {
          name: "admit-another-run",
          attempt: (s) => s.admitMove!({ runId: stagedImportBoundRunId("e".repeat(64)), stagedReadback: {} }),
        },
      ],
      afterAdmit: [
        {
          name: "second-admission",
          attempt: (s) => s.admitMove!({ runId: stagedImportBoundRunId("d".repeat(64)), stagedReadback: {} }),
        },
        { name: "move-as-get", attempt: (s) => s.send("synthetic-hop-2", moveRequest(moveUrl, "GET")) },
        { name: "move-with-query", attempt: (s) => s.send("synthetic-hop-2", moveRequest(`${moveUrl}?all=1`)) },
        {
          name: "move-other-path",
          attempt: (s) => s.send("synthetic-hop-2", moveRequest(`${stagedOrigin}/admin/pricing/movealltolive`)),
        },
      ],
      afterMove: [
        { name: "second-move", attempt: (s) => s.send("synthetic-hop-2", moveRequest()) },
        { name: "staged-read-as-live-read", attempt: (s) => s.send("synthetic-hop-3", hop()) },
        {
          name: "live-read-without-query",
          attempt: (s) => s.send("synthetic-hop-3", liveRequest(`${stagedOrigin}/Admin/Pricing/DownloadMyExportCSV`)),
        },
      ],
    });
    expect((await createConnectorOperationCoordinator(f.ports).coordinate(f.input)).outcome).toBe("ok");
    expect(outcomes).toEqual({
      "mutation-addresses-move": refused,
      "move-before-evidence": refused,
      "admit-before-evidence": refused,
      "move-before-admission": refused,
      "second-evidence": refused,
      "admit-another-run": refused,
      "second-admission": refused,
      "move-as-get": refused,
      "move-with-query": refused,
      "move-other-path": refused,
      "second-move": refused,
      "staged-read-as-live-read": refused,
      "live-read-without-query": refused,
    });
    // Four provider requests, one admission, and the journal carries the Live evidence once.
    expect(f.starts).toHaveLength(4);
    expect(admissions).toEqual([
      {
        reservationId: f.claim.reservationId,
        liveMove: { runId: stagedImportBoundRunId("d".repeat(64)), stagedReadback: { kind: "applied" } },
      },
    ]);
    const reservation = (await f.journal.read(f.input.connectionId)).reservations[0]!;
    expect(reservation.liveMoveReconciliation).toEqual(liveEvidence());
    expect(reservation.stagedImport).toMatchObject({ state: "released", requestIndex: 4 });
  });

  it.each([
    [
      "the move without admission",
      [
        '.kind === "live-mutation" &&\n          (!liveMoveRequest(request) || !moveRemembered || !moveAdmitted))',
        '.kind === "live-mutation" &&\n          (!liveMoveRequest(request) || !moveRemembered))',
      ],
      "afterRemember",
      { name: "probe", attempt: (s: StagedImportSend) => s.send("synthetic-hop-2", moveRequest()) },
    ],
    [
      "a staged write addressing the move",
      ['(plan.requests[sent]!.kind === "mutation" && addressesLiveMove(request))', "false"],
      "afterWrite",
      null,
    ],
    [
      "a Staged read in the Live read hop",
      ['(plan.requests[sent]!.kind === "live-read" && (!liveExportRead(request) || !moveAdmitted)) ||', ""],
      "afterMove",
      { name: "probe", attempt: (s: StagedImportSend) => s.send("synthetic-hop-3", hop()) },
    ],
  ] as const)(
    "red control: removing the guard against %s lets the probe reach the provider",
    async (_name, edit, at, probe) => {
      for (const bypass of [false, true]) {
        const { f, outcomes } = await moveFixture({
          afterWrite: [],
          afterRemember: [],
          afterAdmit: [],
          afterMove: [],
          [at]: probe ? [probe] : [],
        } as Parameters<typeof moveFixture>[0]);
        const create = bypass
          ? mutatedStagedImport({ dispatch: [edit] }).createConnectorOperationCoordinator
          : createConnectorOperationCoordinator;
        await create(f.ports).coordinate(f.input);
        // Without a probe, the fixed hop-1 probe (a staged write to the move path) is the subject.
        expect(outcomes[probe ? "probe" : "mutation-addresses-move"]).toBe(bypass ? "sent" : refused);
      }
    },
  );

  it.each([
    ["invalid input", 400, "invalid-input"],
    ["a stale fence", 409, "stale-fence"],
  ])("a refused admission (%s) skips both live hops and releases the floor", async (_name, status, reason) => {
    const { f, outcomes, admissions } = await moveFixture(
      { afterWrite: [], afterRemember: [], afterAdmit: [], afterMove: [] },
      () => Response.json({ code: "report-refused", reason }, { status }),
    );
    expect((await createConnectorOperationCoordinator(f.ports).coordinate(f.input)).outcome).toBe("ok");
    expect(outcomes.admission).toBe("staged-import-move-refused");
    expect(admissions).toHaveLength(1);
    expect(f.starts).toHaveLength(2);
    expect((await f.journal.read(f.input.connectionId)).reservations[0]!.stagedImport).toMatchObject({
      state: "released",
      requestIndex: 2,
    });
  });

  it.each([
    ["a server error", () => Response.json({ code: "internal" }, { status: 500 })],
    ["a different success body", () => Response.json({ ok: true })],
    [
      "a 409 that is not a stated fence",
      () => Response.json({ code: "report-refused", reason: "reservation-expired" }, { status: 409 }),
    ],
  ])("an admission answered with %s stops the handle with the move unknown", async (_name, answer) => {
    const { f, outcomes } = await moveFixture(
      { afterWrite: [], afterRemember: [], afterAdmit: [], afterMove: [] },
      answer,
    );
    expect((await createConnectorOperationCoordinator(f.ports).coordinate(f.input)).outcome).toBe("unknown");
    expect(outcomes.admission).toBe("staged-import-outcome-unknown");
    expect(f.starts).toHaveLength(2);
  });
});

describe("a staged write never addresses the move under another spelling", () => {
  it.each([
    "/admin/pricing/movetolive",
    "/Admin/Pricing/MoveToLive",
    "/admin/pricing/%6dovetolive",
    "/admin/pricing/%6Dovetolive",
    "/admin/pricing/%256dovetolive",
    "/admin%2fpricing%2fmovetolive",
    "/admin/pricing/movetolive/",
    "//admin//pricing///movetolive",
    "/admin/pricing/movetolive;x=1",
    "/admin/pricing/./movetolive",
    "/admin/pricing/x/../movetolive",
    "/admin/pricing/movetolive.json",
    "/admin/pricing/%E0%A4%A",
  ])("treats %s as the move", (path) => {
    expect(addressesLiveMove(new Request(`${stagedOrigin}${path}`, { method: "POST" }))).toBe(true);
  });

  it.each(["/admin/pricing/upload", "/admin/pricing/movetolivex", "/admin/pricing/stagedmovetolive"])(
    "leaves %s to the staged write rules",
    (path) => {
      expect(addressesLiveMove(new Request(`${stagedOrigin}${path}`, { method: "POST" }))).toBe(false);
    },
  );
});

describe("live move reconciliation evidence", () => {
  it("parses only the closed grammar and is write-once except pending to spent", () => {
    const pending = liveEvidence();
    const spent = liveEvidence("spent");
    expect(parseStagedImportLiveMoveReconciliation(pending)).toEqual(pending);
    for (const broken of [
      { ...pending, extra: 1 },
      { ...pending, batchDigest: "x" },
      { ...pending, read: "done" },
      { ...pending, expected: { members: [] } },
      { ...pending, expected: { members: [{ ...pending.expected.members[0]!, externalListingId: "product:101" }] } },
      { ...pending, expected: { members: [pending.expected.members[0]!, pending.expected.members[0]!] } },
    ])
      expect(() => parseStagedImportLiveMoveReconciliation(broken)).toThrow();
    expect(() => assertStagedImportLiveMoveReconciliationTransition(undefined, pending)).not.toThrow();
    expect(() => assertStagedImportLiveMoveReconciliationTransition(pending, spent)).not.toThrow();
    expect(() => assertStagedImportLiveMoveReconciliationTransition(spent, spent)).not.toThrow();
    expect(() => assertStagedImportLiveMoveReconciliationTransition(undefined, spent)).toThrow();
    expect(() => assertStagedImportLiveMoveReconciliationTransition(spent, pending)).toThrow();
    expect(() => assertStagedImportLiveMoveReconciliationTransition(pending, undefined)).toThrow();
    expect(() =>
      assertStagedImportLiveMoveReconciliationTransition(pending, { ...pending, batchDigest: "e".repeat(64) }),
    ).toThrow();
  });
});
