import type { EventStoreContext } from "@chase-sets/event-core/storage";
import {
  RowLeaseContendedError,
  RowLeaseLostError,
  RowLeaseWaitTimeoutError,
} from "@chase-sets/event-core-postgres/row-lease";
import type { CatalogSyncRun } from "../../source-observations/api/runtime";
import { sourceObservationImportFailureDiagnostic } from "../../source-observations/api/source-observation-import-failure-diagnostic";
import { setNameRequestFailures } from "../../source-observations/api/source-observation-set-name-requests";
import type { IntegrationJobServices } from "../../source-observations/api/source-observation-runtime-contracts";
import type { ScopeSyncBatchBudget, ScopeSyncBatchPlannedScope, ScopeSyncBatchUnitState } from "../domain/batch";
import { isBatchImportRefusal } from "../domain/import-credits";

export type ClaimedScopeSyncBatchUnit = Readonly<{
  batchId: string;
  scopeRecordId: string;
  state: Extract<ScopeSyncBatchUnitState, "queued" | "running">;
  plan: ScopeSyncBatchPlannedScope;
  syncRunId: string | null;
  budget: ScopeSyncBatchBudget;
  context: EventStoreContext;
  attemptCount?: number;
  /** When the operator confirmed importing again; absent on an ordinary batch. */
  importAgainSince?: string;
}>;

export type ScopeSyncBatchWorkerRepository = Readonly<{
  claimNext: (input: { claimOwnerId: string; claimTtlMs: number }) => Promise<ClaimedScopeSyncBatchUnit | null>;
  recordRunning: (input: { claim: ClaimedScopeSyncBatchUnit; syncRunId: string }) => Promise<void>;
  recordTerminal: (input: {
    claim: ClaimedScopeSyncBatchUnit;
    state: Extract<ScopeSyncBatchUnitState, "completed" | "failed">;
    errorMessage: string | null;
  }) => Promise<void>;
}>;

export function createScopeSyncBatchWorker(deps: {
  repository: ScopeSyncBatchWorkerRepository;
  enqueueCatalogSyncRun: IntegrationJobServices["enqueueCatalogSyncRun"];
  getCatalogSyncRun: (input: { syncRunId: string; context: EventStoreContext }) => Promise<CatalogSyncRun | null>;
}) {
  async function processNext(input: { claimOwnerId: string; claimTtlMs: number }): Promise<number> {
    let processed = 0;
    let maxScopesPerTurn = 1;
    while (processed < maxScopesPerTurn) {
      const claim = await deps.repository.claimNext(input);
      if (!claim) break;
      maxScopesPerTurn = claim.budget.maxScopesPerTurn;
      await processClaim(claim);
      processed += 1;
    }
    return processed;
  }

  async function processClaim(claimed: ClaimedScopeSyncBatchUnit): Promise<void> {
    let claim = claimed;
    try {
      const run = claim.syncRunId
        ? await deps.getCatalogSyncRun({ syncRunId: claim.syncRunId, context: claim.context })
        : await deps.enqueueCatalogSyncRun({
            scope: claim.plan.scope,
            context: claim.context,
            creditLimitBatchId: claim.batchId,
            ...(claim.attemptCount === undefined ? {} : { creditLimitAttempt: claim.attemptCount }),
            ...(claim.importAgainSince === undefined ? {} : { importAgainSince: claim.importAgainSince }),
            ...(claim.attemptCount === undefined
              ? {}
              : {
                  dispatchKey: JSON.stringify([claim.batchId, claim.scopeRecordId, claim.attemptCount]),
                }),
          });
      if (!run) {
        throw new Error("Scope Sync Run was not found while reconciling the batch unit.");
      }
      if (!claim.syncRunId) {
        await deps.repository.recordRunning({ claim, syncRunId: run.syncRunId });
        claim = { ...claim, syncRunId: run.syncRunId };
      }
      if (run.status === "completed") {
        await deps.repository.recordTerminal({ claim, state: "completed", errorMessage: null });
      } else if (run.status === "failed" || run.status === "partial" || run.status === "cancelled") {
        await deps.repository.recordTerminal({
          claim,
          state: "failed",
          errorMessage: scopeSyncRunFailureDiagnostic(run),
        });
      }
    } catch (error) {
      // Let the integration job pass run. The expired claim can be reclaimed
      // with the same attempt count and dispatch key.
      if (error instanceof RowLeaseContendedError || error instanceof RowLeaseWaitTimeoutError) return;
      if (error instanceof RowLeaseLostError) {
        console.warn("[catalog] Scope Sync fanout lost its lease; leaving the claim for recovery.");
        return;
      }
      await deps.repository.recordTerminal({
        claim,
        state: "failed",
        errorMessage: supportSafeError(
          error instanceof Error ? error.message : "Scope Sync Run could not be advanced.",
        ),
      });
    }
  }

  return { processNext };
}

