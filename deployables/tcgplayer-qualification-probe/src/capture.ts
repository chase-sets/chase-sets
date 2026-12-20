import { createHash } from "node:crypto";
import {
  decodeTcgplayerStagedImportQualification,
  tcgplayerStagedImportGrammarVersion,
  type TcgplayerStagedImportAcknowledgementValue,
  type TcgplayerStagedImportQualification,
} from "../../../bounded-contexts/channels/features/connector-client/domain/tcgplayer-staged-import-qualification";
import { tcgplayerStagedImportCandidateClassification } from "../../../bounded-contexts/channels/features/connector-client/domain/tcgplayer-staged-import-classification";
import type { TcgplayerStagedImportField } from "../../../bounded-contexts/channels/features/connector-client/domain/tcgplayer-staged-import-classification";

const mutationHops = ["initialize", "upload", "finalize"] as const;
const allHops = ["priorRead", ...mutationHops, "finalRead"] as const;
const allowedValueKinds = new Set([
  "literal",
  "empty-array",
  "empty-string",
  "continuation",
  "opaque-id",
  "non-negative-integer",
]);
const credentialShape = /(?:cookie|credential|token|ticket|session|anti[-_]?forgery|password|secret)/i;

export type ClosedValue = Readonly<
  | { kind: "literal"; value: true | false | null }
  | { kind: "empty-array" }
  | { kind: "empty-string" }
  | { kind: "continuation" }
  | { kind: "opaque-id" }
  | { kind: "non-negative-integer" }
>;
export type CaptureField = Readonly<{ key: string; value: ClosedValue }>;
export type CaptureHop = Readonly<{
  hop: (typeof allHops)[number];
  fields: readonly string[];
  status: number | null;
  contentType: string | null;
  byteSize: number;
  shape: Readonly<{ kind: "top-level"; fields: readonly CaptureField[] }> | null;
  durationMs: number;
  startedAt: string;
  completedAt: string;
}>;
export type CaptureReceipt = Readonly<{
  schemaVersion: 1;
  kind: "tcgplayer-staged-import-capture";
  /** The worker can read nothing that names the portal's build, so the receipt states that none was observed. */
  providerBuild: null;
  capturedAt: string;
  pageOrigin: Readonly<{
    host: "store.tcgplayer.com";
    forms: readonly Readonly<{ hop: (typeof mutationHops)[number]; fields: readonly string[] }>[];
  }>;
  hops: readonly CaptureHop[];
  continuation: null | Readonly<{ field: string; type: "positive-integer" | "uuid" | "url-safe-token" }>;
  readbackHeader: readonly string[];
  readbackDigest: Readonly<{ priorRead: string; finalRead: string }>;
}>;

