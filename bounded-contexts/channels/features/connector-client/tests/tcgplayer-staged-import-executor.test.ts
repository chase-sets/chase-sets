import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { tcgplayerStagedImportCandidateClassification } from "../domain/tcgplayer-staged-import-classification";
import { createTcgplayerStagedImportExecutor } from "../domain/tcgplayer-staged-import-executor";
import { createConnectorOperationCoordinator } from "../domain/operation-coordinator";
import {
  decodeTcgplayerStagedImportQualification,
  recordedTcgplayerStagedImportQualification,
} from "../domain/tcgplayer-staged-import-qualification";
import {
  continuationSentinel,
  executorFixture,
  header,
  positiveAcknowledgement,
  privateSentinel,
  standInProvider,
  syntheticQualification,
  syntheticSettle,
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

const read = "GET /Admin/Pricing/DownloadStagedInventoryExportCSV";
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

describe("staged-import qualification gate", () => {
  const basis = { url: "http://127.0.0.1:1/basis", inspect: () => null };
  const loopback = "http://127.0.0.1:1";
  const build = (qualification: unknown) =>
    createTcgplayerStagedImportExecutor({
      qualification,
      basis,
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

  it("has no recorded qualification, so no seller extension can build the executor", () => {
    expect(recordedTcgplayerStagedImportQualification).toBeNull();
    expect(() =>
      createTcgplayerStagedImportExecutor({ basis, clock: { now: Date.now }, settle: syntheticSettle }),
    ).toThrow("staged-import-qualification-qualification-unrecorded");
  });

  it("never lets a supplied record stand in for the recorded one on the qualified host", () => {
    for (const providerOrigin of [undefined, "https://store.tcgplayer.com"])
      expect(() =>
        createTcgplayerStagedImportExecutor({
          qualification: syntheticQualification(),
          basis,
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
    ["a changed grammar version", { grammarVersion: "TcgplayerStagedImportGrammar/v2" }, "grammar-version-changed"],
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
        basis,
        clock: { now: Date.now },
        settle: syntheticSettle,
        providerOrigin: "https://example.invalid",
      }),
    ).toThrow("staged-import-authority-origin-refused");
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
    expect(upload.get("data[0][Id]")).toBe("101");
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
      "basis-diverged",
    ],
    ["a signed-out prior read", (p: typeof provider) => p.state.readStatus.set(2, 401), "sign-in"],
    ["an unavailable prior read", (p: typeof provider) => p.state.readStatus.set(2, 503), "authority-unavailable"],
    [
      "a satisfied member whose quantity moved after composition",
      (p: typeof provider) => p.state.beforeRead.set(2, (rows) => (rows[1]!["Total Quantity"] = "42")),
      "basis-diverged",
    ],
    [
      "a composed member whose condition changed after composition",
      (p: typeof provider) => p.state.beforeRead.set(2, (rows) => (rows[0]!.Condition = "Damaged")),
      "basis-diverged",
    ],
    [
      "a composed member whose product reference changed after composition",
      (p: typeof provider) => p.state.beforeRead.set(2, (rows) => (rows[0]!["Product Name"] = "Other Product")),
      "basis-diverged",
    ],
  ])("refuses %s before any write", async (_label, arrange, reason) => {
    arrange(provider);
    const f = await executorFixture(origin, provider);
    const result = await f.run();
    expect(result.outcome).toBe("ok");
    expect(posts()).toEqual([]);
    expect(f.decisions).toEqual([expect.objectContaining({ kind: "refused-before-mutation", reason })]);
    const journal = await f.journal.read(f.input.connectionId);
    // The floor timing is released, so the next fresh basis may proceed; nothing is left unknown.
    expect(journal.reservations[0]!.stagedImport?.state).toBe("released");
    expect(journal.members.every((member) => member.state !== "outcome-unknown")).toBe(true);
  });

  type Fixture = Awaited<ReturnType<typeof executorFixture>>;
  it.each([
    ["a different seller", (f: Fixture) => (f.settings.pairingId = "pairing-other"), "seller-changed"],
    ["a changed export contract", (f: Fixture) => (f.settings.proofHeader = [...header].reverse()), "contract-changed"],
    [
      "missing completeness evidence",
      (f: Fixture) => f.settings.withholdProof.add(2),
      "missing-completeness-discriminator",
    ],
  ])("refuses a prior read from %s before any write", async (_label, arrange, reason) => {
    const f = await executorFixture(origin, provider);
    provider.state.beforeRead.set(2, () => arrange(f));
    await f.run();
    expect(posts()).toEqual([]);
    expect(f.decisions).toEqual([expect.objectContaining({ kind: "refused-before-mutation", reason })]);
  });

  it("sends nothing when every member is already satisfied", async () => {
    provider.state.rows[0]!["Total Quantity"] = "1";
    provider.state.rows[0]!["TCG Marketplace Price"] = "1.00";
    const f = await executorFixture(origin, provider);
    await f.run();
    expect(provider.state.log).toEqual([read]);
    expect(f.decisions).toEqual([{ kind: "already-satisfied" }]);
  });

  it.each([
    ["a member that did not land", () => (provider.state.applyOnFinalize = false), "member-projection-mismatch"],
    [
      "drift on a non-member row",
      () => provider.state.beforeRead.set(3, (rows) => (rows[1]!.Title = "changed elsewhere")),
      "non-member-drift",
    ],
    ["a final read without completeness evidence", null, "missing-completeness-discriminator"],
    ["a signed-out final read", () => provider.state.readStatus.set(3, 401), "authority-unavailable"],
  ])("keeps %s unknown and journals it once", async (_label, arrange, reason) => {
    arrange?.();
    const f = await executorFixture(origin, provider);
    if (!arrange) f.settings.withholdProof.add(3);
    await f.run();
    expect(posts()).toHaveLength(3);
    expect(f.decisions).toEqual([
      expect.objectContaining({
        kind: "unknown",
        readback: expect.objectContaining({ kind: "outcome-unknown", reason }),
      }),
    ]);
    const settled = f.reports.filter((report) => report.includes("runSettlement"));
    expect(settled).toHaveLength(1);
    expect(JSON.parse(settled[0]!).runSettlement).toMatchObject({ toState: "application-unknown" });
    // Never infer rollback or replay: no further provider request on the next pass.
    const sent = provider.state.log.length;
    await f.restart();
    expect(provider.state.log).toHaveLength(sent);
  });

  it.each([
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
      "a finalize error body with the qualified status",
      () => (provider.state.finalizeBody = JSON.stringify({ success: false, errors: ["Not finalized"] })),
      [
        "POST /admin/pricing/initializeexportcsv",
        "POST /admin/pricing/uploadexportcsv",
        "POST /admin/pricing/finalizeexportcsv",
      ],
    ],
  ])("holds %s as unknown without retrying or reading back", async (_label, arrange, expectedPosts) => {
    arrange();
    const f = await executorFixture(origin, provider);
    expect((await f.run()).outcome).toBe("unknown");
    expect(posts()).toEqual(expectedPosts);
    // No final read: an unacknowledged hop is never resolved by reading back.
    expect(provider.state.reads).toBe(2);
    expect(f.decisions).toEqual([]);
    const journal = await f.journal.read(f.input.connectionId);
    expect(journal.members.map((member) => [member.state, member.unknownReason])).toEqual([
      ["outcome-unknown", "unprovable-response"],
      ["outcome-unknown", "unprovable-response"],
    ]);
    // After a restart the unresolved attempt still blocks any send; nothing is replayed.
    const sent = provider.state.log.length;
    expect((await f.restart()).outcome).toBe("unknown");
    expect(provider.state.log).toHaveLength(sent);
  });

  it("refuses a batch whose encoded upload exceeds its byte ceiling before any provider write", async () => {
    // 180,000 two-byte characters percent-encode to about 1.08 MB, over the 1 MiB upload ceiling.
    provider.state.rows[0]!["Product Name"] = "\u00e9".repeat(180_000);
    const f = await executorFixture(origin, provider);
    await f.run();
    expect(provider.state.log).toEqual([read]);
    expect(f.decisions).toEqual([expect.objectContaining({ kind: "refused-before-mutation", reason: "unfit-batch" })]);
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
          { status: 200, headers: { "Content-Type": "text/csv", "X-Stand-In-Rows": "2" } },
        ),
    );
    await f.run();
    expect(posts()).toEqual([]);
    expect(f.decisions).toEqual([
      expect.objectContaining({ kind: "refused-before-mutation", reason: "overflow-readback" }),
    ]);
    expect(pulled).toBeLessThan(4 * 1_048_576);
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
      basis: f.executor.stagedBasis!,
    });
    f.ports.executors.splice(0, f.ports.executors.length, slow);
    await f.run().catch(() => undefined);
    expect(posts()).toEqual([]);
    expect(provider.state.log).toEqual([read]);
  });
});
