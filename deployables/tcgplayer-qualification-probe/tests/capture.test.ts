import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { describe, expect, it, vi } from "vitest";
import { tcgplayerStagedImportCandidateClassification } from "../src/channels";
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
    providerBuild: null,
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

/**
 * A copy of a receipt with one value set, pushed or removed at a path. Refusal tests hand the copy to the
 * decoders, which take untyped input, so a corrupted receipt needs no cast.
 */
function edited(
  path: readonly (string | number)[],
  change: { set: unknown } | { push: unknown } | "remove",
  base: unknown = receipt(),
): unknown {
  const copy: unknown = structuredClone(base);
  let parent = copy as Record<string | number, unknown>;
  for (const key of path.slice(0, -1)) parent = parent[key] as Record<string | number, unknown>;
  const last = path.at(-1)!;
  if (change === "remove") delete parent[last];
  else if ("push" in change) (parent[last] as unknown[]).push(change.push);
  else parent[last] = change.set;
  return copy;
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
    const unknown = edited(["pageOrigin", "forms", 1, "fields"], { push: "data[n][unknown]" });
    expect(() => qualificationFromCapture(unknown)).toThrow(/field-mapping/);
    const value = edited(["hops", 1, "shape"], { set: { kind: "object", fields: [] } });
    expect(() => qualificationFromCapture(value)).toThrow(/shape/);
    const secret = edited(["hops", 1, "shape", "fields", 0, "key"], { set: "session-key" });
    expect(() => qualificationFromCapture(secret)).toThrow(/field/);
  });
  it("refuses missing headers, unnormalized keys and oversized acknowledgements", () => {
    const missing = edited(["readbackHeader"], { set: ["TCGplayer Id"] });
    expect(() => qualificationFromCapture(missing)).toThrow(/qualification/);
    const unnormalized = edited(["pageOrigin", "forms", 1, "fields", 0], { set: "data[0][Id]" });
    expect(() => qualificationFromCapture(unnormalized)).toThrow(/field-mapping/);
    const oversized = edited(["hops", 1, "byteSize"], { set: 65_537 });
    expect(() => decodeCaptureReceipt(oversized)).toThrow(/bytes/);
  });
  it("converts an upload acknowledgement that returns the identifier and a count, by class only", () => {
    const returned = [
      { key: "Success", value: { kind: "literal", value: true } },
      { key: "Messages", value: { kind: "empty-array" } },
      { key: "StagedPricingUploadId", value: { kind: "opaque-id" } },
      { key: "SuccessfulProductCount", value: { kind: "non-negative-integer" } },
    ];
    const input = edited(["hops", 2, "shape", "fields"], { set: returned });
    expect(qualificationFromCapture(input, "2026-12-19T10:01:00.000Z").acknowledgement.upload.fields).toEqual(returned);
    const valued = edited(
      ["hops", 2, "shape", "fields", 2, "value"],
      { set: { kind: "opaque-id", value: "upload-41" } },
      input,
    );
    expect(() => qualificationFromCapture(valued)).toThrow(/record/);
    const failed = edited(
      ["hops", 2, "shape", "fields", 0, "value"],
      { set: { kind: "literal", value: false } },
      input,
    );
    expect(() => qualificationFromCapture(failed)).toThrow(/qualification/);
  });
  it("refuses a worker hop whose sent keys differ from the page-origin form", () => {
    const extra = edited(["hops", 2, "fields"], { push: "data[n][unknown]" });
    expect(() => qualificationFromCapture(extra)).toThrow(/field-mapping/);
    const none = edited(["hops", 3, "fields"], { set: [] });
    expect(() => qualificationFromCapture(none)).toThrow(/field-mapping/);
    const read = edited(["hops", 0, "fields"], { set: ["type"] });
    expect(() => qualificationFromCapture(read)).toThrow(/field-mapping/);
    const secret = edited(["hops", 1, "fields", 0], { set: "session-key" });
    expect(() => qualificationFromCapture(secret)).toThrow(/field/);
  });
  it("records the receipt's own capture time unless a later time is stated, and never reads the clock", () => {
    vi.useFakeTimers({ now: Date.parse("2031-03-04T05:06:07.000Z") });
    try {
      const first = qualificationFromCapture(receipt());
      expect(first.recordedAt).toBe("2026-12-19T10:00:00.000Z");
      vi.setSystemTime(Date.parse("2032-01-01T00:00:00.000Z"));
      // The same receipt converts to the same qualification whenever and wherever it is converted.
      expect(qualificationFromCapture(receipt())).toEqual(first);
    } finally {
      vi.useRealTimers();
    }
    expect(qualificationFromCapture(receipt(), "2026-12-19T10:01:00.000Z").recordedAt).toBe("2026-12-19T10:01:00.000Z");
    // A stated time before the capture, or one that is not a UTC instant, is refused.
    expect(() => qualificationFromCapture(receipt(), "2026-12-19T09:59:59.999Z")).toThrow(/recorded-at/);
    for (const stated of ["", "yesterday", "2026-12-19T10:01:00+01:00", "2026-12-19 10:01:00"])
      expect(() => qualificationFromCapture(receipt(), stated)).toThrow(/qualification-capture-/);
  });
  it("states that no provider build was observed and refuses a receipt that names one", () => {
    expect(qualificationFromCapture(receipt()).providerBuild).toBe("unobserved");
    for (const named of ["worker-origin-observed", "founder-build-1", "unknown", "", undefined]) {
      const input = edited(["providerBuild"], { set: named });
      expect(() => decodeCaptureReceipt(input)).toThrow(/provider-build/);
    }
    const absent = edited(["providerBuild"], "remove");
    expect(() => decodeCaptureReceipt(absent)).toThrow(/record/);
  });
  it("converts from the command line without a stated time, and with one", async () => {
    const run = promisify(execFile);
    const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
    const dir = await mkdtemp(join(tmpdir(), "probe-convert-"));
    const convert = (...args: string[]) =>
      run(process.execPath, ["--import", "tsx", "capture-to-qualification.mjs", ...args], { cwd: packageRoot });
    try {
      await writeFile(join(dir, "capture.json"), JSON.stringify(receipt()));
      const plain = await convert(join(dir, "capture.json"), join(dir, "a.json"));
      expect(plain.stdout).toContain("recordedAt=2026-12-19T10:00:00.000Z; recordedAtSource=receipt-captured-at; ");
      expect(plain.stdout).toContain("providerBuild=unobserved; review=required");
      const written = JSON.parse(await readFile(join(dir, "a.json"), "utf8"));
      expect(written).toEqual(JSON.parse(JSON.stringify(qualificationFromCapture(receipt()))));
      const stated = await convert(
        join(dir, "capture.json"),
        join(dir, "b.json"),
        "--recorded-at",
        "2026-12-19T10:05:00.000Z",
      );
      expect(stated.stdout).toContain("recordedAt=2026-12-19T10:05:00.000Z; recordedAtSource=stated; ");
      expect(JSON.parse(await readFile(join(dir, "b.json"), "utf8")).recordedAt).toBe("2026-12-19T10:05:00.000Z");
      await expect(convert(join(dir, "capture.json"), join(dir, "c.json"), "--recorded-at")).rejects.toBeTruthy();
      await expect(
        convert(join(dir, "capture.json"), join(dir, "c.json"), "--recorded-at", "2026-12-19T09:00:00.000Z"),
      ).rejects.toBeTruthy();
      await expect(readFile(join(dir, "c.json"), "utf8")).rejects.toBeTruthy();
    } finally {
      if (dir.startsWith(tmpdir())) await rm(dir, { recursive: true, force: true });
    }
  });
  it("rejects unknown receipt members before hashing", () => {
    const extra = { ...receipt(), unexpected: true };
    expect(() => decodeCaptureReceipt(extra)).toThrow(/record/);
  });
});
