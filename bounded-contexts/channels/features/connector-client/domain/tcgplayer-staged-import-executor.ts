import { parseTcgplayerMoneyToMinorUnits } from "@chase-sets/tcgplayer-market-observations/live-export";
import {
  StagedImportDispatchError,
  stagedImportMaxBatchRows,
} from "../../connector-feed/domain/staged-import-dispatch-policy";
import {
  stagedSatisfiedReason,
  type ClaimedOperationOutcome,
  type StagedHoldReason,
} from "../../outbound-sync/domain/contracts";
import { tcgplayerExternalListingId } from "../../tcgplayer-csv/domain/composition";
import {
  refuse,
  type ConnectorExecutor,
  type ConnectorExecutorPorts,
  type ExecutorResult,
  type OperationUnit,
} from "./operation-protocol";
import { stagedPendingOf } from "../../connector-feed/domain/staged-live-basis";
import { stagedRowBasisOf, type StagedBasisRun } from "./staged-basis";
import { stagedSellerIdentityTimeoutMs } from "./staged-seller-identity";
import {
  boundedResponseBody,
  StagedImportResponseOverflowError,
  stagedImportBoundRunId,
  stagedImportMembershipDigest,
  type StagedImportReconciliationRead,
  type StagedImportSend,
} from "./staged-import-dispatch";
import { stagedImportDispatchDeadlineMaxMs, type StagedImportCapturePlan } from "./staged-import-fit";
import { isLiveExportAuthorityRequest, tcgplayerLiveExportAuthority } from "./live-export-authority";
import {
  deriveTcgplayerLiveMoveExpectedState,
  deriveTcgplayerLiveMoveReadbackVerdict,
  parseTcgplayerLiveMoveRead,
  tcgplayerLiveMoveReadbackCeilings,
  type TcgplayerLiveMoveExpectedState,
  type TcgplayerLiveMoveRead,
  type TcgplayerLiveMoveReadbackAuthority,
  type TcgplayerLiveMoveReadbackVerdict,
} from "./tcgplayer-live-move-readback-verdict";
import {
  TcgplayerMoveToLiveQualificationError,
  tcgplayerMoveToLiveAcknowledgementMaxBytes,
  tcgplayerMoveToLiveAuthority,
  tcgplayerMoveToLiveHopCeilingMs,
  type TcgplayerMoveToLiveAcknowledgement,
  type TcgplayerMoveToLiveQualification,
  type TcgplayerMoveToLiveStage,
} from "./tcgplayer-move-to-live-qualification";
import { parseStrictJson } from "./strict-json";
import { buildTcgplayerStagedImportEnvelope } from "./tcgplayer-staged-import-envelope";
import {
  decodeTcgplayerStagedImportQualification,
  recordedTcgplayerStagedImportQualification,
  stagedImportProviderOrigin,
  stagedImportReadUrls,
  tcgplayerStagedImportAuthority as authority,
  tcgplayerStagedImportContinuationMaxLength,
  tcgplayerStagedImportHopCeilingMs,
  TcgplayerStagedImportQualificationError,
  type TcgplayerStagedImportAcknowledgement,
  type TcgplayerStagedImportHop,
  type TcgplayerStagedImportMutationHop,
  type TcgplayerStagedImportQualification,
  type TcgplayerStagedImportReadQualification,
} from "./tcgplayer-staged-import-qualification";
import {
  deriveTcgplayerStagedImportExpectedState,
  deriveTcgplayerStagedImportReadbackVerdict,
  deriveTcgplayerStagedImportReconciliationVerdict,
  readStagedExport,
  preflightTcgplayerStagedImport,
  TcgplayerStagedImportReadbackError,
  type TcgplayerStagedImportReadback,
  type TcgplayerStagedImportReadbackMember,
  type TcgplayerStagedImportReadbackRow,
  type TcgplayerStagedImportReadbackVerdict,
} from "./tcgplayer-staged-import-readback-verdict";

export const tcgplayerStagedImportExecutorKey = "tcgplayer-staged-import";

export type TcgplayerStagedImportRefusalReason =
  | "unfit-batch"
  | "basis-diverged"
  | "sign-in"
  | "seller-changed"
  | "contract-changed"
  | "missing-completeness-discriminator"
  | "incomplete-readback"
  | "overflow-readback"
  | "member-projection-mismatch"
  | "authority-unavailable";

/**
 * The executor's decision once a mutation hop was sent: `staged` from a final read that proves the
 * bracket, or either kind from the one reconciliation read that resolves an ambiguous bracket. Any
 * other stop throws and the coordinator journals the reservation unknown until that read. Refusals
 * before any write never reach it: they settle without a run, as Staged holds. `live` settles an
 * admitted Move to Live from a complete fresh Live export, or from the one Live reconciliation read.
 */
export type TcgplayerStagedImportBracketDecision =
  | Readonly<{
      kind: "staged";
      uploadAttemptedAt: string;
      uploadFileName: string;
      readback: Extract<TcgplayerStagedImportReadbackVerdict, { kind: "applied" }>;
    }>
  | Readonly<{
      kind: "unknown";
      uploadAttemptedAt: string;
      uploadFileName: string;
      readback: Extract<TcgplayerStagedImportReadbackVerdict, { kind: "outcome-unknown" }>;
    }>
  | Readonly<{
      kind: "live";
      expected: TcgplayerLiveMoveExpectedState;
      liveReadback: TcgplayerLiveMoveReadbackVerdict;
    }>;

/** The bound run a decision settles; reconciliation after a restart knows only its batch digest. */
export type TcgplayerStagedImportSettledRun = Pick<StagedBasisRun, "batchDigest">;

