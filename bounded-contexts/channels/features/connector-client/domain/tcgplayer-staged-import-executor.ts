import { StagedImportDispatchError } from "../../connector-feed/domain/staged-import-dispatch-policy";
import { connectorValue } from "./extension-records";
import {
  refuse,
  type ConnectorExecutor,
  type ConnectorExecutorPorts,
  type ExecutorResult,
  type OperationUnit,
} from "./operation-protocol";
import type { StagedBasisReader, StagedBasisRun } from "./staged-basis";
import { stagedImportMembershipDigest, type StagedImportSend } from "./staged-import-dispatch";
import type { StagedImportCapturePlan } from "./staged-import-fit";
import { buildTcgplayerStagedImportEnvelope } from "./tcgplayer-staged-import-envelope";
import {
  decodeTcgplayerStagedImportQualification,
  tcgplayerStagedImportAuthority as authority,
  type TcgplayerStagedImportHop,
  type TcgplayerStagedImportMutationHop,
  type TcgplayerStagedImportQualification,
} from "./tcgplayer-staged-import-qualification";
import {
  deriveTcgplayerStagedImportReadbackVerdict,
  parseTcgplayerStagedImportReadback,
  preflightTcgplayerStagedImport,
  tcgplayerStagedImportReadbackLimits as limits,
  type TcgplayerStagedImportReadback,
  type TcgplayerStagedImportReadbackMember,
  type TcgplayerStagedImportReadbackVerdict,
} from "./tcgplayer-staged-import-readback-verdict";

export const tcgplayerStagedImportExecutorKey = "tcgplayer-staged-import";

type Counts = Readonly<{ preRows: number; members: number }>;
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
 * The executor's one decision for a reservation. Only a complete bracket reaches staged or
 * unknown; a stop after the first mutation hop throws and the coordinator journals it unknown.
 */
export type TcgplayerStagedImportBracketDecision =
  | Readonly<{ kind: "already-satisfied" }>
  | Readonly<{ kind: "refused-before-mutation"; reason: TcgplayerStagedImportRefusalReason; counts: Counts | null }>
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

export type TcgplayerStagedImportExecutorPorts = Pick<ConnectorExecutorPorts, "clock"> &
  Readonly<{
    /** The recorded founder-session qualification; null or anything partial refuses construction. */
    qualification: unknown;
    /** Seller binding, pinned header and completeness discriminator for every Staged read. */
    basis: StagedBasisReader;
    /** Maps the decision to the reservation's journaled result (server run binding). */
    settle(unit: OperationUnit, run: StagedBasisRun, decision: TcgplayerStagedImportBracketDecision): ExecutorResult;
    /** Hermetic harnesses pass a labelled loopback origin; production uses the qualified host. */
    providerOrigin?: string;
  }>;

const hopOrder: readonly TcgplayerStagedImportHop[] = ["priorRead", "initialize", "upload", "finalize", "finalRead"];
const mutationPaths: Readonly<Record<TcgplayerStagedImportMutationHop, string>> = {
  initialize: authority.initializePath,
  upload: authority.uploadPath,
  finalize: authority.finalizePath,
};
// Budgets for the platform-side work between hops; the provider hop durations come from the qualification.
const platformReadMs = 15_000;
const parsingMs = 5_000;
const reportMs = 15_000;
const acknowledgementMaxBytes = 65_536;
const continuationPlaceholder = "staged-continuation-unavailable";

export const stagedImportRequestId = (hop: TcgplayerStagedImportHop) => `staged-${hop}`;

function providerOrigin(origin = `https://${authority.host}`): string {
  const url = new URL(origin);
  if (
    url.origin !== origin ||
    !(
      (url.protocol === "https:" && url.host === authority.host) ||
      (url.protocol === "http:" && url.hostname === "127.0.0.1")
    )
  )
    throw new Error("staged-import-authority-origin-refused");
  return url.origin;
}

