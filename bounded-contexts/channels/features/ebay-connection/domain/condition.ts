import { catalogSeedIds } from "@chase-sets/catalog-seed/ids";

const { condition, gradingCompany, grade } = catalogSeedIds.dimensions;

export type EbayCondition = Readonly<{
  condition: string;
  // eBay's condition descriptor IDs with their value IDs, in ID order.
  descriptors: readonly (readonly [id: string, value: string])[];
}>;

// eBay's trading card scale (condition descriptor 40001) has four steps.
const ungradedCondition = "USED_VERY_GOOD";
const ungraded = "40001";
const ungradedValues: Readonly<Record<string, string>> = {
  [condition.optionIds.pristine]: "400010",
  [condition.optionIds.mint]: "400010",
  [condition.optionIds.nearMint]: "400010",
  [condition.optionIds.excellent]: "400015",
  [condition.optionIds.good]: "400016",
  [condition.optionIds.poor]: "400017",
  [condition.optionIds.damaged]: "400017",
};
const gradedCondition = "LIKE_NEW";
const grader = "27501";
const graderValues: Readonly<Record<string, string>> = {
  [gradingCompany.optionIds.psa]: "275010",
  [gradingCompany.optionIds.bgs]: "275013",
  [gradingCompany.optionIds.cgc]: "275015",
  [gradingCompany.optionIds.sgc]: "275016",
  [gradingCompany.optionIds.tag]: "2750115",
  [gradingCompany.optionIds.ace]: "2750119",
};
const gradeAwarded = "27502";
export const ebayCertificateDescriptor = "27503";
const gradeValues: Readonly<Record<string, string>> = {
  [grade.optionIds.pristine10]: "275020",
  [grade.optionIds.gemMint10]: "275020",
  [grade.optionIds.mint95]: "275021",
  [grade.optionIds.mint9]: "275022",
  [grade.optionIds.nmMt85]: "275023",
  [grade.optionIds.nmMt8]: "275024",
  [grade.optionIds.nm7]: "275026",
  [grade.optionIds.ex6]: "275028",
  [grade.optionIds.ex5]: "2750210",
  [grade.optionIds.vg4]: "2750212",
  [grade.optionIds.good3]: "2750214",
  [grade.optionIds.good2]: "2750216",
  [grade.optionIds.poor1]: "2750218",
};

// The eBay condition of a product with these options. A product without a
// condition or grade to choose, such as a sealed box, is sold new. Null means
// eBay has no known equivalent, so nothing is matched or claimed.
export function ebayCondition(
  options: readonly Readonly<{ dimensionId: string; optionId: string }>[],
  graded: boolean,
): EbayCondition | null {
  const chosen = new Map(options.map(({ dimensionId, optionId }) => [dimensionId, optionId]));
  if (graded) {
    const company = graderValues[chosen.get(gradingCompany.dimensionId) ?? ""];
    const awarded = gradeValues[chosen.get(grade.dimensionId) ?? ""];
    return company && awarded
      ? {
          condition: gradedCondition,
          descriptors: [
            [grader, company],
            [gradeAwarded, awarded],
          ],
        }
      : null;
  }
  if (!chosen.size) return { condition: "NEW", descriptors: [] };
  const value = ungradedValues[chosen.get(condition.dimensionId) ?? ""];
  return value ? { condition: ungradedCondition, descriptors: [[ungraded, value]] } : null;
}

// Outside the category for card games, eBay names the lower steps of the same raw scale by other value IDs.
const gameCardValues: Readonly<Record<string, string>> = { "400011": "400015", "400012": "400016", "400013": "400017" };
const otherCardValues = new Map(Object.entries(gameCardValues).map(([other, game]) => [game, other]));
// Graders eBay lists for card games only: PCA, PCG, Ace, TCG and ARK.
const gameCardGraders = ["2750111", "2750118", "2750119", "2750121", "2750122"];

// The same condition in eBay's category for cards of no game. Null when that category does not have it.
export function ebayOtherCardCondition({ condition, descriptors }: EbayCondition): EbayCondition | null {
  if (descriptors.some(([id, value]) => id === grader && gameCardGraders.includes(value))) return null;
  return {
    condition,
    descriptors: descriptors.map(([id, value]) => [id, (id === ungraded && otherCardValues.get(value)) || value]),
  };
}

// One comparable value for a condition and its descriptors, whichever side states it and in whichever category.
export function ebayConditionKey({ condition, descriptors }: EbayCondition) {
  const stated = descriptors.map(([id, value]) => [id, (id === ungraded && gameCardValues[value]) || value]);
  return stated.length ? JSON.stringify([condition, ...stated.sort()]) : condition;
}

// The same value for a condition a seller's mapping names. Text that is no such value stays as it is.
export function ebayMappedConditionKey(target: string) {
  if (!target.startsWith("[")) return target;
  let stated: unknown;
  try {
    stated = JSON.parse(target);
  } catch {
    return target;
  }
  const [condition, ...descriptors] = stated as unknown[];
  const isPair = (entry: unknown): entry is [string, string] =>
    Array.isArray(entry) && entry.length === 2 && entry.every((part) => typeof part === "string");
  return typeof condition === "string" && descriptors.length > 0 && descriptors.every(isPair)
    ? ebayConditionKey({ condition, descriptors })
    : target;
}

// The same value for a card listing that states only its descriptors, which eBay
// allows with one condition each. Null when it states none.
export function ebayCardConditionKey(descriptors: EbayCondition["descriptors"]) {
  if (!descriptors.length) return null;
  const graded = descriptors.some(([id]) => id === grader || id === gradeAwarded);
  return ebayConditionKey({ condition: graded ? gradedCondition : ungradedCondition, descriptors });
}

// The condition a key names, without its descriptors, and whether every descriptor has a value.
export function readEbayConditionKey(key: string) {
  if (!key.startsWith("[")) return { condition: key, readable: true };
  const [condition, ...descriptors] = JSON.parse(key) as [string, ...[string, string][]];
  return { condition, readable: descriptors.every(([, value]) => value !== "") };
}

// A slab's certificate as a comparable value. Text without a real number
// ("N/A", "0") identifies nothing.
export function ebayCertificate(value: string | null | undefined) {
  return value?.normalize("NFKC").toUpperCase().replace(/\s/gu, "").replace(/^#/u, "") || null;
}
export function identifyingCertificate(certificate: string | null) {
  return certificate && /[1-9]/u.test(certificate) ? certificate : null;
}