export type TcgplayerStagedImportExecutorPorts = Pick<ConnectorExecutorPorts, "clock"> &
  Readonly<{
    /**
     * Loopback harnesses only. The qualified host always uses the reviewed recorded qualification,
     * and supplying any other record for it refuses construction.
     */
    qualification?: unknown;
    /**
     * Maps a post-mutation decision to the reservation's journaled result against its server-bound run.
     * Decisions reached before any write settle without a run, as Staged holds.
     */
    settle(
      unit: OperationUnit,
      run: TcgplayerStagedImportSettledRun,
      decision: TcgplayerStagedImportBracketDecision,
    ): ExecutorResult;
    /** Hermetic harnesses pass a labelled loopback origin; production uses the qualified host. */
    providerOrigin?: string;
    /**
     * The Move to Live after a proven bracket. Absent, a proven bracket settles Staged-applied and nothing
     * reaches Live. Built only by createTcgplayerMoveToLiveStage, on the qualified host from the recorded
     * founder qualification alone. Issue: https://github.com/chase-sets/chase-sets/issues/12495
     */
    moveToLive?: TcgplayerMoveToLiveStage;
  }>;

const hopOrder: readonly TcgplayerStagedImportHop[] = ["priorRead", "initialize", "upload", "finalize", "finalRead"];
const mutationHops: readonly TcgplayerStagedImportMutationHop[] = ["initialize", "upload", "finalize"];
const mutationPaths: Readonly<Record<TcgplayerStagedImportMutationHop, string>> = {
  initialize: authority.initializePath,
  upload: authority.uploadPath,
  finalize: authority.finalizePath,
};
// Budgets for the platform-side work between hops; the provider hop durations come from the qualification.
const platformReadMs = 15_000;
const parsingMs = 5_000;
const reportMs = 15_000;
// One seller identity read inside a dispatch. Its timeout starts before the read waits for its slot in the
// shared request budget, so it bounds the wait and the read together.
const identityMs = stagedSellerIdentityTimeoutMs;
// Encoded form-body ceilings, checked against the longest admitted continuation before any write.
export const tcgplayerStagedImportRequestMaxBytes: Readonly<Record<TcgplayerStagedImportMutationHop, number>> =
  Object.freeze({ initialize: 8_192, upload: 1_048_576, finalize: 8_192 });
const continuationPlaceholder = "x".repeat(tcgplayerStagedImportContinuationMaxLength);
const liveOrigin = `https://${authority.host}`;
const encoder = new TextEncoder();
// Provider-computed market columns are not seller references and may move between reads.
const marketColumns = new Set([
  "TCG Market Price",
  "TCG Direct Low",
  "TCG Low Price With Shipping",
  "TCG Low Price",
  "Photo URL",
]);
const composedColumns = new Set(["Add to Quantity", "TCG Marketplace Price"]);

export const stagedImportRequestId = (hop: TcgplayerStagedImportHop | "move" | "liveRead") => `staged-${hop}`;
// The move form's encoded ceiling, checked with the longest admitted upload id before any write.
const moveRequestMaxBytes = 8_192;
const liveReadUrl = `${tcgplayerLiveExportAuthority.path}?${tcgplayerLiveExportAuthority.query}`;

/** The seller-facing hold for each refusal; the server retries or explains it without a bound run. */
export const tcgplayerStagedImportRefusalHolds = Object.freeze({
  "unfit-batch": "invalid",
  "basis-diverged": "changed",
  "sign-in": "signIn",
  "seller-changed": "signIn",
  "contract-changed": "unavailable",
  "missing-completeness-discriminator": "incomplete",
  "incomplete-readback": "incomplete",
  "overflow-readback": "overflow",
  "member-projection-mismatch": "invalid",
  "authority-unavailable": "unavailable",
} as const satisfies Record<TcgplayerStagedImportRefusalReason, StagedHoldReason>);

function listingOutcomes(
  unit: OperationUnit,
  outcome: (member: OperationUnit["members"][number]) => ClaimedOperationOutcome["outcome"],
): ExecutorResult {
  return {
    outcomes: unit.members.map((member): ClaimedOperationOutcome => {
      if (!("desiredStateSequence" in member)) return refuse();
      return {
        operationId: member.operationId,
        attemptId: member.attemptId,
        claimGeneration: member.claimGeneration,
        desiredStateSequence: member.desiredStateSequence,
        outcome: outcome(member),
      };
    }),
  };
}

/** Nothing was written: every member is held for an automatic retry or a seller action. No run is bound. */
export function tcgplayerStagedImportHoldResult(
  unit: OperationUnit,
  reason: TcgplayerStagedImportRefusalReason,
): ExecutorResult {
  return listingOutcomes(unit, () => ({
    kind: "abandoned",
    reason: `staged-${tcgplayerStagedImportRefusalHolds[reason]}`,
  }));
}

/**
 * Staged already shows every target, so nothing is sent. A Staged observation is not a publication
 * result, so no listing state moves; the members wait under the server's satisfied backoff rather
 * than being released for an immediate re-claim that would spend another Staged read.
 * Issue: https://github.com/chase-sets/chase-sets/issues/12625
 */
function nothingToStageResult(unit: OperationUnit): ExecutorResult {
  return listingOutcomes(unit, () => ({ kind: "abandoned", reason: stagedSatisfiedReason }));
}

/**
 * The production run law for a decision against the server-bound connector-readback run. A Staged
 * observation is never a Live publication: a proven bracket settles Staged-applied and an unproven one
 * application-unknown, both leaving every member outcome-unknown. Only an admitted move whose fresh Live
 * export proved every member settles Live `applied`, carrying that Live verdict.
 * Issue: https://github.com/chase-sets/chase-sets/issues/12495
 */
