import { createCommercialTermsPublicPolicySources } from "@chase-sets/commercial-terms/server";
import type { PgQueryable } from "@chase-sets/event-core-postgres";
import { createPlatformOperationsPublicPolicySources } from "@chase-sets/platform-operations/server";
import type { PublicPolicySource } from "@chase-sets/public-presence/server";
import { createSettlementPublicPolicySources } from "@chase-sets/settlement/server";
import { describe, expect, it, vi } from "vitest";

const owners: readonly {
  owner: string;
  bind: (pool?: PgQueryable) => readonly PublicPolicySource[];
  keys: readonly string[];
}[] = [
  {
    owner: "Commercial Terms",
    bind: createCommercialTermsPublicPolicySources,
    keys: ["commercial-terms.marketplace-sales-fee-schedule", "commercial-terms.checkout-processing-fee"],
  },
  {
    owner: "Settlement",
    bind: createSettlementPublicPolicySources,
    keys: ["settlement.clearance-window", "settlement.payout-bounds", "settlement.payout-fee"],
  },
  {
    owner: "Platform Operations",
    bind: createPlatformOperationsPublicPolicySources,
    keys: ["platform-operations.rate-limits", "platform-operations.support-deadlines"],
  },
];

describe("public policy source bindings", () => {
  it.each(owners)(
    "$owner contributes exactly its public policies and binds reads to its pool",
    async ({ bind, keys }) => {
      const query = vi.fn(async (_sql: string, _values?: readonly unknown[]) => ({ rows: [] }));
      const sources = bind({ query });
      expect(sources.map(({ policyKey }) => policyKey)).toEqual(keys);
      expect(query).not.toHaveBeenCalled();
      for (const source of sources) {
        await expect(source.read("2026-07-01T00:00:00.000Z")).resolves.toMatchObject({
          current: { effectiveFrom: null },
          upcoming: [],
        });
      }
      expect(query.mock.calls.map(([, values]) => values)).toEqual(keys.flatMap((key) => [[key], [key]]));
    },
  );

  it.each(owners)("$owner contributes no sources without its pool", ({ bind }) => {
    expect(bind(undefined)).toEqual([]);
  });
});
