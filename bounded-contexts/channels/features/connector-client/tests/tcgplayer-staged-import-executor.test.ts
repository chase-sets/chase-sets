import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { tcgplayerExternalListingId } from "../../tcgplayer-csv/domain/composition";
import { tcgplayerStagedImportCandidateClassification } from "../domain/tcgplayer-staged-import-classification";
import {
  createTcgplayerStagedImportExecutor,
  stagedImportRequestId,
  tcgplayerStagedImportHoldResult,
  tcgplayerStagedImportRunSettlement,
} from "../domain/tcgplayer-staged-import-executor";
import { stagedImportSendOrigin } from "../domain/staged-import-dispatch";
import { stagedUnconfirmed } from "../../outbound-sync/domain/staged-hold";
import { assertConnectorRunSettlement } from "../../connector-feed/domain/run-settlement";
import {
  bindConnectorReadbackRun,
  decodeConnectorReadbackRunBinding,
  type ConnectorReadbackRunBinding,
} from "../../tcgplayer-csv/domain/connector-readback-run";
import { channelSyncRunEventCodec } from "../../tcgplayer-csv/domain/codec";
import { assertChannelSyncRunSettlement, deriveClaimedOperationOutcomes } from "../../tcgplayer-csv/domain/lifecycle";
import type { ClaimedReservationRunSettlement } from "../../outbound-sync/domain/contracts";
import { createConnectorOperationCoordinator } from "../domain/operation-coordinator";
import {
  decodeTcgplayerStagedImportQualification,
  recordedTcgplayerStagedImportQualification,
  stagedImportProviderOrigin,
  tcgplayerStagedImportHopCeilingMs,
} from "../domain/tcgplayer-staged-import-qualification";
import {
  continuationSentinel,
  executorFixture,
  header,
  positiveAcknowledgement,
  privateSentinel,
  standInProvider,
  standInSellerKey,
  syntheticQualification,
  syntheticSettle,
  syntheticStagedRead,
} from "./staged-import-executor-test-support";

const provider = standInProvider();
let origin: string;
beforeAll(async () => {
  origin = await provider.start();
});
afterAll(() => provider.stop());
beforeEach(() => {
  const fresh = standInProvider().state;
  Object.assign(provider.state, fresh);
});

const readPath = "/Admin/Pricing/DownloadStagedInventoryExportCSV";
const read = `GET ${readPath}`;
const bracket = [
  read, // basis composition
  read, // prior read
  "POST /admin/pricing/initializeexportcsv",
  "POST /admin/pricing/uploadexportcsv",
  "POST /admin/pricing/finalizeexportcsv",
  read, // final read
];
const posts = () => provider.state.log.filter((line) => line.startsWith("POST"));

async function journalText(f: Awaited<ReturnType<typeof executorFixture>>) {
  return JSON.stringify(await f.journal.read(f.input.connectionId));
}

/**
 * A refusal before any write binds no run: one report holds every member with the seller-facing
 * reason, the floor timing (when admitted) is released, and nothing is left unknown.
 */
async function expectHeld(
  f: Awaited<ReturnType<typeof executorFixture>>,
  result: Awaited<ReturnType<Awaited<ReturnType<typeof executorFixture>>["run"]>>,
  hold: string,
  timing: "released" | "never-admitted" = "released",
) {
  expect(result.outcome).toBe("ok");
  expect(posts()).toEqual([]);
  expect(f.decisions).toEqual([]);
  expect(f.settle).not.toHaveBeenCalled();
  expect(result.stagedHold).toEqual({
    heldListings: 2,
    summary: expect.any(String),
    nextAction: expect.any(String),
  });
  const reports = f.reports.filter((report) => report.includes(`"staged-${hold}"`));
  expect(reports).toHaveLength(1);
  const body = JSON.parse(reports[0]!);
  expect(body.runSettlement).toBeUndefined();
  expect(body.outcomes.map((item: { outcome: unknown }) => item.outcome)).toEqual([
    { kind: "abandoned", reason: `staged-${hold}` },
    { kind: "abandoned", reason: `staged-${hold}` },
  ]);
  expect(f.reports.some((report) => report.includes("runSettlement"))).toBe(false);
  const journal = await f.journal.read(f.input.connectionId);
  expect(journal.reservations[0]!.stagedImport?.state).toBe(timing === "released" ? "released" : undefined);
  expect(journal.members.every((member) => member.state !== "outcome-unknown")).toBe(true);
  // The hold is journaled once: a later pass sends nothing and reports nothing new.
  const before = { log: provider.state.log.length, reports: f.reports.length };
  await f.restart();
  expect(provider.state.log).toHaveLength(before.log);
  expect(f.reports.filter((report) => report.includes(`"staged-${hold}"`))).toHaveLength(1);
}

