import type { PgQueryable } from "@chase-sets/event-core-postgres";
import { FulfillmentDomainError } from "../domain/common";
import {
  claimSupportReturnLabelWork,
  finishSupportReturnLabelWork,
  postponeSupportReturnLabelWork,
  type SupportReturnLabelOperation,
  type SupportReturnLabelWork,
} from "../read-model/support-return-label-work";
import type { createSupportReturnLabelWorkflow } from "./support-return-label-workflow";

export type SupportReturnLabelWorkProblem = Readonly<{
  supportRequestId: string;
  operation: SupportReturnLabelOperation;
  attempts: number;
  /** A refusal is final and stands on the return shipment when there is one; an error is tried again. */
  problem: "refused" | "error";
  detail: string;
}>;

export type SupportReturnLabelWorkPass = Readonly<{
  checked: number;
  problems: readonly SupportReturnLabelWorkProblem[];
}>;

/** Fulfillment's own refusals say what is missing. Any other message could carry an address or a provider's text. */
function problemOf(error: unknown): string {
  if (error instanceof FulfillmentDomainError) {
    // `assertNever` puts the whole value in its message, and a value here can hold an address.
    return error.message.startsWith("Unhandled variant") ? "unhandled variant" : error.message;
  }
  return error instanceof Error ? error.name : "unknown";
}

export function createSupportReturnLabelWorker(
  deps: Readonly<{ db: PgQueryable; workflow: ReturnType<typeof createSupportReturnLabelWorkflow> }>,
) {
  function ask(work: SupportReturnLabelWork) {
    if (work.operation === "void") {
      return deps.workflow.voidForCancellation(
        { supportRequestId: work.supportRequestId, reason: "support-request-cancelled" },
        work.context,
      );
    }
    return deps.workflow.issueForResolution(
      {
        supportRequestId: work.supportRequestId,
        flowType: work.flowType ?? "",
        resolution: { resolutionType: "return-for-refund", resolvedAt: work.resolvedAt ?? "" },
      },
      work.context,
    );
  }

  return async function runSupportReturnLabelWork(
    params: Readonly<{ limit?: number }> = {},
  ): Promise<SupportReturnLabelWorkPass> {
    const problems: SupportReturnLabelWorkProblem[] = [];
    const limit = params.limit ?? 10;
    let checked = 0;
    while (checked < limit) {
      const work = await claimSupportReturnLabelWork(deps.db);
      if (!work) break;
      checked += 1;
      const about = { supportRequestId: work.supportRequestId, operation: work.operation, attempts: work.attempts };
      try {
        const result = await ask(work);
        // An earlier try may have stopped after asking the carrier. This claim lapses and asks again, until the
        // purchase reconciliation has attached that try's label or failed it. Neither buys a second label.
        if (result.outcome === "in-progress") continue;
        await finishSupportReturnLabelWork(deps.db, work);
        if (result.outcome === "failed") problems.push({ ...about, problem: "refused", detail: result.failureReason });
      } catch (error) {
        await postponeSupportReturnLabelWork(deps.db, work);
        problems.push({ ...about, problem: "error", detail: problemOf(error) });
      }
    }
    return { checked, problems };
  };
}