function fail(message: string): never {
  throw new Error(`qualification-capture-${message}`);
}
function object(value: unknown, keys: readonly string[]): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) fail("record");
  const row = value as Record<string, unknown>;
  if (Object.keys(row).length !== keys.length || keys.some((key) => !Object.hasOwn(row, key))) fail("record");
  return row;
}
function text(value: unknown, max = 256): string {
  if (typeof value !== "string" || !value || value.length > max || /[\x00-\x1f\x7f]/.test(value)) fail("text");
  return value;
}
function instant(value: unknown): string {
  const result = text(value, 64);
  if (Number.isNaN(Date.parse(result)) || !result.endsWith("Z")) fail("instant");
  return result;
}
function nonnegative(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0 || value > 16_777_216) fail("bytes");
  return value;
}
function decodeClosedValue(value: unknown): ClosedValue {
  if (!value || typeof value !== "object" || Array.isArray(value)) fail("shape");
  const row = value as Record<string, unknown>;
  if (typeof row.kind !== "string") fail("shape");
  if (!allowedValueKinds.has(row.kind as string)) fail("shape");
  if (row.kind === "literal") {
    const literal = object(value, ["kind", "value"]).value;
    if (literal !== true && literal !== false && literal !== null) fail("shape");
    return { kind: "literal", value: literal };
  }
  object(value, ["kind"]);
  return { kind: row.kind as Exclude<ClosedValue["kind"], "literal"> };
}
function decodeFields(value: unknown): readonly CaptureField[] {
  if (!Array.isArray(value) || value.length > 16) fail("shape");
  const keys = new Set<string>();
  return value.map((candidate) => {
    const row = object(candidate, ["key", "value"]);
    const key = text(row.key, 128);
    if (credentialShape.test(key) || keys.has(key)) fail("field");
    keys.add(key);
    return Object.freeze({ key, value: decodeClosedValue(row.value) });
  });
}
function decodeForm(value: unknown, expectedHop: (typeof mutationHops)[number]) {
  const row = object(value, ["hop", "fields"]);
  if (row.hop !== expectedHop || !Array.isArray(row.fields) || row.fields.length > 128) fail("form");
  const keys = new Set<string>();
  const fields = row.fields.map((candidate) => {
    const key = text(candidate, 256);
    if (credentialShape.test(key) || keys.has(key)) fail("field");
    keys.add(key);
    return key;
  });
  return Object.freeze({ hop: expectedHop, fields: Object.freeze(fields) });
}
function decodeHop(value: unknown, expectedHop: (typeof allHops)[number]): CaptureHop {
  const row = object(value, [
    "hop",
    "fields",
    "status",
    "contentType",
    "byteSize",
    "durationMs",
    "shape",
    "startedAt",
    "completedAt",
  ]);
  if (row.hop !== expectedHop || !Array.isArray(row.fields) || row.fields.length > 128) fail("hop");
  const fieldKeys = new Set<string>();
  const fields = row.fields.map((candidate) => {
    const key = text(candidate, 256);
    if (credentialShape.test(key) || fieldKeys.has(key)) fail("field");
    fieldKeys.add(key);
    return key;
  });
  const status = row.status === null ? null : row.status;
  if (status !== null && (typeof status !== "number" || !Number.isSafeInteger(status) || status < 100 || status > 599))
    fail("status");
  const contentType = row.contentType === null ? null : text(row.contentType, 128).toLowerCase();
  const byteSize = nonnegative(row.byteSize);
  if (mutationHops.includes(expectedHop as (typeof mutationHops)[number]) && byteSize > 65_536) fail("bytes");
  if (
    typeof row.durationMs !== "number" ||
    !Number.isSafeInteger(row.durationMs) ||
    row.durationMs < 1 ||
    row.durationMs > 600_000
  )
    fail("timing");
  const shape =
    row.shape === null
      ? null
      : (() => {
          const shapeRow = object(row.shape, ["kind", "fields"]);
          if (shapeRow.kind !== "top-level") fail("shape");
          return Object.freeze({ kind: "top-level" as const, fields: decodeFields(shapeRow.fields) });
        })();
  const startedAt = instant(row.startedAt);
  const completedAt = instant(row.completedAt);
  if (Date.parse(completedAt) < Date.parse(startedAt)) fail("timing");
  return Object.freeze({
    hop: expectedHop,
    fields: Object.freeze(fields),
    status,
    contentType,
    byteSize,
    durationMs: row.durationMs,
    shape,
    startedAt,
    completedAt,
  });
}

/** Decode the probe's closed, value-free receipt. Unknown nested fields never survive this boundary. */
export function decodeCaptureReceipt(input: unknown): CaptureReceipt {
  const row = object(input, [
    "schemaVersion",
    "kind",
    "providerBuild",
    "capturedAt",
    "pageOrigin",
    "hops",
    "continuation",
    "readbackHeader",
    "readbackDigest",
  ]);
  if (row.schemaVersion !== 1 || row.kind !== "tcgplayer-staged-import-capture") fail("version");
  // A build identifier nobody observed is not accepted from the file either.
  if (row.providerBuild !== null) fail("provider-build");
  const capturedAt = instant(row.capturedAt);
  const origin = object(row.pageOrigin, ["host", "forms"]);
  if (origin.host !== "store.tcgplayer.com" || !Array.isArray(origin.forms) || origin.forms.length !== 3)
    fail("origin");
  const forms = mutationHops.map((hop, index) => decodeForm((origin.forms as unknown[])[index], hop));
  if (new Set(forms.map((form) => form.hop)).size !== 3) fail("form");
  if (!Array.isArray(row.hops) || row.hops.length !== allHops.length) fail("hops");
  const hops = allHops.map((hop, index) => decodeHop((row.hops as unknown[])[index], hop));
  if (new Set(hops.map((hop) => hop.hop)).size !== allHops.length) fail("hops");
  let continuation: CaptureReceipt["continuation"] = null;
  if (row.continuation !== null) {
    const value = object(row.continuation, ["field", "type"]);
    const field = text(value.field, 128);
    if (credentialShape.test(field) || !["positive-integer", "uuid", "url-safe-token"].includes(value.type as string))
      fail("continuation");
    continuation = Object.freeze({ field, type: value.type as NonNullable<CaptureReceipt["continuation"]>["type"] });
  }
  if (!Array.isArray(row.readbackHeader) || row.readbackHeader.length < 1 || row.readbackHeader.length > 64)
    fail("header");
  const readbackHeader = row.readbackHeader.map((column) => text(column, 128));
  if (new Set(readbackHeader).size !== readbackHeader.length) fail("header");
  const digest = object(row.readbackDigest, ["priorRead", "finalRead"]);
  const priorRead = text(digest.priorRead, 64);
  const finalRead = text(digest.finalRead, 64);
  if (!/^[a-f0-9]{64}$/.test(priorRead) || !/^[a-f0-9]{64}$/.test(finalRead)) fail("digest");
  return Object.freeze({
    schemaVersion: 1,
    kind: "tcgplayer-staged-import-capture",
    providerBuild: null,
    capturedAt,
    pageOrigin: Object.freeze({ host: "store.tcgplayer.com", forms: Object.freeze(forms) }),
    hops: Object.freeze(hops),
    continuation,
    readbackHeader: Object.freeze(readbackHeader),
    readbackDigest: Object.freeze({ priorRead, finalRead }),
  });
}