export function tcgplayerStagedImportRunSettlement(
  unit: OperationUnit,
  run: TcgplayerStagedImportSettledRun,
  decision: TcgplayerStagedImportBracketDecision,
): ExecutorResult {
  const runId = stagedImportBoundRunId(run.batchDigest);
  if (decision.kind === "live") {
    const applied = decision.liveReadback.kind === "applied";
    const listings = new Map(decision.expected.members.map((member) => [member.operationId, member]));
    if (unit.members.length !== listings.size || unit.members.some((member) => !listings.has(member.operationId)))
      refuse();
    return {
      ...listingOutcomes(unit, (member) =>
        applied
          ? {
              kind: "applied",
              result: { kind: "succeeded", externalListingId: listings.get(member.operationId)!.externalListingId },
            }
          : { kind: "outcome-unknown" },
      ),
      runSettlement: {
        runId,
        // The bind created the run at revision 0; the admitted move is its one later revision.
        expectedRunRevision: 1,
        fromState: "awaiting-live-verification",
        toState: applied ? "applied" : "application-unknown",
        verificationSnapshotId: null,
        verificationSnapshotGeneration: null,
        uploadAttemptedAt: null,
        uploadFileName: null,
        importSummary: null,
        stagedReadback: null,
        liveReadback: decision.liveReadback,
      },
    };
  }
  return {
    ...listingOutcomes(unit, () => ({ kind: "outcome-unknown" })),
    runSettlement: {
      runId,
      expectedRunRevision: 0,
      fromState: "awaiting-verification",
      toState: decision.kind === "staged" ? "staged-applied" : "application-unknown",
      verificationSnapshotId: null,
      verificationSnapshotGeneration: null,
      uploadAttemptedAt: null,
      uploadFileName: null,
      importSummary: null,
      stagedReadback: decision.readback,
    },
  };
}

function unknown(): never {
  throw new StagedImportDispatchError("staged-import-outcome-unknown");
}

type ReadbackCounts = Readonly<{ preRows: number; postRows: number; members: number }>;

/** The verdict when a Staged read could not be used as proof; only completeness reasons survive as such. */
function unreadVerdict(
  reason: TcgplayerStagedImportRefusalReason,
  counts: ReadbackCounts,
): Extract<TcgplayerStagedImportReadbackVerdict, { kind: "outcome-unknown" }> {
  return {
    kind: "outcome-unknown",
    reason:
      reason === "missing-completeness-discriminator" ||
      reason === "incomplete-readback" ||
      reason === "overflow-readback"
        ? reason
        : "authority-unavailable",
    counts,
  };
}

/**
 * The qualified host runs only on the reviewed recorded record; injection is for loopback harnesses. On either,
 * a record without the read authority (the seller binding and the completeness rule a Staged read relies on)
 * builds no executor. Issue: https://github.com/chase-sets/chase-sets/issues/12625
 */
function qualificationFor(origin: string, injected: unknown): TcgplayerStagedImportReadQualification {
  if (origin === liveOrigin && injected !== undefined)
    throw new TcgplayerStagedImportQualificationError("injected-qualification-refused");
  const qualification = decodeTcgplayerStagedImportQualification(
    origin === liveOrigin ? recordedTcgplayerStagedImportQualification : injected,
  );
  const { stagedRead } = qualification;
  if (!stagedRead) throw new TcgplayerStagedImportQualificationError("read-authority-unobserved");
  return { ...qualification, stagedRead };
}

/** Exact cents; Staged exports write four decimal places ("0.2000"), and sub-cent digits refuse. */
function priceMinor(value: string | undefined): number | null {
  return value === undefined ? null : parseTcgplayerMoneyToMinorUnits(value);
}

/**
 * Every member, satisfied or composed, must still match the composition basis in the prior read:
 * the listing identity (SKU and condition), quantity, pending delta and price, and for a composed
 * member every seller reference column the upload repeats. Anything else is a changed basis.
 */
function basisStillHolds(
  rows: readonly TcgplayerStagedImportReadbackRow[],
  run: StagedBasisRun,
  referenceColumns: readonly string[],
): boolean {
  const byId = new Map(rows.map((row) => [row.id, row]));
  const absent = new Set(run.absentFromStaged);
  return run.members.every((member) => {
    const row = byId.get(member.externalKey.replace(/^product:/, ""));
    // A member composed against Live must still be absent from the sparse Staged list; one staged since is
    // someone else's change, which the write would overwrite.
    if (absent.has(member.operationId)) return !row;
    if (!row) return false;
    const columns: Readonly<Record<string, string>> = { ...row.marketColumns, ...row.sellerColumns };
    const pending = stagedPendingOf(member);
    if (
      pending === null ||
      tcgplayerExternalListingId(member.externalKey, columns.Condition || null) !== member.externalListingId ||
      columns["Total Quantity"] !== String(member.basisTotalQuantity + pending) ||
      columns["Add to Quantity"] !== String(pending) ||
      priceMinor(columns["TCG Marketplace Price"]) !== member.basisPriceAmountMinor
    )
      return false;
    const composed = member.csvRow;
    if (!composed) return true;
    const sellerKeys = (record: Readonly<Record<string, string>>) =>
      Object.keys(record).filter((key) => !marketColumns.has(key) && !composedColumns.has(key));
    const keys = new Set([...sellerKeys(row.sellerColumns), ...sellerKeys(composed), ...referenceColumns]);
    for (const key of keys) if (columns[key] !== composed[key]) return false;
    return true;
  });
}

