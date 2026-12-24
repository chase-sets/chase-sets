// Pricing's contribution to the Seller Desk attention queue — the Repricing
// Attention Source (`pricing-repricing`). It maps the account-scoped repricing
// attention summary into queue items; every count comes from that summary, and
// the frozen state comes from the retained listing-outcome rows, never a live
// breaker read. The halt is the exception: it is read from the Repricing Halt
// aggregate, the same source the Desk halt switch reads, so an engaged halt
// reaches the queue as soon as it commits. All items deep-link to the Desk
// repricing policy list.

import { createPolicyResolver } from "@chase-sets/platform-policy/resolver";
import {
  buildSellerAttentionItem,
  type SellerAttentionContext,
  type SellerAttentionItem,
  type SellerAttentionSource,
} from "@chase-sets/seller-attention-queue";
import type { PgQueryable } from "@chase-sets/event-core-postgres";
import type { PolicyRuntime } from "@chase-sets/platform-policy/runtime";
import type { PricingServices } from "../../../support/runtime-support/services";
import { createRepricingActivityServices } from "../api/activity-route";
import type { getRepricingAttentionSummary } from "../api/activity";

export type RepricingAttentionSummary = Awaited<ReturnType<typeof getRepricingAttentionSummary>>;

// Pure mapping: one attention summary → attention items. Entity ids are stable
// per condition so an item keeps its id across reloads while the condition holds.
export function toRepricingAttentionItems(
  summary: RepricingAttentionSummary,
  context: SellerAttentionContext,
): readonly SellerAttentionItem[] {
  const items: SellerAttentionItem[] = [];
  if (summary.haltEngaged) {
    items.push(
      buildSellerAttentionItem({
        source: "pricing-repricing",
        entityId: "halt",
        severity: "warning",
        summary: { code: "repricing-halt-engaged", params: {} },
        observedAt: context.now,
      }),
    );
  }
  if (summary.floorBinding > 0) {
    items.push(
      buildSellerAttentionItem({
        source: "pricing-repricing",
        entityId: "floor-binding",
        severity: "warning",
        summary: { code: "repricing-floor-binding", params: { count: summary.floorBinding } },
        observedAt: context.now,
      }),
    );
  }
  if (summary.pausedForMissingInput > 0) {
    items.push(
      buildSellerAttentionItem({
        source: "pricing-repricing",
        entityId: "paused-for-missing-input",
        severity: "warning",
        summary: { code: "repricing-paused-for-missing-input", params: { count: summary.pausedForMissingInput } },
        observedAt: context.now,
      }),
    );
  }
  if (summary.notifyRequested > 0) {
    items.push(
      buildSellerAttentionItem({
        source: "pricing-repricing",
        entityId: "notify-requested",
        severity: "warning",
        summary: { code: "repricing-notify-requested", params: { count: summary.notifyRequested } },
        observedAt: context.now,
      }),
    );
  }
  for (const budget of summary.budgetExhaustedToday) {
    items.push(
      buildSellerAttentionItem({
        source: "pricing-repricing",
        entityId: `budget-exhausted:${budget.policyId}`,
        severity: "info",
        summary: { code: "repricing-budget-exhausted", params: { count: budget.count } },
        observedAt: context.now,
      }),
    );
  }
  for (const frozen of summary.frozenProducts) {
    items.push(
      buildSellerAttentionItem({
        source: "pricing-repricing",
        entityId: `frozen:${frozen.productKey.catalogItemId}:${frozen.productKey.productId}`,
        severity: "info",
        summary: { code: "repricing-frozen", params: { count: frozen.listingCount } },
        observedAt: context.now,
      }),
    );
  }
  return items;
}

export type RepricingAttentionSourceDependencies = Readonly<{
  loadSummary: (context: SellerAttentionContext) => Promise<RepricingAttentionSummary>;
}>;

export function createRepricingAttentionSource(
  dependencies: RepricingAttentionSourceDependencies,
): SellerAttentionSource {
  return {
    id: "pricing-repricing",
    load: async (context) => toRepricingAttentionItems(await dependencies.loadSummary(context), context),
  };
}

export function createRepricingAttentionSourceFromReadModel(
  db: PgQueryable,
  getPricingServices: () => unknown,
  policies: Pick<PolicyRuntime, "resolvePolicy"> = createPolicyResolver({ db }),
): SellerAttentionSource {
  const services = createRepricingActivityServices({ db, policies });
  async function readHalt(accountId: string) {
    const halt = (getPricingServices() as Pick<PricingServices, "repricingPolicies"> | undefined)?.repricingPolicies;
    if (!halt) throw new Error("Pricing services are not composed on this host.");
    return halt.getHalt(accountId);
  }
  return createRepricingAttentionSource({
    loadSummary: async (context) => {
      const [summary, haltState] = await Promise.all([
        services.attention(context.accountId, context.now),
        readHalt(context.accountId),
      ]);
      return { ...summary, haltEngaged: haltState.engaged };
    },
  });
}