function canonical(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  return `{${Object.keys(value as Record<string, unknown>)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${canonical((value as Record<string, unknown>)[key])}`)
    .join(",")}}`;
}
export function captureDigest(receipt: CaptureReceipt): string {
  return createHash("sha256").update(canonical(receipt)).digest("hex");
}
export function canonicalCaptureReceipt(receipt: CaptureReceipt): string {
  return canonical(receipt);
}

function mapAcknowledgement(hop: CaptureHop, continuationField: string | null) {
  if (hop.status === null || hop.contentType !== "application/json" || hop.byteSize < 2) fail("acknowledgement");
  if (!hop.shape || hop.shape.fields.length === 0) fail("acknowledgement");
  const carriers = hop.shape.fields.filter((field) => field.value.kind === "continuation");
  if (
    continuationField === null ? carriers.length !== 0 : carriers.length !== 1 || carriers[0]!.key !== continuationField
  )
    fail("continuation");
  return {
    status: hop.status,
    contentType: "application/json" as const,
    maxBytes: Math.min(65_536, Math.max(2, hop.byteSize + 1024)),
    fields: hop.shape.fields.map(({ key, value }) => ({ key, value })) as readonly {
      key: string;
      value: TcgplayerStagedImportAcknowledgementValue;
    }[],
  };
}
function elapsedLimit(hop: CaptureHop): number {
  if (!Number.isSafeInteger(hop.durationMs) || hop.durationMs < 1 || hop.durationMs > 600_000) fail("timing");
  return hop.durationMs;
}
function sameKeys(actual: readonly string[], expected: readonly TcgplayerStagedImportField[]) {
  return actual.length === expected.length && actual.every((key, index) => key === expected[index]!.key);
}

/**
 * What a qualification from this probe carries as its provider build: the capture observed none. The
 * reviewer of the qualification sees this word instead of an identifier nobody read.
 */
export const unobservedProviderBuild = "unobserved";

/**
 * Convert a sanitized receipt to the exact founder qualification, and re-decode it before returning. The
 * result depends on the receipt and the stated time alone: without one it is the receipt's own capture
 * time, never the clock of the machine that converts it.
 */
export function qualificationFromCapture(
  input: unknown,
  statedRecordedAt?: string,
): TcgplayerStagedImportQualification {
  const receipt = decodeCaptureReceipt(input);
  const recordedAt = statedRecordedAt === undefined ? receipt.capturedAt : instant(statedRecordedAt);
  if (Date.parse(recordedAt) < Date.parse(receipt.capturedAt)) fail("recorded-at");
  const expected = tcgplayerStagedImportCandidateClassification;
  for (const form of receipt.pageOrigin.forms) {
    const mapping = expected[form.hop];
    if (!sameKeys(form.fields, mapping)) fail("field-mapping");
    // The worker sent the same keys the page did; a read sends none.
    if (!sameKeys(receipt.hops.find((hop) => hop.hop === form.hop)!.fields, mapping)) fail("field-mapping");
  }
  if (receipt.hops.some((hop) => hop.hop.endsWith("Read") && hop.fields.length !== 0)) fail("field-mapping");
  const initialize = receipt.hops.find((hop) => hop.hop === "initialize")!;
  let continuation = receipt.continuation;
  if (!continuation) {
    const carrier = initialize.shape?.fields.find((field) => field.value.kind === "continuation");
    if (!carrier) fail("continuation");
    // A receipt may omit this metadata only when the response itself names the field.
    continuation = { field: carrier.key, type: "url-safe-token" };
  }
  const qualification = {
    schemaVersion: 1 as const,
    grammarVersion: tcgplayerStagedImportGrammarVersion,
    source: "founder-session" as const,
    providerBuild: unobservedProviderBuild,
    recordedAt,
    captureDigest: captureDigest(receipt),
    classification: { ...expected, source: "founder-session" as const },
    hops: Object.fromEntries(receipt.hops.map((hop) => [hop.hop, { maximumDurationMs: elapsedLimit(hop) }])),
    acknowledgement: Object.fromEntries(
      mutationHops.map((hop) => [
        hop,
        mapAcknowledgement(
          receipt.hops.find((candidate) => candidate.hop === hop)!,
          hop === "initialize" ? continuation!.field : null,
        ),
      ]),
    ),
    continuation: { kind: "json-field" as const, field: continuation.field, type: continuation.type },
    readbackHeader: receipt.readbackHeader,
  };
  try {
    return decodeTcgplayerStagedImportQualification(qualification);
  } catch {
    fail("qualification");
  }
}