function scopeSyncRunFailureDiagnostic(run: CatalogSyncRun): string {
  const ended = run.childJobs.filter((child) => ["failed", "partial", "cancelled"].includes(child.status));
  // Only a scope that nothing else went wrong with says that its paid import was refused.
  if (ended.length > 0 && ended.every((child) => !child.childJobId && isBatchImportRefusal(child.errorMessage)))
    return ended[0]!.errorMessage!;
  const extensionUnavailable = setNameRequestFailures[0];
  if (run.childJobs.some((child) => child.job?.errorMessage === extensionUnavailable)) return extensionUnavailable;
  const runDiagnostic = knownHttpStatusDiagnostic(run.errorMessage);
  if (runDiagnostic) return runDiagnostic;
  const runSummary = `Scope Sync Run ended ${run.status}`;
  let childSummary: string | undefined;
  for (const child of run.childJobs) {
    if (child.status !== "failed" && child.status !== "partial" && child.status !== "cancelled") continue;
    const browserFailure = setNameRequestFailures.find((reason) => reason === child.job?.errorMessage);
    if (browserFailure) return browserFailure;
    const childDiagnostic =
      knownHttpStatusDiagnostic(child.errorMessage) ?? knownHttpStatusDiagnostic(child.job?.errorMessage);
    if (childDiagnostic) return childDiagnostic;
    const result = child.job?.result;
    for (const outcome of result?.outcomes ?? []) {
      if (outcome.status !== "failed") continue;
      const diagnostic = knownHttpStatusDiagnostic(outcome.reason);
      if (diagnostic) return diagnostic;
      const failure = sourceObservationImportFailureDiagnostic(child.providerKey, outcome.reason);
      if (failure.fieldPath) return `${failure.code}: ${failure.fieldPath}`;
    }
    if (!childSummary && child.providerKey && child.unitKey) {
      const failed = result ? `, ${result.failed} failed` : "";
      childSummary = `${child.providerKey.slice(0, 64)} / ${child.unitKey.slice(0, 256)} (${child.status}${failed})`;
    }
  }
  return childSummary ? `${runSummary}: ${childSummary}.` : `${runSummary}.`;
}

function knownHttpStatusDiagnostic(message: string | null | undefined): string | undefined {
  // Keep only fixed adapter messages; parser errors can quote provider response text.
  return /^(?:LorcanaJSON|Lorcast|MTGJSON|Scryfall|YGOPRODeck|YGOJSON) request failed with HTTP [0-9]{3}\.$/.exec(
    message ?? "",
  )?.[0];
}

function supportSafeError(message: string): string {
  return message
    .replaceAll(/https?:\/\/\S+/gi, "[redacted-url]")
    .replaceAll(/\bbearer\s+\S+/gi, "[redacted]")
    .replaceAll(/(?:api[-_ ]?key|token|secret|password|authorization|cookie|account)\s*[=:]\s*\S+/gi, "[redacted]")
    .slice(0, 500);
}
