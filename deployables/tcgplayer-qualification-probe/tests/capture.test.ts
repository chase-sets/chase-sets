import { describe, expect, it } from "vitest";
import { tcgplayerStagedImportCandidateClassification } from "../../../bounded-contexts/channels/features/connector-client/domain/tcgplayer-staged-import-classification";
import { captureDigest, decodeCaptureReceipt, qualificationFromCapture, type CaptureReceipt } from "../src/capture";

const fields = (hop: "initialize" | "upload" | "finalize") =>
  tcgplayerStagedImportCandidateClassification[hop].map((field) => field.key);
function receipt(): CaptureReceipt {
  const ack = (hop: "initialize" | "upload" | "finalize", continuation = false) => ({
    hop,
    fields: fields(hop),
    status: 200,
    contentType: "application/json",
    byteSize: 200,
    durationMs: 1000,
    shape: {
      kind: "top-level" as const,
      fields: (continuation ? [...fields(hop), "stagedPricingUploadId"] : fields(hop)).map((key) => ({
        key,
        value:
          continuation && key === "stagedPricingUploadId"
            ? { kind: "continuation" as const }
            : { kind: "literal" as const, value: true as const },
      })),
    },
    startedAt: "2026-12-19T10:00:00.000Z",
    completedAt: "2026-12-19T10:00:01.000Z",
  });
  return {
    schemaVersion: 1,
    kind: "tcgplayer-staged-import-capture",
    providerBuild: "founder-build-1",
    capturedAt: "2026-12-19T10:00:00.000Z",
    pageOrigin: {
      host: "store.tcgplayer.com",
      forms: ["initialize", "upload", "finalize"].map((hop) => ({
        hop: hop as "initialize" | "upload" | "finalize",
        fields: fields(hop as "initialize" | "upload" | "finalize"),
      })),
    },
    hops: [
      {
        hop: "priorRead",
        fields: [],
        status: 200,
        contentType: "text/csv",
        byteSize: 400,
        durationMs: 1000,
        shape: null,
        startedAt: "2026-12-19T10:00:00.000Z",
        completedAt: "2026-12-19T10:00:01.000Z",
      },
      ack("initialize", true),
      ack("upload"),
      ack("finalize"),
      {
        hop: "finalRead",
        fields: [],
        status: 200,
        contentType: "text/csv",
        byteSize: 400,
        durationMs: 1000,
        shape: null,
        startedAt: "2026-12-19T10:00:04.000Z",
        completedAt: "2026-12-19T10:00:05.000Z",
      },
    ],
    continuation: { field: "stagedPricingUploadId", type: "url-safe-token" },
    readbackHeader: ["TCGplayer Id", "Total Quantity", "Add to Quantity", "TCG Marketplace Price"],
    readbackDigest: { priorRead: "a".repeat(64), finalRead: "b".repeat(64) },
  };
}
describe("staged-import qualification capture", () => {
  it("converts a closed receipt and records its sanitized digest", () => {
    const input = receipt();
    const result = qualificationFromCapture(input, "2026-12-19T10:01:00.000Z");
    expect(result.source).toBe("founder-session");
    expect(result.captureDigest).toBe(captureDigest(decodeCaptureReceipt(input)));
    expect(
      result.acknowledgement.initialize.fields.find((field) => field.key === "stagedPricingUploadId")?.value,
    ).toEqual({ kind: "continuation" });
    expect(result.hops.initialize.maximumDurationMs).toBe(1000);
  });
  it("refuses unknown form fields, value-shaped data and credential-shaped keys", () => {
    const unknown = structuredClone(receipt()) as any;
    unknown.pageOrigin.forms[1].fields.push("data[n][unknown]");
    expect(() => qualificationFromCapture(unknown)).toThrow(/field-mapping/);
    const value = structuredClone(receipt()) as any;
    value.hops[1].shape = { kind: "object", fields: [] };
    expect(() => qualificationFromCapture(value)).toThrow(/shape/);
    const secret = structuredClone(receipt()) as any;
    secret.hops[1].shape.fields[0].key = "session-key";
    expect(() => qualificationFromCapture(secret)).toThrow(/field/);
  });
  it("refuses missing headers, unnormalized keys and oversized acknowledgements", () => {
    const missing = structuredClone(receipt()) as any;
    missing.readbackHeader = ["TCGplayer Id"];
    expect(() => qualificationFromCapture(missing)).toThrow(/qualification/);
    const unnormalized = structuredClone(receipt()) as any;
    unnormalized.pageOrigin.forms[1].fields[0] = "data[0][Id]";
    expect(() => qualificationFromCapture(unnormalized)).toThrow(/field-mapping/);
    const oversized = structuredClone(receipt()) as any;
    oversized.hops[1].byteSize = 65_537;
    expect(() => decodeCaptureReceipt(oversized)).toThrow(/bytes/);
  });
  it("converts an upload acknowledgement that returns the identifier and a count, by class only", () => {
    const input = structuredClone(receipt()) as any;
    input.hops[2].shape.fields = [
      { key: "Success", value: { kind: "literal", value: true } },
      { key: "Messages", value: { kind: "empty-array" } },
      { key: "StagedPricingUploadId", value: { kind: "opaque-id" } },
      { key: "SuccessfulProductCount", value: { kind: "non-negative-integer" } },
    ];
    expect(qualificationFromCapture(input, "2026-12-19T10:01:00.000Z").acknowledgement.upload.fields).toEqual(
      input.hops[2].shape.fields,
    );
    const valued = structuredClone(input);
    valued.hops[2].shape.fields[2].value = { kind: "opaque-id", value: "upload-41" };
    expect(() => qualificationFromCapture(valued)).toThrow(/record/);
    const failed = structuredClone(input);
    failed.hops[2].shape.fields[0].value = { kind: "literal", value: false };
    expect(() => qualificationFromCapture(failed)).toThrow(/qualification/);
  });
  it("refuses a worker hop whose sent keys differ from the page-origin form", () => {
    const extra = structuredClone(receipt()) as any;
    extra.hops[2].fields.push("data[n][unknown]");
    expect(() => qualificationFromCapture(extra)).toThrow(/field-mapping/);
    const none = structuredClone(receipt()) as any;
    none.hops[3].fields = [];
    expect(() => qualificationFromCapture(none)).toThrow(/field-mapping/);
    const read = structuredClone(receipt()) as any;
    read.hops[0].fields = ["type"];
    expect(() => qualificationFromCapture(read)).toThrow(/field-mapping/);
    const secret = structuredClone(receipt()) as any;
    secret.hops[1].fields[0] = "session-key";
    expect(() => qualificationFromCapture(secret)).toThrow(/field/);
  });
  it("rejects unknown receipt members before hashing", () => {
    const extra = { ...receipt(), unexpected: true };
    expect(() => decodeCaptureReceipt(extra)).toThrow(/record/);
  });
});