describe("staged-import qualification gate", () => {
  const loopback = "http://127.0.0.1:1";
  const build = (qualification: unknown) =>
    createTcgplayerStagedImportExecutor({
      qualification,
      clock: { now: Date.now },
      settle: syntheticSettle,
      providerOrigin: loopback,
    });
  const withAck = (hop: "initialize" | "upload" | "finalize", ack: unknown) => ({
    acknowledgement: { ...syntheticQualification().acknowledgement, [hop]: ack },
  });
  const withUpload = (upload: unknown) => ({
    classification: { ...syntheticQualification().classification, upload },
  });
  const ack = syntheticQualification().acknowledgement;
  /** A read authority that differs from the observed one in a single class. */
  const readWith = (section: "framing" | "sellerBinding" | "completeness", change: Record<string, unknown>) => ({
    stagedRead: syntheticStagedRead({ [section]: { ...syntheticStagedRead()[section], ...change } }),
  });
  const identityRead = syntheticStagedRead().sellerBinding.before;

  it("builds on the qualified host from the recorded qualification alone, reading only the recorded host pair", () => {
    const recorded = decodeTcgplayerStagedImportQualification(recordedTcgplayerStagedImportQualification);
    expect(recorded).toMatchObject({ source: "founder-session", schemaVersion: 2 });
    for (const providerOrigin of [undefined, "https://store.tcgplayer.com"]) {
      const executor = createTcgplayerStagedImportExecutor({
        clock: { now: Date.now },
        settle: syntheticSettle,
        providerOrigin,
      });
      expect(executor.providerOrigin).toBe("https://store.tcgplayer.com");
      expect(executor.stagedBasis).toEqual({
        url: "https://store.tcgplayer.com/Admin/Pricing/DownloadStagedInventoryExportCSV",
        identityUrl: "https://sp-api.tcgplayer.com/account/auth-detail?api-version=1.0",
        header: recorded.readbackHeader,
      });
    }
  });

  it("builds no executor on a record of the write capture alone", () => {
    const { stagedRead: _read, writeHopCeilingFloorMs: _floor, ...capture } = syntheticQualification();
    const writeOnly = { ...capture, schemaVersion: 1 };
    // The record still decodes: it is what the write capture produced, without what a live read relies on.
    expect(decodeTcgplayerStagedImportQualification(writeOnly)).toMatchObject({
      schemaVersion: 1,
      stagedRead: null,
      writeHopCeilingFloorMs: null,
    });
    expect(() => build(writeOnly)).toThrow("staged-import-qualification-read-authority-unobserved");
  });

  it("gives each write hop its measured time or the probe's own bound, whichever is larger", () => {
    const recorded = decodeTcgplayerStagedImportQualification(recordedTcgplayerStagedImportQualification);
    const ceilings = (qualification: typeof recorded) =>
      (["priorRead", "initialize", "upload", "finalize", "finalRead"] as const).map((hop) =>
        tcgplayerStagedImportHopCeilingMs(qualification, hop),
      );
    // Reads keep their measured time; the three writes measured 101, 186 and 312 ms.
    expect(ceilings(recorded)).toEqual([22_404, 20_000, 20_000, 20_000, 20_908]);
    expect(ceilings(decodeTcgplayerStagedImportQualification(syntheticQualification()))).toEqual([
      30_000, 30_000, 30_000, 30_000, 30_000,
    ]);
  });

  it("never lets a supplied record stand in for the recorded one on the qualified host", () => {
    for (const providerOrigin of [undefined, "https://store.tcgplayer.com"])
      expect(() =>
        createTcgplayerStagedImportExecutor({
          qualification: syntheticQualification(),
          clock: { now: Date.now },
          settle: syntheticSettle,
          providerOrigin,
        }),
      ).toThrow("staged-import-qualification-injected-qualification-refused");
  });

  it.each([
    [
      "the candidate classification",
      { classification: tcgplayerStagedImportCandidateClassification },
      "founder-session-required",
    ],
    ["a non-founder source", { source: "candidate-unverified" }, "founder-session-required"],
    ["a changed grammar version", { grammarVersion: "TcgplayerStagedImportGrammar/v4" }, "grammar-version-changed"],
    // v1 mapped Id, ProductConditionId and type differently; its records must not qualify v3 bodies.
    ["a v1 grammar record", { grammarVersion: "TcgplayerStagedImportGrammar/v1" }, "grammar-version-changed"],
    // v2 numbered rows from zero; its records must not qualify v3 bodies either.
    ["a v2 grammar record", { grammarVersion: "TcgplayerStagedImportGrammar/v2" }, "grammar-version-changed"],
    ["an unknown field", { observedRetryAfter: "seconds" }, "invalid-record"],
    ["a missing hop timing", { hops: { priorRead: { maximumDurationMs: 1 } } }, "invalid-record"],
    [
      "a hop longer than the deadline",
      { hops: { ...syntheticQualification().hops, upload: { maximumDurationMs: 600_001 } } },
      "invalid-record",
    ],
    ["a non-2xx acknowledgement", withAck("upload", { ...ack.upload, status: 302 }), "invalid-record"],
    [
      "a non-JSON acknowledgement",
      withAck("finalize", { ...ack.finalize, contentType: "text/html" }),
      "invalid-record",
    ],
    ["an acknowledgement without fields", withAck("upload", { ...ack.upload, fields: [] }), "invalid-record"],
    ["an unbounded acknowledgement", withAck("upload", { ...ack.upload, maxBytes: 65_537 }), "invalid-record"],
    [
      "an acknowledgement field with a variable value",
      withAck("upload", { ...ack.upload, fields: [{ key: "message", value: { kind: "any-string" } }] }),
      "invalid-record",
    ],
    [
      "a continuation outside initialize",
      withAck("finalize", {
        ...ack.finalize,
        fields: [...ack.finalize.fields, { key: "stagedPricingUploadId", value: { kind: "continuation" } }],
      }),
      "invalid-record",
    ],
    [
      "an initialize acknowledgement without the continuation",
      withAck("initialize", { ...ack.initialize, fields: ack.upload.fields }),
      "invalid-record",
    ],
    [
      "a continuation without a value type",
      { continuation: { kind: "json-field", field: "stagedPricingUploadId" } },
      "invalid-record",
    ],
    [
      "an upload grammar of one invented constant",
      withUpload([{ key: "data[n][Id]", class: { kind: "closed-constant", value: "1" } }]),
      "field-mapping-changed",
    ],
    [
      "an upload grammar with an extra field",
      withUpload([
        ...syntheticQualification().classification.upload,
        { key: "data[n][Language]", class: { kind: "verbatim-reference-column", column: "Title" } },
      ]),
      "field-mapping-changed",
    ],
    [
      "an upload grammar that reads a different column",
      withUpload(
        syntheticQualification().classification.upload.map((field) =>
          field.key === "data[n][Id]"
            ? { key: field.key, class: { kind: "verbatim-reference-column", column: "Number" } }
            : field,
        ),
      ),
      "field-mapping-changed",
    ],
    // The read authority holds only what the read-only window observed; any other class is unobserved.
    ["a version 2 record without the read authority", { stagedRead: null }, "invalid-record"],
    ["a version 1 record that carries a read authority", { schemaVersion: 1 }, "invalid-record"],
    ["an unknown schema version", { schemaVersion: 3 }, "invalid-record"],
    ["a write-hop floor other than the probe's bound", { writeHopCeilingFloorMs: 10_000 }, "invalid-record"],
    ["no write-hop floor", { writeHopCeilingFloorMs: null }, "invalid-record"],
    [
      "a read observed before the capture it qualifies",
      { stagedRead: syntheticStagedRead({ observedAt: "2026-12-14T00:00:00.000Z" }) },
      "invalid-record",
    ],
    [
      "a read from another source",
      { stagedRead: syntheticStagedRead({ source: "founder-session" }) },
      "invalid-record",
    ],
    [
      "a read without its receipt digest",
      { stagedRead: syntheticStagedRead({ receiptDigest: "x" }) },
      "invalid-record",
    ],
    ["an unknown read fact", { stagedRead: syntheticStagedRead({ retryAfter: "absent" }) }, "invalid-record"],
    ["a Staged read without a Content-Length", readWith("framing", { contentLength: "absent" }), "invalid-record"],
    ["an identity-encoded Staged read", readWith("framing", { contentEncoding: "identity" }), "invalid-record"],
    ["a brotli Staged read", readWith("framing", { contentEncoding: "br" }), "invalid-record"],
    ["a Staged read with a Content-Range", readWith("framing", { contentRange: "present" }), "invalid-record"],
    ["a Staged read with a Link header", readWith("framing", { link: "present" }), "invalid-record"],
    ["a redirected Staged read", readWith("framing", { redirected: "yes" }), "invalid-record"],
    ["a Staged read from another URL", readWith("framing", { finalUrl: "other" }), "invalid-record"],
    ["a Staged read ending in a bare LF", readWith("framing", { terminator: "lf" }), "invalid-record"],
    ["a Staged read that is not CSV", readWith("framing", { contentType: "html" }), "invalid-record"],
    ["a Staged read with another status", readWith("framing", { status: 206 }), "invalid-record"],
    ["an unknown framing fact", readWith("framing", { etag: "present" }), "invalid-record"],
    ["another seller binding source", readWith("sellerBinding", { source: "staged-export" }), "invalid-record"],
    [
      "an identity read that named no seller",
      readWith("sellerBinding", { before: { ...identityRead, sellerKey: "absent" } }),
      "invalid-record",
    ],
    [
      "a refused identity read after the Staged read",
      readWith("sellerBinding", { after: { ...identityRead, status: 401 } }),
      "invalid-record",
    ],
    ["a seller that changed during the read", readWith("sellerBinding", { sameSeller: "no" }), "invalid-record"],
    ["another completeness rule", readWith("completeness", { rule: "row-count-header" }), "invalid-record"],
    [
      "a verified-size envelope under the hard cap",
      readWith("completeness", { maxBytes: 1_048_576, maxRows: 512 }),
      "invalid-record",
    ],
    ["a looser row cap", readWith("completeness", { maxRows: 100_001 }), "invalid-record"],
    ["a malformed capture digest", { captureDigest: "not-a-digest" }, "invalid-record"],
    ["a local-time recordedAt", { recordedAt: "2026-12-15T00:00:00" }, "invalid-record"],
    [
      "a header without the quantity columns",
      { readbackHeader: ["TCGplayer Id", "TCG Marketplace Price"] },
      "readback-header-unusable",
    ],
    [
      "an initialize form that needs the continuation",
      {
        classification: {
          ...syntheticQualification().classification,
          initialize: [
            {
              key: "stagedPricingUploadId",
              class: { kind: "closed-derivation", derivation: "prior-hop-continuation" },
            },
          ],
        },
      },
      "initialize-depends-on-continuation",
    ],
  ])("refuses %s", (_label, overrides, code) => {
    expect(() => build(syntheticQualification(overrides))).toThrow(`staged-import-qualification-${code}`);
  });

  it("refuses a live host other than the qualified one", () => {
    expect(() =>
      createTcgplayerStagedImportExecutor({
        qualification: syntheticQualification(),
        clock: { now: Date.now },
        settle: syntheticSettle,
        providerOrigin: "https://example.invalid",
      }),
    ).toThrow("staged-import-authority-refused");
  });

  it.each([
    ["the qualified host over http", "http://store.tcgplayer.com"],
    ["the qualified host on another port", "https://store.tcgplayer.com:8443"],
    ["the qualified host with a path", "https://store.tcgplayer.com/"],
    ["a lookalike host", "https://store.tcgplayer.com.example"],
    ["a loopback name", "http://localhost:9"],
    ["loopback over https", "https://127.0.0.1:9"],
  ])("refuses %s as a staged-import provider origin", (_label, candidate) => {
    expect(() => stagedImportProviderOrigin(candidate)).toThrow("staged-import-authority-refused");
  });

  it("admits only the qualified https host on its default port and loopback harnesses", () => {
    expect(stagedImportProviderOrigin()).toBe("https://store.tcgplayer.com");
    expect(stagedImportProviderOrigin("https://store.tcgplayer.com")).toBe("https://store.tcgplayer.com");
    expect(stagedImportProviderOrigin("http://127.0.0.1:9")).toBe("http://127.0.0.1:9");
  });

  it.each([
    ["an undeclared origin", undefined],
    ["https on another port", "https://store.tcgplayer.com:8443"],
    ["an origin with a path", "https://store.tcgplayer.com/"],
    ["non-loopback http", "http://store.tcgplayer.com"],
  ])("refuses a staged dispatch with %s before any request", (_label, candidate) => {
    expect(() => stagedImportSendOrigin(candidate)).toThrow("staged-import-authority-refused");
  });

  it("decodes a complete founder-session record", () => {
    expect(decodeTcgplayerStagedImportQualification(syntheticQualification())).toMatchObject({
      source: "founder-session",
      continuation: { kind: "json-field", field: "stagedPricingUploadId", type: "url-safe-token" },
      readbackHeader: header,
    });
    expect(() => build(syntheticQualification())).not.toThrow();
  });
});

/**
 * What the single reconciliation read decides after each ambiguous stop. The stand-in stages rows only on a
 * finalize answered with its qualified status, so an error body on that status still leaves the rows staged,
 * which the read proves; anything earlier leaves the prior basis, which is not proof of anything.
 */
const reconciledAfter: Readonly<Record<string, "staged" | "unknown">> = {
  "a lost initialize response": "unknown",
  "a lost upload response": "unknown",
  "a lost finalize response": "unknown",
  "a lost finalize response after applying": "staged",
  "a finalize body that repeats success under an escaped spelling": "staged",
  "a finalize error body with the qualified status": "staged",
};

