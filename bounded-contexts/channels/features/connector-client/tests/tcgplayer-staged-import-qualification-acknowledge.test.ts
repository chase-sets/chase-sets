import { describe, expect, it } from "vitest";
import { acknowledge } from "../domain/tcgplayer-staged-import-executor";
import {
  decodeTcgplayerStagedImportQualification,
  type TcgplayerStagedImportAcknowledgement,
} from "../domain/tcgplayer-staged-import-qualification";
import { syntheticQualification } from "./staged-import-executor-test-support";

// Synthetic responses only. The key names follow the worker-origin upload acknowledgement one earlier
// founder session listed by key; no value from that session exists anywhere.
const json = (body: unknown, init: ResponseInit = {}) =>
  new Response(typeof body === "string" ? body : JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json; charset=utf-8" },
    ...init,
  });
const uploadFields = [
  { key: "Success", value: { kind: "literal", value: true } },
  { key: "Messages", value: { kind: "empty-array" } },
  { key: "StagedPricingUploadId", value: { kind: "opaque-id" } },
  { key: "SuccessfulProductCount", value: { kind: "non-negative-integer" } },
] as const;
const upload: TcgplayerStagedImportAcknowledgement = {
  status: 200,
  contentType: "application/json",
  maxBytes: 4096,
  fields: uploadFields,
};
const positive = { Success: true, Messages: [], StagedPricingUploadId: "upload-41", SuccessfulProductCount: 2 };
const withUpload = (fields: unknown) => {
  const base = syntheticQualification();
  return { ...base, acknowledgement: { ...base.acknowledgement, upload: { ...upload, fields } } };
};

describe("staged import acknowledgement export", () => {
  it("matches a closed continuation response and returns its value", async () => {
    const response = new Response(JSON.stringify({ stagedPricingUploadId: "abc123" }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
    await expect(
      acknowledge(
        response,
        {
          status: 200,
          contentType: "application/json",
          maxBytes: 65_536,
          fields: [{ key: "stagedPricingUploadId", value: { kind: "continuation" } }],
        },
        "url-safe-token",
      ),
    ).resolves.toBe("abc123");
  });
});

describe("acknowledgement members declared by key and class", () => {
  it("decodes a record that declares a returned identifier and a count without any value", () => {
    const decoded = decodeTcgplayerStagedImportQualification(withUpload(uploadFields));
    expect(decoded.acknowledgement.upload.fields).toEqual(uploadFields);
    expect(JSON.stringify(decoded.acknowledgement.upload)).not.toMatch(/upload-41|"2"/);
  });

  it.each([
    ["a class the grammar does not name", [...uploadFields, { key: "Detail", value: { kind: "any-string" } }]],
    [
      "an identifier class that carries a value",
      uploadFields.map((field) =>
        field.key === "StagedPricingUploadId" ? { ...field, value: { kind: "opaque-id", value: "upload-41" } } : field,
      ),
    ],
    [
      "a count class that carries a bound",
      uploadFields.map((field) =>
        field.key === "SuccessfulProductCount"
          ? { ...field, value: { kind: "non-negative-integer", minimum: 1 } }
          : field,
      ),
    ],
    [
      "a success flag declared false",
      uploadFields.map((field) =>
        field.key === "Success" ? { ...field, value: { kind: "literal", value: false } } : field,
      ),
    ],
    [
      "a success flag declared as an identifier",
      uploadFields.map((field) => (field.key === "Success" ? { ...field, value: { kind: "opaque-id" } } : field)),
    ],
    [
      "a lower-case success flag declared null",
      [{ key: "success", value: { kind: "literal", value: null } }, ...uploadFields.slice(1)],
    ],
    ["the same key declared twice", [...uploadFields, uploadFields[3]]],
  ])("refuses a record with %s", (_name, fields) => {
    expect(() => decodeTcgplayerStagedImportQualification(withUpload(fields))).toThrow(
      "staged-import-qualification-invalid-record",
    );
  });

  it.each([
    ["a string identifier and a count", positive],
    ["a numeric identifier", { ...positive, StagedPricingUploadId: 4821907 }],
    ["a zero count", { ...positive, SuccessfulProductCount: 0 }],
    ["the members in another order", Object.fromEntries(Object.entries(positive).reverse())],
  ])("admits the next hop on %s and returns no continuation", async (_name, body) => {
    await expect(acknowledge(json(body), upload, "url-safe-token")).resolves.toBeNull();
  });

  it.each([
    ["a false success flag", { ...positive, Success: false }],
    ["a success flag spelled as text", { ...positive, Success: "true" }],
    ["a non-empty message list", { ...positive, Messages: ["Invalid rows"] }],
    ["a message string", { ...positive, Messages: "Invalid rows" }],
    ["an empty identifier", { ...positive, StagedPricingUploadId: "" }],
    ["a blank identifier", { ...positive, StagedPricingUploadId: "   " }],
    ["an identifier with a control character", { ...positive, StagedPricingUploadId: "upload\n41" }],
    ["an identifier over the continuation bound", { ...positive, StagedPricingUploadId: "x".repeat(129) }],
    ["a zero identifier", { ...positive, StagedPricingUploadId: 0 }],
    ["a negative identifier", { ...positive, StagedPricingUploadId: -4 }],
    ["a fractional identifier", { ...positive, StagedPricingUploadId: 4.5 }],
    ["a null identifier", { ...positive, StagedPricingUploadId: null }],
    ["a boolean identifier", { ...positive, StagedPricingUploadId: true }],
    ["an identifier object", { ...positive, StagedPricingUploadId: { id: "upload-41" } }],
    ["a negative count", { ...positive, SuccessfulProductCount: -1 }],
    ["a fractional count", { ...positive, SuccessfulProductCount: 1.5 }],
    ["a count written as text", { ...positive, SuccessfulProductCount: "2" }],
    ["a count beyond exact integers", { ...positive, SuccessfulProductCount: 2 ** 53 }],
    ["a null count", { ...positive, SuccessfulProductCount: null }],
    ["a missing count", { Success: true, Messages: [], StagedPricingUploadId: "upload-41" }],
    ["a member the record does not declare", { ...positive, Warning: null }],
    [
      "a key spelled twice",
      '{"Success":true,"Messages":[],"StagedPricingUploadId":"upload-41","SuccessfulProductCount":2,"Success":true}',
    ],
  ])("leaves the outcome unknown on %s", async (_name, body) => {
    await expect(acknowledge(json(body), upload, "url-safe-token")).rejects.toThrow("staged-import-outcome-unknown");
  });

  it.each([
    ["another status", json(positive, { status: 202 })],
    ["another content type", json(positive, { headers: { "content-type": "text/plain" } })],
    ["a body over its byte bound", json(`${JSON.stringify(positive)}${" ".repeat(4096)}`)],
  ])("leaves the outcome unknown on %s even when every member fits its class", async (_name, response) => {
    await expect(acknowledge(response, upload, "url-safe-token")).rejects.toThrow("staged-import-outcome-unknown");
  });
});