function unknown(): never {
  throw new StagedImportDispatchError("staged-import-outcome-unknown");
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

function acknowledged(response: Response, expected: TcgplayerStagedImportQualification["acknowledgement"]["upload"]) {
  const type = (response.headers.get("content-type") ?? "").toLowerCase();
  return (
    response.status === expected.status &&
    (type === expected.contentType || type.startsWith(`${expected.contentType};`))
  );
}

/**
 * One reservation, one bracket: prior read, initialize, upload, finalize, final read, each through
 * the coordinator's floor-paced send. Applied status comes only from complete, matching readback.
 */
export function createTcgplayerStagedImportExecutor(ports: TcgplayerStagedImportExecutorPorts): ConnectorExecutor {
  const qualification = decodeTcgplayerStagedImportQualification(ports.qualification);
  const origin = providerOrigin(ports.providerOrigin);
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
    const bytes = new Uint8Array(await response.arrayBuffer());
    try {
      if (bytes.byteLength > limits.maxBytes) return { kind: "refused", reason: "overflow-readback" };
      let parsed: TcgplayerStagedImportReadback;
      try {
        parsed = parseTcgplayerStagedImportReadback(new TextDecoder("utf-8", { fatal: true }).decode(bytes), {
          expectedHeader: qualification.readbackHeader,
        });
      } catch {
        return { kind: "refused", reason: "incomplete-readback" };
      }
      if (parsed.completeness?.kind === "overflow") return { kind: "refused", reason: "overflow-readback" };
      return {
        kind: "read",
        readback: { rows: parsed.rows, completeness: { kind: "complete", expectedRows: proof.expectedRows } },
        status: response.status,
        contentType,
      };
    } finally {
      // Custody: no raw Staged bytes outlive the read.
      bytes.fill(0);
    }
  }

  async function continuation(response: Response): Promise<string> {
    if (!acknowledged(response, qualification.acknowledgement.initialize)) unknown();
    const bytes = new Uint8Array(await response.arrayBuffer());
    try {
      if (bytes.byteLength > acknowledgementMaxBytes) unknown();
      let body: unknown;
      try {
        body = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
      } catch {
        return unknown();
      }
      if (!body || typeof body !== "object" || Array.isArray(body)) unknown();
      const value = (body as Record<string, unknown>)[qualification.continuation.field];
      const id =
        typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? String(value) : (value as unknown);
      try {
        return connectorValue(id);
      } catch {
        return unknown();
      }
    } finally {
      bytes.fill(0);
    }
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
          initialize = buildTcgplayerStagedImportEnvelope({
            classification: qualification.classification,
            composedRows: run.composedRows,
            continuation: { stagedPricingUploadId: continuationPlaceholder, batchFileName: fileName },
          }).initialize;
        } catch {
          return {
            ready: false,
            result: ports.settle(unit, run, { kind: "refused-before-mutation", reason: "unfit-batch", counts: null }),
          } as const;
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
      if (!run.composedRows.length) return ports.settle(unit, run, { kind: "already-satisfied" });
      const members = readbackMembers(run);

      const prior = await read(
        unit,
        await staged.send(stagedImportRequestId("priorRead"), request(authority.readPath)),
      );
      if (prior.kind === "refused")
        return ports.settle(unit, run, { kind: "refused-before-mutation", reason: prior.reason, counts: null });
      // Confirm the basis immediately before the first mutation; a changed basis writes nothing.
      const preflight = preflightTcgplayerStagedImport(prior.readback, members);
      if (preflight.kind !== "proceed")
        return ports.settle(unit, run, {
          kind: "refused-before-mutation",
          reason: preflight.kind === "basis-diverged" ? "basis-diverged" : preflight.reason,
          counts: preflight.counts,
        });

      const uploadAttemptedAt = new Date(ports.clock.now()).toISOString();
      if (entry.initialize.includes(continuationPlaceholder)) unknown();
      const stagedPricingUploadId = await continuation(
        await staged.send(stagedImportRequestId("initialize"), request(mutationPaths.initialize, entry.initialize)),
      );
      const envelope = buildTcgplayerStagedImportEnvelope({
        classification: qualification.classification,
        composedRows: run.composedRows,
        continuation: { stagedPricingUploadId, batchFileName: fileName },
      });
      if (envelope.initialize !== entry.initialize) unknown();
      for (const hop of ["upload", "finalize"] as const) {
        const response = await staged.send(stagedImportRequestId(hop), request(mutationPaths[hop], envelope[hop]));
        await response.body?.cancel().catch(() => {});
        // An acknowledgement only permits the next hop; it is never proof that rows were staged.
        if (!acknowledged(response, qualification.acknowledgement[hop])) unknown();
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
          : {
              kind: "outcome-unknown",
              reason:
                final.reason === "missing-completeness-discriminator" ||
                final.reason === "incomplete-readback" ||
                final.reason === "overflow-readback"
                  ? final.reason
                  : "authority-unavailable",
              counts,
            };
      if (verdict.kind === "applied")
        return ports.settle(unit, run, {
          kind: "staged",
          uploadAttemptedAt,
          uploadFileName: fileName,
          readback: verdict,
        });
      if (verdict.kind === "basis-diverged") unknown();
      return ports.settle(unit, run, {
        kind: "unknown",
        uploadAttemptedAt,
        uploadFileName: fileName,
        readback: verdict,
      });
    },
  } satisfies ConnectorExecutor);
}