describe("bracketed staged import through the real coordinator", () => {
  it("stages a composed batch, proves it by readback and journals one decision", async () => {
    const f = await executorFixture(origin, provider);
    const result = await f.run();
    expect(result.outcome).toBe("ok");
    expect(provider.state.log).toEqual(bracket);
    expect(f.decisions).toEqual([
      {
        kind: "staged",
        uploadAttemptedAt: expect.any(String),
        uploadFileName: expect.stringMatching(/^chase-sets-staged-[a-f0-9]{16}\.csv$/),
        readback: { kind: "applied", counts: { preRows: 2, postRows: 2, members: 1 } },
      },
    ]);
    // Bodies come from the founder classification; only the composed row is sent, with the continuation.
    const upload = provider.state.uploads[0]!;
    expect(upload.get("data[0][Id]")).toBe("1");
    expect(upload.get("data[0][ProductConditionId]")).toBe("101");
    expect(upload.get("data[0][AddToQuantity]")).toBe("-2");
    expect(upload.get("data[0][MyPrice]")).toBe("1.00");
    expect(upload.get("stagedPricingUploadId")).toBe(continuationSentinel);
    expect(upload.has("data[1][Id]")).toBe(false);
    expect(provider.state.rows[0]).toMatchObject({ "Total Quantity": "1", "TCG Marketplace Price": "1.00" });
    const reports = f.reports.filter((report) => report.includes("runSettlement"));
    expect(reports).toHaveLength(1);
    expect(JSON.parse(reports[0]!).runSettlement).toMatchObject({
      toState: "applied",
      stagedReadback: { kind: "applied" },
    });

    // Journaled exactly once: a later pass issues no provider request and reports nothing new.
    const before = { log: provider.state.log.length, reports: f.reports.length };
    await f.restart();
    expect(provider.state.log).toHaveLength(before.log);
    expect(f.reports.filter((report) => report.includes("runSettlement"))).toHaveLength(1);

    // Privacy: no seller cell, continuation or raw readback reaches the journal, reports or decision.
    const retained = [await journalText(f), ...f.reports, JSON.stringify(f.decisions)].join("\n");
    for (const secret of [privateSentinel, continuationSentinel, "Synthetic Product", "TCGplayer Id"])
      expect(retained).not.toContain(secret);
  });

  it("binds the composed run on the platform after the prior read and before initialize", async () => {
    const f = await executorFixture(origin, provider);
    const bindsAt: Record<string, number> = {};
    f.settings.beforeSend.set("/admin/pricing/initializeexportcsv", () => (bindsAt.initialize = f.binds.length));
    expect((await f.run()).outcome).toBe("ok");
    expect(bindsAt.initialize).toBe(1);
    expect(f.binds).toHaveLength(1);
    const bind = f.binds[0] as { reservationId: string; stagedRun: ConnectorReadbackRunBinding };
    expect(Object.keys(bind).sort()).toEqual(["reservationId", "seller", "stagedRun"]);
    expect(bind.reservationId).toBe(f.claim.reservationId);
    // The server's own decoder accepts exactly what the extension sends.
    const decoded = decodeConnectorReadbackRunBinding(bind.stagedRun);
    expect(decoded.members.map((member) => [member.operationId, member.csvRow !== null])).toEqual([
      ["operation-1", true],
      ["operation-2", false],
    ]);
    const settled = f.reports.filter((report) => report.includes("runSettlement")).map((report) => JSON.parse(report));
    expect(settled[0].runSettlement.runId).toBe(`tcgplayer-staged-${decoded.batchDigest}`);
    // A restart replays neither the bind nor the bracket.
    await f.restart();
    expect(f.binds).toHaveLength(1);
  });

  it("settles the bound run as Staged-applied with the Staged verdict under the production run law", async () => {
    const f = await executorFixture(origin, provider);
    f.settle.mockImplementation((unit, run, decision) => {
      f.decisions.push(decision);
      return tcgplayerStagedImportRunSettlement(unit, run, decision);
    });
    expect((await f.run()).outcome).toBe("ok");
    expect(provider.state.log).toEqual(bracket);
    const [report] = f.reports.filter((body) => body.includes("runSettlement")).map((body) => JSON.parse(body));
    const { batchDigest } = (f.binds[0] as { stagedRun: { batchDigest: string } }).stagedRun;
    expect(report.runSettlement).toEqual({
      runId: `tcgplayer-staged-${batchDigest}`,
      expectedRunRevision: 0,
      fromState: "awaiting-verification",
      toState: "staged-applied",
      verificationSnapshotId: null,
      verificationSnapshotGeneration: null,
      uploadAttemptedAt: null,
      uploadFileName: null,
      importSummary: null,
      stagedReadback: (f.decisions[0] as { readback: unknown }).readback,
    });
    expect(() => assertConnectorRunSettlement(report.runSettlement)).not.toThrow();
    // Staged is not Live: no member is reported applied or published.
    expect(report.outcomes.map((item: { outcome: unknown }) => item.outcome)).toEqual([
      { kind: "outcome-unknown" },
      { kind: "outcome-unknown" },
    ]);
  });

  it("settles a fully staged bracket through the server's bind, settlement law and event codec", async () => {
    const f = await executorFixture(origin, provider);
    f.settle.mockImplementation((unit, run, decision) => {
      f.decisions.push(decision);
      return tcgplayerStagedImportRunSettlement(unit, run, decision);
    });
    const claimed = (f.claims[0] as typeof f.claim).operations;
    expect((await f.run()).outcome).toBe("ok");
    expect(f.decisions.map((decision) => [decision.kind, "readback" in decision && decision.readback.kind])).toEqual([
      ["staged", "applied"],
    ]);
    const bind = f.binds[0] as { reservationId: string; stagedRun: ConnectorReadbackRunBinding };
    const binding = decodeConnectorReadbackRunBinding(bind.stagedRun);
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
      sequence: 1,
      boundAt: "2026-12-16T00:00:00.000Z",
    });
    const [report] = f.reports.filter((body) => body.includes("runSettlement")).map((body) => JSON.parse(body));
    const settlement = { ...report.runSettlement, context: null } as ClaimedReservationRunSettlement;
    // The Staged-applied verdict is recorded evidence; the run target stays unknown.
    expect(settlement.stagedReadback).toMatchObject({ kind: "applied" });
    expect(() => assertChannelSyncRunSettlement(run, settlement)).not.toThrow();
    const settled = { ...run, state: settlement.toState, stagedReadback: settlement.stagedReadback };
    expect(deriveClaimedOperationOutcomes(settled)).toEqual(report.outcomes);
    const event = {
      type: "channels.tcgplayer-sync-run.transitioned" as const,
      data: {
        runId: settlement.runId,
        reservationId: bind.reservationId,
        expectedRevision: settlement.expectedRunRevision,
        fromState: settlement.fromState,
        toState: settlement.toState,
        verificationSnapshotId: settlement.verificationSnapshotId,
        verificationSnapshotGeneration: settlement.verificationSnapshotGeneration,
        uploadAttemptedAt: settlement.uploadAttemptedAt,
        uploadFileName: settlement.uploadFileName,
        importSummary: settlement.importSummary,
        stagedReadback: settlement.stagedReadback,
      },
    };
    const stored = channelSyncRunEventCodec.encode(event);
    expect(
      channelSyncRunEventCodec.decode(
        JSON.parse(JSON.stringify({ eventType: stored.eventType, payload: stored.payload })),
      ),
    ).toEqual(event);
    // The same verdict can never settle the run as applied.
    expect(() => assertChannelSyncRunSettlement(run, { ...settlement, toState: "applied" })).toThrow();
  });

  it("holds a batch whose bind the platform refuses as invalid input, with nothing written", async () => {
    const f = await executorFixture(origin, provider);
    f.settings.bindResponse = () => Response.json({ code: "report-refused", reason: "invalid-input" }, { status: 400 });
    await expectHeld(f, await f.run(), "invalid");
    expect(f.binds).toHaveLength(1);
    expect(provider.state.log).toEqual([read, read]);
  });

  it.each([
    ["a conflict", () => Response.json({ code: "report-refused", reason: "stale-fence" }, { status: 409 })],
    ["an unavailable platform", () => new Response(null, { status: 503 })],
    ["a 400 that is not the transport's own refusal", () => Response.json({ code: "other" }, { status: 400 })],
    [
      "a lost response",
      () => {
        throw new TypeError("fetch failed");
      },
    ],
  ])("stops outcome-unknown with nothing written after a bind answered by %s", async (_label, answer) => {
    const f = await executorFixture(origin, provider);
    f.settings.bindResponse = answer;
    expect((await f.run()).outcome).toBe("unknown");
    expect(posts()).toEqual([]);
    expect(provider.state.log).toEqual([read, read]);
    expect(f.reports.some((report) => report.includes("staged-"))).toBe(false);
    const journal = await f.journal.read(f.input.connectionId);
    expect(journal.members.map((member) => member.state)).toEqual(["outcome-unknown", "outcome-unknown"]);
  });

  it("refuses a settlement that names a run other than the bound one", async () => {
    const f = await executorFixture(origin, provider);
    f.settle.mockImplementation((unit, run, decision) => {
      const result = syntheticSettle(unit, run, decision);
      return { ...result, runSettlement: { ...result.runSettlement!, runId: "tcgplayer-staged-" + "0".repeat(64) } };
    });
    expect((await f.run()).outcome).toBe("unknown");
    expect(f.reports.some((report) => report.includes("runSettlement"))).toBe(false);
  });

  it("sends nothing to a loopback portal that is not the registered store stand-in", async () => {
    for (const storeStandIn of [undefined, "http://127.0.0.1:1"]) {
      const f = await executorFixture(origin, provider);
      const outcome = await createConnectorOperationCoordinator({ ...f.ports, storeStandIn })
        .coordinate(f.input)
        .then(
          (result) => result.outcome,
          (error: Error) => error.message,
        );
      // The budget refuses the first read (the Staged basis), so the run is held, never staged or applied.
      expect(provider.state.log, String(storeStandIn)).toEqual([]);
      expect(f.decisions).toEqual([]);
      const reasons = f.reports.flatMap((report) =>
        (JSON.parse(report).outcomes ?? []).map((row: { outcome: { kind: string; reason?: string } }) => row.outcome),
      );
      expect(reasons).toEqual([
        { kind: "abandoned", reason: "staged-unavailable" },
        { kind: "abandoned", reason: "staged-unavailable" },
      ]);
      expect(outcome).toBe("ok");
    }
  });
  it("spaces every bracket hop by the 60-second floor", async () => {
    const f = await executorFixture(origin, provider);
    const clock: number[] = [];
    for (const path of [
      "/Admin/Pricing/DownloadStagedInventoryExportCSV",
      "/admin/pricing/initializeexportcsv",
      "/admin/pricing/uploadexportcsv",
      "/admin/pricing/finalizeexportcsv",
    ])
      f.settings.beforeSend.set(path, () => clock.push(f.ports.clock.monotonic()));
    await f.run();
    // Basis read, prior read, three mutations, final read: six provider starts, five floor-paced.
    const bracketStarts = clock.slice(1);
    expect(bracketStarts).toHaveLength(5);
    for (let index = 1; index < bracketStarts.length; index += 1)
      expect(bracketStarts[index]! - bracketStarts[index - 1]!).toBeGreaterThanOrEqual(60_000);
    expect(bracketStarts[0]! - clock[0]!).toBeGreaterThanOrEqual(60_000);
  });

  it.each([
    [
      "a basis that changed after composition",
      (p: typeof provider) => p.state.beforeRead.set(2, (rows) => (rows[0]!["Total Quantity"] = "4")),
      "changed",
    ],
    ["a signed-out prior read", (p: typeof provider) => p.state.readStatus.set(2, 401), "signIn"],
    ["an unavailable prior read", (p: typeof provider) => p.state.readStatus.set(2, 503), "unavailable"],
    [
      "a satisfied member whose quantity moved after composition",
      (p: typeof provider) => p.state.beforeRead.set(2, (rows) => (rows[1]!["Total Quantity"] = "42")),
      "changed",
    ],
    [
      "a composed member whose condition changed after composition",
      (p: typeof provider) => p.state.beforeRead.set(2, (rows) => (rows[0]!.Condition = "Damaged")),
      "changed",
    ],
    [
      "a composed member whose product reference changed after composition",
      (p: typeof provider) => p.state.beforeRead.set(2, (rows) => (rows[0]!["Product Name"] = "Other Product")),
      "changed",
    ],
  ])("holds %s before any write without binding a run", async (_label, arrange, hold) => {
    arrange(provider);
    const f = await executorFixture(origin, provider);
    await expectHeld(f, await f.run(), hold);
  });

  it.each([
    ["a forbidden prior read", () => provider.state.readStatus.set(2, 403), "signIn"],
    ["a changed export contract", () => provider.state.framing.set(2, "other-header"), "unavailable"],
    ["no declared length", () => provider.state.framing.set(2, "no-length"), "incomplete"],
    ["another content encoding", () => provider.state.framing.set(2, "brotli"), "incomplete"],
    ["no final terminator", () => provider.state.framing.set(2, "no-terminator"), "incomplete"],
  ])("holds a prior read with %s before any write without binding a run", async (_label, arrange, hold) => {
    arrange();
    const f = await executorFixture(origin, provider);
    await expectHeld(f, await f.run(), hold);
  });

  it("stages and proves a batch whose Staged reads arrive gzip-encoded with their length", async () => {
    for (const read of [1, 2, 3]) provider.state.framing.set(read, "gzip");
    const f = await executorFixture(origin, provider);
    expect((await f.run()).outcome).toBe("ok");
    expect(provider.state.log).toEqual(bracket);
    expect(f.decisions.map((decision) => decision.kind)).toEqual(["staged"]);
  });

  it("identifies the seller before the basis read, before the bind and after the final read, and sends the server that seller", async () => {
    const f = await executorFixture(origin, provider);
    expect((await f.run()).outcome).toBe("ok");
    const identity = "GET /account/auth-detail?api-version=1.0";
    // Before the basis read, between the prior read and the first write, and after the final read.
    expect(provider.state.all).toEqual([identity, read, read, identity, ...bracket.slice(2), identity]);
    // The identity read carries the browser session and nothing of ours.
    for (const req of f.identityRequests) {
      expect(req.credentials).toBe("include");
      expect(req.headers.get("authorization")).toBeNull();
    }
    expect(f.binds).toEqual([expect.objectContaining({ seller: f.settings.boundSeller })]);
    expect(f.settings.boundSeller).toMatch(/^[a-f0-9]{64}$/);
    // Only the connection-salted digest leaves the read; the seller key itself is retained nowhere.
    const retained = [await journalText(f), ...f.reports, JSON.stringify(f.binds)].join("\n");
    expect(retained).not.toContain(standInSellerKey);
  });

  it.each([
    ["a signed-out session", () => provider.state.identityStatus.set(1, 401)],
    ["a forbidden identity read", () => provider.state.identityStatus.set(1, 403)],
    ["a session that names no seller", () => (provider.state.sellerKey = null)],
    ["another signed-in seller", () => (provider.state.sellerKey = "another-seller-key")],
  ])("asks for sign-in on %s without any Staged read", async (_label, arrange) => {
    arrange();
    const f = await executorFixture(origin, provider);
    const result = await f.run();
    expect(result.stagedHold?.summary).toContain("TCGplayer needs you to sign in");
    expect(provider.state.all).toEqual(["GET /account/auth-detail?api-version=1.0"]);
    expect(provider.state.log).toEqual([]);
    expect(f.binds).toEqual([]);
    expect(f.decisions).toEqual([]);
  });

  it("holds a connection with no confirmed seller before any provider request", async () => {
    const f = await executorFixture(origin, provider);
    f.settings.boundSeller = null;
    const result = await f.run();
    expect(result.stagedHold?.summary).toContain("couldn't check TCGplayer inventory");
    expect(provider.state.all).toEqual([]);
    expect(f.binds).toEqual([]);
  });

  it.each([
    ["another seller signed in", () => (provider.state.sellerKey = "another-seller-key")],
    ["the seller signed out", () => provider.state.identityStatus.set(2, 401)],
  ])("asks for sign-in, binds nothing and writes nothing when %s after the basis read", async (_label, change) => {
    const f = await executorFixture(origin, provider);
    // The second identity read follows the prior read, just before the bind.
    provider.state.beforeIdentity.set(2, change);
    const result = await f.run();
    expect(result.stagedHold?.summary).toContain("TCGplayer needs you to sign in");
    const identity = "GET /account/auth-detail?api-version=1.0";
    expect(provider.state.all).toEqual([identity, read, read, identity]);
    expect(f.binds).toEqual([]);
    expect(posts()).toEqual([]);
    expect(f.decisions).toEqual([]);
  });

  it("holds without a sign-in request, a bind or a write when the seller cannot be read before the bind", async () => {
    const f = await executorFixture(origin, provider);
    provider.state.identityStatus.set(2, 503);
    const result = await f.run();
    expect(result.stagedHold?.summary).toContain("couldn't check TCGplayer inventory");
    expect(provider.state.log).toEqual([read, read]);
    expect(f.binds).toEqual([]);
    expect(posts()).toEqual([]);
    expect(f.decisions).toEqual([]);
  });

  it("writes nothing when the server refuses the seller at the bind", async () => {
    const f = await executorFixture(origin, provider);
    f.settings.bindResponse = () => new Response(null, { status: 422 });
    await f.run();
    expect(f.binds).toHaveLength(1);
    expect(posts()).toEqual([]);
    expect(f.decisions).toEqual([]);
  });

  it("leaves a bracket unknown when another seller is signed in after the final read, then proves it for the bound seller", async () => {
    const f = await executorFixture(origin, provider);
    // The third identity read follows the final Staged read.
    provider.state.beforeIdentity.set(3, () => (provider.state.sellerKey = "another-seller-key"));
    expect((await f.run()).outcome).toBe("unknown");
    expect(provider.state.log).toEqual(bracket);
    expect(f.decisions).toEqual([]);
    // Still another seller: the one reconciliation read is not spent on them.
    expect((await f.restart()).outcome).toBe("unknown");
    expect(provider.state.log).toEqual(bracket);
    expect((await f.journal.read(f.input.connectionId)).reservations[0]!.stagedReconciliation).toMatchObject({
      read: "pending",
      seller: f.settings.boundSeller,
    });
    // The bound seller signs back in: one read proves the bracket.
    provider.state.sellerKey = standInSellerKey;
    expect((await f.restart()).outcome).toBe("ok");
    expect(provider.state.log).toEqual([...bracket, read]);
    expect(f.decisions.map((decision) => decision.kind)).toEqual(["staged"]);
  });

  it("settles a reconciliation unknown when another seller is signed in after its one read", async () => {
    const f = await executorFixture(origin, provider);
    provider.state.framing.set(3, "no-length");
    expect((await f.run()).outcome).toBe("unknown");
    // Identity reads: before the basis and before the bind, then before and after the reconciliation read.
    provider.state.beforeIdentity.set(4, () => (provider.state.sellerKey = "another-seller-key"));
    await f.restart();
    expect(provider.state.log).toEqual([...bracket, read]);
    expect(f.decisions).toMatchObject([
      { kind: "unknown", readback: { kind: "outcome-unknown", reason: "authority-unavailable" } },
    ]);
    expect((await f.journal.read(f.input.connectionId)).reservations[0]!.stagedReconciliation?.read).toBe("spent");
  });

  it("stages and proves a batch when the portal writes every price at four decimal places", async () => {
    // The seller portal's Staged export writes "1.1500", not "1.15"; the final read writes the
    // composed "1.00" back the same way.
    for (const item of provider.state.rows) item["TCG Marketplace Price"] = `${item["TCG Marketplace Price"]}00`;
    provider.state.beforeRead.set(3, (rows) => {
      for (const item of rows) item["TCG Marketplace Price"] = Number(item["TCG Marketplace Price"]).toFixed(4);
    });
    const f = await executorFixture(origin, provider);
    const result = await f.run();
    expect(result.outcome).toBe("ok");
    expect(provider.state.log).toEqual(bracket);
    expect(provider.state.uploads[0]!.get("data[0][MyPrice]")).toBe("1.00");
    expect(provider.state.rows[0]).toMatchObject({ "Total Quantity": "1", "TCG Marketplace Price": "1.0000" });
    expect(f.decisions).toEqual([
      expect.objectContaining({
        kind: "staged",
        readback: { kind: "applied", counts: { preRows: 2, postRows: 2, members: 1 } },
      }),
    ]);
  });

  it("holds an already-satisfied batch for the satisfied backoff, without a write, a publication result or a run", async () => {
    // Staged and Live both show the target, so nothing is left to write or to move.
    for (const row of [provider.state.rows[0]!, provider.state.live[0]!])
      Object.assign(row, { "Total Quantity": "1", "TCG Marketplace Price": "1.00" });
    const f = await executorFixture(origin, provider);
    const result = await f.run();
    expect(result.outcome).toBe("ok");
    expect(result.stagedHold).toBeUndefined();
    expect(provider.state.log).toEqual([read]);
    expect(f.decisions).toEqual([]);
    expect(f.settle).not.toHaveBeenCalled();
    // A Staged observation is not publication: nothing reports applied, so no listing state moves.
    expect(f.reports.some((report) => report.includes('"applied"'))).toBe(false);
    // Not a bare release, which the server re-queues at once and would spend a Staged read every cycle.
    expect(f.reports.some((report) => report.includes('"released"'))).toBe(false);
    const reports = f.reports.filter((report) => report.includes('"staged-satisfied"'));
    expect(reports).toHaveLength(1);
    const body = JSON.parse(reports[0]!);
    expect(body.runSettlement).toBeUndefined();
    expect(body.outcomes.map((item: { outcome: unknown }) => item.outcome)).toEqual([
      { kind: "abandoned", reason: "staged-satisfied" },
      { kind: "abandoned", reason: "staged-satisfied" },
    ]);
    const journal = await f.journal.read(f.input.connectionId);
    expect(journal.reservations[0]!.stagedImport).toMatchObject({ state: "released", requestIndex: 0 });
  });

  it("leaves a final read cut before its last terminator to one reconciliation read, and settles unknown when that is cut too", async () => {
    const f = await executorFixture(origin, provider);
    // The final read, then the reconciliation read: both stop without the closing CRLF.
    provider.state.framing.set(3, "no-terminator");
    provider.state.framing.set(4, "no-terminator");
    expect((await f.run()).outcome).toBe("unknown");
    expect(f.decisions).toEqual([]);
    await f.restart();
    // A read that does not prove its end counts no rows.
    const verdict = {
      kind: "outcome-unknown",
      reason: "incomplete-readback",
      counts: { preRows: 2, postRows: 0, members: 1 },
    };
    expect(f.decisions).toMatchObject([{ kind: "unknown", readback: verdict }]);
    const settled = f.reports.filter((report) => report.includes("runSettlement"));
    expect(settled).toHaveLength(1);
    expect(JSON.parse(settled[0]!).runSettlement).toMatchObject({
      toState: "application-unknown",
      stagedReadback: verdict,
    });
  });

  it.each([
    [
      "a member that did not land",
      () => (provider.state.applyOnFinalize = false),
      { kind: "outcome-unknown", reason: "member-projection-mismatch" },
    ],
    [
      "drift on a non-member row",
      () => provider.state.beforeRead.set(3, (rows) => (rows[1]!.Title = "changed elsewhere")),
      { kind: "outcome-unknown", reason: "non-member-drift" },
    ],
    ["a final read without a declared length", () => provider.state.framing.set(3, "no-length"), { kind: "applied" }],
    ["a final read in another encoding", () => provider.state.framing.set(3, "brotli"), { kind: "applied" }],
    ["a signed-out final read", () => provider.state.readStatus.set(3, 401), { kind: "applied" }],
    ["a forbidden final read", () => provider.state.readStatus.set(3, 403), { kind: "applied" }],
  ])("leaves %s to one reconciliation read and journals its decision once", async (_label, arrange, verdict) => {
    arrange();
    const f = await executorFixture(origin, provider);
    expect((await f.run()).outcome).toBe("unknown");
    expect(posts()).toHaveLength(3);
    // An unproven final read is not a decision: nothing settles until the reconciliation read.
    expect(f.decisions).toEqual([]);
    expect(f.reports.some((report) => report.includes("runSettlement"))).toBe(false);
    expect(provider.state.reads).toBe(3);
    await f.restart();
    expect(posts()).toHaveLength(3);
    expect(provider.state.reads).toBe(4);
    expect(f.decisions).toEqual([
      expect.objectContaining({
        kind: verdict.kind === "applied" ? "staged" : "unknown",
        readback: expect.objectContaining(verdict),
      }),
    ]);
    const settled = f.reports.filter((report) => report.includes("runSettlement"));
    expect(settled).toHaveLength(1);
    // Never infer rollback or replay: no further provider request on later passes.
    const sent = provider.state.log.length;
    await f.restart();
    await f.restart();
    expect(provider.state.log).toHaveLength(sent);
    expect(f.reports.filter((report) => report.includes("runSettlement"))).toHaveLength(1);
  });

  it.each([
    [
      "a lost initialize response",
      () => (provider.state.dropInitialize = true),
      ["POST /admin/pricing/initializeexportcsv"],
    ],
    [
      "an unacknowledged initialize",
      () => (provider.state.initialize = { status: 500, body: "{}" }),
      ["POST /admin/pricing/initializeexportcsv"],
    ],
    [
      "an initialize without a continuation",
      () => (provider.state.initialize = { status: 200, body: JSON.stringify({ other: 1 }) }),
      ["POST /admin/pricing/initializeexportcsv"],
    ],
    [
      "a lost upload response",
      () => (provider.state.dropUpload = true),
      ["POST /admin/pricing/initializeexportcsv", "POST /admin/pricing/uploadexportcsv"],
    ],
    [
      "an unacknowledged upload",
      () => (provider.state.uploadStatus = 202),
      ["POST /admin/pricing/initializeexportcsv", "POST /admin/pricing/uploadexportcsv"],
    ],
    [
      "an initialize error body with the qualified status",
      () =>
        (provider.state.initialize = {
          status: 200,
          body: JSON.stringify({ success: false, stagedPricingUploadId: continuationSentinel, errors: ["Invalid"] }),
        }),
      ["POST /admin/pricing/initializeexportcsv"],
    ],
    [
      "an upload error body with the qualified status",
      () => (provider.state.uploadBody = JSON.stringify({ success: false, errors: ["Invalid file"] })),
      ["POST /admin/pricing/initializeexportcsv", "POST /admin/pricing/uploadexportcsv"],
    ],
    [
      "an upload that reports failure with an empty error list",
      () => (provider.state.uploadBody = JSON.stringify({ success: false, errors: [] })),
      ["POST /admin/pricing/initializeexportcsv", "POST /admin/pricing/uploadexportcsv"],
    ],
    [
      "an upload error body that repeats its keys with success last",
      () => (provider.state.uploadBody = '{"success":false,"errors":["invalid rows"],"success":true,"errors":[]}'),
      ["POST /admin/pricing/initializeexportcsv", "POST /admin/pricing/uploadexportcsv"],
    ],
    [
      "an initialize with conflicting continuations",
      () =>
        (provider.state.initialize = {
          status: 200,
          body: `{"success":true,"stagedPricingUploadId":"first-upload","errors":[],"stagedPricingUploadId":"${continuationSentinel}"}`,
        }),
      ["POST /admin/pricing/initializeexportcsv"],
    ],
    [
      "a finalize body that repeats success under an escaped spelling",
      () => (provider.state.finalizeBody = '{"success":false,"errors":[],"succ\\u0065ss":true}'),
      [
        "POST /admin/pricing/initializeexportcsv",
        "POST /admin/pricing/uploadexportcsv",
        "POST /admin/pricing/finalizeexportcsv",
      ],
    ],
    [
      "an upload acknowledgement with an unqualified field",
      () => (provider.state.uploadBody = JSON.stringify({ success: true, errors: [], warning: "partial" })),
      ["POST /admin/pricing/initializeexportcsv", "POST /admin/pricing/uploadexportcsv"],
    ],
    [
      "an upload acknowledgement over its byte bound",
      () => (provider.state.uploadBody = `${positiveAcknowledgement}${" ".repeat(5_000)}`),
      ["POST /admin/pricing/initializeexportcsv", "POST /admin/pricing/uploadexportcsv"],
    ],
    [
      "a failed finalize",
      () => (provider.state.finalizeStatus = 500),
      [
        "POST /admin/pricing/initializeexportcsv",
        "POST /admin/pricing/uploadexportcsv",
        "POST /admin/pricing/finalizeexportcsv",
      ],
    ],
    [
      "a lost finalize response",
      () => (provider.state.dropFinalize = true),
      [
        "POST /admin/pricing/initializeexportcsv",
        "POST /admin/pricing/uploadexportcsv",
        "POST /admin/pricing/finalizeexportcsv",
      ],
    ],
    [
      "a lost finalize response after applying",
      () => (provider.state.applyThenDropFinalize = true),
      [
        "POST /admin/pricing/initializeexportcsv",
        "POST /admin/pricing/uploadexportcsv",
        "POST /admin/pricing/finalizeexportcsv",
      ],
    ],
    [
      "a finalize error body with the qualified status",
      () => (provider.state.finalizeBody = JSON.stringify({ success: false, errors: ["Not finalized"] })),
      [
        "POST /admin/pricing/initializeexportcsv",
        "POST /admin/pricing/uploadexportcsv",
        "POST /admin/pricing/finalizeexportcsv",
      ],
    ],
  ])(
    "holds %s as unknown until one reconciliation read, never retrying a write",
    async (label, arrange, expectedPosts) => {
      arrange();
      const f = await executorFixture(origin, provider);
      expect((await f.run()).outcome).toBe("unknown");
      expect(posts()).toEqual(expectedPosts);
      // No final read: an unacknowledged hop is never resolved within its own bracket.
      expect(provider.state.reads).toBe(2);
      expect(f.decisions).toEqual([]);
      const journal = await f.journal.read(f.input.connectionId);
      expect(journal.members.map((member) => [member.state, member.unknownReason])).toEqual([
        ["outcome-unknown", "unprovable-response"],
        ["outcome-unknown", "unprovable-response"],
      ]);
      const sent = provider.state.log.length;
      const result = await f.restart();
      // Nothing is replayed: a restart may only read Staged once.
      expect(posts()).toEqual(expectedPosts);
      const expected = reconciledAfter[label] ?? "unknown";
      expect(provider.state.log.slice(sent)).toEqual([read]);
      expect(f.decisions.map((decision) => decision.kind)).toEqual([expected]);
      expect((f.decisions[0] as { readback: unknown }).readback).toEqual(
        expected === "staged"
          ? { kind: "applied", counts: { preRows: 2, postRows: 2, members: 1 } }
          : {
              kind: "outcome-unknown",
              reason: "member-projection-mismatch",
              counts: { preRows: 2, postRows: 2, members: 1 },
            },
      );
      expect(result.stagedHold).toEqual(expected === "unknown" ? stagedUnconfirmed(2) : undefined);
      // Journaled once: later passes send nothing and report nothing new.
      await f.restart();
      expect(provider.state.log).toHaveLength(sent + 1);
      expect(f.reports.filter((report) => report.includes("runSettlement"))).toHaveLength(1);
    },
  );

  it("refuses a batch whose encoded upload exceeds its byte ceiling before any provider write", async () => {
    // 180,000 two-byte characters percent-encode to about 1.08 MB, over the 1 MiB upload ceiling.
    provider.state.rows[0]!["Product Name"] = "\u00e9".repeat(180_000);
    const f = await executorFixture(origin, provider);
    const result = await f.run();
    expect(provider.state.log).toEqual([read]);
    // Refused while preparing, before the floor timing was admitted: held without a run.
    await expectHeld(f, result, "invalid", "never-admitted");
  });

  it("waits a full provider floor from a lost mutation's actual start before reconciling", async () => {
    const f = await executorFixture(origin, provider);
    const finalizeStarts: number[] = [];
    const stagedReadStarts: number[] = [];
    f.settings.beforeSend.set("/admin/pricing/finalizeexportcsv", () => finalizeStarts.push(f.ports.clock.monotonic()));
    f.settings.beforeSend.set("/Admin/Pricing/DownloadStagedInventoryExportCSV", () => {
      if (provider.state.reads >= 2) stagedReadStarts.push(f.ports.clock.monotonic());
    });
    provider.state.dropFinalize = true;
    expect((await f.run()).outcome).toBe("unknown");
    await f.restart();
    expect(finalizeStarts).toHaveLength(1);
    expect(stagedReadStarts).toHaveLength(1);
    expect(stagedReadStarts[0]! - finalizeStarts[0]!).toBeGreaterThanOrEqual(60_000);
  });

  it("stops reading an endless prior read at its byte bound and refuses before any write", async () => {
    const f = await executorFixture(origin, provider);
    let pulled = 0;
    const chunk = new Uint8Array(65_536).fill(0x41);
    f.settings.respond.set(
      2,
      () =>
        new Response(
          new ReadableStream<Uint8Array>({
            pull(controller) {
              pulled += chunk.byteLength;
              controller.enqueue(chunk.slice());
            },
          }),
          // A small compressed length in front of a body that never ends once decoded.
          {
            status: 200,
            headers: { "Content-Type": "text/csv", "Content-Length": "1024", "Content-Encoding": "gzip" },
          },
        ),
    );
    await expectHeld(f, await f.run(), "overflow");
    expect(pulled).toBeLessThan(17 * 1_048_576);
  });

  type Fixture = Awaited<ReturnType<typeof executorFixture>>;
  type Executor = Fixture["executor"];
  const replaceDispatch = (f: Fixture, dispatchOnce: Executor["dispatchOnce"]) =>
    f.ports.executors.splice(0, f.ports.executors.length, { ...f.executor, dispatchOnce });

  /** Swaps the dispatch and exposes the batch digest the real prepare composed, for a forged bind. */
  const replaceDispatchWithDigest = (
    f: Fixture,
    dispatchOnce: (
      digest: string,
      ...args: Parameters<Executor["dispatchOnce"]>
    ) => ReturnType<Executor["dispatchOnce"]>,
  ) => {
    let digest = "";
    f.ports.executors.splice(0, f.ports.executors.length, {
      ...f.executor,
      prepare: async (unit, run) => {
        digest = run?.batchDigest ?? "";
        return f.executor.prepare(unit, run);
      },
      dispatchOnce: (...args) => dispatchOnce(digest, ...args),
    });
  };

  it("holds a batch of more than 250 composed rows, the founder app's micro-batch, before any write", async () => {
    const f = await executorFixture(origin, provider);
    const ready: boolean[] = [];
    f.ports.executors.splice(0, f.ports.executors.length, {
      ...f.executor,
      prepare: async (unit, run) => {
        const rows = (count: number) => ({
          ...run!,
          composedRows: Array.from({ length: count }, () => run!.composedRows[0]!),
        });
        ready.push((await f.executor.prepare(unit, rows(250))).ready);
        const over = await f.executor.prepare(unit, rows(251));
        ready.push(over.ready);
        return over;
      },
    });
    const result = await f.run();
    expect(ready).toEqual([true, false]);
    expect(provider.state.log).toEqual([read]);
    await expectHeld(f, result, "invalid", "never-admitted");
  });

  it("refuses a write sent before the run is bound, before it reaches the provider", async () => {
    const f = await executorFixture(origin, provider);
    replaceDispatch(f, async (unit, _signal, _pull, staged) => {
      await staged!.send(
        stagedImportRequestId("priorRead"),
        new Request(new URL(readPath, origin), { redirect: "error" }),
      );
      await staged!.send(
        stagedImportRequestId("initialize"),
        new Request(new URL("/admin/pricing/initializeexportcsv", origin), {
          method: "POST",
          body: "",
          redirect: "error",
        }),
      );
      return tcgplayerStagedImportHoldResult(unit, "basis-diverged");
    });
    expect((await f.run()).outcome).toBe("unknown");
    expect(posts()).toEqual([]);
    expect(f.binds).toEqual([]);
  });

  it("keeps a run-less hold unknown when a mutation was already sent", async () => {
    const f = await executorFixture(origin, provider);
    replaceDispatchWithDigest(f, async (digest, unit, _signal, _pull, staged) => {
      await staged!.send(
        stagedImportRequestId("priorRead"),
        new Request(new URL(readPath, origin), { redirect: "error" }),
      );
      await staged!.bind({ batchDigest: digest, csvHeader: [], members: [] }, "5".repeat(64));
      await staged!.send(
        stagedImportRequestId("initialize"),
        new Request(new URL("/admin/pricing/initializeexportcsv", origin), {
          method: "POST",
          body: "",
          redirect: "error",
        }),
      );
      return tcgplayerStagedImportHoldResult(unit, "basis-diverged");
    });
    expect((await f.run()).outcome).toBe("unknown");
    expect(posts()).toEqual(["POST /admin/pricing/initializeexportcsv"]);
    expect(f.reports.some((report) => report.includes("staged-changed"))).toBe(false);
    const journal = await f.journal.read(f.input.connectionId);
    expect(journal.members.map((member) => member.state)).toEqual(["outcome-unknown", "outcome-unknown"]);
  });

  it("refuses a run-less hold whose reason is not a Staged hold", async () => {
    const f = await executorFixture(origin, provider);
    replaceDispatch(f, async (unit) => {
      const held = tcgplayerStagedImportHoldResult(unit, "basis-diverged");
      return {
        outcomes: held.outcomes.map((item) => ({
          ...item,
          outcome: { kind: "abandoned", reason: "staged-forged" },
        })),
      } as unknown as ReturnType<typeof tcgplayerStagedImportHoldResult>;
    });
    const result = await f.run().catch((error: unknown) => error);
    expect(result).not.toHaveProperty("stagedHold");
    expect(f.reports.some((report) => report.includes("staged-forged"))).toBe(false);
  });

  it.each([
    ["a write labelled as the prior read", "POST", "/admin/pricing/initializeexportcsv", ""],
    ["a GET of a mutation path labelled as the prior read", "GET", "/admin/pricing/initializeexportcsv", undefined],
    ["a read with a query labelled as the prior read", "GET", `${readPath}?mode=apply`, undefined],
  ])("refuses %s before it is sent, so no hold can follow", async (_label, method, target, body) => {
    const f = await executorFixture(origin, provider);
    replaceDispatch(f, async (unit, _signal, _pull, staged) => {
      await staged!.send(
        stagedImportRequestId("priorRead"),
        new Request(new URL(target, origin), { method, body, redirect: "error" }),
      );
      return tcgplayerStagedImportHoldResult(unit, "basis-diverged");
    });
    expect((await f.run()).outcome).toBe("unknown");
    // Only the composition read reached the provider.
    expect(provider.state.log).toEqual([read]);
    expect(f.reports.some((report) => report.includes("staged-changed"))).toBe(false);
  });

  it.each([
    [
      "a method and body that differ from the request sent",
      () => {
        class Lying extends Request {
          override get method() {
            return "GET";
          }
          override get body() {
            return null;
          }
        }
        // The qualified read path itself, so only the lying method and body could make it look like a read.
        return new Lying(new URL(readPath, origin), {
          method: "POST",
          body: "x",
          redirect: "error",
        });
      },
    ],
    [
      "a URL that differs from the request sent",
      () => {
        const sent = new Request(new URL("/admin/pricing/initializeexportcsv", origin), { redirect: "error" });
        Object.defineProperty(sent, "url", { value: new URL(readPath, origin).href });
        return sent;
      },
    ],
    [
      "a redirect mode that differs from the request sent",
      () => {
        const sent = new Request(new URL(readPath, origin), { redirect: "follow" });
        Object.defineProperty(sent, "redirect", { value: "error" });
        return sent;
      },
    ],
    [
      "the qualified path on another origin",
      () => new Request(new URL(readPath, "https://store.tcgplayer.com"), { redirect: "error" }),
    ],
    ["the qualified path with an empty query", () => new Request(`${origin}${readPath}?`, { redirect: "error" })],
    ["the qualified path with an empty fragment", () => new Request(`${origin}${readPath}#`, { redirect: "error" })],
  ])("refuses a prior read with %s before it is sent", async (_label, build) => {
    const f = await executorFixture(origin, provider);
    replaceDispatch(f, async (unit, _signal, _pull, staged) => {
      await staged!.send(stagedImportRequestId("priorRead"), build());
      return tcgplayerStagedImportHoldResult(unit, "basis-diverged");
    });
    expect((await f.run()).outcome).toBe("unknown");
    expect(provider.state.log).toEqual([read]);
    expect(f.reports.some((report) => report.includes("staged-changed"))).toBe(false);
  });

  it("holds a redirected or failed prior read as unavailable, since nothing was written", async () => {
    const f = await executorFixture(origin, provider);
    // The second provider request is the prior read; a redirect under redirect: "error" rejects like this.
    f.settings.respond.set(2, () => {
      throw new TypeError("fetch failed: redirect");
    });
    await expectHeld(f, await f.run(), "unavailable");
    expect(provider.state.log).toEqual([read]);
  });

  type Reclaimable = Awaited<ReturnType<typeof executorFixture>>;
  /** The server re-queues a run-less abandonment at the next claim generation with a fresh attempt. */
  function reclaim(f: Reclaimable, claim: (typeof f.claims)[number]) {
    const prior = claim as typeof f.claim;
    f.claims.push({
      ...prior,
      reservationId: "reservation-2",
      leaseExpiresAt: new Date(f.now() + 1_800_000).toISOString(),
      operations: prior.operations.map((operation) => ({
        ...operation,
        attemptId: `${operation.attemptId}-retry`,
        claimGeneration: operation.claimGeneration + 1,
      })),
    });
    for (const member of f.basisMembers) {
      member.attemptId = `${member.attemptId}-retry`;
      member.claimGeneration = String(Number(member.claimGeneration) + 1);
    }
  }
  it("runs a re-offered import after its lease ran out when nothing was written", async () => {
    const f = await executorFixture(origin, provider);
    const claim = f.claims[0]!;
    f.settings.bindResponse = () => new Response(null, { status: 503 });
    expect((await f.run()).outcome).toBe("unknown");
    expect(posts()).toEqual([]);
    f.settings.bindResponse = () => Response.json({});
    f.setNow(Date.parse(f.claim.leaseExpiresAt));
    reclaim(f, claim);
    expect((await f.restart()).outcome).toBe("ok");
    expect(posts()).toHaveLength(3);
    expect(f.decisions.map((decision) => decision.kind)).toEqual(["staged"]);
  });
  it("never repeats an import that may have been written, even when its lease ran out", async () => {
    const f = await executorFixture(origin, provider);
    const claim = f.claims[0]!;
    provider.state.dropUpload = true;
    expect((await f.run()).outcome).toBe("unknown");
    // Signed out, so the one reconciliation read cannot settle it either.
    provider.state.sellerKey = null;
    const sent = posts();
    expect(sent.length).toBeGreaterThan(0);
    f.setNow(Date.parse(f.claim.leaseExpiresAt) - 1);
    expect((await f.restart()).outcome).toBe("unknown");
    expect((await f.journal.read(f.input.connectionId)).reservations).toHaveLength(1);
    f.setNow(Date.parse(f.claim.leaseExpiresAt));
    expect((await f.restart()).outcome).toBe("ok");
    expect((await f.journal.read(f.input.connectionId)).reservations).toEqual([]);
    reclaim(f, claim);
    provider.state.sellerKey = standInSellerKey;
    expect((await f.restart()).outcome).toBe("unknown");
    expect(posts()).toEqual(sent);
  });
  it.each([
    ["an unavailable prior read", (f: Reclaimable) => provider.state.readStatus.set(2, 503) && f, true],
    [
      "a redirected prior read",
      (f: Reclaimable) =>
        f.settings.respond.set(2, () => {
          throw new TypeError("fetch failed: redirect");
        }),
      true,
    ],
    ["a changed basis", () => provider.state.beforeRead.set(2, (rows) => (rows[0]!["Total Quantity"] = "4")), false],
    [
      "an already-satisfied batch",
      () => {
        provider.state.rows[0]!["Total Quantity"] = "1";
        provider.state.rows[0]!["TCG Marketplace Price"] = "1.00";
      },
      false,
    ],
  ] as const)(
    "re-claims after a run-less result from %s and completes a fresh bracket",
    async (_label, arrange, failed) => {
      const f = await executorFixture(origin, provider);
      arrange(f);
      const claim = f.claims[0]!;
      expect((await f.run()).outcome).toBe("ok");
      expect(posts()).toEqual([]);
      // The Staged row returns to the composed basis before the re-claim.
      provider.state.rows[0]!["Total Quantity"] = "3";
      provider.state.rows[0]!["TCG Marketplace Price"] = "1.15";
      reclaim(f, claim);
      if (failed) {
        // The failed read cools the shared provider budget; the re-claim waits without sending.
        const sent = f.providerRequests.length;
        expect(await f.run()).toEqual({ outcome: "ok", waitingForWindow: true });
        expect(f.providerRequests).toHaveLength(sent);
        f.advance(30_000);
      }
      const retried = await f.run();
      expect(retried.outcome).toBe("ok");
      expect(retried.refusal).toBeUndefined();
      expect(posts()).toEqual(bracket.filter((line) => line.startsWith("POST")));
      expect(f.decisions).toEqual([expect.objectContaining({ kind: "staged" })]);
      const journal = await f.journal.read(f.input.connectionId);
      expect(journal.members.map((member) => [member.attemptId, member.state])).toEqual([
        ["attempt-1-retry", "acked"],
        ["attempt-2-retry", "acked"],
      ]);
      // The fresh attempt reported its own settlement, never the predecessor's receipt.
      const settled = f.reports
        .filter((report) => report.includes("runSettlement"))
        .map((report) => JSON.parse(report));
      expect(settled).toHaveLength(1);
      expect(settled[0].outcomes.map((item: { attemptId: string }) => item.attemptId)).toEqual([
        "attempt-1-retry",
        "attempt-2-retry",
      ]);
    },
  );

  it.each(["released", "staged-satisfied"] as const)(
    "refuses a %s result from a staged executor that composed no basis of its own",
    async (reason) => {
      provider.state.rows[0]!["Total Quantity"] = "1";
      provider.state.rows[0]!["TCG Marketplace Price"] = "1.00";
      const f = await executorFixture(origin, provider);
      // No basis reader: the executor declares zero rows itself, with no coordinator-composed basis.
      const forger = {
        ...f.executor,
        stagedBasis: undefined,
        prepare: (unit: Parameters<Executor["prepare"]>[0]) =>
          f.executor.prepare(unit, {
            connectionId: unit.reservation.connectionId,
            pairingId: unit.reservation.pairingId!,
            reservationId: unit.reservation.reservationId,
            batchDigest: "0".repeat(64),
            seller: "5".repeat(64),
            composedRows: [],
            absentFromStaged: [],
            members: unit.members.map((member) => ({
              operationId: member.operationId,
              attemptId: member.attemptId,
              claimGeneration: member.claimGeneration,
              desiredStateSequence: "desiredStateSequence" in member ? member.desiredStateSequence : 0,
              payloadDigest: member.payloadDigest,
              externalListingId: "invented",
              targetQuantity: 1,
              targetPriceAmountMinor: 100,
              externalKey: "product:999",
              basisTotalQuantity: 1,
              basisPriceAmountMinor: 100,
              csvRow: null,
            })),
          }),
      };
      f.ports.executors.splice(0, f.ports.executors.length, {
        ...forger,
        dispatchOnce: async (unit) => ({
          outcomes: unit.members.map((member) => {
            if (!("desiredStateSequence" in member)) throw new Error("listing-only");
            return {
              operationId: member.operationId,
              attemptId: member.attemptId,
              claimGeneration: member.claimGeneration,
              desiredStateSequence: member.desiredStateSequence,
              outcome: { kind: "abandoned", reason },
            } as const;
          }),
        }),
      });
      expect((await f.run()).outcome).toBe("unknown");
      expect(provider.state.log).toEqual([]);
      expect(f.reports.some((report) => report.includes(`"${reason}"`))).toBe(false);
    },
  );

  it("refuses a satisfied result for a batch whose own basis composed rows", async () => {
    const f = await executorFixture(origin, provider);
    replaceDispatch(f, async (unit) => ({
      outcomes: unit.members.map((member) => {
        if (!("desiredStateSequence" in member)) throw new Error("listing-only");
        return {
          operationId: member.operationId,
          attemptId: member.attemptId,
          claimGeneration: member.claimGeneration,
          desiredStateSequence: member.desiredStateSequence,
          outcome: { kind: "abandoned", reason: "staged-satisfied" },
        } as const;
      }),
    }));
    expect((await f.run()).outcome).toBe("unknown");
    expect(f.reports.some((report) => report.includes('"staged-satisfied"'))).toBe(false);
  });

  it("refuses forged run-less applied outcomes for a batch that composed nothing", async () => {
    provider.state.rows[0]!["Total Quantity"] = "1";
    provider.state.rows[0]!["TCG Marketplace Price"] = "1.00";
    const f = await executorFixture(origin, provider);
    // Staged already holds Chase Sets' own proven change, not someone else's pending price.
    f.settings.chaseSetsPrice.set("operation-1", 100);
    replaceDispatch(f, async (unit) => ({
      outcomes: unit.members.map((member) => {
        if (!("desiredStateSequence" in member)) throw new Error("listing-only");
        return {
          operationId: member.operationId,
          attemptId: member.attemptId,
          claimGeneration: member.claimGeneration,
          desiredStateSequence: member.desiredStateSequence,
          outcome: { kind: "applied", result: { kind: "succeeded", externalListingId: "forged" } },
        } as const;
      }),
    }));
    expect((await f.run()).outcome).toBe("unknown");
    expect(f.reports.some((report) => report.includes('"applied"'))).toBe(false);
  });

  it("refuses run-less applied outcomes for a batch with composed rows", async () => {
    const f = await executorFixture(origin, provider);
    replaceDispatch(f, async (unit) => ({
      outcomes: unit.members.map((member) => {
        if (!("desiredStateSequence" in member)) throw new Error("listing-only");
        return {
          operationId: member.operationId,
          attemptId: member.attemptId,
          claimGeneration: member.claimGeneration,
          desiredStateSequence: member.desiredStateSequence,
          outcome: { kind: "applied", result: { kind: "succeeded", externalListingId: "forged" } },
        } as const;
      }),
    }));
    expect((await f.run()).outcome).toBe("unknown");
    expect(f.reports.some((report) => report.includes('"applied"'))).toBe(false);
  });

  it("stops before the next hop when the connector is paused mid-bracket", async () => {
    const f = await executorFixture(origin, provider);
    f.settings.beforeSend.set("/admin/pricing/initializeexportcsv", () => f.setAuthority("report-only"));
    expect((await f.run()).outcome).toBe("unknown");
    expect(posts()).toEqual(["POST /admin/pricing/initializeexportcsv"]);
    f.setAuthority("paired-idle");
    await f.restart();
    expect(posts()).toEqual(["POST /admin/pricing/initializeexportcsv"]);
  });

  it("refuses a batch whose hops cannot fit the deadline before any provider request", async () => {
    const f = await executorFixture(origin, provider);
    const slow = createTcgplayerStagedImportExecutor({
      qualification: syntheticQualification({
        hops: Object.fromEntries(
          ["priorRead", "initialize", "upload", "finalize", "finalRead"].map((hop) => [
            hop,
            { maximumDurationMs: 200_000 },
          ]),
        ),
      }),
      providerOrigin: origin,
      clock: { now: f.now },
      settle: f.settle,
    });
    f.ports.executors.splice(0, f.ports.executors.length, slow);
    await f.run().catch(() => undefined);
    expect(posts()).toEqual([]);
    expect(provider.state.log).toEqual([read]);
  });
});

