import { StagedImportDispatchError } from "../../connector-feed/domain/staged-import-dispatch-policy";
import { closedRecord, connectorValue, utcInstant } from "./extension-records";
import { stagedImportQualifiedReadPath } from "./staged-import-dispatch";
import { tcgplayerStagedImportReadbackLimits } from "./tcgplayer-staged-import-readback-verdict";
import {
  decodeTcgplayerStagedImportFieldClassification,
  tcgplayerStagedImportCandidateClassification,
  type TcgplayerStagedImportField,
  type TcgplayerStagedImportFieldClassification,
} from "./tcgplayer-staged-import-classification";

/**
 * The one-time protocol qualification a founder session must record before any seller's
 * extension may send a staged import. Every field is consumed by the bracket executor;
 * a field the capture did not observe cannot be supplied, so the executor stays unbuildable.
 *
 * Issue: https://github.com/chase-sets/chase-sets/issues/9976
 */
export type TcgplayerStagedImportQualification = Readonly<{
  /**
   * Version 1 is the write-hop capture alone and can never build an executor. Version 2 adds what a live
   * Staged read relies on (`stagedRead`) and the write-hop ceiling floor, both required.
   */
  schemaVersion: 1 | 2;
  grammarVersion: typeof tcgplayerStagedImportGrammarVersion;
  source: "founder-session";
  /** Provenance: the portal build observed during the capture. */
  providerBuild: string;
  /** When the host validated the closed capture receipt. */
  recordedAt: string;
  /** SHA-256 of the closed, sanitized capture receipt; it becomes the plan's captureDigest. */
  captureDigest: string;
  /** Page-origin field classification of the three mutation forms, founder-session only. */
  classification: TcgplayerStagedImportFieldClassification;
  /**
   * Local admission limit for each worker hop, set from the elapsed times one session measured. It is not a
   * provider-wide maximum. A slower write stops as unknown. A Staged read may also use time the reservation
   * can spare, up to `stagedImportReadCeilingMs`, because one measurement understates TCGplayer's slow export
   * (issue https://github.com/chase-sets/chase-sets/issues/12625). The request floor still separates every start.
   * A write hop's client ceiling is this measured time or `writeHopCeilingFloorMs`, whichever is larger.
   */
  hops: Readonly<Record<TcgplayerStagedImportHop, Readonly<{ maximumDurationMs: number }>>>;
  /**
   * The least client ceiling of a write hop: the bound the founder probe itself gave each request, so an
   * answer that slow was still inside what the capture admitted. Null on a version 1 record.
   */
  writeHopCeilingFloorMs: number | null;
  /** The only response each mutation hop may return to continue; anything else is outcome-unknown. */
  acknowledgement: Readonly<Record<TcgplayerStagedImportMutationHop, TcgplayerStagedImportAcknowledgement>>;
  /** Where the initialize acknowledgement carries the staged upload continuation, and its value type. */
  continuation: Readonly<{ kind: "json-field"; field: string; type: TcgplayerStagedImportContinuationType }>;
  /** The Staged export header pinned at capture. A different header is a changed contract. */
  readbackHeader: readonly string[];
  /** What a live Staged read relies on. Null on a version 1 record, which keeps every executor unbuildable. */
  stagedRead: TcgplayerStagedImportReadAuthority | null;
}>;

/**
 * What the read-only founder window observed about a Staged read from the extension worker, in the closed
 * classes of its receipt. Every field holds the one observed class; nothing else decodes.
 * Issue: https://github.com/chase-sets/chase-sets/issues/12625
 */
export type TcgplayerStagedImportReadAuthority = Readonly<{
  source: "founder-session-read-only";
  /** When the read-only window captured its receipt. */
  observedAt: string;
  /** SHA-256 of the closed read-only receipt, which holds classes only. */
  receiptDigest: string;
  /**
   * The seller binding: the same-session identity read named a seller before and after the Staged read, the
   * same one both times. The executor repeats that bracket and reports the seller as a connection-salted
   * digest; the Staged export itself names no seller.
   */
  sellerBinding: Readonly<{
    source: "sp-api-account-auth-detail";
    before: TcgplayerStagedImportIdentityRead;
    after: TcgplayerStagedImportIdentityRead;
    sameSeller: "yes";
  }>;
  /** How the Staged export arrived. A gzip body's Content-Length counts compressed bytes. */
  framing: Readonly<{
    status: 200;
    contentType: "csv";
    redirected: "no";
    finalUrl: "same";
    contentLength: "present";
    contentEncoding: "gzip";
    contentRange: "absent";
    link: "absent";
    terminator: "crlf";
  }>;
  /**
   * When a read counts as every row: the framing above (the browser fails a body shorter than its declared
   * length), the pinned structure, and agreement between the bracket's reads. No row count is claimed and
   * no verified size limits it; only the hard readback cap does.
   */
  completeness: Readonly<{ rule: "framing-structure-bracket"; maxBytes: number; maxRows: number }>;
}>;
export type TcgplayerStagedImportIdentityRead = Readonly<{ status: 200; contentType: "json"; sellerKey: "present" }>;

