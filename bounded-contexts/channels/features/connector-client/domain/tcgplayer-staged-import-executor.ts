import { StagedImportDispatchError } from "../../connector-feed/domain/staged-import-dispatch-policy";
import type { ClaimedOperationOutcome, StagedHoldReason } from "../../outbound-sync/domain/contracts";
import { tcgplayerExternalListingId } from "../../tcgplayer-csv/domain/composition";
import {
  refuse,
  type ConnectorExecutor,
  type ConnectorExecutorPorts,
  type ExecutorResult,
  type OperationUnit,
} from "./operation-protocol";
import type { StagedBasisReader, StagedBasisRun } from "./staged-basis";
import {
  boundedResponseBody,
  StagedImportResponseOverflowError,
  stagedImportBoundRunId,
  stagedImportMembershipDigest,
  type StagedImportReconciliationRead,
  type StagedImportSend,
} from "./staged-import-dispatch";
import type { StagedImportCapturePlan } from "./staged-import-fit";
import { parseStrictJson } from "./strict-json";
import { buildTcgplayerStagedImportEnvelope } from "./tcgplayer-staged-import-envelope";
import {
  decodeTcgplayerStagedImportQualification,
  recordedTcgplayerStagedImportQualification,
  stagedImportProviderOrigin,
  tcgplayerStagedImportAuthority as authority,
  tcgplayerStagedImportContinuationMaxLength,
  TcgplayerStagedImportQualificationError,
  type TcgplayerStagedImportAcknowledgement,
  type TcgplayerStagedImportHop,
  type TcgplayerStagedImportMutationHop,
  type TcgplayerStagedImportQualification,
} from "./tcgplayer-staged-import-qualification";
import {
  deriveTcgplayerStagedImportExpectedState,
  deriveTcgplayerStagedImportReadbackVerdict,
  deriveTcgplayerStagedImportReconciliationVerdict,
  readStagedExport,
  preflightTcgplayerStagedImport,
  tcgplayerStagedImportReadbackLimits as limits,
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
 * before any write never reach it: they settle without a run, as Staged holds.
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
    /** Seller binding, pinned header and completeness discriminator for every Staged read. */
    basis: StagedBasisReader;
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

export const stagedImportRequestId = (hop: TcgplayerStagedImportHop) => `staged-${hop}`;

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
 * result, so the members are released unchanged (no listing state moves) until a Staged-only
 * outcome exists. Issue: https://github.com/chase-sets/chase-sets/issues/12495
 */
function nothingToStageResult(unit: OperationUnit): ExecutorResult {
  return listingOutcomes(unit, () => ({ kind: "abandoned", reason: "released" }));
}

/**
 * The production run law for a completed bracket against the server-bound connector-readback run. A
 * Staged observation is not a Live publication, so every member settles outcome-unknown and the run
 * settles application-unknown carrying the readback verdict, until a Staged-only outcome exists.
 * Issue: https://github.com/chase-sets/chase-sets/issues/12495
 */
export function tcgplayerStagedImportRunSettlement(
  unit: OperationUnit,
  run: TcgplayerStagedImportSettledRun,
  decision: TcgplayerStagedImportBracketDecision,
): ExecutorResult {
  return {
    ...listingOutcomes(unit, () => ({ kind: "outcome-unknown" })),
    runSettlement: {
      runId: stagedImportBoundRunId(run.batchDigest),
      expectedRunRevision: 0,
      fromState: "awaiting-verification",
      toState: "application-unknown",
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

/** The qualified host runs only on the reviewed recorded record; injection is for loopback harnesses. */
function qualificationFor(origin: string, injected: unknown): TcgplayerStagedImportQualification {
  if (origin !== liveOrigin) return decodeTcgplayerStagedImportQualification(injected);
  if (injected !== undefined) throw new TcgplayerStagedImportQualificationError("injected-qualification-refused");
  return decodeTcgplayerStagedImportQualification(recordedTcgplayerStagedImportQualification);
}

function priceMinor(value: string | undefined): number | null {
  if (value === undefined || !/^\d+(?:\.\d{1,2})?$/.test(value)) return null;
  const [whole, fraction = ""] = value.split(".");
  const result = Number(whole) * 100 + Number(fraction.padEnd(2, "0"));
  return Number.isSafeInteger(result) ? result : null;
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
  return run.members.every((member) => {
    const row = byId.get(member.externalKey.replace(/^product:/, ""));
    if (!row) return false;
    const columns: Readonly<Record<string, string>> = { ...row.marketColumns, ...row.sellerColumns };
    if (
      tcgplayerExternalListingId(member.externalKey, columns.Condition || null) !== member.externalListingId ||
      columns["Total Quantity"] !== String(member.basisTotalQuantity) ||
      columns["Add to Quantity"] !== "0" ||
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

function readbackMembers(run: StagedBasisRun): TcgplayerStagedImportReadbackMember[] {
  return run.members.flatMap((member) =>
    member.csvRow
      ? [
          {
            externalKey: member.externalKey,
            basisTotalQuantity: member.basisTotalQuantity,
            basisPriceAmountMinor: member.basisPriceAmountMinor,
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
 * bound, exactly its top-level keys, each holding the observed value. Returns the continuation when
 * the hop carries one. Anything else, including an error body with the same status, is unknown.
 */
async function acknowledge(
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
  const prepared = new Map<string, Readonly<{ run: StagedBasisRun; fileName: string; initialize: string }>>();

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

  async function read(
    unit: OperationUnit,
    response: Response,
  ): Promise<
    | Readonly<{ kind: "read"; readback: TcgplayerStagedImportReadback; status: number; contentType: string }>
    | Readonly<{ kind: "refused"; reason: TcgplayerStagedImportRefusalReason }>
  > {
    const contentType = response.headers.get("content-type") ?? "";
    if (response.status === 401 || response.status === 403) return { kind: "refused", reason: "sign-in" };
    if (response.status !== 200 || !/^text\/csv(?:\s*;|$)/i.test(contentType))
      return { kind: "refused", reason: "authority-unavailable" };
    const proof = ports.basis.inspect(response.headers);
    if (!proof) return { kind: "refused", reason: "missing-completeness-discriminator" };
    if (proof.connectionId !== unit.reservation.connectionId || proof.pairingId !== unit.reservation.pairingId)
      return { kind: "refused", reason: "seller-changed" };
    if (
      proof.header.length !== qualification.readbackHeader.length ||
      proof.header.some((column, index) => column !== qualification.readbackHeader[index])
    )
      return { kind: "refused", reason: "contract-changed" };
    if (!Number.isSafeInteger(proof.expectedRows) || proof.expectedRows < 1)
      return { kind: "refused", reason: "incomplete-readback" };
    if (proof.expectedRows > limits.maxRows) return { kind: "refused", reason: "overflow-readback" };
    let parsed: TcgplayerStagedImportReadback;
    try {
      parsed = await readStagedExport(response, qualification.readbackHeader);
    } catch (error) {
      if (error instanceof StagedImportResponseOverflowError) return { kind: "refused", reason: "overflow-readback" };
      return { kind: "refused", reason: "incomplete-readback" };
    }
    if (parsed.completeness?.kind === "overflow") return { kind: "refused", reason: "overflow-readback" };
    // The bracket checks the proof against the observed rows and keeps their count even on refusal.
    return {
      kind: "read",
      readback: { rows: parsed.rows, completeness: { kind: "complete", expectedRows: proof.expectedRows } },
      status: response.status,
      contentType,
    };
  }

  return Object.freeze({
    key: tcgplayerStagedImportExecutorKey,
    accepts: [
      ["publish", "draft"],
      ["update", "draft"],
      ["delist", "delist"],
    ],
    unit: "reservation",
    dispatchDeadlineMs: 600_000,
    providerRequests: "tcgplayer-staged-import",
    providerOrigin: origin,
    stagedBasis: ports.basis,
    async prepare(unit: OperationUnit, run?: StagedBasisRun) {
      if (
        !run ||
        run.reservationId !== unit.reservation.reservationId ||
        run.connectionId !== unit.reservation.connectionId ||
        run.pairingId !== unit.reservation.pairingId ||
        run.members.length !== unit.members.length ||
        unit.members.some((member) => !run.members.some((item) => item.operationId === member.operationId))
      )
        refuse();
      prepared.delete(unit.reservation.reservationId);
      const fileName = `chase-sets-staged-${run.batchDigest.slice(0, 16)}.csv`;
      let initialize = "";
      if (run.composedRows.length) {
        try {
          if (run.composedRows.length > 500) throw new Error("unfit");
          // Sized with the longest admitted continuation, so the real bodies can only be smaller or equal.
          const envelope = buildTcgplayerStagedImportEnvelope({
            classification: qualification.classification,
            composedRows: run.composedRows,
            continuation: { stagedPricingUploadId: continuationPlaceholder, batchFileName: fileName },
          });
          if (mutationHops.some((hop) => encodedBytes(envelope[hop]) > tcgplayerStagedImportRequestMaxBytes[hop]))
            throw new Error("unfit");
          initialize = envelope.initialize;
        } catch {
          return { ready: false, result: tcgplayerStagedImportHoldResult(unit, "unfit-batch") } as const;
        }
      }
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
          ? hopOrder.map((hop) => ({
              requestId: stagedImportRequestId(hop),
              kind: hop === "priorRead" || hop === "finalRead" ? ("read" as const) : ("mutation" as const),
              maximumDurationMs: qualification.hops[hop].maximumDurationMs,
            }))
          : [],
        platformReadMs,
        parsingMs,
        reportMs,
      };
      prepared.set(unit.reservation.reservationId, { run, fileName, initialize });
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
      const prior = await read(unit, priorResponse);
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
      // The server binds this exact run before the first write; a stated refusal writes nothing.
      try {
        await staged.bind({
          batchDigest: run.batchDigest,
          csvHeader: Object.keys(run.composedRows[0]!),
          members: run.members,
        });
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
      const final = await read(
        unit,
        await staged.send(stagedImportRequestId("finalRead"), request(authority.readPath)),
      );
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
      if (verdict.kind === "applied")
        return ports.settle(unit, run, {
          kind: "staged",
          uploadAttemptedAt,
          uploadFileName: fileName,
          readback: verdict,
        });
      // An unproven final read is not a decision: the reservation stays unknown until one reconciliation read.
      return unknown();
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
      const observed = await read(unit, response);
      if (observed.kind === "refused") return decide(unreadVerdict(observed.reason, unread));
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