describe("reconciling an unknown bracket with one read-only Staged read", () => {
  const policyReads = (f: Awaited<ReturnType<typeof executorFixture>>) =>
    f.request.mock.calls.filter(([req]) =>
      new URL(req.url).pathname.endsWith("/tcgplayer-staged-import-dispatch-policy"),
    ).length;

  it("proves a bracket whose final read was incomplete once one later read is complete, under the production run law", async () => {
    const f = await executorFixture(origin, provider);
    f.settle.mockImplementation((unit, run, decision) => {
      f.decisions.push(decision);
      return tcgplayerStagedImportRunSettlement(unit, run, decision);
    });
    const starts: number[] = [];
    f.settings.beforeSend.set(readPath, () => starts.push(f.ports.clock.monotonic()));
    provider.state.framing.set(3, "no-length");
    const claimed = (f.claims[0] as typeof f.claim).operations;
    expect((await f.run()).outcome).toBe("unknown");
    const result = await f.restart();
    expect(result.outcome).toBe("ok");
    expect(result.stagedHold).toBeUndefined();
    // Exactly one more read and never a write; it waits a full floor interval after the final read.
    expect(provider.state.log).toEqual([...bracket, read]);
    expect(starts.at(-1)! - starts.at(-2)!).toBeGreaterThanOrEqual(60_000);
    const settled = f.reports.filter((body) => body.includes("runSettlement")).map((body) => JSON.parse(body));
    expect(settled).toHaveLength(1);
    const { batchDigest } = (f.binds[0] as { stagedRun: { batchDigest: string } }).stagedRun;
    expect(settled[0].runSettlement).toEqual({
      runId: `tcgplayer-staged-${batchDigest}`,
      expectedRunRevision: 0,
      fromState: "awaiting-verification",
      toState: "staged-applied",
      verificationSnapshotId: null,
      verificationSnapshotGeneration: null,
      uploadAttemptedAt: null,
      uploadFileName: null,
      importSummary: null,
      stagedReadback: { kind: "applied", counts: { preRows: 2, postRows: 2, members: 1 } },
    });
    // A proven Staged result is a recorded verdict; no member is reported applied or published.
    expect(settled[0].outcomes.map((item: { outcome: unknown }) => item.outcome)).toEqual([
      { kind: "outcome-unknown" },
      { kind: "outcome-unknown" },
    ]);
    // The server's own binding and settlement law accept the reconciled settlement against the bound run.
    const bind = f.binds[0] as { reservationId: string; stagedRun: ConnectorReadbackRunBinding };
    const binding = decodeConnectorReadbackRunBinding(bind.stagedRun);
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
      sequence: 1,
      boundAt: "2026-12-16T00:00:00.000Z",
    });
    const settlement = { ...settled[0].runSettlement, context: null } as ClaimedReservationRunSettlement;
    expect(() => assertChannelSyncRunSettlement(run, settlement)).not.toThrow();
    expect(() => assertChannelSyncRunSettlement(run, { ...settlement, toState: "applied" })).toThrow();
    const journal = await f.journal.read(f.input.connectionId);
    expect(journal.reservations[0]!.stagedImport?.state).toBe("released");
    expect(journal.reservations[0]!.stagedReconciliation?.read).toBe("spent");
    // Journaled once, and nothing private retained.
    const sent = provider.state.log.length;
    await f.restart();
    expect(provider.state.log).toHaveLength(sent);
    expect(f.reports.filter((body) => body.includes("runSettlement"))).toHaveLength(1);
    const retained = [await journalText(f), ...f.reports, JSON.stringify(f.decisions)].join("\n");
    for (const secret of [privateSentinel, continuationSentinel, "Synthetic Product", "TCGplayer Id"])
      expect(retained).not.toContain(secret);
  });

  it("paces a reconciliation in the same worker from its measured final read", async () => {
    const f = await executorFixture(origin, provider);
    const starts: number[] = [];
    f.settings.beforeSend.set(readPath, () => starts.push(f.ports.clock.monotonic()));
    provider.state.framing.set(3, "no-length");
    const coordinator = createConnectorOperationCoordinator(f.ports);
    expect((await coordinator.coordinate(f.input)).outcome).toBe("unknown");
    const epoch = (await f.journal.read(f.input.connectionId)).reservations[0]!.stagedImport?.epoch;
    expect((await coordinator.coordinate(f.input)).outcome).toBe("ok");
    expect(f.decisions.map((decision) => decision.kind)).toEqual(["staged"]);
    expect(provider.state.log).toEqual([...bracket, read]);
    expect(starts.at(-1)! - starts.at(-2)!).toBeGreaterThanOrEqual(60_000);
    expect((await f.journal.read(f.input.connectionId)).reservations[0]!.stagedImport?.epoch).toBe(epoch);
  });

  it("never reconciles while the connector is paused or unpairing", async () => {
    const f = await executorFixture(origin, provider);
    provider.state.framing.set(3, "no-length");
    await f.run();
    const sent = provider.state.log.length;
    const policies = policyReads(f);
    f.setAuthority("report-only");
    expect((await f.restart()).outcome).toBe("unknown");
    f.setAuthority("paired-idle");
    await createConnectorOperationCoordinator(f.ports).coordinate({ ...f.input, reason: "unpair" });
    // Not even the served floor policy is read for paused or unpairing work.
    expect(provider.state.log).toHaveLength(sent);
    expect(policyReads(f)).toBe(policies);
    expect(f.decisions).toEqual([]);
    expect((await f.journal.read(f.input.connectionId)).reservations[0]!.stagedReconciliation?.read).toBe("pending");
    // Paired authority again: the one read proceeds.
    await f.restart();
    expect(provider.state.log.slice(sent)).toEqual([read]);
    expect(f.decisions.map((decision) => decision.kind)).toEqual(["staged"]);
  });

  it("never sends a second read when the decision was lost after the first one", async () => {
    const f = await executorFixture(origin, provider);
    provider.state.framing.set(3, "no-length");
    await f.run();
    f.settle.mockImplementationOnce(() => {
      throw new Error("decision lost before capture");
    });
    expect((await f.restart()).outcome).toBe("unknown");
    expect(provider.state.reads).toBe(4);
    const journal = await f.journal.read(f.input.connectionId);
    expect(journal.reservations[0]!.stagedReconciliation?.read).toBe("spent");
    expect(journal.members.every((member) => member.state === "outcome-unknown")).toBe(true);
    const result = await f.restart();
    // The spent read is not repeated; without its answer the bracket settles unknown, once.
    expect(provider.state.reads).toBe(4);
    expect(posts()).toHaveLength(3);
    expect(f.decisions).toEqual([
      expect.objectContaining({
        kind: "unknown",
        readback: {
          kind: "outcome-unknown",
          reason: "authority-unavailable",
          counts: { preRows: 2, postRows: 0, members: 1 },
        },
      }),
    ]);
    expect(result.stagedHold).toEqual(stagedUnconfirmed(2));
    await f.restart();
    expect(provider.state.reads).toBe(4);
    expect(f.reports.filter((body) => body.includes("runSettlement"))).toHaveLength(1);
  });

  it("journals the expected post-state before initialize, without any seller row", async () => {
    const f = await executorFixture(origin, provider);
    let atInitialize: ReturnType<typeof f.journal.read> | undefined;
    f.settings.beforeSend.set("/admin/pricing/initializeexportcsv", () => {
      atInitialize = f.journal.read(f.input.connectionId);
    });
    provider.state.initialize = { status: 500, body: "{}" };
    await f.run();
    const reservation = (await atInitialize!).reservations[0]!;
    expect(reservation.stagedReconciliation).toEqual({
      schemaVersion: 1,
      batchDigest: (f.binds[0] as { stagedRun: { batchDigest: string } }).stagedRun.batchDigest,
      seller: f.settings.boundSeller,
      uploadAttemptedAt: expect.any(String),
      uploadFileName: expect.stringMatching(/^chase-sets-staged-[a-f0-9]{16}\.csv$/),
      expected: expect.objectContaining({
        preRows: 2,
        members: 1,
        memberKeys: [expect.stringMatching(/^[a-f0-9]{64}$/)],
      }),
      read: "pending",
    });
    const text = JSON.stringify(reservation.stagedReconciliation);
    for (const secret of [privateSentinel, continuationSentinel, "Synthetic", "Near Mint", '"101"', "1.15"])
      expect(text).not.toContain(secret);
  });

  it("refuses to rewrite or drop journaled reconciliation evidence in the store", async () => {
    const f = await executorFixture(origin, provider);
    provider.state.framing.set(3, "no-length");
    await f.run();
    const state = await f.journal.read(f.input.connectionId);
    const reservation = state.reservations[0]!;
    const evidence = reservation.stagedReconciliation!;
    const { stagedReconciliation: _dropped, ...without } = reservation;
    for (const replacement of [
      {
        ...reservation,
        revision: reservation.revision + 1,
        stagedReconciliation: { ...evidence, uploadFileName: "x.csv" },
      },
      {
        ...reservation,
        revision: reservation.revision + 1,
        stagedReconciliation: { ...evidence, expected: { ...evidence.expected, others: "d".repeat(64) } },
      },
      { ...without, revision: reservation.revision + 1 },
    ])
      await expect(
        f.journal.change(f.input.connectionId, state, { members: state.members, reservations: [replacement] }),
      ).rejects.toThrow();
    expect((await f.journal.read(f.input.connectionId)).reservations[0]!.stagedReconciliation).toEqual(evidence);
  });

  it("keeps the reconciliation pending when its read cannot fit the reservation lease", async () => {
    const f = await executorFixture(origin, provider);
    provider.state.framing.set(3, "no-length");
    await f.run();
    const sent = provider.state.log.length;
    // Close to the lease end, the read and its report no longer fit: nothing is sent or spent.
    f.advance(Date.parse(f.claim.leaseExpiresAt) - f.now() - 60_000);
    expect((await f.restart()).outcome).toBe("unknown");
    expect(provider.state.log).toHaveLength(sent);
    expect(f.decisions).toEqual([]);
    const journal = await f.journal.read(f.input.connectionId);
    expect(journal.reservations[0]!.stagedReconciliation?.read).toBe("pending");
    expect(journal.reservations[0]!.stagedImport?.state).toBe("completed");
  });

  it("admits only one bare qualified read through the reconciliation port", async () => {
    const f = await executorFixture(origin, provider);
    provider.state.framing.set(3, "no-length");
    await f.run();
    const attempts: string[] = [];
    const hop = { maximumDurationMs: 10_000, platformReadMs: 15_000, parsingMs: 5_000, reportMs: 15_000 };
    const outcome = (pending: Promise<Response>) =>
      pending.then(
        async (response) => {
          await response.body?.cancel();
          return "sent";
        },
        (error: { code?: string }) => error.code ?? "error",
      );
    const probe: typeof f.executor = {
      ...f.executor,
      async reconcileAmbiguous(_unit, _pull, _liveExport, staged) {
        if (!staged) return null;
        const bare = () => new Request(`${origin}${readPath}`, { redirect: "error" });
        for (const req of [
          new Request(`${origin}/admin/pricing/initializeexportcsv`, { method: "POST", body: "x", redirect: "error" }),
          new Request(`${origin}/admin/pricing/finalizeexportcsv`, { redirect: "error" }),
          new Request(`${origin}${readPath}?`, { redirect: "error" }),
          new Request(`${origin}${readPath}`),
          new Request(`http://127.0.0.2:1${readPath}`, { redirect: "error" }),
        ])
          attempts.push(await outcome(staged.read(req, hop)));
        attempts.push(await outcome(staged.read(bare(), { ...hop, maximumDurationMs: 0 })));
        attempts.push(await outcome(staged.read(bare(), hop)));
        attempts.push(await outcome(staged.read(bare(), hop)));
        return null;
      },
    };
    f.ports.executors.splice(0, f.ports.executors.length, probe);
    await f.restart();
    const refused = "staged-import-authority-refused";
    expect(attempts).toEqual([refused, refused, refused, refused, refused, refused, "sent", refused]);
    expect(posts()).toHaveLength(3);
    expect(provider.state.reads).toBe(4);
  });
});