export type TcgplayerStagedImportHop = "priorRead" | "initialize" | "upload" | "finalize" | "finalRead";
export type TcgplayerStagedImportMutationHop = "initialize" | "upload" | "finalize";
export type TcgplayerStagedImportContinuationType = "positive-integer" | "uuid" | "url-safe-token";
/**
 * A positive acknowledgement field is declared by key and class; no value is ever recorded. A literal,
 * an empty array and an empty string hold exactly the one observed value. Three classes are bounded
 * variables the executor checks at run time: the initialize continuation, an opaque identifier a later
 * hop returns (a non-blank string or a positive integer) and a count (an integer of at least zero).
 * Free text, objects and non-empty lists cannot be declared, so a response that carries one never matches.
 */
export type TcgplayerStagedImportAcknowledgementValue =
  | Readonly<{ kind: "literal"; value: true | false | null }>
  | Readonly<{ kind: "empty-array" }>
  | Readonly<{ kind: "empty-string" }>
  | Readonly<{ kind: "continuation" }>
  | Readonly<{ kind: "opaque-id" }>
  | Readonly<{ kind: "non-negative-integer" }>;
/**
 * The bounded positive acknowledgement: one status, a JSON object of at most maxBytes whose top-level
 * keys are exactly these fields (no key twice), each holding its observed value or class. maxBytes is a local
 * admission limit derived from the body sizes one session measured, not a provider maximum; a larger
 * body stops as unknown. Unobserved response shapes stay unknown. An error body (for example a false
 * success flag or a non-empty error list) never matches, even with the same status and MIME type: a
 * success flag can only be declared as the literal true.
 */
export type TcgplayerStagedImportAcknowledgement = Readonly<{
  status: number;
  contentType: "application/json";
  maxBytes: number;
  fields: readonly Readonly<{ key: string; value: TcgplayerStagedImportAcknowledgementValue }>[];
}>;

// v3: rows numbered from one, ProductConditionId is the SKU and every hop says type=Pricing.
// v2 numbered rows from zero; the founder session refused it before sending anything.
export const tcgplayerStagedImportGrammarVersion = "TcgplayerStagedImportGrammar/v3";
export const tcgplayerStagedImportAcknowledgementMaxBytes = 65_536;
/** Longest continuation any admitted type can carry; request sizes are checked with it before any write. */
export const tcgplayerStagedImportContinuationMaxLength = 128;

/**
 * The exact form-field mapping the current grammar version admits. The founder session must observe these keys with
 * these classes, in this order; anything else (an unknown key, a different source column or an
 * invented constant) needs a new grammar version in its own reviewed change.
 */
export const tcgplayerStagedImportAdmittedFieldMapping: Readonly<
  Record<TcgplayerStagedImportMutationHop, readonly TcgplayerStagedImportField[]>
> = Object.freeze({
  initialize: tcgplayerStagedImportCandidateClassification.initialize,
  upload: tcgplayerStagedImportCandidateClassification.upload,
  finalize: tcgplayerStagedImportCandidateClassification.finalize,
});

/** Fixed worker-origin authority paths; a different path needs a new grammar version. */
export const tcgplayerStagedImportAuthority = Object.freeze({
  host: "store.tcgplayer.com",
  readPath: stagedImportQualifiedReadPath,
  initializePath: "/admin/pricing/initializeexportcsv",
  uploadPath: "/admin/pricing/uploadexportcsv",
  finalizePath: "/admin/pricing/finalizeexportcsv",
  /** The same-session read that names the signed-in seller, as order history and market evidence read it. */
  identityOrigin: "https://sp-api.tcgplayer.com",
  identityPath: "/account/auth-detail?api-version=1.0",
} as const);

