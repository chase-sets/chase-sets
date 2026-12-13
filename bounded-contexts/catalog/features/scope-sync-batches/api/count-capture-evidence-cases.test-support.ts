import cases from "../read-model/count-quote-backend/tests/capture-evidence-cases.json";
import receipt from "../read-model/count-quote-backend/tests/capture-receipt-cases.json";

const base = receipt.full.acquisitions[0]!;
const slot = "synthetic-slot";

export function captureEvidenceCases() {
  return cases.cases.map((scenario) => {
    const snapshotMode = "snapshotMode" in scenario ? scenario.snapshotMode : undefined;
    const remainingCredits =
      snapshotMode === "unknown" ? null : snapshotMode === "exhausted" ? 0 : cases.snapshot.remainingCredits;
    const snapshot = {
      ...cases.snapshot,
      remainingCredits,
      attemptState: snapshotMode === "unchecked" ? "not-checked" : cases.snapshot.attemptState,
    };
    const hasSnapshot = snapshotMode !== "missing";
    const parsedSnapshot = hasSnapshot && snapshotMode !== "unchecked";
    const responses = [
      hasSnapshot ? [{ payload: snapshot }] : [],
      [{ ...cases.totals, ...("badTotals" in scenario && scenario.badTotals ? { reserved: "2147483648" } : {}) }],
      scenario.rows.map((row) => ({
        debit_id: base.debitId,
        recorded_at: new Date(base.debitedAt),
        count_kind: base.kind,
        result:
          row === "missing"
            ? null
            : {
                outcome: "complete",
                evidence: {
                  ...base.evidence,
                  ...(row === "foreign" ? { sourceId: "another-debit" } : {}),
                  ...(row === "reversed" ? { expiresAt: "2026-10-13T08:02:00.000Z" } : {}),
                },
                ...(row === "extra" ? { unexpected: true } : {}),
              },
      })),
    ];
    return {
      name: scenario.name,
      responses,
      slot,
      quote: { quoteId: base.quoteId },
      expectedBindings: [[slot], [slot, parsedSnapshot ? cases.since : null], [slot, base.quoteId]],
      expected: {
        complete: scenario.complete,
        acquisitions: Array.from({ length: scenario.kept }, () => base),
        usage:
          scenario.usage === null
            ? null
            : {
                remainingCredits,
                totalCredits: snapshot.totalCredits,
                observedAt: snapshot.observedAt,
                creditState: scenario.usage,
                usedCredits: null,
                providerUpdatedAt: null,
                lagCategory: "documented-window",
                bootstrap: "skipped",
                ageMs: 0,
                unreflectedCredits: Number(cases.totals.debits),
                reservedCredits: Number(cases.totals.reserved),
                additionalUsageCredits: 0,
                persisted: true,
              },
      },
    };
  });
}
