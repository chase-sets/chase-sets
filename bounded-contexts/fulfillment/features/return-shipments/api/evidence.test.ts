import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import {
  RETURN_INTAKE_EVIDENCE_MAX_BYTES,
  ReturnIntakeEvidenceError,
  storeReturnIntakeEvidence,
  type ReturnIntakeEvidenceCanonicalizer,
  verifyStoredReturnIntakeEvidence,
} from "./evidence";

function jpegBody() {
  return new Uint8Array([0xff, 0xd8, 0xff, 0xdb, 0x00, 0x01]);
}

const redrawnBody = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x07]);
const canonicalizer: ReturnIntakeEvidenceCanonicalizer = {
  canonicalize: async ({ declaredContentType }) => ({
    kind: "canonical",
    image: { body: redrawnBody, contentType: declaredContentType },
  }),
};

describe("return intake evidence", () => {
  it("stores the redrawn picture and records that picture's digest and size", async () => {
    const putObject = vi.fn(async (input: { key: string }) => ({ key: input.key, publicUrl: "private" }));
    const canonicalize = vi.fn(canonicalizer.canonicalize);
    const attachment = await storeReturnIntakeEvidence({
      facilityId: "fac_east",
      uploadedAt: "2026-07-14T12:00:00.000Z",
      upload: { body: jpegBody(), contentType: " Image/JPEG ", filename: "package.jpg" },
      storage: { putObject, getObject: vi.fn(), deleteObjects: vi.fn() },
      canonicalizer: { canonicalize },
    });

    const sha256 = createHash("sha256").update(redrawnBody).digest("hex");
    expect(canonicalize).toHaveBeenCalledExactlyOnceWith({ body: jpegBody(), declaredContentType: "image/jpeg" });
    expect(putObject).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ key: attachment.storageKey, body: redrawnBody, contentType: "image/jpeg" }),
    );
    expect(attachment).toMatchObject({ sha256, byteSize: redrawnBody.byteLength, contentType: "image/jpeg" });
    expect(attachment.storageKey).toContain(sha256);
  });

  it.each([
    ["busy", "storage-unavailable", /right now/],
    ["canonicalizer-unavailable", "storage-unavailable", /right now/],
    ["too-many-pixels", "too-large", /lower resolution/],
    ["canonical-too-large", "too-large", /lower resolution/],
    ["animated", "invalid-content", /more than one image/],
    ["undecodable", "invalid-content", /can't be read/],
  ])("stores nothing when the picture is refused as %s", async (rejection, code, message) => {
    const putObject = vi.fn();
    await expect(
      storeReturnIntakeEvidence({
        facilityId: "fac_east",
        uploadedAt: "2026-07-14T12:00:00.000Z",
        upload: { body: jpegBody(), contentType: "image/jpeg", filename: "x.jpg" },
        storage: { putObject, getObject: vi.fn(), deleteObjects: vi.fn() },
        canonicalizer: { canonicalize: async () => ({ kind: "rejected", code: rejection }) },
      }),
    ).rejects.toMatchObject({ code, message: expect.stringMatching(message) });
    expect(putObject).not.toHaveBeenCalled();
  });

  it.each([
    ["is missing", undefined],
    [
      "answers with another type",
      { canonicalize: async () => ({ kind: "canonical", image: { body: redrawnBody, contentType: "image/png" } }) },
    ],
    [
      "answers over the size limit",
      {
        canonicalize: async () => ({
          kind: "canonical",
          image: { body: new Uint8Array(RETURN_INTAKE_EVIDENCE_MAX_BYTES + 1), contentType: "image/jpeg" },
        }),
      },
    ],
  ] satisfies [string, ReturnIntakeEvidenceCanonicalizer | undefined][])(
    "never stores the uploaded file when the canonicalizer %s",
    async (_label, broken) => {
      const putObject = vi.fn();
      await expect(
        storeReturnIntakeEvidence({
          facilityId: "fac_east",
          uploadedAt: "2026-07-14T12:00:00.000Z",
          upload: { body: jpegBody(), contentType: "image/jpeg", filename: "x.jpg" },
          storage: { putObject, getObject: vi.fn(), deleteObjects: vi.fn() },
          canonicalizer: broken,
        }),
      ).rejects.toMatchObject({ code: "storage-unavailable" });
      expect(putObject).not.toHaveBeenCalled();
    },
  );

  it("stores validated evidence privately with retention and a digest", async () => {
    const putObject = vi.fn(async (input: { key: string }) => ({ key: input.key, publicUrl: "must-not-be-used" }));
    const attachment = await storeReturnIntakeEvidence({
      facilityId: "fac_east",
      uploadedAt: "2026-07-14T12:00:00.000Z",
      upload: { body: jpegBody(), contentType: "image/jpeg", filename: "package.jpg" },
      storage: { putObject, getObject: vi.fn(), deleteObjects: vi.fn() },
      canonicalizer,
    });

    expect(putObject).toHaveBeenCalledWith(
      expect.objectContaining({ visibility: "private", cacheControl: "private, no-store" }),
    );
    expect(attachment.storageKey).toContain("return-intake/fac_east/");
    expect(attachment.sha256).toMatch(/^[a-f0-9]{64}$/);
    expect(attachment.securityScanStatus).toBe("clean");
    expect(Date.parse(attachment.retentionUntil)).toBeGreaterThan(Date.parse(attachment.uploadedAt));
    expect(JSON.stringify(attachment)).not.toContain("package.jpg");
  });

  it.each([
    [
      "unsupported content type",
      { body: jpegBody(), contentType: "application/pdf", filename: "x.pdf" },
      "invalid-content-type",
    ],
    [
      "mismatched signature",
      { body: new Uint8Array([1, 2, 3]), contentType: "image/png", filename: "x.png" },
      "invalid-content",
    ],
    [
      "oversized body",
      { body: new Uint8Array(RETURN_INTAKE_EVIDENCE_MAX_BYTES + 1), contentType: "image/jpeg", filename: "x.jpg" },
      "too-large",
    ],
  ])("rejects %s", async (_label, upload, code) => {
    await expect(
      storeReturnIntakeEvidence({
        facilityId: "fac_east",
        uploadedAt: "2026-07-14T12:00:00.000Z",
        upload,
        storage: { putObject: vi.fn(), getObject: vi.fn(), deleteObjects: vi.fn() },
        canonicalizer,
      }),
    ).rejects.toMatchObject({
      code: code as ReturnIntakeEvidenceError["code"],
    } satisfies Partial<ReturnIntakeEvidenceError>);
  });

  it("fails closed when the security scan rejects the file", async () => {
    await expect(
      storeReturnIntakeEvidence({
        facilityId: "fac_east",
        uploadedAt: "2026-07-14T12:00:00.000Z",
        upload: { body: jpegBody(), contentType: "image/jpeg", filename: "x.jpg" },
        storage: { putObject: vi.fn(), getObject: vi.fn(), deleteObjects: vi.fn() },
        canonicalizer,
        securityScanner: { scan: vi.fn(async () => "rejected" as const) },
      }),
    ).rejects.toMatchObject({ code: "security-rejected" });
  });

  it("verifies the facility path, attachment identity, digest, type, and byte size before intake", async () => {
    const storage = {
      putObject: vi.fn(async (input: { key: string }) => ({ key: input.key, publicUrl: "private" })),
      getObject: vi.fn(async () => ({ body: redrawnBody, contentType: "image/jpeg" })),
      deleteObjects: vi.fn(),
    };
    const attachment = await storeReturnIntakeEvidence({
      facilityId: "fac_east",
      uploadedAt: "2026-07-14T12:00:00.000Z",
      upload: { body: jpegBody(), contentType: "image/jpeg", filename: "package.jpg" },
      storage,
      canonicalizer,
    });

    await expect(
      verifyStoredReturnIntakeEvidence({ facilityId: "fac_east", attachments: [attachment], storage }),
    ).resolves.toBeUndefined();
    await expect(
      verifyStoredReturnIntakeEvidence({ facilityId: "fac_west", attachments: [attachment], storage }),
    ).rejects.toMatchObject({ code: "invalid-content" });
  });

  it("validates upload timestamps before writing an object", async () => {
    const putObject = vi.fn();
    await expect(
      storeReturnIntakeEvidence({
        facilityId: "fac_east",
        uploadedAt: "not-a-timestamp",
        upload: { body: jpegBody(), contentType: "image/jpeg", filename: "package.jpg" },
        storage: { putObject, getObject: vi.fn(), deleteObjects: vi.fn() },
        canonicalizer,
      }),
    ).rejects.toMatchObject({ code: "invalid-content" });
    expect(putObject).not.toHaveBeenCalled();
  });
});
