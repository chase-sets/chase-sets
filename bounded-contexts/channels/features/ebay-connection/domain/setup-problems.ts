import { closed } from "./oauth";
import { EbaySetupError, policyTypes, type PolicyType, type SetupItem } from "./setup-material";
import type { SetupSelection } from "./setup-selection";

/**
 * Something the seller chose that eBay will not take a listing with: a policy or location that is
 * gone, a policy that no longer covers cards, or a location eBay has turned off. Anything else the
 * seller changes on eBay, such as a name or a handling time, is not a problem.
 */
export type SetupProblem = Readonly<{
  item: PolicyType | "location";
  /** The policy ID or the merchant location key. */
  key: string;
  reason: "missing" | "unusable";
}>;

type Lists = Readonly<Record<PolicyType | "locations", Readonly<{ status: string; items: readonly SetupItem[] }>>>;

/** What is wrong with the selection as far as eBay answered in full. A partial list says nothing. */
export function findSetupProblems(selection: SetupSelection, lists: Lists): SetupProblem[] {
  const problems: SetupProblem[] = [];
  const add = (item: SetupProblem["item"], key: string, reason: SetupProblem["reason"]) => {
    if (!problems.some((known) => known.item === item && known.key === key)) problems.push({ item, key, reason });
  };
  for (const { policyType, policyId } of selection.policies) {
    const list = lists[policyType];
    if (list.status !== "complete") continue;
    const policy = list.items.find((item) => item[`${policyType}PolicyId`] === policyId);
    if (!policy) add(policyType, policyId, "missing");
    else if (coversOnlyMotors(policy)) add(policyType, policyId, "unusable");
  }
  if (lists.locations.status === "complete")
    for (const { merchantLocationKey } of selection.locationPairs) {
      const location = lists.locations.items.find((item) => item.merchantLocationKey === merchantLocationKey);
      if (!location) add("location", merchantLocationKey, "missing");
      else if (location.merchantLocationStatus === "DISABLED") add("location", merchantLocationKey, "unusable");
    }
  return problems;
}

function coversOnlyMotors({ categoryTypes }: SetupItem): boolean {
  return (
    Array.isArray(categoryTypes) &&
    categoryTypes.length > 0 &&
    categoryTypes.every((type) => (type as SetupItem).name === "MOTORS_VEHICLES")
  );
}

/** Whether a listing from this location cannot be created. A policy problem stops every location. */
export function stopsLocation(problems: readonly SetupProblem[], merchantLocationKey: string): boolean {
  return problems.some(({ item, key }) => item !== "location" || key === merchantLocationKey);
}

export function decodeSetupProblems(value: unknown): readonly SetupProblem[] {
  if (!Array.isArray(value) || !value.length || value.length > 1000) throw new EbaySetupError("invalid-selection");
  return value.map((problem: unknown) => {
    closed(problem, ["item", "key", "reason"]);
    const { key, reason } = problem;
    const item = ([...policyTypes, "location"] as const).find((known) => known === problem.item);
    if (
      !item ||
      typeof key !== "string" ||
      !key.length ||
      key.length > 256 ||
      (reason !== "missing" && reason !== "unusable")
    )
      throw new EbaySetupError("invalid-selection");
    return { item, key, reason };
  });
}