/** The probe's own bound on each request, and the only write-hop ceiling floor a record may state. */
export const tcgplayerStagedImportWriteHopCeilingFloorMs = 20_000;

const stagedImportLiveOrigin = `https://${tcgplayerStagedImportAuthority.host}`;

/**
 * The only provider origins a staged-import executor may address: the qualified host over https on its
 * default port, or a loopback harness. Anything else refuses before an executor exists.
 */
export function stagedImportProviderOrigin(origin: string = stagedImportLiveOrigin): string {
  const url = new URL(origin);
  if (
    url.origin !== origin ||
    !(
      (url.protocol === "https:" && url.host === tcgplayerStagedImportAuthority.host) ||
      (url.protocol === "http:" && url.hostname === "127.0.0.1")
    )
  )
    throw new StagedImportDispatchError("staged-import-authority-refused");
  return url.origin;
}

/**
 * The founder-session qualification, converted unchanged by the probe's capture-to-qualification.mjs from the
 * closed receipt of the 2026-12-20 founder window (run 6, probe built from 48773d983c): all five worker-origin
 * hops answered 200, the page acknowledgements matched and Staged was restored and independently compared equal.
 * Issue: https://github.com/chase-sets/chase-sets/issues/9976
 *
 * It records only what that window observed. The probe cannot read the portal build, so providerBuild is the
 * converter's "unobserved". The hop limits are the single measured elapsed times without headroom. Error and
 * refusal grammar, Retry-After, commit or no-commit beyond the success literal, and lookup or idempotency were
 * not observed; each stays outcome-unknown because only these acknowledgements admit the next hop.
 *
 * `stagedRead` and `writeHopCeilingFloorMs` come from the read-only founder window of 2026-12-21 (run 7, probe
 * built from 15260571be), which sent no write. Its receipt holds classes only. Both identity reads answered 200
 * with a seller key, the same seller; the Staged read answered 200 CSV at the same URL, gzip-encoded with a
 * Content-Length, no Content-Range or Link and a CRLF terminator, and equalled an independent page export.
 * A signed-out Staged response was not observed, so sign-out is taken from the identity read alone.
 * Issue: https://github.com/chase-sets/chase-sets/issues/12625
 */
