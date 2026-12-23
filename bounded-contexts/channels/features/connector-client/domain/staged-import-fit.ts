import { closedRecord, connectorValue } from "./extension-records";
import { StagedImportDispatchError } from "../../connector-feed/domain/staged-import-dispatch-policy";

/**
 * A planned provider hop. `read` is the bare Staged export and `mutation` a staged-import write. A plan
 * may end with exactly one `live-mutation` (the Move to Live) followed by one `live-read` (the fresh
 * Live export that proves it), and only after its staged writes.
 * Issue: https://github.com/chase-sets/chase-sets/issues/12495
 */
export type StagedImportRequestKind = "read" | "mutation" | "live-mutation" | "live-read";
const requestKinds: readonly StagedImportRequestKind[] = ["read", "mutation", "live-mutation", "live-read"];

export type StagedImportCapturePlan = Readonly<{
  schemaVersion: 1;
  source: "capture-derived";
  captureDigest: string;
  complete: true;
  polling: false;
  connectionId: string;
  pairingId: string;
  reservationId: string;
  executorKey: string;
  membershipDigest: string;
  batchDigest: string;
  composedRows: number;
  requests: readonly Readonly<{ requestId: string; kind: StagedImportRequestKind; maximumDurationMs: number }>[];
  platformReadMs: number;
  parsingMs: number;
  reportMs: number;
}>;

export function decodeStagedImportCapturePlan(input: unknown): StagedImportCapturePlan {
  try {
    const row = closedRecord(input, [
      "schemaVersion",
      "source",
      "captureDigest",
      "complete",
      "polling",
      "connectionId",
      "pairingId",
      "reservationId",
      "executorKey",
      "membershipDigest",
      "batchDigest",
      "composedRows",
      "requests",
      "platformReadMs",
      "parsingMs",
      "reportMs",
    ]);
    if (row.schemaVersion !== 1 || row.source !== "capture-derived" || row.complete !== true || row.polling !== false)
      throw new Error();
    for (const key of ["connectionId", "pairingId", "reservationId", "executorKey"]) connectorValue(row[key]);
    for (const key of ["captureDigest", "membershipDigest", "batchDigest"])
      if (typeof row[key] !== "string" || !/^[a-f0-9]{64}$/.test(row[key])) throw new Error();
    if (!Number.isSafeInteger(row.composedRows) || Number(row.composedRows) < 0 || Number(row.composedRows) > 500)
      throw new Error();
    if (
      !Array.isArray(row.requests) ||
      row.requests.length > 4096 ||
      (Number(row.composedRows) > 0 && row.requests.length === 0) ||
      (row.composedRows === 0 && row.requests.length !== 0)
    )
      throw new Error();
    const ids = new Set<string>();
    for (const request of row.requests) {
      const hop = closedRecord(request, ["requestId", "kind", "maximumDurationMs"]);
      const id = connectorValue(hop.requestId);
      if (ids.has(id) || !requestKinds.includes(hop.kind as StagedImportRequestKind)) throw new Error();
      ids.add(id);
      positiveDuration(hop.maximumDurationMs);
    }
    const kinds = (row.requests as { kind: StagedImportRequestKind }[]).map((hop) => hop.kind);
    const live = kinds.findIndex((kind) => kind === "live-mutation" || kind === "live-read");
    if (
      live !== -1 &&
      (live !== kinds.length - 2 ||
        kinds[live] !== "live-mutation" ||
        kinds[live + 1] !== "live-read" ||
        !kinds.slice(0, live).includes("mutation"))
    )
      throw new Error();
    for (const key of ["platformReadMs", "parsingMs", "reportMs"]) positiveDuration(row[key]);
    return structuredClone(row) as StagedImportCapturePlan;
  } catch {
    throw new StagedImportDispatchError("staged-import-plan-unavailable");
  }
}

/**
 * The longest one staged-import reservation may dispatch. A bracket followed by the Move to Live and its Live
 * read starts seven provider requests at least a minute apart, which fills 600 seconds and leaves a slow
 * export no room; the server's 30-minute lease still outlasts this deadline.
 * Issue: https://github.com/chase-sets/chase-sets/issues/12495
 */
export const stagedImportDispatchDeadlineMaxMs = 900_000;

function positiveDuration(value: unknown) {
  if (!Number.isSafeInteger(value) || Number(value) < 1 || Number(value) > 600000)
    throw new StagedImportDispatchError("staged-import-fit-refused");
}

/**
 * The longest one Staged read may run. TCGplayer's Staged export has been observed to take about two
 * minutes, longer than the single measurement a qualification records.
 * Issue: https://github.com/chase-sets/chase-sets/issues/12625
 */
export const stagedImportReadCeilingMs = 180_000;

/**
 * The time one Staged read may take: its qualified bound, extended by `spareMs` (time the reservation's fit
 * does not otherwise need) up to the read ceiling. It is never shorter than the qualified bound, so a plan
 * that fits keeps fitting, and it never applies to a write, whose bound stays exactly as qualified.
 */
export function stagedImportReadBound(qualifiedMs: number, spareMs: number): number {
  positiveDuration(qualifiedMs);
  if (!(spareMs > 0)) return qualifiedMs;
  return Math.max(qualifiedMs, Math.min(stagedImportReadCeilingMs, qualifiedMs + Math.floor(spareMs)));
}

export function stagedImportProtocolCost(
  intervalMs: number,
  durations: readonly number[],
  initialWaitMs: number,
  overheadMs: number,
): number {
  if (
    !Number.isSafeInteger(intervalMs) ||
    intervalMs < 60000 ||
    intervalMs > 600000 ||
    !Number.isFinite(initialWaitMs) ||
    initialWaitMs < 0 ||
    !Number.isSafeInteger(overheadMs) ||
    overheadMs < 0 ||
    durations.length > 4096
  )
    throw new StagedImportDispatchError("staged-import-fit-refused");
  durations.forEach(positiveDuration);
  if (!durations.length) return 0;
  const cost =
    initialWaitMs +
    durations.reduce(
      (sum, duration, index) => sum + (index === durations.length - 1 ? duration : Math.max(intervalMs, duration)),
      0,
    ) +
    overheadMs;
  if (!Number.isFinite(cost) || cost > Number.MAX_SAFE_INTEGER)
    throw new StagedImportDispatchError("staged-import-fit-refused");
  return cost;
}

export function assertStagedImportFit(
  input: Readonly<{
    costMs: number;
    remainingMs: number;
    dispatchDeadlineMs: number;
    now: number;
    leaseExpiresAt: number;
    policyRemainingMs: number;
  }>,
): void {
  if (
    !Number.isFinite(input.costMs) ||
    input.costMs < 0 ||
    !Number.isFinite(input.remainingMs) ||
    !Number.isFinite(input.now) ||
    !Number.isFinite(input.leaseExpiresAt) ||
    !Number.isSafeInteger(input.dispatchDeadlineMs) ||
    input.dispatchDeadlineMs < 1000 ||
    input.dispatchDeadlineMs > stagedImportDispatchDeadlineMaxMs ||
    input.costMs > input.remainingMs ||
    input.costMs > input.dispatchDeadlineMs ||
    input.now + input.dispatchDeadlineMs + 30000 >= input.leaseExpiresAt ||
    !(input.costMs < input.policyRemainingMs)
  )
    throw new StagedImportDispatchError("staged-import-fit-refused");
}
