import {
  centsToMoneyAmount,
  centsToSignedMoneyAmount,
  tryMoneyToCents,
  trySignedMoneyToCents,
} from "@chase-sets/primitives/money";
import { z } from "zod";
import type { RepricingPolicyState, RepricingRule, ReviseRepricingPolicyCommand } from "../domain/domain";
import { PolicyControlValidationError } from "./runtime";

const shipping = (rule: RepricingRule) =>
  rule.directive.guardrails?.find((entry) => entry.kind === "shipping-threshold-snap");

export function shippingTerms(policy: RepricingPolicyState, revision: number) {
  return policy.rules.flatMap((rule, ruleIndex) => {
    const { currencyCode } = rule.directive;
    if (!currencyCode) return [];
    const guard = shipping(rule);
    const multiple = !!guard && (guard.thresholdsCents === "founder-usd" || guard.thresholdsCents.length > 1);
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
              costBelow: guard ? centsToSignedMoneyAmount(guard.netCostCents[0]!) : "0.00",
              costAbove: guard ? centsToSignedMoneyAmount(guard.netCostCents[1]!) : "",
            }),
      },
    ];
  });
}

const amount = z.string().trim().min(1).max(16);
export const shippingEdit = z.strictObject({
  revision: z.number().int().positive(),
  ruleIndex: z.number().int().nonnegative(),
  enabled: z.boolean().default(true),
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
    if (threshold === null || below === null || above === null) throw new PolicyControlValidationError();
    guard = {
      kind: "shipping-threshold-snap",
      thresholdsCents: [Number(threshold)],
      netCostCents: [Number(below), Number(above)],
      minimumSamples: prior?.minimumSamples ?? 20,
      rangeBps: prior?.rangeBps ?? 10_000,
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