function continuationValue(value: unknown, type: TcgplayerStagedImportQualification["continuation"]["type"]) {
  if (type === "positive-integer") {
    if (typeof value === "number" && Number.isSafeInteger(value) && value > 0) return String(value);
    return typeof value === "string" && /^[1-9]\d{0,15}$/.test(value) ? value : null;
  }
  if (typeof value !== "string") return null;
  if (type === "uuid")
    return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value) ? value : null;
  return /^[A-Za-z0-9_-]+$/.test(value) && value.length <= tcgplayerStagedImportContinuationMaxLength ? value : null;
}

/** An identifier a later hop returns: a non-blank string within the continuation bound, or a positive integer. */
function opaqueId(value: unknown): boolean {
  if (typeof value === "number") return Number.isSafeInteger(value) && value > 0;
  return (
    typeof value === "string" &&
    value.trim() !== "" &&
    value.length <= tcgplayerStagedImportContinuationMaxLength &&
    !/[\x00-\x1f\x7f]/.test(value)
  );
}

function readbackMembers(run: StagedBasisRun): TcgplayerStagedImportReadbackMember[] {
  const absent = new Set(run.absentFromStaged);
  return run.members.flatMap((member) =>
    member.csvRow
      ? [
          {
            externalKey: member.externalKey,
            ...stagedRowBasisOf(member),
            ...(absent.has(member.operationId) ? { basisAbsentFromStaged: true as const } : {}),
            csvRow: {
              "Add to Quantity": member.csvRow["Add to Quantity"] ?? "",
              "TCG Marketplace Price": member.csvRow["TCG Marketplace Price"] ?? "",
            },
          },
        ]
      : [],
  );
}

/**
 * Accepts only the qualified positive acknowledgement: its status, a JSON object within its byte
 * bound, exactly its top-level keys, each holding the observed value or a value of its declared class
 * (an opaque identifier, or a count of at least zero). Returns the continuation when the hop carries
 * one. Anything else, including an error body with the same status, is unknown.
 */
