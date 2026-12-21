import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { tcgplayerLiveExportHeader } from "@chase-sets/tcgplayer-market-observations/live-export";
import { acknowledge } from "../domain/tcgplayer-staged-import-executor";
import {
  decodeTcgplayerStagedImportQualification,
  recordedTcgplayerStagedImportQualification,
  type TcgplayerStagedImportAcknowledgement,
} from "../domain/tcgplayer-staged-import-qualification";
import { executorFixture, header, standInProvider } from "./staged-import-executor-test-support";

// The founder-session record from the 2026-12-20 window (issue https://github.com/chase-sets/chase-sets/issues/9976).
// Response bodies below are synthetic values of the observed shapes; no value from that session exists here.
const recorded = decodeTcgplayerStagedImportQualification(recordedTcgplayerStagedImportQualification);
const ack = recorded.acknowledgement;
const json = (body: unknown, init: ResponseInit = {}) =>
  new Response(typeof body === "string" ? body : JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json; charset=utf-8" },
    ...init,
  });
const uploadBody = (count: number, extra: Record<string, unknown> = {}) => ({
  Success: true,
  Messages: [],
  StagedPricingUploadId: 4711,
  SuccessfulProductCount: count,
  DecommissionedProductErrors: [],
  ...extra,
});
const deepFrozen = (value: unknown): boolean =>
  !value || typeof value !== "object" || (Object.isFrozen(value) && Object.values(value).every(deepFrozen));

describe("recorded founder-session staged-import qualification", () => {
  it("decodes to exactly what the window observed and nothing it did not", () => {
    expect(recorded).toMatchObject({
      schemaVersion: 2,
      grammarVersion: "TcgplayerStagedImportGrammar/v3",
      source: "founder-session",
      // The probe cannot read the portal build; the converter states that instead of naming one.
      providerBuild: "unobserved",
      recordedAt: "2026-12-20T21:40:08.036Z",
      captureDigest: "07df7f18b0d3233376b27cec039a3926f393a845dc6db1ecd3a2d6e708350b67",
      continuation: { kind: "json-field", field: "StagedPricingUploadId", type: "positive-integer" },
      // The single measured elapsed times, without headroom.
      hops: {
        priorRead: { maximumDurationMs: 22_404 },
        initialize: { maximumDurationMs: 101 },
        upload: { maximumDurationMs: 186 },
        finalize: { maximumDurationMs: 312 },
        finalRead: { maximumDurationMs: 20_908 },
      },
    });
    expect(recorded.readbackHeader).toEqual([...tcgplayerLiveExportHeader]);
    // The read-only window of 2026-12-21: classes only, no value from that session.
    const identityRead = { status: 200, contentType: "json", sellerKey: "present" };
    expect(recorded.writeHopCeilingFloorMs).toBe(20_000);
    expect(recorded.stagedRead).toEqual({
      source: "founder-session-read-only",
      observedAt: "2026-12-21T00:33:12.394Z",
      receiptDigest: "4b75f6168c5127a1ae1abeda1aad39cb2dfd9884c51566e919de03b9870d09b9",
      sellerBinding: {
        source: "sp-api-account-auth-detail",
        before: identityRead,
        after: identityRead,
        sameSeller: "yes",
      },
      framing: {
        status: 200,
        contentType: "csv",
        redirected: "no",
        finalUrl: "same",
        contentLength: "present",
        contentEncoding: "gzip",
        contentRange: "absent",
        link: "absent",
        terminator: "crlf",
      },
      // Only the hard readback cap bounds a read; no verified-size envelope is recorded.
      completeness: { rule: "framing-structure-bracket", maxBytes: 16_777_216, maxRows: 100_000 },
    });
    expect(
      Object.fromEntries(Object.entries(ack).map(([hop, value]) => [hop, value.fields.map((f) => f.key)])),
    ).toEqual({
      initialize: ["StagedPricingUploadId"],
      upload: ["Success", "Messages", "StagedPricingUploadId", "SuccessfulProductCount", "DecommissionedProductErrors"],
      finalize: ["success"],
    });
    // Only success answers were observed: one 2xx status per hop, success only as the literal true.
    for (const hop of Object.values(ack)) expect([hop.status, hop.contentType]).toEqual([200, "application/json"]);
    expect(ack.upload.fields[0]!.value).toEqual({ kind: "literal", value: true });
    expect(ack.finalize.fields[0]!.value).toEqual({ kind: "literal", value: true });
  });

  it("cannot be altered at run time", () => {
    expect(deepFrozen(recordedTcgplayerStagedImportQualification)).toBe(true);
  });

  it.each([
    ["a numeric continuation", { StagedPricingUploadId: 4711 }, "4711"],
    ["a continuation written as digits", { StagedPricingUploadId: "4711" }, "4711"],
  ])("continues after an initialize with %s", async (_name, body, continuation) => {
    await expect(acknowledge(json(body), ack.initialize, recorded.continuation.type)).resolves.toBe(continuation);
  });

  it.each([
    ["an upload", ack.upload, uploadBody(2)],
    ["an upload with a zero count", ack.upload, uploadBody(0)],
    ["a finalize", ack.finalize, { success: true }],
  ])("admits the next hop on the observed answer to %s", async (_name, declared, body) => {
    await expect(acknowledge(json(body), declared, recorded.continuation.type)).resolves.toBeNull();
  });

  // Error and refusal grammar, Retry-After and commit or no-commit beyond the success literal were never observed,
  // so every such answer leaves the outcome unknown rather than being read as success or as a clean refusal.
  it.each<[string, TcgplayerStagedImportAcknowledgement, Response]>([
    ["a continuation that is not a positive integer", ack.initialize, json({ StagedPricingUploadId: "abc" })],
    ["a zero continuation", ack.initialize, json({ StagedPricingUploadId: 0 })],
    ["an initialize with another member", ack.initialize, json({ StagedPricingUploadId: 4711, Success: true })],
    ["a throttled initialize", ack.initialize, json({}, { status: 429, headers: { "retry-after": "30" } })],
    ["an upload reporting failure", ack.upload, json(uploadBody(2, { Success: false }))],
    ["an upload with messages", ack.upload, json(uploadBody(2, { Messages: ["Invalid rows"] }))],
    [
      "an upload with decommissioned products",
      ack.upload,
      json(uploadBody(1, { DecommissionedProductErrors: [{ Id: 1 }] })),
    ],
    ["an upload without its count", ack.upload, json({ Success: true, Messages: [], StagedPricingUploadId: 4711 })],
    ["an upload with another status", ack.upload, json(uploadBody(2), { status: 202 })],
    ["a finalize reporting failure", ack.finalize, json({ success: false })],
    ["a finalize with an error list", ack.finalize, json({ success: true, errors: [] })],
    ["a finalize with a server error", ack.finalize, json({ success: true }, { status: 500 })],
    ["a finalize over its byte bound", ack.finalize, json(`{"success":true}${" ".repeat(ack.finalize.maxBytes)}`)],
  ])("leaves the outcome unknown on %s", async (_name, declared, response) => {
    await expect(acknowledge(response, declared, recorded.continuation.type)).rejects.toThrow(
      "staged-import-outcome-unknown",
    );
  });
});

