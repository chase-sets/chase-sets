import assert from "node:assert/strict";
import { createCommercialTermsResolver } from "@chase-sets/commercial-terms/server";
import type { PgQueryable } from "@chase-sets/event-core-postgres";
import type { MoneyAmount } from "@chase-sets/primitives/money";
import { every } from "../../../tests/native-parity";
import { createEconomicsServices, type EconomicsTransactionReads } from "../api/services";
import { economicsFactNames, type DefaultReason } from "../domain/contracts";
import { ECONOMICS_LAUNCH_POLICY_EFFECTIVE_AT } from "../domain/policy";
import {
  toEconomicsForPricingGoal,
  type EconomicsForPricingGoal,
  type EconomicsResolution,
} from "../domain/resolution";
import { defects, type GeneratedPage } from "./economics-generator";

export type Answer =
  | Readonly<{ refused: string }>
  | Readonly<{ resolution: EconomicsResolution; forGoal: EconomicsForPricingGoal }>;

/**
 * What the TypeScript answers a page from a Pricing transaction and Commercial Terms' database. It throws without a
 * code, so a refusal bears the code of the page's defect. `told` takes what Commercial Terms says when it has no terms
 * for an account, which the answer leaves out.
 */
export async function answerPage(
  { defect, page }: GeneratedPage,
  reads: EconomicsTransactionReads,
  terms: PgQueryable,
  told: string[] = [],
): Promise<readonly Answer[]> {
  const expected = defect && defects[defect];
  const commercialTerms = createCommercialTermsResolver({ db: terms });
  const { resolveInTransaction } = createEconomicsServices({
    eventStore: {} as never,
    db: reads.db,
    policies: {} as never,
    commercialTermsResolver: {
      ...commercialTerms,
      resolveListingTerms: (params) =>
        commercialTerms.resolveListingTerms(params).catch((error: Error) => {
          told.push(error.message);
          throw error;
        }),
    },
    channelConnectionIdentityReader: { resolve: async () => null },
  });
  const answers: Answer[] = [];
  for (const own of page.requests) {
    const resolution = await resolveInTransaction(reads, {
      accountId: own.account_id,
      scope: { kind: "native-marketplace" },
      catalogItemId: own.catalog_item_id,
      inventoryItemId: own.inventory_item_id,
      marketUnitPrice: { amount: own.unit_price as MoneyAmount, currency: own.currency },
      quantity: own.quantity,
      effectiveAt: page.at,
    }).catch((error: Error) => error);
    if (resolution instanceof Error) {
      assert(expected && expected !== "terms-unavailable", resolution.message);
      answers.push({ refused: expected });
      continue;
    }
    assert(resolution.kind === "resolved" || expected === "terms-unavailable", `Terms unavailable: ${defect}`);
    answers.push({ resolution, forGoal: toEconomicsForPricingGoal(resolution) });
  }
  return answers;
}

/** What the generated pages have to reach for their comparison to mean something. */
export const outcomes = [
  ...Object.keys(defects).map((defect) => `defect ${defect}`),
  // Only a channel's own provider is ever unavailable.
  ...every<Exclude<DefaultReason, "provider-unavailable"> | "derived">("hurdle", {
    derived: true,
    "insufficient-observed-history": true,
    "terms-unavailable": true,
    "cost-basis-unavailable": true,
    "non-positive-cost": true,
    "non-positive-net-proceeds": true,
    "non-positive-cycle": true,
  }),
  "costBasisShareOfMarketBps from inventory-observation",
  "costBasisShareOfMarketBps from policy-default",
  "turnaroundDays from pricing-observation",
  "turnaroundDays from policy-default",
  ...economicsFactNames.map((name) => `${name} overridden`),
  "launch policy",
  "policy document",
  "agreement",
  "schedule",
];

export function* reached(answers: readonly Answer[], { defect }: GeneratedPage): Generator<string> {
  for (const answer of answers) {
    if ("refused" in answer || answer.resolution.kind === "unavailable") yield `defect ${defect}`;
    if ("refused" in answer) continue;
    const { facts, diagnostics } =
      answer.resolution.kind === "resolved" ? answer.resolution.economics : answer.resolution;
    yield `hurdle ${diagnostics.hurdleReason ?? "derived"}`;
    yield facts.costBasisDiscountPerUnitAmount.observedAt === ECONOMICS_LAUNCH_POLICY_EFFECTIVE_AT
      ? "launch policy"
      : "policy document";
    for (const [name, { source, override }] of Object.entries(facts)) {
      yield `${name} from ${source.kind}`;
      if (override) yield `${name} overridden`;
      if (source.kind === "commercial-terms") yield source.agreementId === null ? "schedule" : "agreement";
    }
  }
}

export const unreached = (seen: ReadonlySet<string>): string[] => outcomes.filter((outcome) => !seen.has(outcome));