export async function acknowledge(
  response: Response,
  expected: TcgplayerStagedImportAcknowledgement,
  continuationType: TcgplayerStagedImportQualification["continuation"]["type"],
): Promise<string | null> {
  const type = (response.headers.get("content-type") ?? "").toLowerCase();
  if (
    response.status !== expected.status ||
    !(type === expected.contentType || type.startsWith(`${expected.contentType};`))
  ) {
    await response.body?.cancel().catch(() => {});
    return unknown();
  }
  let bytes: Uint8Array | null;
  try {
    bytes = await boundedResponseBody(response, expected.maxBytes);
  } catch {
    return unknown();
  }
  if (!bytes) return unknown();
  try {
    let body: unknown;
    try {
      // Duplicate keys (including escaped spellings) are refused: a body must have exactly one reading.
      body = parseStrictJson(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    } catch {
      return unknown();
    }
    if (!body || typeof body !== "object" || Array.isArray(body)) return unknown();
    const record = body as Record<string, unknown>;
    const keys = Object.keys(record);
    if (keys.length !== expected.fields.length) return unknown();
    let continuation: string | null = null;
    for (const field of expected.fields) {
      if (!Object.hasOwn(record, field.key)) return unknown();
      const value = record[field.key];
      const spec = field.value;
      if (spec.kind === "literal" && value !== spec.value) return unknown();
      if (spec.kind === "empty-array" && !(Array.isArray(value) && value.length === 0)) return unknown();
      if (spec.kind === "empty-string" && value !== "") return unknown();
      if (spec.kind === "opaque-id" && !opaqueId(value)) return unknown();
      if (
        spec.kind === "non-negative-integer" &&
        !(typeof value === "number" && Number.isSafeInteger(value) && value >= 0)
      )
        return unknown();
      if (spec.kind === "continuation") {
        continuation = continuationValue(value, continuationType);
        if (continuation === null) return unknown();
      }
    }
    return continuation;
  } finally {
    bytes.fill(0);
  }
}

const encodedBytes = (body: string) => encoder.encode(body).byteLength;

/** The move form in the qualified field order; the upload id is the bracket's initialize continuation. */
function moveBody(qualification: TcgplayerMoveToLiveQualification, stagedPricingUploadId: string): string {
  const form = new URLSearchParams();
  for (const field of qualification.form)
    form.append(field.key, field.value.kind === "upload-id" ? stagedPricingUploadId : field.value.value);
  return form.toString();
}

/**
 * Accepts only the qualified positive move acknowledgement: its status and JSON type, an object within
 * the product's byte ceiling whose keys are exactly the observed outcome lists, each an array of objects naming
 * a SKU, and every refusal list empty. The recorded size is one window's estimate, so it bounds no answer. It only permits the Live read; it is never proof that a listing moved.
 */
async function acknowledgeMove(response: Response, expected: TcgplayerMoveToLiveAcknowledgement): Promise<void> {
  const type = (response.headers.get("content-type") ?? "").toLowerCase();
  if (
    response.status !== expected.status ||
    !(type === expected.contentType || type.startsWith(`${expected.contentType};`))
  ) {
    await response.body?.cancel().catch(() => {});
    return unknown();
  }
  let bytes: Uint8Array | null;
  try {
    bytes = await boundedResponseBody(response, tcgplayerMoveToLiveAcknowledgementMaxBytes);
  } catch {
    return unknown();
  }
  if (!bytes) return unknown();
  try {
    let body: unknown;
    try {
      body = parseStrictJson(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    } catch {
      return unknown();
    }
    if (!body || typeof body !== "object" || Array.isArray(body)) return unknown();
    const record = body as Record<string, unknown>;
    if (
      Object.keys(record).length !== expected.outcomeLists.length ||
      expected.outcomeLists.some((key) => {
        const list = record[key];
        return (
          !Object.hasOwn(record, key) ||
          !Array.isArray(list) ||
          list.some(
            (item) =>
              !item ||
              typeof item !== "object" ||
              Array.isArray(item) ||
              !Object.hasOwn(item, expected.skuField) ||
              !["string", "number"].includes(typeof (item as Record<string, unknown>)[expected.skuField]),
          ) ||
          (expected.refusalLists.includes(key) && list.length !== 0)
        );
      })
    )
      return unknown();
  } finally {
    bytes.fill(0);
  }
}

/**
 * Reads a fresh Live export within the readback ceilings; the qualified sizes describe one seller's store, so
 * they bound nobody else's. The authority is judged from the request this
 * executor actually sent; anything but a complete CSV body under the pinned Live header is unread, never proof.
 */
async function readLiveExport(
  sent: Request,
  response: Response,
): Promise<Readonly<{ post: TcgplayerLiveMoveRead; authority: TcgplayerLiveMoveReadbackAuthority }>> {
  const contentType = response.headers.get("content-type") ?? "";
  const authority: TcgplayerLiveMoveReadbackAuthority = {
    origin: "worker",
    method: "GET",
    liveExport: sent.method === "GET" && isLiveExportAuthorityRequest(sent),
    status: response.status,
    contentType,
  };
  if (response.status !== 200 || !/^text\/csv(?:\s*;|$)/i.test(contentType)) {
    await response.body?.cancel().catch(() => {});
    return { post: { kind: "unread", reason: "authority-unavailable" }, authority };
  }
  let bytes: Uint8Array | null;
  try {
    bytes = await boundedResponseBody(response, tcgplayerLiveMoveReadbackCeilings.maxBytes);
  } catch (error) {
    return {
      post: {
        kind: "unread",
        reason: error instanceof StagedImportResponseOverflowError ? "overflow-readback" : "unreadable-readback",
      },
      authority,
    };
  }
  if (!bytes) return { post: { kind: "unread", reason: "overflow-readback" }, authority };
  try {
    let csv: string;
    try {
      csv = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    } catch {
      return { post: { kind: "unread", reason: "unreadable-readback" }, authority };
    }
    return { post: parseTcgplayerLiveMoveRead(csv, tcgplayerLiveMoveReadbackCeilings.maxRecords), authority };
  } finally {
    bytes.fill(0);
  }
}

/**
 * One reservation, one bracket: prior read, initialize, upload, finalize, final read, each through
 * the coordinator's floor-paced send. Applied status comes only from complete, matching readback.
 */
export function createTcgplayerStagedImportExecutor(ports: TcgplayerStagedImportExecutorPorts): ConnectorExecutor {
  const origin = stagedImportProviderOrigin(ports.providerOrigin);
  const qualification = qualificationFor(origin, ports.qualification);
  const referenceColumns = qualification.classification.upload.flatMap((field) =>
    field.class.kind === "verbatim-reference-column" ? [field.class.column] : [],
  );
  const moveStage = ports.moveToLive;
  // The stage must name this executor's origin and the staged qualification whose uploads it moves.
  if (
    moveStage &&
    (moveStage.origin !== origin || moveStage.qualification.stagedCaptureDigest !== qualification.captureDigest)
  )
    throw new TcgplayerMoveToLiveQualificationError("staged-qualification-mismatch");
  const prepared = new Map<
    string,
    Readonly<{
      run: StagedBasisRun;
      fileName: string;
      initialize: string;
      liveExpected: TcgplayerLiveMoveExpectedState | null;
    }>
  >();

  const request = (path: string, body?: string) =>
    new Request(new URL(path, origin), {
      method: body === undefined ? "GET" : "POST",
      credentials: "include",
      redirect: "error",
      cache: "no-store",
      ...(body === undefined
        ? {}
        : { body, headers: { "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8" } }),
    });

  /**
   * One Staged read under the recorded completeness rule: a 200 CSV with a declared length, identity or gzip
   * encoded, the pinned header, closed rows and a final terminator, within the hard cap. Which seller it
   * belongs to is not in the export; the identity reads around the bracket bind that.
   */
  async function read(
    response: Response,
  ): Promise<
    | Readonly<{ kind: "read"; readback: TcgplayerStagedImportReadback; status: number; contentType: string }>
    | Readonly<{ kind: "refused"; reason: TcgplayerStagedImportRefusalReason }>
  > {
    const contentType = response.headers.get("content-type") ?? "";
    if (response.status === 401 || response.status === 403) return { kind: "refused", reason: "sign-in" };
    if (response.status !== 200 || !/^text\/csv(?:\s*;|$)/i.test(contentType))
      return { kind: "refused", reason: "authority-unavailable" };
    let parsed: TcgplayerStagedImportReadback;
    try {
      parsed = await readStagedExport(response, qualification.readbackHeader);
    } catch (error) {
      if (error instanceof StagedImportResponseOverflowError) return { kind: "refused", reason: "overflow-readback" };
      if (error instanceof TcgplayerStagedImportReadbackError && error.code === "header-changed")
        return { kind: "refused", reason: "contract-changed" };
      // No declared length, or an encoding whose transfer is not checked against one: nothing proves the end.
      if (error instanceof TcgplayerStagedImportReadbackError && error.code === "unframed")
        return { kind: "refused", reason: "missing-completeness-discriminator" };
      return { kind: "refused", reason: "incomplete-readback" };
    }
    if (parsed.completeness?.kind === "overflow") return { kind: "refused", reason: "overflow-readback" };
    if (parsed.completeness?.kind !== "complete") return { kind: "refused", reason: "incomplete-readback" };
    return { kind: "read", readback: parsed, status: response.status, contentType };
  }

  async function liveSales(expected: TcgplayerLiveMoveExpectedState) {
    if (!moveStage?.sales) return null;
    return moveStage.sales(expected).catch(() => null);
  }

  /**
   * Resolves an ambiguous move with one fresh, floor-paced Live export read and nothing else: never a
   * second move, a Staged read or an inferred rollback. A read already spent, or one that settled with an
   * error, proves nothing and the move settles unknown; a read that never left keeps it pending.
   */
  async function reconcileLiveMove(
    unit: OperationUnit,
    staged: StagedImportReconciliationRead,
  ): Promise<ExecutorResult | null> {
    const liveMove = staged.liveMove!;
    // A journaled move this executor cannot judge stays unknown rather than being reconciled on Staged.
    if (!moveStage) return null;
    const { expected } = liveMove;
    const decide = (liveReadback: TcgplayerLiveMoveReadbackVerdict) =>
      ports.settle(unit, { batchDigest: liveMove.batchDigest }, { kind: "live", expected, liveReadback });
    const unread = (reason: "authority-unavailable"): TcgplayerLiveMoveReadbackVerdict => ({
      kind: "outcome-unknown",
      reason,
      counts: { postRows: 0, members: expected.members.length, soldUnits: 0 },
    });
    if (liveMove.read === "spent") return decide(unread("authority-unavailable"));
    let response: Response;
    const liveRequest = request(liveReadUrl);
    try {
      response = await staged.read(liveRequest, {
        maximumDurationMs: tcgplayerMoveToLiveHopCeilingMs(moveStage.qualification, "liveRead"),
        platformReadMs,
        parsingMs,
        reportMs,
      });
    } catch (error) {
      if (error instanceof StagedImportDispatchError && error.code === "staged-import-read-failed")
        return decide(unread("authority-unavailable"));
      return null;
    }
    const live = await readLiveExport(liveRequest, response);
    return decide(
      deriveTcgplayerLiveMoveReadbackVerdict({
        expected,
        post: live.post,
        sales: await liveSales(expected),
        acknowledged: false,
        authority: live.authority,
      }),
    );
  }

  return Object.freeze({
    key: tcgplayerStagedImportExecutorKey,
    accepts: [
      ["publish", "draft"],
      ["update", "draft"],
      ["delist", "delist"],
    ],
    unit: "reservation",
    dispatchDeadlineMs: moveStage ? stagedImportDispatchDeadlineMaxMs : 600_000,
    providerRequests: "tcgplayer-staged-import",
    providerOrigin: origin,
    stagedBasis: Object.freeze({ ...stagedImportReadUrls(origin), header: qualification.readbackHeader }),
    async prepare(unit: OperationUnit, run?: StagedBasisRun) {
      if (
        !run ||
        run.reservationId !== unit.reservation.reservationId ||
        run.connectionId !== unit.reservation.connectionId ||
        run.pairingId !== unit.reservation.pairingId ||
        run.members.length !== unit.members.length ||
        unit.members.some((member) => !run.members.some((item) => item.operationId === member.operationId)) ||
        !Array.isArray(run.absentFromStaged) ||
        new Set(run.absentFromStaged).size !== run.absentFromStaged.length ||
        run.absentFromStaged.some((id) => !run.members.some((item) => item.operationId === id))
      )
        refuse();
      prepared.delete(unit.reservation.reservationId);
      const fileName = `chase-sets-staged-${run.batchDigest.slice(0, 16)}.csv`;
      let initialize = "";
      if (run.composedRows.length) {
        try {
          if (run.composedRows.length > stagedImportMaxBatchRows) throw new Error("unfit");
          // Sized with the longest admitted continuation, so the real bodies can only be smaller or equal.
          const envelope = buildTcgplayerStagedImportEnvelope({
            classification: qualification.classification,
            composedRows: run.composedRows,
            continuation: { stagedPricingUploadId: continuationPlaceholder, batchFileName: fileName },
          });
          if (mutationHops.some((hop) => encodedBytes(envelope[hop]) > tcgplayerStagedImportRequestMaxBytes[hop]))
            throw new Error("unfit");
          initialize = envelope.initialize;
          if (
            moveStage &&
            encodedBytes(moveBody(moveStage.qualification, continuationPlaceholder)) > moveRequestMaxBytes
          )
            throw new Error("unfit");
        } catch {
          return { ready: false, result: tcgplayerStagedImportHoldResult(unit, "unfit-batch") } as const;
        }
      }
      // Every member's Live target, journaled before the move; without it the batch stops at Staged-applied.
      const liveExpected =
        moveStage && run.composedRows.length
          ? deriveTcgplayerLiveMoveExpectedState(
              run.members.map((member) => ({
                operationId: member.operationId,
                externalListingId: member.externalListingId,
                basisTotalQuantity: member.basisTotalQuantity,
                basisPriceAmountMinor: member.basisPriceAmountMinor,
                targetQuantity: member.targetQuantity,
                targetPriceAmountMinor: member.targetPriceAmountMinor,
              })),
            )
          : null;
      const plan: StagedImportCapturePlan = {
        schemaVersion: 1,
        source: "capture-derived",
        captureDigest: qualification.captureDigest,
        complete: true,
        polling: false,
        connectionId: unit.reservation.connectionId,
        pairingId: run.pairingId,
        reservationId: unit.reservation.reservationId,
        executorKey: tcgplayerStagedImportExecutorKey,
        membershipDigest: await stagedImportMembershipDigest(unit),
        batchDigest: run.batchDigest,
        composedRows: run.composedRows.length,
        // No composed rows means no provider requests at all.
        requests: run.composedRows.length
          ? [
              ...hopOrder.map((hop) => ({
                requestId: stagedImportRequestId(hop),
                kind: hop === "priorRead" || hop === "finalRead" ? ("read" as const) : ("mutation" as const),
                // A write keeps at least the bound the founder probe gave each request.
                maximumDurationMs: tcgplayerStagedImportHopCeilingMs(qualification, hop),
              })),
              // The move and its fresh Live read, in the same reservation as the bracket that proved it.
              ...(moveStage && liveExpected
                ? [
                    {
                      requestId: stagedImportRequestId("move"),
                      kind: "live-mutation" as const,
                      maximumDurationMs: tcgplayerMoveToLiveHopCeilingMs(moveStage.qualification, "move"),
                    },
                    {
                      requestId: stagedImportRequestId("liveRead"),
                      kind: "live-read" as const,
                      maximumDurationMs: tcgplayerMoveToLiveHopCeilingMs(moveStage.qualification, "liveRead"),
                    },
                  ]
                : []),
            ]
          : [],
        platformReadMs,
        // The identity reads before the bind and after the final Staged read are charged with the parses
        // they follow.
        parsingMs: parsingMs + 2 * identityMs,
        reportMs,
      };
      prepared.set(unit.reservation.reservationId, { run, fileName, initialize, liveExpected });
      return {
        ready: true,
        stagedImport: { plan, batchDigest: run.batchDigest, composedRows: run.composedRows.length },
      } as const;
    },
    async dispatchOnce(unit: OperationUnit, _signal: AbortSignal, _pull?: unknown, staged?: StagedImportSend) {
      const entry = prepared.get(unit.reservation.reservationId);
      prepared.delete(unit.reservation.reservationId);
      if (!entry || !staged) return refuse();
      const { run, fileName } = entry;
      if (!run.composedRows.length) return nothingToStageResult(unit);
      const members = readbackMembers(run);

      let priorResponse: Response;
      try {
        priorResponse = await staged.send(stagedImportRequestId("priorRead"), request(authority.readPath));
      } catch (error) {
        // A redirected or failed prior read settled before any write; a signed-out redirect lands here too.
        if (error instanceof StagedImportDispatchError && error.code === "staged-import-read-failed")
          return tcgplayerStagedImportHoldResult(unit, "authority-unavailable");
        throw error;
      }
      const prior = await read(priorResponse);
      if (prior.kind === "refused") return tcgplayerStagedImportHoldResult(unit, prior.reason);
      // Confirm the basis immediately before the first mutation; a changed basis writes nothing.
      const preflight = preflightTcgplayerStagedImport(prior.readback, members);
      if (preflight.kind !== "proceed")
        return tcgplayerStagedImportHoldResult(
          unit,
          preflight.kind === "basis-diverged" ? "basis-diverged" : preflight.reason,
        );
      if (!basisStillHolds(prior.readback.rows, run, referenceColumns))
        return tcgplayerStagedImportHoldResult(unit, "basis-diverged");
      // The exact post-state the bracket must leave, so an ambiguous stop can be proven by one later read.
      const expected = await deriveTcgplayerStagedImportExpectedState(prior.readback, members);
      if (!expected) return tcgplayerStagedImportHoldResult(unit, "basis-diverged");
      // The basis was read for one seller, and time has passed since. The same seller must be signed in for
      // the read just taken and the writes that follow, so the server is sent a seller this session still is.
      const signedIn = await staged.sellerCheck(run.seller);
      if (signedIn !== "same")
        return tcgplayerStagedImportHoldResult(unit, signedIn === "other" ? "seller-changed" : "authority-unavailable");
      // The server binds this exact run before the first write; a stated refusal writes nothing.
      try {
        await staged.bind(
          { batchDigest: run.batchDigest, csvHeader: Object.keys(run.composedRows[0]!), members: run.members },
          run.seller,
        );
      } catch (error) {
        if (error instanceof StagedImportDispatchError && error.code === "staged-import-bind-invalid")
          return tcgplayerStagedImportHoldResult(unit, "member-projection-mismatch");
        if (error instanceof StagedImportDispatchError && error.code === "staged-import-bind-unfit")
          return tcgplayerStagedImportHoldResult(unit, "unfit-batch");
        throw error;
      }

      const uploadAttemptedAt = new Date(ports.clock.now()).toISOString();
      // Durable before the first write; if it cannot be journaled, nothing is written.
      await staged.remember({
        schemaVersion: 1,
        batchDigest: run.batchDigest,
        seller: run.seller,
        uploadAttemptedAt,
        uploadFileName: fileName,
        expected,
        read: "pending",
      });
      if (entry.initialize.includes(continuationPlaceholder)) unknown();
      const stagedPricingUploadId = await acknowledge(
        await staged.send(stagedImportRequestId("initialize"), request(mutationPaths.initialize, entry.initialize)),
        qualification.acknowledgement.initialize,
        qualification.continuation.type,
      );
      if (stagedPricingUploadId === null) unknown();
      const envelope = buildTcgplayerStagedImportEnvelope({
        classification: qualification.classification,
        composedRows: run.composedRows,
        continuation: { stagedPricingUploadId, batchFileName: fileName },
      });
      if (
        envelope.initialize !== entry.initialize ||
        mutationHops.some((hop) => encodedBytes(envelope[hop]) > tcgplayerStagedImportRequestMaxBytes[hop])
      )
        unknown();
      for (const hop of ["upload", "finalize"] as const) {
        const response = await staged.send(stagedImportRequestId(hop), request(mutationPaths[hop], envelope[hop]));
        // An acknowledgement only permits the next hop; it is never proof that rows were staged.
        await acknowledge(response, qualification.acknowledgement[hop], qualification.continuation.type);
      }

      const counts = { preRows: prior.readback.rows.length, postRows: 0, members: members.length };
      const final = await read(await staged.send(stagedImportRequestId("finalRead"), request(authority.readPath)));
      const verdict: TcgplayerStagedImportReadbackVerdict =
        final.kind === "read"
          ? deriveTcgplayerStagedImportReadbackVerdict({
              pre: prior.readback,
              post: final.readback,
              members,
              authority: {
                origin: "worker",
                method: "GET",
                path: authority.readPath,
                status: final.status,
                contentType: final.contentType,
              },
            })
          : unreadVerdict(final.reason, counts);
      // An unproven final read is not a decision: the reservation stays unknown until one reconciliation read.
      if (verdict.kind !== "applied") return unknown();
      // The reads prove the bracket only for the seller they were read for: the same one must still be signed in
      // after the final read. Anyone else, or no answer, leaves the bracket unknown like an unproven read.
      if ((await staged.sellerCheck(run.seller)) !== "same") return unknown();
      const stagedApplied = () =>
        ports.settle(unit, run, { kind: "staged", uploadAttemptedAt, uploadFileName: fileName, readback: verdict });
      const liveExpected = entry.liveExpected;
      if (!moveStage || !liveExpected) return stagedApplied();
      if (!staged.rememberMove || !staged.admitMove) return refuse();

      // The final Staged read just proved Staged Total = basis + delta for every member, and Staged Total
      // tracks Live (qualified), so no sale or stock change moved the basis. The server rechecks each
      // member's claim and desire before it journals the one move. Issue: https://github.com/chase-sets/chase-sets/issues/12495
      await staged.rememberMove({
        schemaVersion: 1,
        batchDigest: run.batchDigest,
        expected: liveExpected,
        read: "pending",
      });
      try {
        await staged.admitMove({ runId: stagedImportBoundRunId(run.batchDigest), stagedReadback: verdict });
      } catch (error) {
        // The server refused before journaling the move, so it was never sent: the batch is Staged-applied.
        if (error instanceof StagedImportDispatchError && error.code === "staged-import-move-refused")
          return stagedApplied();
        throw error;
      }
      await acknowledgeMove(
        await staged.send(
          stagedImportRequestId("move"),
          request(tcgplayerMoveToLiveAuthority.movePath, moveBody(moveStage.qualification, stagedPricingUploadId)),
        ),
        moveStage.qualification.acknowledgement,
      );
      const liveRequest = request(liveReadUrl);
      const live = await readLiveExport(liveRequest, await staged.send(stagedImportRequestId("liveRead"), liveRequest));
      // An unusable Live read proves nothing either way: the move stays unknown until one Live reconciliation read.
      if (live.post.kind !== "read") return unknown();
      return ports.settle(unit, run, {
        kind: "live",
        expected: liveExpected,
        liveReadback: deriveTcgplayerLiveMoveReadbackVerdict({
          expected: liveExpected,
          post: live.post,
          sales: await liveSales(liveExpected),
          acknowledged: true,
          authority: live.authority,
        }),
      });
    },
    /**
     * Resolves an ambiguous bracket without any write: one fresh, floor-paced Staged read either proves the
     * journaled post-state exactly or the bracket settles unknown. A read that never left keeps it pending.
     * Issue: https://github.com/chase-sets/chase-sets/issues/12624
     */
    async reconcileAmbiguous(
      unit: OperationUnit,
      _pull?: unknown,
      _liveExport?: unknown,
      staged?: StagedImportReconciliationRead,
    ): Promise<ExecutorResult | null> {
      if (!staged) return null;
      if (staged.liveMove) return reconcileLiveMove(unit, staged);
      const { reconciliation } = staged;
      const { expected } = reconciliation;
      const decide = (readback: TcgplayerStagedImportReadbackVerdict) =>
        ports.settle(
          unit,
          { batchDigest: reconciliation.batchDigest },
          readback.kind === "applied"
            ? {
                kind: "staged",
                uploadAttemptedAt: reconciliation.uploadAttemptedAt,
                uploadFileName: reconciliation.uploadFileName,
                readback,
              }
            : {
                kind: "unknown",
                uploadAttemptedAt: reconciliation.uploadAttemptedAt,
                uploadFileName: reconciliation.uploadFileName,
                readback:
                  readback.kind === "outcome-unknown"
                    ? readback
                    : { kind: "outcome-unknown", reason: "member-projection-mismatch", counts: readback.counts },
              },
        );
      const unread = { preRows: expected.preRows, postRows: 0, members: expected.members };
      // A read already spent by an earlier pass is never sent again; without its answer nothing is proven.
      if (reconciliation.read === "spent") return decide(unreadVerdict("authority-unavailable", unread));
      // The one read is spent only on the seller the bracket ran for. Signed out, another seller or no answer
      // keeps it pending, so signing back in can still prove the bracket.
      if (!(await staged.sameSeller(reconciliation.seller))) return null;
      let response: Response;
      try {
        response = await staged.read(request(authority.readPath), {
          maximumDurationMs: qualification.hops.finalRead.maximumDurationMs,
          platformReadMs,
          parsingMs,
          reportMs,
        });
      } catch (error) {
        // A read that settled with an error was spent and proves nothing; one that never left stays pending.
        if (error instanceof StagedImportDispatchError && error.code === "staged-import-read-failed")
          return decide(unreadVerdict("authority-unavailable", unread));
        return null;
      }
      const observed = await read(response);
      if (observed.kind === "refused") return decide(unreadVerdict(observed.reason, unread));
      // The read is spent; it proves the bracket only if the same seller is still signed in after it.
      if (!(await staged.sameSeller(reconciliation.seller)))
        return decide(unreadVerdict("authority-unavailable", unread));
      return decide(
        await deriveTcgplayerStagedImportReconciliationVerdict({
          expected,
          post: observed.readback,
          authority: {
            origin: "worker",
            method: "GET",
            path: authority.readPath,
            status: observed.status,
            contentType: observed.contentType,
          },
        }),
      );
    },
  } satisfies ConnectorExecutor);
}
