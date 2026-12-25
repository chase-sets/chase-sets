import { describe, expect, it, vi } from "vitest";

import { createSettlementPayoutReconciliationRunners } from "./worker-jobs";

type Input = Parameters<typeof createSettlementPayoutReconciliationRunners>[0];

describe("payout reconciliation worker job", () => {
  it("logs each payout it could not reconcile by a fixed code, without the words of the failure", async () => {
    const info = vi.fn();
    const [runner] = createSettlementPayoutReconciliationRunners({
      services: {
        settlement: {
          payouts: {
            reconcilePayoutsNeedingAttention: async () => ({
              checked: 3,
              reconciled: 1,
              ignored: 0,
              skipped: 0,
              errors: [
                {
                  payoutId: "pay_1",
                  message: "The bank account ending 6789 of Jane Seller was closed.",
                  code: "provider:provider_unavailable:503",
                },
                { payoutId: "pay_2", message: "A result stored before failures carried a code." },
              ],
            }),
          },
        },
      },
      config: { payoutReconciliationIntervalMs: 60_000, workerId: "worker_1", leaseTtlMs: 30_000 },
      controlPlane: {
        claimScheduledRunner: async () => true,
        recordScheduledRunnerCompleted: async () => undefined,
      },
      logger: { info },
    } as unknown as Input);

    expect(await runner!.runOnce()).toMatchObject({ processed: 3 });

    expect(info.mock.calls).toEqual([
      [
        "Payout reconciliation completed.",
        {
          type: "settlement.reconciliation",
          result: {
            checked: 3,
            reconciled: 1,
            ignored: 0,
            skipped: 0,
            errors: [
              { payoutId: "pay_1", code: "provider:provider_unavailable:503" },
              { payoutId: "pay_2", code: "unknown" },
            ],
          },
        },
      ],
    ]);
  });
});
