import {
  centsToMoneyAmount,
  centsToSignedMoneyAmount,
  tryMoneyToCents,
  trySignedMoneyToCents,
} from "@chase-sets/primitives/money";
import { z } from "zod";
import type { RepricingPolicyState, RepricingRule, ReviseRepricingPolicyCommand } from "../domain/domain";
import { PolicyControlValidationError } from "./runtime";
import { shippingBands, suggestedShippingThreshold } from "../../market-trades/domain/net-shipping";
import { nearbyShippingSamples } from "../domain/guardrails/shipping-threshold-snap";
import type { ShippingCoverage } from "../../market-trades/read-model/shipping-evidence";

const shipping = (rule: RepricingRule) =>
  rule.directive.guardrails?.find((entry) => entry.kind === "shipping-threshold-snap");

// Orders are read for a rule with one threshold, to learn its costs, and for a rule with none
// yet, to suggest one from where the seller's own shipping cost steps up.
export function shippingCurrencies(policy: RepricingPolicyState) {
  return [
    ...new Set(
      policy.rules.flatMap((rule) => {
        const guard = shipping(rule);
        return rule.directive.currencyCode && (!guard || guard.thresholdsCents.length === 1)
          ? [rule.directive.currencyCode]
          : [];
      }),
    ),
  ];
}

export function shippingTerms(
  policy: RepricingPolicyState,
  revision: number,
  coverage?: (currency: string) => ShippingCoverage,
) {
  return policy.rules.flatMap((rule, ruleIndex) => {
    const { currencyCode } = rule.directive;
    if (!currencyCode) return [];
    const guard = shipping(rule);
    const multiple = !!guard && (guard.thresholdsCents === "founder-usd" || guard.thresholdsCents.length > 1);
    const read = multiple ? undefined : coverage?.(currencyCode);
    const evidence = guard ? read : undefined;
    const suggestion = !guard && read ? suggestedShippingThreshold(read.observations) : null;
    const estimates =
      !multiple && guard && evidence ? shippingBands(evidence.observations, Number(guard.thresholdsCents[0])) : null;
    const manual = guard && !guard.costSource;
    const nearby =
      guard?.costSource === "orders" && guard.enabled !== false && estimates?.netCostCents && evidence
        ? nearbyShippingSamples(evidence.samples, Number(guard.thresholdsCents[0]))
        : undefined;
    const needed = nearby && guard ? guard.minimumSamples - nearby.sampleCount : 0;
    return [
      {
        ruleIndex,
        revision,
        currencyCode,
        enabled: guard?.enabled !== false,
        multiple,
        ...(multiple
          ? {}
          : {
              threshold: guard ? centsToMoneyAmount(Number(guard.thresholdsCents[0])) : "",
              costBelow: manual ? centsToSignedMoneyAmount(guard.netCostCents[0]!) : "",
              costAbove: manual ? centsToSignedMoneyAmount(guard.netCostCents[1]!) : "",
              costSource: manual ? "manual" : !evidence ? undefined : estimates?.netCostCents ? "orders" : "waiting",
              evidenceUnavailable: guard?.costSource === "orders" && !evidence,
              ...(needed > 0 && nearby
                ? {
                    nearbySalesNeeded: needed,
                    nearbyMinimum: centsToMoneyAmount(nearby.minimum),
                    nearbyMaximum: centsToMoneyAmount(nearby.maximum),
                  }
                : {}),
              ...(suggestion
                ? {
                    suggestedThreshold: centsToMoneyAmount(suggestion.thresholdCents),
                    suggestedBelow: centsToSignedMoneyAmount(suggestion.netCostCents[0]),
                    suggestedAbove: centsToSignedMoneyAmount(suggestion.netCostCents[1]),
                  }
                : {}),
              eligibleOrders: evidence?.eligibleOrders,
              observedOrders: evidence?.observations.length,
              belowOrders: estimates?.below,
              aboveOrders: estimates?.above,
              observedBelow: estimates?.netCostCents ? centsToSignedMoneyAmount(estimates.netCostCents[0]!) : null,
              observedAbove: estimates?.netCostCents ? centsToSignedMoneyAmount(estimates.netCostCents[1]!) : null,
            }),
      },
    ];
  });
}

const amount = z.string().trim().min(1).max(16);
export const shippingEdit = z.strictObject({
  revision: z.number().int().positive(),
  ruleIndex: z.number().int().nonnegative(),
  enabled: z.boolean(),
  threshold: amount.optional(),
  costBelow: amount.optional(),
  costAbove: amount.optional(),
});

export function reviseShippingTerms(
  policy: RepricingPolicyState,
  edit: z.infer<typeof shippingEdit>,
): ReviseRepricingPolicyCommand {
  const rule = policy.rules[edit.ruleIndex];
  if (!rule?.directive.currencyCode || !policy.name || !policy.scope || !policy.maxChangesPerDay)
    throw new PolicyControlValidationError();
  const prior = shipping(rule);
  let guard = prior;
  if (edit.threshold !== undefined || edit.costBelow !== undefined || edit.costAbove !== undefined) {
    // A single-threshold edit must never flatten a seller's existing multi-band schedule.
    if (prior && (prior.thresholdsCents === "founder-usd" || prior.thresholdsCents.length > 1))
      throw new PolicyControlValidationError();
    const threshold = tryMoneyToCents(edit.threshold ?? "");
    const below = trySignedMoneyToCents(edit.costBelow ?? "");
    const above = trySignedMoneyToCents(edit.costAbove ?? "");
    const automatic = edit.costBelow === undefined && edit.costAbove === undefined;
    if (threshold === null || (!automatic && (below === null || above === null)))
      throw new PolicyControlValidationError();
    guard = {
      kind: "shipping-threshold-snap",
      thresholdsCents: [Number(threshold)],
      ...(automatic
        ? { costSource: "orders" as const, netCostCents: [] }
        : { netCostCents: [Number(below), Number(above)] }),
      minimumSamples: prior?.minimumSamples ?? 20,
      rangeBps: prior?.rangeBps ?? 1000,
    };
  }
  if (!guard) throw new PolicyControlValidationError();
  const changed = { ...guard, enabled: edit.enabled };
  const others = rule.directive.guardrails ?? [];
  const guardrails = prior ? others.map((entry) => (entry === prior ? changed : entry)) : [...others, changed];
  const rules = [...policy.rules];
  rules[edit.ruleIndex] = { ...rule, directive: { ...rule.directive, guardrails } };
  return {
    type: "ReviseRepricingPolicy",
    name: policy.name,
    scope: policy.scope,
    maxChangesPerDay: policy.maxChangesPerDay,
    excludedListingIds: policy.excludedListingIds,
    rules,
    revisedAt: new Date().toISOString(),
  };
}