describe("loopback bracket on the recorded qualification", () => {
  const provider = standInProvider();
  let origin: string;
  beforeAll(async () => {
    origin = await provider.start();
  });
  afterAll(() => provider.stop());
  beforeEach(() => {
    Object.assign(provider.state, standInProvider().state, {
      initialize: { status: 200, body: JSON.stringify({ StagedPricingUploadId: 4711 }) },
      uploadBody: JSON.stringify(uploadBody(1)),
      finalizeBody: JSON.stringify({ success: true }),
    });
  });
  const posts = () => provider.state.log.filter((line) => line.startsWith("POST"));
  // Loopback scheduling is not the provider: the recorded hop limits are pinned above, and a loaded test runner
  // must not turn a 101 ms bound into a flaky result. Everything else is the recorded record unchanged.
  const loopbackRecord = () => ({
    ...(recordedTcgplayerStagedImportQualification as Record<string, unknown>),
    hops: Object.fromEntries(Object.keys(recorded.hops).map((hop) => [hop, { maximumDurationMs: 30_000 }])),
  });

  it("stages and proves a batch with the recorded forms, continuation and acknowledgements", async () => {
    expect(header).toEqual(recorded.readbackHeader);
    const f = await executorFixture(origin, provider, { qualification: loopbackRecord() });
    expect((await f.run()).outcome).toBe("ok");
    expect(posts()).toEqual([
      "POST /admin/pricing/initializeexportcsv",
      "POST /admin/pricing/uploadexportcsv",
      "POST /admin/pricing/finalizeexportcsv",
    ]);
    const upload = provider.state.uploads[0]!;
    expect(upload.get("stagedPricingUploadId")).toBe("4711");
    expect(upload.get("type")).toBe("Pricing");
    expect(upload.get("data[0][Id]")).toBe("1");
    expect(upload.get("data[0][ProductConditionId]")).toBe("101");
    expect(f.decisions).toEqual([
      expect.objectContaining({
        kind: "staged",
        readback: { kind: "applied", counts: { preRows: 2, postRows: 2, members: 1 } },
      }),
    ]);
  });

  it.each([
    [
      "a finalize answered in the synthetic grammar the record does not admit",
      () => (provider.state.finalizeBody = JSON.stringify({ success: true, errors: [] })),
      3,
    ],
    [
      "an initialize whose continuation is not a positive integer",
      () => (provider.state.initialize = { status: 200, body: JSON.stringify({ StagedPricingUploadId: "upload-1" }) }),
      1,
    ],
    [
      "an upload that names decommissioned products",
      () => (provider.state.uploadBody = JSON.stringify(uploadBody(0, { DecommissionedProductErrors: [{ Id: 1 }] }))),
      2,
    ],
  ])("holds %s as unknown and sends no further write", async (_name, arrange, sent) => {
    arrange();
    const f = await executorFixture(origin, provider, { qualification: loopbackRecord() });
    expect((await f.run()).outcome).toBe("unknown");
    expect(posts()).toHaveLength(sent);
    expect(f.decisions).toEqual([]);
    const journal = await f.journal.read(f.input.connectionId);
    expect(journal.members.every((member) => member.state === "outcome-unknown")).toBe(true);
  });

  it("refuses before any write when the Staged export header differs from the recorded one", async () => {
    const f = await executorFixture(origin, provider, { qualification: loopbackRecord() });
    provider.state.framing.set(2, "other-header");
    const result = await f.run();
    expect(result.outcome).toBe("ok");
    expect(posts()).toEqual([]);
    expect(f.reports.some((report) => report.includes('"staged-unavailable"'))).toBe(true);
  });
});