export const recordedTcgplayerStagedImportQualification: unknown = deepFreeze({
  schemaVersion: 2,
  grammarVersion: "TcgplayerStagedImportGrammar/v3",
  source: "founder-session",
  providerBuild: "unobserved",
  recordedAt: "2026-12-20T21:40:08.036Z",
  captureDigest: "07df7f18b0d3233376b27cec039a3926f393a845dc6db1ecd3a2d6e708350b67",
  classification: {
    schemaVersion: 1,
    source: "founder-session",
    observedInputClasses: [
      "id-present",
      "price-valid",
      "pro-online-store-reserve-empty",
      "pro-online-store-price-empty",
    ],
    initialize: [
      {
        key: "filename",
        class: {
          kind: "closed-derivation",
          derivation: "batch-file-name",
        },
      },
      {
        key: "type",
        class: {
          kind: "closed-constant",
          value: "Pricing",
        },
      },
    ],
    upload: [
      {
        key: "data[n][Id]",
        class: {
          kind: "closed-derivation",
          derivation: "composed-row-index",
        },
      },
      {
        key: "data[n][ProductConditionId]",
        class: {
          kind: "verbatim-reference-column",
          column: "TCGplayer Id",
        },
      },
      {
        key: "data[n][CategoryName]",
        class: {
          kind: "verbatim-reference-column",
          column: "Product Line",
        },
      },
      {
        key: "data[n][SetName]",
        class: {
          kind: "verbatim-reference-column",
          column: "Set Name",
        },
      },
      {
        key: "data[n][ProductName]",
        class: {
          kind: "verbatim-reference-column",
          column: "Product Name",
        },
      },
      {
        key: "data[n][ConditionName]",
        class: {
          kind: "verbatim-reference-column",
          column: "Condition",
        },
      },
      {
        key: "data[n][AddToQuantity]",
        class: {
          kind: "composed-column",
          column: "Add to Quantity",
        },
      },
      {
        key: "data[n][MyPrice]",
        class: {
          kind: "composed-column",
          column: "TCG Marketplace Price",
        },
      },
      {
        key: "data[n][ProOnlineStoreReserveQuantity]",
        class: {
          kind: "closed-constant",
          value: "",
        },
      },
      {
        key: "data[n][ProOnlineStorePrice]",
        class: {
          kind: "closed-constant",
          value: "",
        },
      },
      {
        key: "data[n][Number]",
        class: {
          kind: "verbatim-reference-column",
          column: "Number",
        },
      },
      {
        key: "data[n][isPriceValid]",
        class: {
          kind: "closed-constant",
          value: "true",
        },
      },
      {
        key: "stagedPricingUploadId",
        class: {
          kind: "closed-derivation",
          derivation: "prior-hop-continuation",
        },
      },
      {
        key: "fileName",
        class: {
          kind: "closed-derivation",
          derivation: "batch-file-name",
        },
      },
      {
        key: "type",
        class: {
          kind: "closed-constant",
          value: "Pricing",
        },
      },
    ],
    finalize: [
      {
        key: "stagedPricingUploadId",
        class: {
          kind: "closed-derivation",
          derivation: "prior-hop-continuation",
        },
      },
      {
        key: "productCount",
        class: {
          kind: "closed-derivation",
          derivation: "composed-row-count",
        },
      },
      {
        key: "type",
        class: {
          kind: "closed-constant",
          value: "Pricing",
        },
      },
    ],
  },
  hops: {
    priorRead: {
      maximumDurationMs: 22404,
    },
    initialize: {
      maximumDurationMs: 101,
    },
    upload: {
      maximumDurationMs: 186,
    },
    finalize: {
      maximumDurationMs: 312,
    },
    finalRead: {
      maximumDurationMs: 20908,
    },
  },
  writeHopCeilingFloorMs: 20000,
  acknowledgement: {
    initialize: {
      status: 200,
      contentType: "application/json",
      maxBytes: 1058,
      fields: [
        {
          key: "StagedPricingUploadId",
          value: {
            kind: "continuation",
          },
        },
      ],
    },
    upload: {
      status: 200,
      contentType: "application/json",
      maxBytes: 1147,
      fields: [
        {
          key: "Success",
          value: {
            kind: "literal",
            value: true,
          },
        },
        {
          key: "Messages",
          value: {
            kind: "empty-array",
          },
        },
        {
          key: "StagedPricingUploadId",
          value: {
            kind: "opaque-id",
          },
        },
        {
          key: "SuccessfulProductCount",
          value: {
            kind: "non-negative-integer",
          },
        },
        {
          key: "DecommissionedProductErrors",
          value: {
            kind: "empty-array",
          },
        },
      ],
    },
    finalize: {
      status: 200,
      contentType: "application/json",
      maxBytes: 1040,
      fields: [
        {
          key: "success",
          value: {
            kind: "literal",
            value: true,
          },
        },
      ],
    },
  },
  continuation: {
    kind: "json-field",
    field: "StagedPricingUploadId",
    type: "positive-integer",
  },
  readbackHeader: [
    "TCGplayer Id",
    "Product Line",
    "Set Name",
    "Product Name",
    "Title",
    "Number",
    "Rarity",
    "Condition",
    "TCG Market Price",
    "TCG Direct Low",
    "TCG Low Price With Shipping",
    "TCG Low Price",
    "Total Quantity",
    "Add to Quantity",
    "TCG Marketplace Price",
    "Photo URL",
  ],
  stagedRead: {
    source: "founder-session-read-only",
    observedAt: "2026-12-21T00:33:12.394Z",
    receiptDigest: "4b75f6168c5127a1ae1abeda1aad39cb2dfd9884c51566e919de03b9870d09b9",
    sellerBinding: {
      source: "sp-api-account-auth-detail",
      before: {
        status: 200,
        contentType: "json",
        sellerKey: "present",
      },
      after: {
        status: 200,
        contentType: "json",
        sellerKey: "present",
      },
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
    completeness: {
      rule: "framing-structure-bracket",
      maxBytes: 16777216,
      maxRows: 100000,
    },
  },
});

export function deepFreeze<T>(value: T): T {
  if (value && typeof value === "object") {
    for (const item of Object.values(value)) deepFreeze(item);
    Object.freeze(value);
  }
  return value;
}

export class TcgplayerStagedImportQualificationError extends Error {
  constructor(
    readonly code:
      | "qualification-unrecorded"
      | "invalid-record"
      | "founder-session-required"
      | "grammar-version-changed"
      | "initialize-depends-on-continuation"
      | "field-mapping-changed"
      | "injected-qualification-refused"
      | "readback-header-unusable"
      | "read-authority-unobserved",
  ) {
    super(`staged-import-qualification-${code}`);
  }
}

const hops: readonly TcgplayerStagedImportHop[] = ["priorRead", "initialize", "upload", "finalize", "finalRead"];
const mutationHops: readonly TcgplayerStagedImportMutationHop[] = ["initialize", "upload", "finalize"];
const continuationTypes = new Set(["positive-integer", "uuid", "url-safe-token"]);
const requiredReadbackColumns = ["TCGplayer Id", "Total Quantity", "Add to Quantity", "TCG Marketplace Price"];

function invalid(): never {
  throw new TcgplayerStagedImportQualificationError("invalid-record");
}

function record(value: unknown, keys: readonly string[]): Record<string, unknown> {
  try {
    return closedRecord(value, keys);
  } catch {
    return invalid();
  }
}

function text(value: unknown, max = 256): string {
  try {
    return connectorValue(value, max);
  } catch {
    return invalid();
  }
}

function decodeAcknowledgementValue(value: unknown): TcgplayerStagedImportAcknowledgementValue {
  const kind = (value as { kind?: unknown } | null)?.kind;
  if (kind === "literal") {
    const row = record(value, ["kind", "value"]);
    if (row.value !== true && row.value !== false && row.value !== null) invalid();
    return Object.freeze({ kind: "literal", value: row.value as true | false | null });
  }
  if (
    kind === "empty-array" ||
    kind === "empty-string" ||
    kind === "continuation" ||
    kind === "opaque-id" ||
    kind === "non-negative-integer"
  ) {
    record(value, ["kind"]);
    return Object.freeze({ kind });
  }
  return invalid();
}

function decodeAcknowledgement(input: unknown, continuationField: string | null): TcgplayerStagedImportAcknowledgement {
  const value = record(input, ["status", "contentType", "maxBytes", "fields"]);
  if (
    typeof value.status !== "number" ||
    !Number.isSafeInteger(value.status) ||
    value.status < 200 ||
    value.status > 299 ||
    value.status === 204 ||
    value.status === 205 ||
    value.contentType !== "application/json" ||
    typeof value.maxBytes !== "number" ||
    !Number.isSafeInteger(value.maxBytes) ||
    value.maxBytes < 2 ||
    value.maxBytes > tcgplayerStagedImportAcknowledgementMaxBytes ||
    !Array.isArray(value.fields) ||
    value.fields.length < 1 ||
    value.fields.length > 16
  )
    invalid();
  const keys = new Set<string>();
  const fields = (value.fields as unknown[]).map((candidate) => {
    const row = record(candidate, ["key", "value"]);
    const key = text(row.key, 128);
    if (keys.has(key)) invalid();
    keys.add(key);
    const declared = decodeAcknowledgementValue(row.value);
    // A success flag admits the next hop only when it is true; no other class or literal may stand in for it.
    if (/^success$/i.test(key) && !(declared.kind === "literal" && declared.value === true)) invalid();
    return Object.freeze({ key, value: declared });
  });
  // Initialize carries the continuation exactly once, in the qualified field; no other hop carries one.
  const carriers = fields.filter((item) => item.value.kind === "continuation");
  if (
    continuationField === null ? carriers.length !== 0 : carriers.length !== 1 || carriers[0]!.key !== continuationField
  )
    invalid();
  return Object.freeze({
    status: value.status,
    contentType: "application/json",
    maxBytes: value.maxBytes,
    fields: Object.freeze(fields),
  });
}

/** Every field is the one class the read-only window observed; any other value is unobserved and refuses. */
function exact(input: unknown, expected: Readonly<Record<string, string | number>>): void {
  const row = record(input, Object.keys(expected));
  for (const [key, value] of Object.entries(expected)) if (row[key] !== value) invalid();
}

function decodeReadAuthority(input: unknown): TcgplayerStagedImportReadAuthority {
  const row = record(input, ["source", "observedAt", "receiptDigest", "sellerBinding", "framing", "completeness"]);
  if (row.source !== "founder-session-read-only" || !utcInstant(row.observedAt)) invalid();
  if (typeof row.receiptDigest !== "string" || !/^[a-f0-9]{64}$/.test(row.receiptDigest)) invalid();
  const identity = { status: 200, contentType: "json", sellerKey: "present" } as const;
  const binding = record(row.sellerBinding, ["source", "before", "after", "sameSeller"]);
  if (binding.source !== "sp-api-account-auth-detail" || binding.sameSeller !== "yes") invalid();
  exact(binding.before, identity);
  exact(binding.after, identity);
  const framing = {
    status: 200,
    contentType: "csv",
    redirected: "no",
    finalUrl: "same",
    contentLength: "present",
    contentEncoding: "gzip",
    contentRange: "absent",
    link: "absent",
    terminator: "crlf",
  } as const;
  exact(row.framing, framing);
  // The hard readback cap is the only size limit; a record cannot state a tighter or a looser one.
  const completeness = { rule: "framing-structure-bracket", ...tcgplayerStagedImportReadbackLimits } as const;
  exact(row.completeness, completeness);
  return Object.freeze({
    source: "founder-session-read-only",
    observedAt: row.observedAt as string,
    receiptDigest: row.receiptDigest,
    sellerBinding: Object.freeze({
      source: "sp-api-account-auth-detail",
      before: Object.freeze({ ...identity }),
      after: Object.freeze({ ...identity }),
      sameSeller: "yes",
    }),
    framing: Object.freeze({ ...framing }),
    completeness: Object.freeze({ ...completeness }),
  });
}

/**
 * One hop's client ceiling. A read keeps its measured time (the dispatch may extend it from spare time); a
 * write gets its measured time or the recorded floor, whichever is larger.
 */
export function tcgplayerStagedImportHopCeilingMs(
  qualification: TcgplayerStagedImportQualification,
  hop: TcgplayerStagedImportHop,
): number {
  const measured = qualification.hops[hop].maximumDurationMs;
  return hop === "priorRead" || hop === "finalRead" || qualification.writeHopCeilingFloorMs === null
    ? measured
    : Math.max(measured, qualification.writeHopCeilingFloorMs);
}

/** A decoded record that carries the read authority, so an executor may be built on it. */
export type TcgplayerStagedImportReadQualification = TcgplayerStagedImportQualification &
  Readonly<{ stagedRead: TcgplayerStagedImportReadAuthority }>;

/**
 * Where an executor on this provider origin reads the Staged export and the seller identity. A loopback
 * stand-in serves both; the qualified host reads the identity from its own recorded origin.
 */
export function stagedImportReadUrls(providerOrigin: string): Readonly<{ url: string; identityUrl: string }> {
  const origin = stagedImportProviderOrigin(providerOrigin);
  return Object.freeze({
    url: origin + tcgplayerStagedImportAuthority.readPath,
    identityUrl:
      (origin === stagedImportLiveOrigin ? tcgplayerStagedImportAuthority.identityOrigin : origin) +
      tcgplayerStagedImportAuthority.identityPath,
  });
}

/**
 * Whether a Staged read and its seller identity read may leave for these URLs. A loopback stand-in must serve
 * both from one origin. The real hosts are admitted only as the exact recorded pair, and only while the
 * recorded qualification decodes with its read authority; until then a live Staged read stays refused.
 * Issue: https://github.com/chase-sets/chase-sets/issues/12625
 */
export function stagedImportReadUrlsAuthorized(url: string, identityUrl: string): boolean {
  try {
    const origin = new URL(url).origin;
    const expected = stagedImportReadUrls(origin);
    if (url !== expected.url || identityUrl !== expected.identityUrl) return false;
    if (origin !== stagedImportLiveOrigin) return true;
    return decodeTcgplayerStagedImportQualification(recordedTcgplayerStagedImportQualification).stagedRead !== null;
  } catch {
    return false;
  }
}

/** Decode the closed qualification. Candidate, partial or hand-widened records never decode. */
export function decodeTcgplayerStagedImportQualification(input: unknown): TcgplayerStagedImportQualification {
  if (input === null || input === undefined)
    throw new TcgplayerStagedImportQualificationError("qualification-unrecorded");
  const version: unknown = typeof input === "object" ? Reflect.get(input, "schemaVersion") : undefined;
  if (version !== 1 && version !== 2) invalid();
  const row = record(input, [
    "schemaVersion",
    "grammarVersion",
    "source",
    "providerBuild",
    "recordedAt",
    "captureDigest",
    "classification",
    "hops",
    "acknowledgement",
    "continuation",
    "readbackHeader",
    // A version 1 record cannot carry the read authority, and a version 2 record cannot omit it.
    ...(version === 2 ? ["writeHopCeilingFloorMs", "stagedRead"] : []),
  ]);
  if (row.grammarVersion !== tcgplayerStagedImportGrammarVersion)
    throw new TcgplayerStagedImportQualificationError("grammar-version-changed");
  if (row.source !== "founder-session") throw new TcgplayerStagedImportQualificationError("founder-session-required");
  const providerBuild = text(row.providerBuild);
  if (!utcInstant(row.recordedAt)) invalid();
  if (typeof row.captureDigest !== "string" || !/^[a-f0-9]{64}$/.test(row.captureDigest)) invalid();
  let classification: TcgplayerStagedImportFieldClassification;
  try {
    classification = decodeTcgplayerStagedImportFieldClassification(row.classification, {
      requireSource: "founder-session",
    });
  } catch {
    throw new TcgplayerStagedImportQualificationError("founder-session-required");
  }
  // The continuation only exists after initialize answers, so initialize cannot consume it.
  if (
    classification.initialize.some(
      (field) => field.class.kind === "closed-derivation" && field.class.derivation === "prior-hop-continuation",
    )
  )
    throw new TcgplayerStagedImportQualificationError("initialize-depends-on-continuation");
  if (
    mutationHops.some(
      (hop) => JSON.stringify(classification[hop]) !== JSON.stringify(tcgplayerStagedImportAdmittedFieldMapping[hop]),
    )
  )
    throw new TcgplayerStagedImportQualificationError("field-mapping-changed");
  const hopRow = record(row.hops, hops);
  const decodedHops = Object.fromEntries(
    hops.map((hop) => {
      const value = record(hopRow[hop], ["maximumDurationMs"]);
      const duration = value.maximumDurationMs;
      if (typeof duration !== "number" || !Number.isSafeInteger(duration) || duration < 1 || duration > 600_000)
        invalid();
      return [hop, Object.freeze({ maximumDurationMs: duration })];
    }),
  ) as Record<TcgplayerStagedImportHop, Readonly<{ maximumDurationMs: number }>>;
  const continuation = record(row.continuation, ["kind", "field", "type"]);
  if (continuation.kind !== "json-field" || !continuationTypes.has(continuation.type as string)) invalid();
  const field = text(continuation.field, 128);
  const continuationType = continuation.type as TcgplayerStagedImportContinuationType;
  const ackRow = record(row.acknowledgement, mutationHops);
  const acknowledgement = Object.fromEntries(
    mutationHops.map((hop) => [hop, decodeAcknowledgement(ackRow[hop], hop === "initialize" ? field : null)]),
  ) as Record<TcgplayerStagedImportMutationHop, TcgplayerStagedImportAcknowledgement>;
  if (!Array.isArray(row.readbackHeader) || row.readbackHeader.length < 1 || row.readbackHeader.length > 64)
    throw new TcgplayerStagedImportQualificationError("readback-header-unusable");
  const header = row.readbackHeader.map((column) => {
    if (typeof column !== "string" || !column || column.length > 128 || /[\x00-\x1f\x7f]/.test(column))
      throw new TcgplayerStagedImportQualificationError("readback-header-unusable");
    return column;
  });
  if (new Set(header).size !== header.length || requiredReadbackColumns.some((column) => !header.includes(column)))
    throw new TcgplayerStagedImportQualificationError("readback-header-unusable");
  if (version === 2 && row.writeHopCeilingFloorMs !== tcgplayerStagedImportWriteHopCeilingFloorMs) invalid();
  const stagedRead = version === 2 ? decodeReadAuthority(row.stagedRead) : null;
  // The read-only window can only follow the capture it qualifies.
  if (stagedRead && Date.parse(stagedRead.observedAt) < Date.parse(row.recordedAt as string)) invalid();
  return Object.freeze({
    schemaVersion: version,
    grammarVersion: tcgplayerStagedImportGrammarVersion,
    source: "founder-session",
    providerBuild,
    recordedAt: row.recordedAt as string,
    captureDigest: row.captureDigest,
    classification,
    hops: Object.freeze(decodedHops),
    writeHopCeilingFloorMs: version === 2 ? tcgplayerStagedImportWriteHopCeilingFloorMs : null,
    acknowledgement: Object.freeze(acknowledgement),
    continuation: Object.freeze({ kind: "json-field", field, type: continuationType }),
    readbackHeader: Object.freeze(header),
    stagedRead,
  });
}
